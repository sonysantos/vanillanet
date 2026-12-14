import { deriveNodeId, signEnvelope, verifyEnvelope } from './identity.js';

export const SERVER_ANNOUNCEMENT_TYPE = 'bootstrap_announce';
export const SERVER_ANNOUNCEMENT_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const MAX_SERVER_ANNOUNCEMENT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_SERVER_ENDPOINTS = 8;
// Limit for storing and relaying an announcement between nodes.
export const MAX_ANNOUNCEMENT_BYTES = 4 * 1024;
export const MAX_KNOWN_SERVERS = 32;
// Announcements of a known server spread again only when renewed by at least
// this much, so a server cannot flood the network by reissuing them.
export const MIN_ANNOUNCEMENT_RENEWAL_MS = 60 * 60 * 1000;

export const NODE_ANNOUNCEMENT_TYPE = 'node_announce';
export const NODE_ANNOUNCEMENT_LIFETIME_MS = 60 * 60 * 1000;
export const MAX_NODE_ANNOUNCEMENT_LIFETIME_MS = 2 * 60 * 60 * 1000;
export const MIN_NODE_ANNOUNCEMENT_INTERVAL_MS = 60 * 1000;
export const MAX_KNOWN_NODES = 256;
const MAX_NODE_SERVERS = 8;
const MAX_INTERESTS = 10;
const MAX_INTEREST_LENGTH = 64;
export const SERVER_CAPABILITIES = Object.freeze(['signaling']);
// A site that also answers STUN Binding requests on UDP STUN_PORT at its own
// host says so with this capability. Older nodes ignore it.
export const STUN_CAPABILITY = 'stun';
export const STUN_PORT = 3478;
const MAX_SITE_STUN_SERVERS = 2;

const SERVER_ID = /^sha256:[0-9a-f]{64}$/u;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const NODE_PAYLOAD_KEYS = ['expires_at', 'interests', 'issued_at', 'node_id', 'protocol_version', 'public_key', 'server_ids'];
const PAYLOAD_KEYS = ['capabilities', 'endpoints', 'expires_at', 'issued_at', 'public_key', 'server_id', 'signaling_version', 'site_url'];

// STUN servers for WebRTC from verified server announcements: the host of
// each site that announces the STUN capability, at most two. These sites
// already see the node's IP address through signaling.
export function siteStunServers(announcements) {
  const urls = [];
  for (const announcement of announcements) {
    const payload = announcement?.payload;
    if (!payload?.site_url || !payload.capabilities?.includes(STUN_CAPABILITY)) continue;
    const url = `stun:${new URL(payload.site_url).hostname}:${STUN_PORT}`;
    if (!urls.includes(url)) urls.push(url);
    if (urls.length === MAX_SITE_STUN_SERVERS) break;
  }
  return urls.map((url) => ({ urls: url }));
}

export function isServerId(value) {
  return typeof value === 'string' && SERVER_ID.test(value);
}

// Remote endpoints must use WSS; plain ws:// is accepted only for loopback
// development servers. Returns the normalized URL string.
export function normalizeSignalingEndpoint(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new TypeError('Signaling endpoint must be a URL of at most 2048 characters.');
  }
  const url = new URL(value);
  if (!['ws:', 'wss:'].includes(url.protocol)) throw new TypeError('Signaling endpoint must use ws:// or wss://.');
  if (url.protocol === 'ws:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new TypeError('Remote signaling endpoints must use wss://.');
  }
  if (url.username || url.password || url.hash) throw new TypeError('Signaling endpoint must not contain credentials or a fragment.');
  return url.href;
}

// A Vanilla site is the address people open in a browser: an HTTPS origin,
// or plain HTTP on loopback for development. Returns the normalized URL.
export function normalizeSiteUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new TypeError('Site URL must be a URL of at most 2048 characters.');
  }
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('Site URL must use https://.');
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) throw new TypeError('Remote site URLs must use https://.');
  if (url.username || url.password || url.hash || url.search || url.pathname !== '/') {
    throw new TypeError('Site URL must be the site address alone, without a path, query, or credentials.');
  }
  return url.href;
}

