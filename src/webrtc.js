import { deriveNodeId } from './identity.js';
import { parsePeerMessage, serializePeerMessage } from './peer-protocol.js';

function validNodeId(value) {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
}

export class PeerConnections extends EventTarget {
  constructor({ nodeId, publicKey, signaling, iceServers = [] }) {
    super();
    if (!validNodeId(nodeId)) throw new TypeError('Local node ID is invalid.');
    if (!Array.isArray(iceServers) || iceServers.length > 8) throw new TypeError('At most 8 ICE server entries are allowed.');
    this.nodeId = nodeId;
    this.publicKey = publicKey;
    this.signaling = null;
    this.iceServers = iceServers;
    this.peers = new Map();
    this.pendingIce = new Map();
    this.onSignal = (event) => this.#receiveSignal(event.detail).catch((error) => this.#failConnection(event.detail.from_node_id, error));
    this.setSignaling(signaling);
  }

  setSignaling(signaling) {
    this.signaling?.removeEventListener('signal', this.onSignal);
    this.signaling = signaling;
    this.signaling?.addEventListener('signal', this.onSignal);
  }

  async connect(nodeId) {
    if (!validNodeId(nodeId) || nodeId === this.nodeId) throw new TypeError('Peer node ID is invalid.');
    if (this.nodeId > nodeId) throw new Error('Wait for the lower node ID to initiate the connection.');
    let connection = this.peers.get(nodeId);
    if (!connection) connection = this.#createConnection(nodeId);
    if (!connection.channel) connection.channel = connection.peer.createDataChannel('vanilla-v1', { ordered: true });
    this.#bindChannel(connection, connection.channel);
    connection.makingOffer = true;
    try {
      const offer = await connection.peer.createOffer();
      await connection.peer.setLocalDescription(offer);
      this.signaling.sendSignal(nodeId, 'offer', connection.peer.localDescription.toJSON());
    } catch (error) {
      this.#failConnection(nodeId, error);
      throw error;
    } finally {
      connection.makingOffer = false;
    }
    this.#emitState(nodeId, 'connecting');
  }

  sendMessage(nodeId, type, payload) {
    const connection = this.peers.get(nodeId);
    if (!connection || connection.channel?.readyState !== 'open') {
      throw new Error('Peer DataChannel is not ready.');
    }
    const data = serializePeerMessage(type, payload);
    const bytes = new TextEncoder().encode(data).byteLength;
    if (connection.queuedBytes + connection.channel.bufferedAmount + bytes > 256 * 1024) {
      throw new Error('Peer DataChannel outbound queue is full.');
    }
    connection.outbound.push({ data, bytes });
    connection.queuedBytes += bytes;
    this.#drain(connection);
  }

  close() {
    this.signaling?.removeEventListener('signal', this.onSignal);
    for (const [nodeId, connection] of this.peers) {
      clearTimeout(connection.timeout);
      connection.peer.close();
      this.#emitState(nodeId, 'closed');
    }
    this.peers.clear();
    for (const pending of this.pendingIce.values()) clearTimeout(pending.timeout);
    this.pendingIce.clear();
  }

