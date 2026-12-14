import { isServerId, verifyServerAnnouncement } from './discovery.js';
import { decodeBase64Url, deriveNodeId, encodeBase64Url, signEnvelope, verifyEnvelope } from './identity.js';
import {
  parseSignalingMessage,
  signalingEnvelope,
  validateSignalingPayload,
} from './signaling-protocol.js';

const nodeIdPattern = /^sha256:[0-9a-f]{64}$/u;

// A server closes a connection that sends faster than it allows (by default
// 10 messages per second, in bursts of 20; docs/PROTOCOL.md). Starting
// connections to several nodes at once produces more than that, so messages
// wait in a queue and leave below those limits.
export const OUTGOING_LIMITS = Object.freeze({ messagesPerSecond: 8, messageBurst: 16, maxQueued: 256 });

function exactKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${label} is invalid.`);
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

export class SignalingClient extends EventTarget {
  #queue = [];
  #tokens = 0;
  #tokensAt = 0;
  #drainTimer = null;

  constructor({ url, serverId, identity, WebSocketClass = globalThis.WebSocket, now = () => Date.now() }) {
    super();
    if (!WebSocketClass) throw new Error('WebSocket is unavailable in this browser.');
    const parsedUrl = new URL(url);
    if (!['ws:', 'wss:'].includes(parsedUrl.protocol)) throw new TypeError('Signaling URL must use ws:// or wss://.');
    if (parsedUrl.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsedUrl.hostname)) {
      throw new TypeError('Remote signaling servers must use wss://.');
    }
    // An empty server ID accepts any server that proves possession of its key
    // (trust on first use); a configured ID pins the expected server key.
    const expectedServerId = serverId ?? '';
    if (expectedServerId !== '' && !isServerId(expectedServerId)) {
      throw new TypeError('Server ID must be empty or a sha256: identifier.');
    }
    if (!identity || !nodeIdPattern.test(identity.nodeId)) throw new TypeError('A valid local node identity is required.');
    this.url = parsedUrl.href;
    this.expectedServerId = expectedServerId || null;
    this.serverId = this.expectedServerId;
    this.serverPublicKey = null;
    this.serverAnnouncement = null;
    this.clientNonce = null;
    this.identity = identity;
    this.WebSocketClass = WebSocketClass;
    this.nodes = new Set();
    this.authenticated = false;
    this.challengeReceived = false;
    this.authResponseSent = false;
    this.socket = null;
    this.now = now;
  }

  // Sends now when the rate allows it, otherwise later, always in order.
  #send(message) {
    if (this.#queue.length >= OUTGOING_LIMITS.maxQueued) throw new Error('Too many signaling messages are waiting to be sent.');
    this.#queue.push(JSON.stringify(message));
    this.#drain();
  }

  #drain() {
    clearTimeout(this.#drainTimer);
    this.#drainTimer = null;
    const socket = this.socket;
    if (!socket || socket.readyState !== this.WebSocketClass.OPEN) return;
    const time = this.now();
    const { messagesPerSecond, messageBurst } = OUTGOING_LIMITS;
    this.#tokens = Math.min(messageBurst, this.#tokens + Math.max(0, time - this.#tokensAt) / 1000 * messagesPerSecond);
    this.#tokensAt = time;
    while (this.#queue.length > 0 && this.#tokens >= 1) {
      socket.send(this.#queue.shift());
      this.#tokens -= 1;
    }
    if (this.#queue.length > 0) {
      this.#drainTimer = setTimeout(() => this.#drain(), Math.ceil((1 - this.#tokens) / messagesPerSecond * 1000));
    }
  }

  #resetQueue() {
    clearTimeout(this.#drainTimer);
    this.#drainTimer = null;
    this.#queue = [];
    this.#tokens = OUTGOING_LIMITS.messageBurst;
    this.#tokensAt = this.now();
  }

  connect() {
    if (this.socket) return Promise.reject(new Error('Signaling client is already connected.'));
    return new Promise((resolve, reject) => {
      const socket = new this.WebSocketClass(this.url);
      this.socket = socket;
      let settled = false;
      this.#resetQueue();
      socket.addEventListener('open', () => {
        this.clientNonce = encodeBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        this.#send(signalingEnvelope('AUTH_INIT', {
          node_id: this.identity.nodeId,
          public_key: this.identity.publicKey,
          client_nonce: this.clientNonce,
        }));
      }, { once: true });
      // Messages are handled in arrival order; authentication steps await
      // signature checks, and later messages depend on their outcome.
      let messageChain = Promise.resolve();
      socket.addEventListener('message', (event) => {
        messageChain = messageChain.then(async () => {
          if (this.socket !== socket) return;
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
      });
      socket.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          reject(new Error('Could not connect to the signaling server.'));
        }
      });
      socket.addEventListener('close', ({ code }) => {
        const wasAuthenticated = this.authenticated;
        this.authenticated = false;
        this.socket = null;
        this.#resetQueue();
        this.nodes.clear();
        this.dispatchEvent(new CustomEvent('disconnected', { detail: { wasAuthenticated, code } }));
        if (!settled) {
          settled = true;
          reject(new Error('Signaling connection closed before authentication completed.'));
        }
      });
    });
  }

  sendSignal(targetNodeId, kind, data, targetServerIds = []) {
    const payload = { target_node_id: targetNodeId, kind, data };
    if (targetServerIds.length) payload.target_server_ids = targetServerIds.slice(0, 8);
    const message = signalingEnvelope('SIGNAL', payload);
    validateSignalingPayload(message, true);
    if (!this.authenticated || this.socket?.readyState !== this.WebSocketClass.OPEN) {
      throw new Error('Signaling connection is not authenticated.');
    }
    this.#send(message);
  }

  // Gives the server this node's signed announcement, which the server shares
  // with linked sites as presence. The announcement must list this server.
  announce(announcement) {
    if (!this.authenticated || this.socket?.readyState !== this.WebSocketClass.OPEN) return false;
    return this.#trySend(signalingEnvelope('ANNOUNCE', { announcement }));
  }

  // Asks the server for neighbor candidates; they arrive as 'candidates'.
  requestCandidates(excludeNodeIds = []) {
    if (!this.authenticated || this.socket?.readyState !== this.WebSocketClass.OPEN) return false;
    return this.#trySend(signalingEnvelope('CANDIDATES_REQUEST', { exclude_node_ids: excludeNodeIds.slice(0, 64) }));
  }

  #trySend(message) {
    try {
      this.#send(message);
      return true;
    } catch {
      return false;
    }
  }

  disconnect() {
    if (!this.socket) return;
    if (this.authenticated && this.socket.readyState === this.WebSocketClass.OPEN) {
      // GOODBYE leaves after the messages still waiting; without room for it,
      // the connection simply closes.
      if (!this.#trySend(signalingEnvelope('GOODBYE', {}))) this.socket.close();
    } else {
      this.socket.close();
    }
  }

  async #handleMessage(message) {
    if (message.type === 'CHALLENGE') {
      if (this.challengeReceived || this.authenticated) throw new TypeError('Unexpected authentication challenge.');
      exactKeys(message.payload, ['envelope'], 'Challenge');
      const proof = message.payload.envelope;
      exactKeys(proof, ['protocol', 'version', 'type', 'payload', 'signature'], 'Server proof');
      exactKeys(proof.payload, ['server_id', 'public_key', 'node_id', 'client_nonce', 'nonce'], 'Server proof payload');
      const { server_id: serverId, public_key: serverPublicKey } = proof.payload;
      if (proof.protocol !== 'vanilla' || proof.version !== 1 || proof.type !== 'SIGNAL_SERVER_AUTH' ||
        proof.payload.node_id !== this.identity.nodeId || proof.payload.client_nonce !== this.clientNonce) {
        throw new TypeError('Challenge is not bound to this connection and node.');
      }
      if (!isServerId(serverId) || await deriveNodeId(serverPublicKey) !== serverId) {
        throw new TypeError('Server key does not match its server ID.');
      }
      if (this.expectedServerId && serverId !== this.expectedServerId) {
        throw new TypeError('Signaling server ID does not match the configured server ID.');
      }
      decodeBase64Url(proof.payload.nonce, 32);
      if (!(await verifyEnvelope(serverPublicKey, proof))) throw new TypeError('Signaling server proof is invalid.');
      this.serverId = serverId;
      this.serverPublicKey = serverPublicKey;
      this.challengeReceived = true;
      const envelope = await signEnvelope(this.identity, {
        protocol: 'vanilla',
        version: 1,
        type: 'SIGNAL_AUTH',
        payload: {
          server_id: serverId,
          node_id: this.identity.nodeId,
          nonce: proof.payload.nonce,
        },
      });
      this.#send(signalingEnvelope('AUTH_RESPONSE', { envelope }));
      this.authResponseSent = true;
      return;
    }
    if (message.type === 'AUTHENTICATED') {
      if (!this.authResponseSent || this.authenticated) throw new TypeError('Unexpected authentication confirmation.');
      exactKeys(message.payload, ['server_id', 'node_id', 'announcement'], 'AUTHENTICATED payload');
      if (message.payload.server_id !== this.serverId || message.payload.node_id !== this.identity.nodeId) {
        throw new TypeError('Signaling server authenticated a different identity.');
      }
      try {
        const announcement = await verifyServerAnnouncement(message.payload.announcement);
        if (announcement.server_id !== this.serverId) throw new TypeError('Server announcement belongs to another server.');
        this.serverAnnouncement = message.payload.announcement;
      } catch (error) {
        // A clock difference can make a valid announcement look expired or
        // future-dated; that must not block signaling with a proven server.
        if (!(error instanceof RangeError)) throw error;
        this.serverAnnouncement = null;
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
    if (message.type === 'CANDIDATES') {
      if (!this.authenticated) throw new TypeError('Received candidates before authentication.');
      exactKeys(message.payload, ['announcements'], 'CANDIDATES payload');
      const { announcements } = message.payload;
      if (!Array.isArray(announcements) || announcements.length > 32 ||
        announcements.some((item) => !item || typeof item !== 'object' || Array.isArray(item))) {
        throw new TypeError('Candidate list is invalid.');
      }
      // The announcements are signed by their nodes and verified by the app.
      this.dispatchEvent(new CustomEvent('candidates', { detail: announcements }));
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