// A site runs its signaling service at its own address, so the proof that an
// operator controls the site also covers the endpoints it announces.
function checkSiteEndpoints(siteUrl, endpoints) {
  if (siteUrl === null) return;
  const { host } = new URL(siteUrl);
  if (endpoints.some((endpoint) => new URL(endpoint).host !== host)) {
    throw new TypeError('The signaling endpoints of a site must use the site address.');
  }
}

// Whether an endpoint points at this machine or a private network. Such an
// endpoint received from another node could aim this browser at local services.
export function isLocalEndpoint(value) {
  const host = new URL(value).hostname;
  return /^(localhost|.*\.localhost|.*\.local)\.?$/u.test(host) ||
    /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(host) ||
    /^\[(::|f[c-f])/u.test(host);
}

export function isRelayableAnnouncement(envelope) {
  return Boolean(envelope) && new TextEncoder().encode(JSON.stringify(envelope)).length <= MAX_ANNOUNCEMENT_BYTES;
}

export function isNewerAnnouncement(envelope, previous) {
  if (!previous) return true;
  return Date.parse(envelope.payload.issued_at) - Date.parse(previous.payload.issued_at) >= MIN_ANNOUNCEMENT_RENEWAL_MS;
}

// Announcements worth sending to another node: one per server, unexpired.
export function relayableAnnouncements(servers, now = Date.now()) {
  const byServer = new Map();
  for (const { announcement } of servers) {
    if (!announcement || Date.parse(announcement.payload.expires_at) <= now) continue;
    const previous = byServer.get(announcement.payload.server_id);
    if (!previous || isNewerAnnouncement(announcement, previous)) byServer.set(announcement.payload.server_id, announcement);
  }
  return [...byServer.values()];
}

// Servers learned from the network rather than chosen by the owner: Vanilla
// sites, and signaling-only servers kept as a reserve.
export function isLearnedSource(source) {
  return source === 'site' || source === 'discovered';
}

// Frees one place in a full list by dropping the least useful learned
// server. Servers chosen by the owner are never dropped.
export function makeServerRoom(servers) {
  if (servers.length < MAX_KNOWN_SERVERS) return servers;
  const discovered = servers.filter(({ source }) => isLearnedSource(source));
  if (discovered.length === 0) return servers;
  const worst = discovered.reduce((left, right) => (right.failures > left.failures ? right : left));
  return servers.filter((server) => server !== worst);
}

// Merges an already verified announcement received from a node or a site.
// A Vanilla site becomes a 'site' server, used like the owner's servers;
// a signaling-only server becomes a 'discovered' reserve. Returns the same
// array when the announcement adds nothing.
export function mergeDiscoveredServer(servers, envelope, { allowLocal = false, ignoredServerIds = [] } = {}) {
  const { server_id: serverId, endpoints, site_url: siteUrl } = envelope.payload;
  if (!isRelayableAnnouncement(envelope)) return servers;
  const source = siteUrl ? 'site' : 'discovered';
  const known = servers.find((server) => server.serverId === serverId);
  if (known && !isNewerAnnouncement(envelope, known.announcement)) return servers;
  const url = endpoints.find((endpoint) => allowLocal || !isLocalEndpoint(endpoint));
  if (known) {
    const learned = isLearnedSource(known.source);
    const moved = learned && url && !servers.some((server) => server.url === url);
    return servers.map((server) => (server === known ? {
      ...server, url: moved ? url : server.url, source: learned ? source : server.source, announcement: envelope,
    } : server));
  }
  if (!url || ignoredServerIds.includes(serverId) || servers.some((server) => server.url === url)) return servers;
  let room = servers;
  if (servers.length >= MAX_KNOWN_SERVERS) {
    // Only a server that already proved unreachable makes way for a new one;
    // otherwise invented announcements could push out every known server.
    const unreachable = servers.find(({ source: known, failures }) => isLearnedSource(known) && failures >= 5);
    if (!unreachable) return servers;
    room = servers.filter((server) => server !== unreachable);
  }
  return [...room, { url, serverId, source, lastConnectedAt: null, failures: 0, announcement: envelope }];
}

function canonicalTimestamp(value, label) {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    throw new TypeError(`${label} must be a UTC RFC 3339 timestamp.`);
  }
  return time;
}

