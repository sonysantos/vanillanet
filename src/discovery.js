import { deriveNodeId, signEnvelope, verifyEnvelope } from './identity.js';

export const SERVER_ANNOUNCEMENT_TYPE = 'bootstrap_announce';
export const SERVER_ANNOUNCEMENT_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const MAX_SERVER_ANNOUNCEMENT_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_SERVER_ENDPOINTS = 8;
// Limit for storing and relaying an announcement between nodes.
export const MAX_SERVER_ANNOUNCEMENT_BYTES = 4 * 1024;
export const MAX_KNOWN_SERVERS = 32;
// Announcements of a known server spread again only when renewed by at least
// this much, so a server cannot flood the network by reissuing them.
export const MIN_ANNOUNCEMENT_RENEWAL_MS = 60 * 60 * 1000;
export const SERVER_CAPABILITIES = Object.freeze(['signaling']);

const SERVER_ID = /^sha256:[0-9a-f]{64}$/u;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const PAYLOAD_KEYS = ['capabilities', 'endpoints', 'expires_at', 'issued_at', 'public_key', 'server_id', 'signaling_version'];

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

// Whether an endpoint points at this machine or a private network. Such an
// endpoint received from another node could aim this browser at local services.
export function isLocalEndpoint(value) {
  const host = new URL(value).hostname;
  return /^(localhost|.*\.localhost|.*\.local)\.?$/u.test(host) ||
    /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\./u.test(host) ||
    /^\[(::|f[c-f])/u.test(host);
}

export function isRelayableAnnouncement(envelope) {
  return Boolean(envelope) && new TextEncoder().encode(JSON.stringify(envelope)).length <= MAX_SERVER_ANNOUNCEMENT_BYTES;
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

// Frees one place in a full list by dropping the least useful discovered
// server. Servers chosen by the owner are never dropped.
export function makeServerRoom(servers) {
  if (servers.length < MAX_KNOWN_SERVERS) return servers;
  const discovered = servers.filter(({ source }) => source === 'discovered');
  if (discovered.length === 0) return servers;
  const worst = discovered.reduce((left, right) => (right.failures > left.failures ? right : left));
  return servers.filter((server) => server !== worst);
}

// Merges an already verified announcement received from a node. Returns the
// same array when the announcement adds nothing.
export function mergeDiscoveredServer(servers, envelope, { allowLocal = false, ignoredServerIds = [] } = {}) {
  const { server_id: serverId, endpoints } = envelope.payload;
  if (!isRelayableAnnouncement(envelope)) return servers;
  const known = servers.find((server) => server.serverId === serverId);
  if (known && !isNewerAnnouncement(envelope, known.announcement)) return servers;
  const url = endpoints.find((endpoint) => allowLocal || !isLocalEndpoint(endpoint));
  if (known) {
    const moved = known.source === 'discovered' && url && !servers.some((server) => server.url === url);
    return servers.map((server) => (server === known
      ? { ...server, url: moved ? url : server.url, announcement: envelope } : server));
  }
  if (!url || ignoredServerIds.includes(serverId) || servers.some((server) => server.url === url)) return servers;
  let room = servers;
  if (servers.length >= MAX_KNOWN_SERVERS) {
    // Only a server that already proved unreachable makes way for a new one;
    // otherwise invented announcements could push out every known server.
    const unreachable = servers.find(({ source, failures }) => source === 'discovered' && failures >= 5);
    if (!unreachable) return servers;
    room = servers.filter((server) => server !== unreachable);
  }
  return [...room, { url, serverId, source: 'discovered', lastConnectedAt: null, failures: 0, announcement: envelope }];
}

function canonicalTimestamp(value, label) {
  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    throw new TypeError(`${label} must be a UTC RFC 3339 timestamp.`);
  }
  return time;
}

export async function createServerAnnouncement(identity, {
  endpoints,
  signalingVersion,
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
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: SERVER_ANNOUNCEMENT_TYPE,
    payload: {
      server_id: identity.nodeId,
      public_key: identity.publicKey,
      endpoints: normalized,
      signaling_version: signalingVersion,
      capabilities: [...SERVER_CAPABILITIES],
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
  const issuedAt = canonicalTimestamp(payload.issued_at, 'issued_at');
  const expiresAt = canonicalTimestamp(payload.expires_at, 'expires_at');
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_SERVER_ANNOUNCEMENT_LIFETIME_MS) {
    throw new RangeError('Server announcement lifetime is invalid.');
  }
  if (issuedAt > now + MAX_CLOCK_SKEW_MS) throw new RangeError('Server announcement was issued in the future.');
  if (expiresAt <= now) throw new RangeError('Server announcement has expired.');
  if (!(await verifyEnvelope(payload.public_key, envelope))) {
    throw new TypeError('Server announcement signature is invalid.');
  }
  return structuredClone(payload);
}
