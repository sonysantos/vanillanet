import { SignalingClient } from './signaling-client.js';

export const CONNECT_TIMEOUT_MS = 15_000;
const MAX_RETRY_DELAY_MS = 30_000;

// The server closes an older connection of a node with this code.
const REPLACED_CLOSE_CODE = 4002;

function retryDelay(failures) {
  return Math.min(MAX_RETRY_DELAY_MS, 1_000 * (2 ** Math.min(Math.max(failures - 1, 0), 5)));
}

// Misses in a row before a server counts as down, so that a brief interruption
// does not reveal this node's address to reserve servers.
const DOWN_AFTER_MISSES = 2;

// Keeps up to `maxActive` signaling servers connected and presents them as one
// signaling channel. Servers are keyed by URL. The owner's servers come first,
// then Vanilla sites in an order drawn once per page, so that nodes of
// different sites meet on shared servers. Discovered signaling-only servers
// are a reserve, used only while every other server is down or this node is
// isolated from all others. Events:
// - 'nodes': union of the nodes present on connected servers
// - 'signal': a client signal plus `via`, the URL of the server that carried it
// - 'unavailable': node ID that a server could not reach
// - 'candidates': { announcements, via } suggested by a server
// - 'status': a server changed state
// - 'server-connected' { url, serverId, announcement } and 'server-failed' { url, error }
export class SignalingPool extends EventTarget {
  #entries = new Map();
  #running = false;
  #timer = null;
  #lastRoutes = new Map();
  #isolated = false;
  #preferredServerIds = new Set();
  #announcement = null;