function verifyLifetime({ issued_at: issued, expires_at: expires }, maximum, now, label) {
  const issuedAt = canonicalTimestamp(issued, 'issued_at');
  const expiresAt = canonicalTimestamp(expires, 'expires_at');
  if (expiresAt <= issuedAt || expiresAt - issuedAt > maximum) throw new RangeError(`${label} lifetime is invalid.`);
  if (issuedAt > now + MAX_CLOCK_SKEW_MS) throw new RangeError(`${label} was issued in the future.`);
  if (expiresAt <= now) throw new RangeError(`${label} has expired.`);
}

export async function createServerAnnouncement(identity, {
  endpoints,
  signalingVersion,
  siteUrl = null,
  capabilities = SERVER_CAPABILITIES,
  now = Date.now(),
  lifetimeMs = SERVER_ANNOUNCEMENT_LIFETIME_MS,
}) {
  if (!Array.isArray(endpoints) || endpoints.length === 0 || endpoints.length > MAX_SERVER_ENDPOINTS) {
    throw new RangeError(`A server announcement needs 1 to ${MAX_SERVER_ENDPOINTS} endpoints.`);
  }
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs <= 0 || lifetimeMs > MAX_SERVER_ANNOUNCEMENT_LIFETIME_MS) {
    throw new RangeError('Server announcement lifetime is out of range.');
  }
  const normalized = endpoints.map(normalizeSignalingEndpoint);
  if (new Set(normalized).size !== normalized.length) throw new TypeError('Server endpoints must be unique.');
  const site = siteUrl === null ? null : normalizeSiteUrl(siteUrl);
  checkSiteEndpoints(site, normalized);
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: SERVER_ANNOUNCEMENT_TYPE,
    payload: {
      server_id: identity.nodeId,
      public_key: identity.publicKey,
      endpoints: normalized,
      signaling_version: signalingVersion,
      capabilities: [...capabilities],
      site_url: site,
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + lifetimeMs).toISOString(),
    },
  });
}

// Verifies a signed server announcement and returns its payload. The
// announcement only proves who signed it; callers must still test the
// endpoints directly before trusting that the server is reachable.
export async function verifyServerAnnouncement(envelope, { now = Date.now() } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope) || envelope.type !== SERVER_ANNOUNCEMENT_TYPE) {
    throw new TypeError('Server announcement is invalid.');
  }
  const payload = envelope.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
    Object.keys(payload).sort().join(',') !== PAYLOAD_KEYS.join(',')) {
    throw new TypeError('Server announcement contains unsupported or missing fields.');
  }
  if (!isServerId(payload.server_id) || typeof payload.public_key !== 'string' ||
    await deriveNodeId(payload.public_key) !== payload.server_id) {
    throw new TypeError('Server announcement key does not match its server ID.');
  }
  if (!Number.isSafeInteger(payload.signaling_version) || payload.signaling_version < 1) {
    throw new TypeError('Server announcement signaling version is invalid.');
  }
  if (!Array.isArray(payload.capabilities) || payload.capabilities.length === 0 || payload.capabilities.length > 8 ||
    !payload.capabilities.every((value) => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/u.test(value)) ||
    new Set(payload.capabilities).size !== payload.capabilities.length) {
    throw new TypeError('Server announcement capabilities are invalid.');
  }
  if (!Array.isArray(payload.endpoints) || payload.endpoints.length === 0 || payload.endpoints.length > MAX_SERVER_ENDPOINTS ||
    payload.endpoints.some((endpoint) => normalizeSignalingEndpoint(endpoint) !== endpoint) ||
    new Set(payload.endpoints).size !== payload.endpoints.length) {
    throw new TypeError('Server announcement endpoints are invalid.');
  }
  if (payload.site_url !== null && (typeof payload.site_url !== 'string' || normalizeSiteUrl(payload.site_url) !== payload.site_url)) {
    throw new TypeError('Server announcement site URL is invalid.');
  }
  checkSiteEndpoints(payload.site_url, payload.endpoints);
  verifyLifetime(payload, MAX_SERVER_ANNOUNCEMENT_LIFETIME_MS, now, 'Server announcement');
  if (!(await verifyEnvelope(payload.public_key, envelope))) {
    throw new TypeError('Server announcement signature is invalid.');
  }
  return structuredClone(payload);
}

