import { SignalingClient } from './signaling-client.js';

export const CONNECT_TIMEOUT_MS = 15_000;
const MAX_RETRY_DELAY_MS = 30_000;

function retryDelay(failures) {
  return Math.min(MAX_RETRY_DELAY_MS, 1_000 * (2 ** Math.min(Math.max(failures - 1, 0), 5)));
}

// Keeps up to `maxActive` signaling servers connected and presents them as one
// signaling channel. Servers are keyed by URL. Events:
// - 'nodes': union of the nodes present on connected servers
// - 'signal': a client signal plus `via`, the URL of the server that carried it
// - 'unavailable': node ID that a server could not reach
// - 'status': a server changed state
// - 'server-connected' { url, serverId } and 'server-failed' { url, error }
export class SignalingPool extends EventTarget {
  #entries = new Map();
  #running = false;
  #timer = null;

  constructor({
    identity,
    servers = [],
    maxActive = 3,
    autoReconnect = true,
    createClient = (options) => new SignalingClient(options),
  }) {
    super();
    this.identity = identity;
    this.maxActive = maxActive;
    this.autoReconnect = autoReconnect;
    this.createClient = createClient;
    this.setServers(servers);
  }

  start() {
    this.#running = true;
    this.#fill();
  }

  stop() {
    this.#running = false;
    clearTimeout(this.#timer);
    this.#timer = null;
    for (const entry of this.#entries.values()) this.#drop(entry);
  }

  // Applies a changed server list without disturbing servers that stay in it.
  setServers(servers) {
    const urls = new Set(servers.map(({ url }) => url));
    let nodesChanged = false;
    for (const [url, entry] of this.#entries) {
      if (urls.has(url)) continue;
      nodesChanged ||= entry.status === 'connected';
      this.#drop(entry);
      this.#entries.delete(url);
    }
    for (const { url, serverId, failures = 0 } of servers) {
      const entry = this.#entries.get(url);
      if (!entry) {
        this.#entries.set(url, {
          url, serverId, failures, retryAt: 0, status: 'idle', error: null, client: null, timeout: null,
        });
      } else if (entry.serverId !== serverId) {
        entry.serverId = serverId;
        entry.retryAt = 0;
      }
    }
    if (nodesChanged) this.#emitNodes();
    this.#emit('status');
    this.#fill();
  }

  get authenticated() {
    return this.#connected().length > 0;
  }

  get nodes() {
    return new Set(this.#connected().flatMap(({ client }) => [...client.nodes]));
  }

  get statuses() {
    return new Map([...this.#entries].map(([url, { status, error }]) => [url, { status, error }]));
  }

  // Selects the server for a new negotiation. Every signal of that negotiation
  // must then pass the returned URL to sendSignal().
  routeFor(nodeId) {
    const entry = this.#connected().find(({ client }) => client.nodes.has(nodeId));
    if (!entry) throw new Error('The node is not available on any connected signaling server.');
    return entry.url;
  }

  sendSignal(nodeId, kind, data, via) {
    const entry = this.#entries.get(via);
    if (entry?.status !== 'connected') throw new Error('The signaling server for this negotiation is not connected.');
    entry.client.sendSignal(nodeId, kind, data);
  }

  #connected() {
    return [...this.#entries.values()].filter(({ status }) => status === 'connected');
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  #emitNodes() {
    this.#emit('nodes', [...this.nodes]);
  }

  #drop(entry, status = 'idle') {
    const { client } = entry;
    clearTimeout(entry.timeout);
    entry.client = null;
    entry.status = status;
    client?.disconnect();
  }

  #fill() {
    clearTimeout(this.#timer);
    this.#timer = null;
    if (!this.#running) return;
    const active = [...this.#entries.values()].filter(({ client }) => client);
    const now = Date.now();
    // A server keeps one connection per node, so a second URL for a server that
    // is already in use would only make the two connections evict each other.
    const inUse = new Set(active.map(({ serverId }) => serverId).filter(Boolean));
    const candidates = [...this.#entries.values()]
      .filter((entry) => !entry.client)
      .sort((left, right) => left.failures - right.failures);
    let nextRetry = Infinity;
    let activeCount = active.length;
    for (const entry of candidates) {
      if (activeCount >= this.maxActive) return;
      if (entry.serverId && inUse.has(entry.serverId)) continue;
      if (entry.retryAt > now) {
        nextRetry = Math.min(nextRetry, entry.retryAt);
        continue;
      }
      activeCount += 1;
      if (entry.serverId) inUse.add(entry.serverId);
      this.#connect(entry);
    }
    if (Number.isFinite(nextRetry)) {
      this.#timer = setTimeout(() => this.#fill(), Math.max(1, nextRetry - now));
      this.#timer.unref?.();
    }
  }

  #connect(entry) {
    const client = this.createClient({ url: entry.url, serverId: entry.serverId, identity: this.identity });
    entry.client = client;
    entry.status = 'connecting';
    entry.error = null;
    // Events from a client that was dropped or replaced are ignored.
    const listen = (type, handler) => client.addEventListener(type, (event) => {
      if (entry.client === client) handler(event.detail);
    });
    listen('nodes', () => this.#emitNodes());
    listen('signal', (detail) => this.#emit('signal', { ...detail, via: entry.url }));
    listen('unavailable', (nodeId) => this.#emit('unavailable', nodeId));
    listen('disconnected', () => {
      if (entry.status !== 'connected') return;
      this.#retryLater(entry, 'Disconnected.');
      this.#emitNodes();
    });
    entry.timeout = setTimeout(() => {
      this.#failConnect(entry, client, new Error('Signaling server did not respond in time.'));
    }, CONNECT_TIMEOUT_MS);
    entry.timeout.unref?.();
    client.connect().then(() => {
      if (entry.client !== client) return;
      clearTimeout(entry.timeout);
      entry.status = 'connected';
      entry.failures = 0;
      entry.serverId = client.serverId;
      this.#emit('status');
      this.#emit('server-connected', { url: entry.url, serverId: client.serverId });
      this.#emitNodes();
    }, (error) => this.#failConnect(entry, client, error));
    this.#emit('status');
  }

  #failConnect(entry, client, error) {
    if (entry.client !== client) return;
    const message = error?.message || 'Could not connect to the signaling server.';
    this.#retryLater(entry, message);
    this.#emit('server-failed', { url: entry.url, error: message });
  }

  #retryLater(entry, message) {
    entry.failures += 1;
    entry.error = message;
    entry.retryAt = this.autoReconnect ? Date.now() + retryDelay(entry.failures) : Infinity;
    this.#drop(entry, 'waiting');
    this.#emit('status');
    this.#fill();
  }
}
