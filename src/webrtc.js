import { deriveNodeId, verifyEnvelope } from './identity.js';
import { MAX_PEER_MESSAGE_BYTES, parsePeerMessage, serializePeerMessage } from './peer-protocol.js';

function validNodeId(value) {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
}

const MAX_MESSAGES_PER_SECOND = 200;
const MAX_BUFFERED_BYTES = 256 * 1024;
const ALIVE_CHECK_TIMEOUT_MS = 3_000;
// About two seconds of traffic at the maximum processing rate.
const MAX_INBOUND_QUEUE_MESSAGES = 400;
const MAX_INBOUND_QUEUE_BYTES = 512 * 1024;

function pruneRateWindow(timestamps, now) {
  while (timestamps.length && now - timestamps[0] >= 1000) timestamps.shift();
}

function allowMessageRate(timestamps, now) {
  pruneRateWindow(timestamps, now);
  if (timestamps.length >= MAX_MESSAGES_PER_SECOND) return false;
  timestamps.push(now);
  return true;
}

// Returns the DTLS certificate fingerprints of an SDP description. Any line
// that mentions a fingerprint in another form is rejected, because the browser
// might accept a certificate that the HELLO proof does not cover.
export function dtlsFingerprint(sdp) {
  const fingerprints = new Set();
  for (const line of String(sdp ?? '').split(/\r\n|\n|\r/u)) {
    if (!/fingerprint/iu.test(line)) continue;
    const match = /^a=fingerprint:([a-z0-9-]+) ([0-9a-f]{2}(?::[0-9a-f]{2})+)$/iu.exec(line);
    if (!match) throw new TypeError('Session description has an invalid fingerprint.');
    fingerprints.add(`${match[1].toLowerCase()} ${match[2].toUpperCase()}`);
  }
  if (fingerprints.size === 0) throw new TypeError('Session description has no fingerprint.');
  return [...fingerprints].sort().join(',');
}

// Explains why ICE found no path, as far as this side can tell. Browsers may
// replace their local IP address with a temporary mDNS name ending in .local.
function iceFailureReason({ remoteCandidates, hiddenRemoteCandidates }) {
  if (remoteCandidates === 0) return 'No network address was received from this node.';
  if (remoteCandidates === hiddenRemoteCandidates) {
    return 'No network path to this node. Its browser hides its local address (mDNS); the name may not resolve here, or a firewall or browser extension may block the connection.';
  }
  return 'No network path to this node was found.';
}