export function createNodeAnnouncement(identity, { serverIds, protocolVersion, interests = [], now = Date.now() }) {
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: NODE_ANNOUNCEMENT_TYPE,
    payload: {
      node_id: identity.nodeId,
      public_key: identity.publicKey,
      protocol_version: protocolVersion,
      interests,
      server_ids: serverIds.slice(0, MAX_NODE_SERVERS),
      issued_at: new Date(now).toISOString(),
      expires_at: new Date(now + NODE_ANNOUNCEMENT_LIFETIME_MS).toISOString(),
    },
  });
}

// Verifies a signed node announcement and returns its payload. It shows that
// the node was recently active, not that it can be reached now.
export async function verifyNodeAnnouncement(envelope, { now = Date.now() } = {}) {
  const payload = envelope?.payload;
  if (envelope?.type !== NODE_ANNOUNCEMENT_TYPE || !payload || typeof payload !== 'object' || Array.isArray(payload) ||
    Object.keys(payload).sort().join(',') !== NODE_PAYLOAD_KEYS.join(',')) {
    throw new TypeError('Node announcement is invalid.');
  }
  if (typeof payload.public_key !== 'string' || await deriveNodeId(payload.public_key) !== payload.node_id) {
    throw new TypeError('Node announcement key does not match its node ID.');
  }
  if (!Number.isSafeInteger(payload.protocol_version) || payload.protocol_version < 1) {
    throw new TypeError('Node announcement protocol version is invalid.');
  }
  if (!Array.isArray(payload.server_ids) || payload.server_ids.length === 0 || payload.server_ids.length > MAX_NODE_SERVERS ||
    !payload.server_ids.every(isServerId) || new Set(payload.server_ids).size !== payload.server_ids.length) {
    throw new TypeError('Node announcement servers are invalid.');
  }
  if (!Array.isArray(payload.interests) || payload.interests.length > MAX_INTERESTS ||
    !payload.interests.every((value) => typeof value === 'string' && value.length > 0 && value.length <= MAX_INTEREST_LENGTH)) {
    throw new TypeError('Node announcement interests are invalid.');
  }
  verifyLifetime(payload, MAX_NODE_ANNOUNCEMENT_LIFETIME_MS, now, 'Node announcement');
  if (!(await verifyEnvelope(payload.public_key, envelope))) {
    throw new TypeError('Node announcement signature is invalid.');
  }
  return payload;
}

// Recently announced nodes, held in memory only because announcements are
// short-lived and describe who is online.
export class NodeDirectory {
  #nodes = new Map();

  constructor(localNodeId) {
    this.localNodeId = localNodeId;
  }

  // Adds an already verified announcement. Returns whether it is news that
  // should spread further; a full directory ignores new nodes.
  add(envelope, now = Date.now()) {
    const { node_id: nodeId, issued_at: issuedAt } = envelope.payload;
    if (nodeId === this.localNodeId) return false;
    this.#expire(now);
    const known = this.#nodes.get(nodeId);
    if (known && Date.parse(issuedAt) - Date.parse(known.payload.issued_at) < MIN_NODE_ANNOUNCEMENT_INTERVAL_MS) return false;
    if (!known && this.#nodes.size >= MAX_KNOWN_NODES) return false;
    this.#nodes.set(nodeId, envelope);
    return true;
  }

  list(now = Date.now()) {
    this.#expire(now);
    return [...this.#nodes.values()];
  }

  get(nodeId, now = Date.now()) {
    this.#expire(now);
    return this.#nodes.get(nodeId) ?? null;
  }

  // Servers where known nodes can be found.
  serverIds(now = Date.now()) {
    return new Set(this.list(now).flatMap(({ payload }) => payload.server_ids));
  }

  #expire(now) {
    for (const [nodeId, { payload }] of this.#nodes) {
      if (Date.parse(payload.expires_at) <= now) this.#nodes.delete(nodeId);
    }
  }
}
