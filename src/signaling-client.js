import { decodeBase64Url, signEnvelope } from './identity.js';
import {
  parseSignalingMessage,
  signalingEnvelope,
  validateSignalingPayload,
} from './signaling-protocol.js';

const nodeIdPattern = /^sha256:[0-9a-f]{64}$/u;

function exactKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} is invalid.`);
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

export class SignalingClient extends EventTarget {
  constructor({ url, serverId, identity, WebSocketClass = globalThis.WebSocket }) {
    super();
    if (!WebSocketClass) throw new Error('WebSocket is unavailable in this browser.');
    const parsedUrl = new URL(url);
    if (!['ws:', 'wss:'].includes(parsedUrl.protocol)) throw new TypeError('Signaling URL must use ws:// or wss://.');
    if (parsedUrl.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)) {
      throw new TypeError('Remote signaling servers must use wss://.');
    }
    if (typeof serverId !== 'string' || serverId.length === 0 || serverId.length > 128) {
      throw new TypeError('Server ID must contain 1 to 128 characters.');
    }
    if (!identity || !nodeIdPattern.test(identity.nodeId)) throw new TypeError('A valid local node identity is required.');
    this.url = parsedUrl.href;
    this.serverId = serverId;
    this.identity = identity;
    this.WebSocketClass = WebSocketClass;
    this.nodes = new Set();
    this.authenticated = false;
    this.challengeReceived = false;
    this.authResponseSent = false;
    this.socket = null;
  }

  connect() {
    if (this.socket) return Promise.reject(new Error('Signaling client is already connected.'));
    return new Promise((resolve, reject) => {
      const socket = new this.WebSocketClass(this.url);
      this.socket = socket;
      let settled = false;
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify(signalingEnvelope('AUTH_INIT', {
          node_id: this.identity.nodeId,
          public_key: this.identity.publicKey,
        })));
      }, { once: true });
      socket.addEventListener('message', async (event) => {
        try {
          const message = parseSignalingMessage(event.data);
          await this.#handleMessage(message);
          if (message.type === 'AUTHENTICATED' && !settled) {
            settled = true;
            resolve();
          }
        } catch (error) {
          socket.close(1008, 'Invalid signaling response');
          if (!settled) {
            settled = true;
            reject(error);
          }
          this.dispatchEvent(new CustomEvent('error', { detail: error }));
        }
      });
      socket.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          reject(new Error('Could not connect to the signaling server.'));
        }
      });
      socket.addEventListener('close', () => {
        const wasAuthenticated = this.authenticated;
        this.authenticated = false;
        this.socket = null;
        this.nodes.clear();
        this.dispatchEvent(new CustomEvent('disconnected', { detail: { wasAuthenticated } }));
        if (!settled) {
          settled = true;
          reject(new Error('Signaling connection closed before authentication completed.'));
        }
      });
    });
  }

  sendSignal(targetNodeId, kind, data) {
    const message = signalingEnvelope('SIGNAL', { target_node_id: targetNodeId, kind, data });
    validateSignalingPayload(message, true);
    if (!this.authenticated || this.socket?.readyState !== this.WebSocketClass.OPEN) {
      throw new Error('Signaling connection is not authenticated.');
    }
    this.socket.send(JSON.stringify(message));
  }

  disconnect() {
    if (!this.socket) return;
    if (this.authenticated && this.socket.readyState === this.WebSocketClass.OPEN) {
      this.socket.send(JSON.stringify(signalingEnvelope('GOODBYE', {})));
    } else {
      this.socket.close();
    }
  }

  async #handleMessage(message) {
    if (message.type === 'CHALLENGE') {
      if (this.challengeReceived || this.authenticated) throw new TypeError('Unexpected authentication challenge.');
      exactKeys(message.payload, ['server_id', 'node_id', 'nonce'], 'Challenge');
      if (message.payload.server_id !== this.serverId || message.payload.node_id !== this.identity.nodeId) {
        throw new TypeError('Challenge is not bound to this server and node.');
      }
      decodeBase64Url(message.payload.nonce, 32);
      this.challengeReceived = true;
      const envelope = await signEnvelope(this.identity, {
        protocol: 'vanilla',
        version: 1,
        type: 'SIGNAL_AUTH',
        payload: {
          server_id: message.payload.server_id,
          node_id: message.payload.node_id,
          nonce: message.payload.nonce,
        },
      });
      this.socket.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope })));
      this.authResponseSent = true;
      return;
    }
    if (message.type === 'AUTHENTICATED') {
      if (!this.authResponseSent || this.authenticated) throw new TypeError('Unexpected authentication confirmation.');
      exactKeys(message.payload, ['server_id', 'node_id'], 'AUTHENTICATED payload');
      if (message.payload.server_id !== this.serverId || message.payload.node_id !== this.identity.nodeId) {
        throw new TypeError('Signaling server authenticated a different identity.');
      }
      this.authenticated = true;
      this.dispatchEvent(new CustomEvent('authenticated'));
      return;
    }
    if (message.type === 'NODE_LIST') {
      if (!this.authenticated) throw new TypeError('Received node presence before authentication.');
      exactKeys(message.payload, ['nodes'], 'NODE_LIST payload');
      if (!Array.isArray(message.payload.nodes) || message.payload.nodes.length > 512 ||
        message.payload.nodes.some((nodeId) => !nodeIdPattern.test(nodeId) || nodeId === this.identity.nodeId) ||
        new Set(message.payload.nodes).size !== message.payload.nodes.length) {
        throw new TypeError('Node list is invalid.');
      }
      this.nodes = new Set(message.payload.nodes);
      this.dispatchEvent(new CustomEvent('nodes', { detail: [...this.nodes] }));
      return;
    }
    if (message.type === 'NODE_AVAILABLE' || message.type === 'NODE_UNAVAILABLE') {
      if (!this.authenticated) throw new TypeError('Received node presence before authentication.');
      exactKeys(message.payload, ['node_id'], `${message.type} payload`);
      if (!nodeIdPattern.test(message.payload.node_id) || message.payload.node_id === this.identity.nodeId) {
        throw new TypeError('Node presence update is invalid.');
      }
      if (message.type === 'NODE_AVAILABLE') this.nodes.add(message.payload.node_id);
      else this.nodes.delete(message.payload.node_id);
      this.dispatchEvent(new CustomEvent('nodes', { detail: [...this.nodes] }));
      return;
    }
    if (message.type === 'SIGNAL') {
      if (!this.authenticated) throw new TypeError('Received signaling before authentication.');
      exactKeys(message.payload, ['from_node_id', 'kind', 'data'], 'SIGNAL payload');
      if (!nodeIdPattern.test(message.payload.from_node_id) || message.payload.from_node_id === this.identity.nodeId) {
        throw new TypeError('Signaling sender is invalid.');
      }
      validateSignalingPayload(signalingEnvelope('SIGNAL', {
        target_node_id: this.identity.nodeId,
        kind: message.payload.kind,
        data: message.payload.data,
      }), true);
      this.dispatchEvent(new CustomEvent('signal', { detail: message.payload }));
      return;
    }
    if (message.type === 'SIGNAL_UNAVAILABLE') {
      if (!this.authenticated) throw new TypeError('Received signaling status before authentication.');
      exactKeys(message.payload, ['target_node_id'], 'SIGNAL_UNAVAILABLE payload');
      if (!nodeIdPattern.test(message.payload.target_node_id)) throw new TypeError('Unavailable node ID is invalid.');
      this.dispatchEvent(new CustomEvent('unavailable', { detail: message.payload.target_node_id }));
      return;
    }
    if (message.type === 'PONG') {
      if (!this.authenticated) throw new TypeError('Received PONG before authentication.');
      exactKeys(message.payload, [], 'PONG payload');
      return;
    }
    throw new TypeError(`Unexpected signaling message: ${message.type}`);
  }
}