  constructor({
    identity,
    servers = [],
    maxActive = 3,
    autoReconnect = true,
    createClient = (options) => new SignalingClient(options),
    // Servers named in a node's signed announcement, if this node knows it.
    serverHintsFor = () => [],
  }) {
    super();
    this.identity = identity;
    this.serverHintsFor = serverHintsFor;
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
    for (const [index, { url, serverId, source, failures = 0 }] of servers.entries()) {
      const entry = this.#entries.get(url);
      const reserve = source === 'discovered';
      const site = source === 'site';
      if (!entry) {
        this.#entries.set(url, {
          // Sites are tried in a random order; other servers in list order.
          url, serverId, failures, reserve, site, order: site ? Math.random() : index,
          misses: 0, retryAt: 0, status: 'idle', error: null, client: null, timeout: null,
        });
      } else {
        if (!site) entry.order = index;
        else if (!entry.site) entry.order = Math.random();
        entry.reserve = reserve;
        entry.site = site;
        if (entry.serverId !== serverId) {
          entry.serverId = serverId;
          entry.retryAt = 0;
        }
      }
    }
    if (nodesChanged) this.#emitNodes();
    this.#emit('status');
    this.#fill();
  }

  // `isolated` says that this node has no neighbors, so its own servers are not
  // enough. `preferredServerIds` are reserve servers to try first.
  setIsolation(isolated, preferredServerIds = new Set()) {
    this.#preferredServerIds = preferredServerIds;
    if (this.#isolated === isolated) return;
    this.#isolated = isolated;
    this.#fill();
  }

  // Gives this node's announcement to every connected server it lists, now
  // and whenever such a server connects later.
  announce(announcement) {
    this.#announcement = announcement;
    for (const entry of this.#connected()) this.#announceTo(entry);
  }

  // Asks every connected server for neighbor candidates.
  requestCandidates(excludeNodeIds = []) {
    for (const { client } of this.#connected()) client.requestCandidates?.(excludeNodeIds);
  }

  #announceTo(entry) {
    const serverIds = this.#announcement?.payload?.server_ids ?? [];
    if (entry.client?.serverId && serverIds.includes(entry.client.serverId)) entry.client.announce?.(this.#announcement);
  }

  get connectedServerIds() {
    return this.#connected().map(({ client }) => client.serverId);
  }

  // The verified announcements of the servers this node is connected to.
  get connectedAnnouncements() {
    return this.#connected().map(({ client }) => client.serverAnnouncement).filter(Boolean);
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
  // must then pass the returned URL to sendSignal(). A node on no connected
  // server is reached through federation, from a server its announcement
  // names if this node is connected to one, or else from any server.
  routeFor(nodeId) {
    const connected = this.#connected();
    let urls = connected.filter(({ client }) => client.nodes.has(nodeId)).map(({ url }) => url);
    if (urls.length === 0) {
      const hints = new Set(this.serverHintsFor(nodeId));
      const named = connected.filter(({ client }) => hints.has(client.serverId));
      urls = (named.length ? named : connected).map(({ url }) => url);
    }
    if (urls.length === 0) throw new Error('No signaling server is connected.');
    // Alternate between servers, so one that falsely lists a node cannot
    // capture every attempt to reach it.
    const url = urls[(urls.indexOf(this.#lastRoutes.get(nodeId)) + 1) % urls.length];
    if (this.#lastRoutes.size >= 4096) this.#lastRoutes.clear();
    this.#lastRoutes.set(nodeId, url);
    return url;
  }

  sendSignal(nodeId, kind, data, via) {
    const entry = this.#entries.get(via);
    if (entry?.status !== 'connected') throw new Error('The signaling server for this negotiation is not connected.');
    const hints = entry.client.nodes.has(nodeId) ? [] : this.serverHintsFor(nodeId).filter((id) => id !== entry.client.serverId);
    entry.client.sendSignal(nodeId, kind, data, hints);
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
    const reserveNeeded = this.#reserveNeeded();
    let dropped = false;
    if (!reserveNeeded) {
      for (const entry of this.#entries.values()) {
        if (!entry.reserve || !entry.client) continue;
        this.#drop(entry);
        dropped = true;
      }
    }
    const active = [...this.#entries.values()].filter(({ client }) => client);
    const now = Date.now();
    // A server keeps one connection per node, so a second URL for a server that
    // is already in use would only make the two connections evict each other.
    const inUse = new Set(active.map(({ serverId }) => serverId).filter(Boolean));
    const candidates = [...this.#entries.values()]
      .filter((entry) => !entry.client && (reserveNeeded || !entry.reserve))
      .sort((left, right) => this.#preference(right) - this.#preference(left) ||
        left.failures - right.failures || left.order - right.order);
    let nextRetry = Infinity;
    // The reserve has its own slots, so it never delays retrying a primary.
    const slots = new Map([false, true].map((reserve) => [
      reserve, this.maxActive - active.filter((entry) => entry.reserve === reserve).length,
    ]));
    for (const entry of candidates) {
      if (slots.get(entry.reserve) <= 0) continue;
      if (entry.serverId && inUse.has(entry.serverId)) continue;
      if (entry.retryAt > now) {
        nextRetry = Math.min(nextRetry, entry.retryAt);
        continue;
      }
      slots.set(entry.reserve, slots.get(entry.reserve) - 1);
      if (entry.serverId) inUse.add(entry.serverId);
      this.#connect(entry);
    }
    if (Number.isFinite(nextRetry)) {
      this.#timer = setTimeout(() => this.#fill(), Math.max(1, nextRetry - now));
      this.#timer.unref?.();
    }
    if (dropped) {
      this.#emitNodes();
      this.#emit('status');
    }
  }

  #preference({ reserve, site, serverId }) {
    if (reserve) return Number(this.#preferredServerIds.has(serverId));
    return site ? 2 : 3;
  }

  #reserveNeeded() {
    if (this.#isolated) return true;
    return [...this.#entries.values()].every(({ reserve, misses, retryAt }) =>
      reserve || misses >= DOWN_AFTER_MISSES || (misses > 0 && retryAt === Infinity));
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
    listen('candidates', (announcements) => this.#emit('candidates', { announcements, via: entry.url }));
    listen('disconnected', ({ code } = {}) => {
      if (entry.status !== 'connected') return;
      this.#retryLater(entry, code === REPLACED_CLOSE_CODE
        ? 'This node connected to the server from another tab or device.'
        : 'Disconnected.');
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
      entry.misses = 0;
      entry.serverId = client.serverId;
      this.#emit('status');
      this.#emit('server-connected', {
        url: entry.url, serverId: client.serverId, announcement: client.serverAnnouncement,
      });
      this.#announceTo(entry);
      this.#emitNodes();
      this.#fill();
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
    entry.misses += 1;
    entry.error = message;
    entry.retryAt = this.autoReconnect ? Date.now() + retryDelay(entry.failures) : Infinity;
    this.#drop(entry, 'waiting');
    this.#emit('status');
    this.#fill();
  }
}
