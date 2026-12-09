import { parseSignalingMessage, signalingEnvelope, utf8Length } from './signaling-protocol.js';

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function validNodeId(value) {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
}

export class PeerConnections extends EventTarget {
  constructor({ nodeId, signaling, iceServers = [] }) {
    super();
    if (!validNodeId(nodeId)) throw new TypeError('Local node ID is invalid.');
    if (!Array.isArray(iceServers) || iceServers.length > 8) throw new TypeError('At most 8 ICE server entries are allowed.');
    this.nodeId = nodeId;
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
      channel.send(JSON.stringify(signalingEnvelope('HELLO', { node_id: this.nodeId })));
      this.#emitState(nodeId, 'connected');
    };
    channel.onmessage = (event) => {
      try {
        if (typeof event.data !== 'string' || utf8Length(event.data) > 4 * 1024) {
          throw new TypeError('Peer message is binary or exceeds 4 KiB.');
        }
        const message = parseSignalingMessage(event.data);
        if (!exactKeys(message, ['protocol', 'version', 'type', 'payload']) ||
          message.protocol !== 'vanilla' || message.version !== 1 || !exactKeys(message.payload, ['node_id']) ||
          !validNodeId(message.payload.node_id)) {
          throw new TypeError('Peer message is invalid.');
        }
        if (message.type === 'HELLO') {
          if (message.payload.node_id !== nodeId) throw new TypeError('Peer message identity does not match the signaling sender.');
          channel.send(JSON.stringify(signalingEnvelope('PING', { node_id: this.nodeId })));
          this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, type: 'HELLO' } }));
        } else if (message.type === 'PING') {
          if (message.payload.node_id !== nodeId) throw new TypeError('Peer message identity does not match the signaling sender.');
          channel.send(JSON.stringify(signalingEnvelope('PONG', { node_id: this.nodeId })));
        } else if (message.type === 'PONG') {
          if (message.payload.node_id !== nodeId) throw new TypeError('Peer message identity does not match the signaling sender.');
          this.dispatchEvent(new CustomEvent('peer-message', { detail: { nodeId, type: 'PONG' } }));
        } else {
          throw new TypeError('Peer message type is not supported in this phase.');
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