// `sign(envelope)` signs with the node's identity, which this class never sees.
export class PeerConnections extends EventTarget {
  constructor({ nodeId, publicKey, sign, signaling, iceServers = [], maxConnections = 1 }) {
    super();
    if (!validNodeId(nodeId)) throw new TypeError('Local node ID is invalid.');
    if (!Array.isArray(iceServers) || iceServers.length > 8) throw new TypeError('At most 8 ICE server entries are allowed.');
    if (!Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 50) {
      throw new RangeError('Maximum peer connections must be between 1 and 50.');
    }
    this.nodeId = nodeId;
    this.publicKey = publicKey;
    this.sign = sign;
    this.signaling = null;
    this.iceServers = iceServers;
    this.maxConnections = maxConnections;
    this.peers = new Map();
    this.pendingIce = new Map();
    this.onSignal = (event) => this.#receiveSignal(event.detail).catch((error) => {
      this.#emitState(event.detail.from_node_id, 'failed', error?.message || 'Signaling message was rejected.');
    });
    this.setSignaling(signaling);
  }

  setSignaling(signaling) {
    this.signaling?.removeEventListener('signal', this.onSignal);
    this.signaling = signaling;
    this.signaling?.addEventListener('signal', this.onSignal);
  }

  setMaxConnections(maxConnections) {
    if (!Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 50) {
      throw new RangeError('Maximum peer connections must be between 1 and 50.');
    }
    this.maxConnections = maxConnections;
    const newestFirst = [...this.peers.values()].sort((left, right) => right.createdAt - left.createdAt);
    while (this.peers.size > this.maxConnections) {
      this.#teardown(newestFirst.shift(), 'limit');
    }
  }

  async connect(nodeId) {
    if (!validNodeId(nodeId) || nodeId === this.nodeId) throw new TypeError('Peer node ID is invalid.');
    // Connections are never renegotiated: the remote side treats any new offer
    // as a fresh start, so a stale local attempt is replaced, not reused.
    const via = this.signaling.routeFor?.(nodeId);
    this.#teardown(this.peers.get(nodeId));
    if (this.peers.size >= this.maxConnections) {
      if (this.maxConnections === 1) throw new Error('This phase supports one active peer connection at a time.');
      throw new Error(`The maximum number of peer connections is already active (current limit: ${this.maxConnections}).`);
    }
    const connection = this.#createConnection(nodeId, via);
    connection.initiator = true;
    connection.channel = connection.peer.createDataChannel('vanilla-v1', { ordered: true });
    this.#bindChannel(connection, connection.channel);
    connection.makingOffer = true;
    try {
      const offer = await this.#unlessClosed(connection, connection.peer.createOffer());
      if (!connection.closed) await this.#unlessClosed(connection, connection.peer.setLocalDescription(offer));
      // The other node's offer may have replaced this attempt meanwhile.
      if (connection.closed) return;
      const description = connection.peer.localDescription.toJSON();
      connection.localSdp = description.sdp;
      this.signaling.sendSignal(nodeId, 'offer', description, via);
    } catch (error) {
      this.#teardown(connection, 'failed', error?.message);
      throw error;
    } finally {
      connection.makingOffer = false;
    }
    if (!connection.closed) this.#emitState(nodeId, 'connecting');
  }

  sendMessage(nodeId, type, payload) {
    const connection = this.peers.get(nodeId);
    if (!connection || connection.channel?.readyState !== 'open') {
      throw new Error('Peer DataChannel is not ready.');
    }
    const data = serializePeerMessage(type, payload);
    const bytes = new TextEncoder().encode(data).byteLength;
    if (connection.queuedBytes + connection.channel.bufferedAmount + bytes > MAX_BUFFERED_BYTES) {
      throw new Error('Peer DataChannel outbound queue is full.');
    }
    // The rate limit is applied when frames leave the queue (#drain), so a
    // queued backlog cannot be flushed in a burst that the receiver rejects.
    connection.outbound.push({ data, bytes });
    connection.queuedBytes += bytes;
    this.#drain(connection);
  }

  close() {
    this.signaling?.removeEventListener('signal', this.onSignal);
    for (const connection of [...this.peers.values()]) this.#teardown(connection, 'closed');
    for (const pending of this.pendingIce.values()) clearTimeout(pending.timeout);
    this.pendingIce.clear();
  }

  #createConnection(nodeId, via) {
    if (this.peers.size >= this.maxConnections) {
      throw new Error(`The maximum number of peer connections is already active (current limit: ${this.maxConnections}).`);
    }
    const peer = new RTCPeerConnection({ iceServers: this.iceServers });
    let markClosed;
    const connection = {
      nodeId,
      // Settles when the connection is torn down (see #unlessClosed).
      closedSignal: new Promise((resolve) => { markClosed = resolve; }),
      via,
      peer,
      closed: false,
      drainTimer: null,
      channel: null,
      pendingCandidates: [],
      remoteCandidates: 0,
      hiddenRemoteCandidates: 0,
      remoteDescriptionSet: false,
      ignoreOffer: false,
      makingOffer: false,
      localSdp: null,
      remoteSdp: null,
      helloSent: null,
      remotePublicKey: null,
      outbound: [],
      queuedBytes: 0,
      outboundWindow: [],
      createdAt: Date.now(),
      inboundWindow: [],
      inbound: [],
      inboundBytes: 0,
      inboundActive: false,
      inboundDone: Promise.resolve(),
      inboundTimer: null,
      polite: nodeId > this.nodeId,
      timeout: setTimeout(() => {
        if (!connection.remotePublicKey) this.#teardown(connection, 'timeout', 'The connection was not established in time.');
      }, 45_000),
    };
    connection.markClosed = markClosed;
    connection.timeout.unref?.();
    this.peers.set(nodeId, connection);
    const pendingIce = this.pendingIce.get(nodeId);
    if (pendingIce) {
      clearTimeout(pendingIce.timeout);
      if (pendingIce.via === via) connection.pendingCandidates.push(...pendingIce.candidates);
      this.pendingIce.delete(nodeId);
    }
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate || connection.closed) return;
      try {
        this.signaling.sendSignal(nodeId, 'ice', candidate.toJSON(), via);
      } catch {
        // Losing signaling does not break a connection that ICE already
        // established; an unfinished one ends at its timeout.
      }
    };
    peer.onconnectionstatechange = () => {
      if (connection.closed) return;
      const state = peer.connectionState;
      if (state === 'closed' || state === 'failed') {
        // Losing an authenticated connection is not a failure to find a path.
        const unreachable = state === 'failed' && !connection.remotePublicKey;
        this.#teardown(connection, state, unreachable ? iceFailureReason(connection) : undefined);
        return;
      }
      this.#emitState(nodeId, state);
    };
    peer.ondatachannel = ({ channel }) => {
      if (connection.closed || (connection.channel && connection.channel !== channel)) channel.close();
      else {
        connection.channel = channel;
        this.#bindChannel(connection, channel);
      }
    };
    return connection;
  }

  #bindChannel(connection, channel) {
    const { nodeId } = connection;
    channel.onopen = () => {
      if (connection.closed) return;
      channel.bufferedAmountLowThreshold = 64 * 1024;
      channel.onbufferedamountlow = () => this.#drain(connection);
      connection.helloSent = this.#sendHello(connection);
      connection.helloSent.catch((error) => {
        this.#teardown(connection, 'failed', error?.message || 'Could not authenticate to the peer.');
      });
      this.#emitState(nodeId, 'connected');
    };
    channel.onmessage = (event) => this.#receive(connection, event.data);
    channel.onclose = () => this.#teardown(connection, 'closed');
    channel.onerror = () => this.#teardown(connection, 'failed', 'DataChannel failed.');
  }

  // Ordered DataChannels hold every frame behind a lost packet and then deliver
  // the backlog at once, so a sender within 200 messages per second can still
  // arrive in a burst. Frames beyond the processing rate wait in a bounded
  // queue; only overflowing that queue closes the connection.
  #receive(connection, data) {
    if (connection.closed) return Promise.resolve();
    if (typeof data !== 'string') {
      this.#teardown(connection, 'failed', 'Peer messages must be text.');
      return Promise.resolve();
    }
    const bytes = new TextEncoder().encode(data).byteLength;
    if (bytes > MAX_PEER_MESSAGE_BYTES) {
      this.#teardown(connection, 'failed', 'Peer message exceeds the frame size limit.');
      return Promise.resolve();
    }
    connection.receivedAt = Date.now();
    connection.inbound.push({ data, bytes });
    connection.inboundBytes += bytes;
    if (connection.inbound.length > MAX_INBOUND_QUEUE_MESSAGES || connection.inboundBytes > MAX_INBOUND_QUEUE_BYTES) {
      this.#teardown(connection, 'failed', 'Peer exceeded the inbound message queue.');
      return Promise.resolve();
    }
    return this.#processInbound(connection);
  }

  #processInbound(connection) {
    if (connection.inboundActive) return connection.inboundDone;
    connection.inboundActive = true;
    connection.inboundDone = this.#runInbound(connection);
    return connection.inboundDone;
  }

  // Messages are handled one at a time and in order, so frames that follow
  // HELLO are not processed before the HELLO key check completes.
  async #runInbound(connection) {
    try {
      while (!connection.closed && connection.inbound.length > 0) {
        const now = Date.now();
        if (!allowMessageRate(connection.inboundWindow, now)) {
          this.#scheduleInbound(connection, 1000 - (now - connection.inboundWindow[0]));
          break;
        }
        const next = connection.inbound.shift();
        connection.inboundBytes -= next.bytes;
        await this.#handleMessage(connection, next.data);
      }
    } catch (error) {
      this.#teardown(connection, 'failed', error?.message || 'Peer message was rejected.');
    } finally {
      connection.inboundActive = false;
    }
  }

  #scheduleInbound(connection, delay) {
    if (connection.inboundTimer) return;
    connection.inboundTimer = setTimeout(() => {
      connection.inboundTimer = null;
      void this.#processInbound(connection);
    }, Math.max(1, delay));
    connection.inboundTimer.unref?.();
  }

  async #handleMessage(connection, data) {
    const { nodeId } = connection;
    const message = parsePeerMessage(data);
    if (message.type === 'HELLO') {
      if (message.payload.node_id !== nodeId || await deriveNodeId(message.payload.public_key) !== nodeId) {
        throw new TypeError('Peer HELLO identity does not match the signaling sender.');
      }
      if (connection.remotePublicKey) throw new TypeError('Peer sent HELLO more than once.');
      if (!(await this.#verifyHello(connection, message.payload))) {
        throw new TypeError('Peer HELLO proof is invalid.');
      }
      // The remote node accepts nothing from this one before its HELLO.
      await connection.helloSent;
      if (connection.closed) return;
      clearTimeout(connection.timeout);
      connection.remotePublicKey = message.payload.public_key;
      this.#sendControl(connection, 'PING', { node_id: this.nodeId });
      this.#drain(connection);
      this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, type: 'HELLO', publicKey: connection.remotePublicKey } }));
    } else if (message.type === 'PING') {
      if (message.payload.node_id !== nodeId || !connection.remotePublicKey) throw new TypeError('Peer message identity is invalid.');
      this.#sendControl(connection, 'PONG', { node_id: this.nodeId });
    } else if (message.type === 'PONG') {
      if (message.payload.node_id !== nodeId || !connection.remotePublicKey) throw new TypeError('Peer message identity is invalid.');
      this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, type: 'PONG' } }));
    } else {
      if (!connection.remotePublicKey) throw new TypeError('Peer must authenticate with HELLO first.');
      this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, publicKey: connection.remotePublicKey, message } }));
    }
  }

  // The proof signs the DTLS certificates that each side sees on this very
  // connection. A signaling server that impersonates a node, or sits between
  // two nodes with its own certificates, therefore cannot produce or reuse it.
  async #sendHello(connection) {
    const proof = await this.sign({
      protocol: 'vanilla',
      version: 1,
      type: 'peer_hello',
      payload: {
        node_id: this.nodeId,
        peer_node_id: connection.nodeId,
        fingerprint: dtlsFingerprint(connection.localSdp),
        peer_fingerprint: dtlsFingerprint(connection.remoteSdp),
      },
    });
    if (connection.closed || connection.channel?.readyState !== 'open') return;
    this.#sendControl(connection, 'HELLO', { node_id: this.nodeId, public_key: this.publicKey, proof });
  }

  async #verifyHello(connection, { public_key: publicKey, proof }) {
    const payload = proof.payload ?? {};
    return proof.type === 'peer_hello' && Object.keys(payload).length === 4 &&
      payload.node_id === connection.nodeId && payload.peer_node_id === this.nodeId &&
      payload.fingerprint === dtlsFingerprint(connection.remoteSdp) &&
      payload.peer_fingerprint === dtlsFingerprint(connection.localSdp) &&
      verifyEnvelope(publicKey, proof);
  }

  // HELLO, PING, and PONG bypass the application queue but still count toward
  // the outbound rate window that the receiver enforces.
  #sendControl(connection, type, payload) {
    const now = Date.now();
    pruneRateWindow(connection.outboundWindow, now);
    connection.outboundWindow.push(now);
    connection.channel.send(serializePeerMessage(type, payload));
  }

  #drain(connection) {
    const channel = connection.channel;
    if (connection.closed || channel?.readyState !== 'open' || !connection.remotePublicKey) return;
    while (connection.outbound.length > 0) {
      const next = connection.outbound[0];
      if (channel.bufferedAmount + next.bytes > MAX_BUFFERED_BYTES) break;
      const now = Date.now();
      if (!allowMessageRate(connection.outboundWindow, now)) {
        this.#scheduleDrain(connection, 1000 - (now - connection.outboundWindow[0]));
        break;
      }
      connection.outbound.shift();
      connection.queuedBytes -= next.bytes;
      channel.send(next.data);
    }
  }

  #scheduleDrain(connection, delay) {
    if (connection.drainTimer) return;
    connection.drainTimer = setTimeout(() => {
      connection.drainTimer = null;
      this.#drain(connection);
    }, Math.max(1, delay));
    connection.drainTimer.unref?.();
  }

  // Single, idempotent cleanup path for a connection. RTCPeerConnection.close()
  // does not fire connectionstatechange in browsers, so every close path must
  // remove the entry here. The entry is removed only if it still belongs to
  // this connection, so late events from a replaced connection are harmless.
  // Asks an established peer to answer. A browser that closed abruptly does
  // not close its DataChannel, and ICE takes about 15 seconds to notice, so a
  // connection that stays silent is closed with the state 'stale'.
  checkAlive(nodeId) {
    const connection = this.peers.get(nodeId);
    if (!connection?.remotePublicKey || connection.closed || connection.aliveCheck) return;
    const sentAt = Date.now();
    connection.aliveCheck = setTimeout(() => {
      connection.aliveCheck = null;
      if (!(connection.receivedAt >= sentAt)) this.#teardown(connection, 'stale', 'The node stopped answering.');
    }, ALIVE_CHECK_TIMEOUT_MS);
    connection.aliveCheck.unref?.();
    this.#sendControl(connection, 'PING', { node_id: this.nodeId });
  }

  #teardown(connection, state, error = undefined) {
    if (!connection || connection.closed) return;
    connection.closed = true;
    connection.markClosed();
    clearTimeout(connection.timeout);
    clearTimeout(connection.aliveCheck);
    clearTimeout(connection.drainTimer);
    connection.drainTimer = null;
    connection.outbound = [];
    connection.queuedBytes = 0;
    clearTimeout(connection.inboundTimer);
    connection.inboundTimer = null;
    connection.inbound = [];
    connection.inboundBytes = 0;
    if (this.peers.get(connection.nodeId) === connection) this.peers.delete(connection.nodeId);
    try { connection.channel?.close(); } catch { /* already closed */ }
    try { connection.peer.close(); } catch { /* already closed */ }
    if (state) this.#emitState(connection.nodeId, state, error);
  }

  // Browsers never settle an RTCPeerConnection operation that was pending
  // when the connection closed, so each one ends early once the connection is
  // torn down; the caller then checks connection.closed. Without this, an
  // attempt replaced by the other node's offer would wait forever, and the app
  // would start no other automatic connection.
  #unlessClosed(connection, operation) {
    return Promise.race([operation, connection.closedSignal]);
  }

  async #addCandidate(connection, candidate) {
    const address = candidate.candidate?.split(' ')[4];
    if (address) connection.remoteCandidates += 1;
    if (address?.endsWith('.local')) connection.hiddenRemoteCandidates += 1;
    try {
      await connection.peer.addIceCandidate(candidate);
    } catch {
      // A single unusable candidate (stale after rollback, unknown m-line,
      // unsupported transport) must not tear down the connection. If no
      // candidate works, ICE fails and the connection is cleaned up then.
    }
  }

  async #receiveSignal({ from_node_id: nodeId, kind, data, via }) {
    let connection = this.peers.get(nodeId);
    // Either node may start a connection. When both start one at the same
    // time, the connection started by the lower node ID is kept: that node
    // ignores the other offer, and the higher node drops its own attempt.
    if (connection && kind === 'offer' && connection.initiator && !connection.remoteDescriptionSet) {
      if (this.nodeId < nodeId) return;
      this.#teardown(connection);
      connection = undefined;
    }
    // The signaling server vouches for the sender, so a negotiation belongs to
    // the server that started it. Otherwise any other connected server could
    // forge an offer and replace a connection it did not negotiate.
    if (connection && connection.via !== via) return;
    if (connection && kind === 'offer' && connection.remoteDescriptionSet &&
      !connection.makingOffer && connection.peer.signalingState === 'stable') {
      // This client never renegotiates an established connection, so a new
      // offer means the remote node started over (for example after a reload
      // or network change) while this side still held the old connection.
      this.#teardown(connection, 'closed');
      connection = undefined;
    }
    if (!connection && kind === 'offer') {
      if (this.peers.size >= this.maxConnections) {
        throw new Error('Its offer was ignored: the maximum number of connections is active.');
      }
      connection = this.#createConnection(nodeId, via);
      this.#emitState(nodeId, 'connecting');
    }
    if (!connection && kind === 'ice') {
      let pending = this.pendingIce.get(nodeId);
      if (!pending) {
        if (this.pendingIce.size >= 8) return;
        pending = { via, candidates: [], timeout: setTimeout(() => this.pendingIce.delete(nodeId), 10_000) };
        pending.timeout.unref?.();
        this.pendingIce.set(nodeId, pending);
      }
      if (pending.via === via && pending.candidates.length < 16) pending.candidates.push(data);
      return;
    }
    if (!connection) return;
    try {
      await this.#applySignal(connection, kind, data);
    } catch (error) {
      this.#teardown(connection, 'failed', error?.message || 'WebRTC negotiation failed.');
    }
  }

  async #applySignal(connection, kind, data) {
    const { nodeId, peer } = connection;
    if (kind === 'ice') {
      if (connection.ignoreOffer) return;
      if (!connection.remoteDescriptionSet) {
        if (connection.pendingCandidates.length < 16) connection.pendingCandidates.push(data);
      } else {
        await this.#addCandidate(connection, data);
      }
      return;
    }

    const description = { type: kind, sdp: data.sdp };
    const readyForOffer = !connection.makingOffer &&
      (peer.signalingState === 'stable' || connection.settingRemoteAnswer);
    const offerCollision = kind === 'offer' && !readyForOffer;
    connection.ignoreOffer = !connection.polite && offerCollision;
    if (connection.ignoreOffer) return;
    if (offerCollision && connection.polite) await this.#unlessClosed(connection, peer.setLocalDescription({ type: 'rollback' }));
    if (connection.closed) return;
    connection.settingRemoteAnswer = kind === 'answer';
    await this.#unlessClosed(connection, peer.setRemoteDescription(description));
    connection.settingRemoteAnswer = false;
    if (connection.closed) return;
    connection.remoteDescriptionSet = true;
    connection.remoteSdp = data.sdp;
    for (const candidate of connection.pendingCandidates.splice(0)) await this.#addCandidate(connection, candidate);

    if (kind === 'offer') {
      const answer = await this.#unlessClosed(connection, peer.createAnswer());
      if (!connection.closed) await this.#unlessClosed(connection, peer.setLocalDescription(answer));
      if (connection.closed) return;
      const local = peer.localDescription.toJSON();
      connection.localSdp = local.sdp;
      this.signaling.sendSignal(nodeId, 'answer', local, connection.via);
    }
  }

  #emitState(nodeId, state, error = undefined) {
    if (!nodeId) return;
    this.dispatchEvent(new CustomEvent('peer-state', { detail: { nodeId, state, error } }));
  }
}