  #createConnection(nodeId) {
    if (this.peers.size >= 1) throw new Error('This phase supports one active peer connection at a time.');
    const peer = new RTCPeerConnection({ iceServers: this.iceServers });
    const connection = {
      peer,
      channel: null,
      pendingCandidates: [],
      remoteDescriptionSet: false,
      ignoreOffer: false,
      makingOffer: false,
      remotePublicKey: null,
      outbound: [],
      queuedBytes: 0,
      inboundWindow: { start: Date.now(), count: 0 },
      polite: nodeId > this.nodeId,
      timeout: setTimeout(() => {
        if (peer.connectionState !== 'connected') {
          peer.close();
          this.peers.delete(nodeId);
          this.#emitState(nodeId, 'timeout');
        }
      }, 45_000),
    };
    connection.timeout.unref?.();
    this.peers.set(nodeId, connection);
    const pendingIce = this.pendingIce.get(nodeId);
    if (pendingIce) {
      clearTimeout(pendingIce.timeout);
      connection.pendingCandidates.push(...pendingIce.candidates);
      this.pendingIce.delete(nodeId);
    }
    peer.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      try {
        this.signaling.sendSignal(nodeId, 'ice', candidate.toJSON());
      } catch (error) {
        this.#emitState(nodeId, 'failed', error.message);
      }
    };
    peer.onconnectionstatechange = () => {
      const state = peer.connectionState;
      if (state === 'connected' || state === 'closed' || state === 'failed') clearTimeout(connection.timeout);
      this.#emitState(nodeId, state);
      if (state === 'closed' || state === 'failed') {
        this.peers.delete(nodeId);
        if (state === 'failed') peer.close();
      }
    };
    peer.ondatachannel = ({ channel }) => {
      if (connection.channel && connection.channel !== channel) channel.close();
      else {
        connection.channel = channel;
        this.#bindChannel(connection, channel);
      }
    };
    return connection;
  }

  #bindChannel(connection, channel) {
    const nodeId = [...this.peers].find(([, value]) => value === connection)?.[0];
    channel.onopen = () => {
      channel.bufferedAmountLowThreshold = 64 * 1024;
      channel.onbufferedamountlow = () => this.#drain(connection);
      channel.send(serializePeerMessage('HELLO', { node_id: this.nodeId, public_key: this.publicKey }));
      this.#emitState(nodeId, 'connected');
    };
    channel.onmessage = async (event) => {
      try {
        if (typeof event.data !== 'string') throw new TypeError('Peer messages must be text.');
        const message = parsePeerMessage(event.data);
        const now = Date.now();
        if (now - connection.inboundWindow.start >= 1000) connection.inboundWindow = { start: now, count: 0 };
        connection.inboundWindow.count += 1;
        if (connection.inboundWindow.count > 200) throw new RangeError('Peer message rate limit exceeded.');
        if (message.type === 'HELLO') {
          if (message.payload.node_id !== nodeId || await deriveNodeId(message.payload.public_key) !== nodeId) {
            throw new TypeError('Peer HELLO identity does not match the signaling sender.');
          }
          connection.remotePublicKey = message.payload.public_key;
          channel.send(serializePeerMessage('PING', { node_id: this.nodeId }));
          this.#drain(connection);
          this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, type: 'HELLO', publicKey: connection.remotePublicKey } }));
        } else if (message.type === 'PING') {
          if (message.payload.node_id !== nodeId || !connection.remotePublicKey) throw new TypeError('Peer message identity is invalid.');
          channel.send(serializePeerMessage('PONG', { node_id: this.nodeId }));
        } else if (message.type === 'PONG') {
          if (message.payload.node_id !== nodeId || !connection.remotePublicKey) throw new TypeError('Peer message identity is invalid.');
          this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, type: 'PONG' } }));
        } else {
          if (!connection.remotePublicKey) throw new TypeError('Peer must authenticate with HELLO first.');
          this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, publicKey: connection.remotePublicKey, message } }));
        }
      } catch {
        channel.close();
      }
    };
    channel.onclose = () => {
      const connection = this.peers.get(nodeId);
      if (connection && connection.peer.connectionState !== 'closed') connection.peer.close();
      this.#emitState(nodeId, 'closed');
    };
    channel.onerror = () => this.#emitState(nodeId, 'failed', 'DataChannel failed.');
  }

  #drain(connection) {
    const channel = connection.channel;
    if (channel?.readyState !== 'open' || !connection.remotePublicKey) return;
    while (connection.outbound.length > 0) {
      const next = connection.outbound[0];
      if (channel.bufferedAmount + next.bytes > 256 * 1024) break;
      connection.outbound.shift();
      connection.queuedBytes -= next.bytes;
      channel.send(next.data);
    }
  }

  async #receiveSignal({ from_node_id: nodeId, kind, data }) {
    let connection = this.peers.get(nodeId);
    if (!connection && kind === 'offer') connection = this.#createConnection(nodeId);
    if (!connection && kind === 'ice') {
      let pending = this.pendingIce.get(nodeId);
      if (!pending) {
        if (this.pendingIce.size >= 8) return;
        pending = { candidates: [], timeout: setTimeout(() => this.pendingIce.delete(nodeId), 10_000) };
        pending.timeout.unref?.();
        this.pendingIce.set(nodeId, pending);
      }
      if (pending.candidates.length < 16) pending.candidates.push(data);
      return;
    }
    if (!connection) return;
    const peer = connection.peer;

    if (kind === 'ice') {
      if (connection.ignoreOffer) return;
      if (!connection.remoteDescriptionSet) connection.pendingCandidates.push(data);
      else await peer.addIceCandidate(data);
      return;
    }

    const description = { type: kind, sdp: data.sdp };
    const readyForOffer = !connection.makingOffer &&
      (peer.signalingState === 'stable' || connection.settingRemoteAnswer);
    const offerCollision = kind === 'offer' && !readyForOffer;
    connection.ignoreOffer = !connection.polite && offerCollision;
    if (connection.ignoreOffer) return;
    if (offerCollision && connection.polite) await peer.setLocalDescription({ type: 'rollback' });
    connection.settingRemoteAnswer = kind === 'answer';
    await peer.setRemoteDescription(description);
    connection.settingRemoteAnswer = false;
    connection.remoteDescriptionSet = true;
    for (const candidate of connection.pendingCandidates.splice(0)) await peer.addIceCandidate(candidate);

    if (kind === 'offer') {
      await peer.setLocalDescription(await peer.createAnswer());
      this.signaling.sendSignal(nodeId, 'answer', peer.localDescription.toJSON());
    }
  }

  #emitState(nodeId, state, error = undefined) {
    if (!nodeId) return;
    this.dispatchEvent(new CustomEvent('peer-state', { detail: { nodeId, state, error } }));
  }

  #failConnection(nodeId, error) {
    const connection = this.peers.get(nodeId);
    if (connection) {
      clearTimeout(connection.timeout);
      connection.peer.close();
      this.peers.delete(nodeId);
    }
    this.#emitState(nodeId, 'failed', error.message);
  }
}
