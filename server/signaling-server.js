import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import sodium from 'libsodium-wrappers-sumo';
import { WebSocketServer, WebSocket } from 'ws';

import {
  SERVER_ANNOUNCEMENT_LIFETIME_MS,
  SERVER_CAPABILITIES,
  STUN_CAPABILITY,
  createServerAnnouncement,
  isRelayableAnnouncement,
  normalizeSignalingEndpoint,
  normalizeSiteUrl,
  verifyNodeAnnouncement,
} from '../src/discovery.js';
import {
  createIdentity,
  decodeBase64Url,
  deriveNodeId,
  encodeBase64Url,
  signEnvelope,
  verifyEnvelope,
} from '../src/identity.js';
import {
  MAX_SIGNALING_MESSAGE_BYTES,
  MAX_SOCKET_BUFFERED_BYTES,
  SIGNALING_VERSION,
  parseSignalingMessage,
  signalingEnvelope,
  validateSignalingPayload,
} from '../src/signaling-protocol.js';
import { selectCandidates } from './candidates.js';
import { FEDERATION_PATH, createFederation } from './federation.js';
import { NOT_ACCEPTED_CLOSE_CODE } from './denied-nodes.js';
import { createSiteFiles } from './site-files.js';
import { OPERATOR_PATH } from './operator.js';
import { ANNOUNCEMENT_PATH, SITES_PATH, SiteCheckError } from './site-registry.js';

// Every server publishes its current signed announcement here, so anyone can
// check which key controls the address it is served from.
export { ANNOUNCEMENT_PATH, OPERATOR_PATH, SITES_PATH };
const MAX_REGISTRATION_BODY_BYTES = 4 * 1024;
const CANDIDATES_INTERVAL_MS = 10_000;
const MAX_TRACKED_REGISTRATION_IPS = 10_000;

export const SIGNALING_LIMITS = Object.freeze({
  challengeBytes: 32,
  challengeLifetimeMs: 60_000,
  authenticationTimeoutMs: 10_000,
  messageBytes: MAX_SIGNALING_MESSAGE_BYTES,
  sdpBytes: 48 * 1024,
  iceCandidateBytes: 4 * 1024,
  messagesPerSecond: 10,
  messageBurst: 20,
  unauthenticatedConnectionsPerIp: 5,
  inactivityTimeoutMs: 120_000,
  heartbeatIntervalMs: 30_000,
  maxAuthenticatedNodes: 512,
  maxBufferedBytes: MAX_SOCKET_BUFFERED_BYTES,
  siteRegistrationsPerHour: 5,
});

const NODE_ID_PATTERN = /^sha256:[0-9a-f]{64}$/u;
const LOOPBACK_LISTEN_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function loopbackEndpoint(host, port) {
  const urlHost = host === '::1' ? '[::1]' : host;
  return `ws://${urlHost}:${port}`;
}

function canonicalNodeId(publicKey) {
  const key = decodeBase64Url(publicKey, 32);
  const hash = createHash('sha256').update(key).digest('hex');
  return `sha256:${hash}`;
}

function exactKeys(value, expected, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  if (actual.length !== keys.length || actual.some((key, index) => key !== keys[index])) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

function takeRateToken(connection, now, limits) {
  const elapsedSeconds = Math.max(0, (now - connection.rateUpdatedAt) / 1000);
  connection.rateTokens = Math.min(
    limits.messageBurst,
    connection.rateTokens + elapsedSeconds * limits.messagesPerSecond,
  );
  connection.rateUpdatedAt = now;
  if (connection.rateTokens < 1) return false;
  connection.rateTokens -= 1;
  return true;
}

export async function createSignalingServer({
  host = process.env.VANILLA_SERVER_HOST ?? '127.0.0.1',
  port = Number(process.env.VANILLA_SERVER_PORT ?? 8787),
  identity = undefined,
  publicUrls = undefined,
  siteUrl = undefined,
  siteDirectory = undefined,
  siteRegistry = undefined,
  // Whether the site also answers STUN on its own host (server/stun.js); its
  // announcement then lists the STUN capability.
  stun = false,
  // Who runs the site, from readOperatorSettings (server/operator.js), for
  // the privacy notice of the app it serves; null when not given.
  operator = null,
  // Nodes this site refuses (server/denied-nodes.js), or null: they cannot
  // authenticate, and the site neither suggests them as candidates nor
  // passes signals to or from them.
  deniedNodes = null,
  // Options of the links to other sites (server/federation.js). A site with
  // a registry federates unless this is null.
  federationOptions = {},
  trustProxyHeader = process.env.VANILLA_TRUST_PROXY === 'true',
  now = Date.now,
  getClientIp = (request) => {
    if (trustProxyHeader) {
      const forwarded = request.headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && !forwarded.includes(',') && isIP(forwarded.trim())) return forwarded.trim();
    }
    return request.socket.remoteAddress ?? 'unknown';
  },
  limits: limitOverrides = {},
} = {}) {
  if (siteUrl !== undefined) {
    siteUrl = normalizeSiteUrl(siteUrl);
    // A site's signaling service listens at the site address itself.
    publicUrls ??= [siteUrl.replace(/^http/u, 'ws')];
  }
  if (publicUrls !== undefined) {
    if (!Array.isArray(publicUrls) || publicUrls.length === 0) throw new TypeError('Public URLs must be a non-empty array.');
    publicUrls = publicUrls.map(normalizeSignalingEndpoint);
  } else if (!LOOPBACK_LISTEN_HOSTS.has(host)) {
    throw new TypeError('Set the site URL or the public wss:// URLs of a server that listens on a non-loopback address.');
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new RangeError('Port is invalid.');
  if (!limitOverrides || typeof limitOverrides !== 'object' || Array.isArray(limitOverrides)) {
    throw new TypeError('Signaling limits must be an object.');
  }
  for (const [name, value] of Object.entries(limitOverrides)) {
    if (!Object.hasOwn(SIGNALING_LIMITS, name)) throw new TypeError(`Unknown signaling limit: ${name}`);
    if (name === 'challengeBytes') throw new TypeError('The 32-byte challenge nonce size is fixed by the authentication protocol.');
    if (!Number.isFinite(value) || value <= 0 || value > SIGNALING_LIMITS[name]) {
      throw new RangeError(`${name} must be positive and no greater than its hard safety ceiling.`);
    }
    if (!['messagesPerSecond'].includes(name) && !Number.isSafeInteger(value)) {
      throw new TypeError(`${name} must be a safe integer.`);
    }
  }
  const limits = { ...SIGNALING_LIMITS, ...limitOverrides };
  if (limits.heartbeatIntervalMs >= limits.inactivityTimeoutMs) {
    throw new RangeError('Heartbeat interval must be shorter than the inactivity timeout.');
  }
  await sodium.ready;
  const serverIdentity = identity ?? await createIdentity();
  if (await deriveNodeId(serverIdentity.publicKey) !== serverIdentity.nodeId) {
    throw new TypeError('Server identity is invalid.');
  }
  // The server ID is derived from the server's Ed25519 public key, in the
  // same format as a node ID, and proven to clients on every connection.
  const serverId = serverIdentity.nodeId;
  let endpoints = publicUrls;
  let announcement = null;

  function currentAnnouncement() {
    const time = now();
    if (!announcement || announcement.refreshAt <= time) {
      const promise = createServerAnnouncement(serverIdentity, {
        endpoints,
        signalingVersion: SIGNALING_VERSION,
        siteUrl: siteUrl ?? null,
        capabilities: stun && siteUrl ? [...SERVER_CAPABILITIES, STUN_CAPABILITY] : SERVER_CAPABILITIES,
        now: time,
      });
      announcement = { promise, refreshAt: time + SERVER_ANNOUNCEMENT_LIFETIME_MS / 2 };
    }
    return announcement.promise;
  }

  const siteFile = siteDirectory === undefined ? null : createSiteFiles(siteDirectory);
  const isDenied = (nodeId) => deniedNodes?.isDenied(nodeId) === true;
  const federation = siteUrl && siteRegistry && federationOptions !== null
    ? createFederation({
      identity: serverIdentity,
      registry: siteRegistry,
      announcement: currentAnnouncement,
      localAnnouncements: () => [...authenticatedByNodeId.values()].map(({ announcement: own }) => own).filter(Boolean),
      // A signal forwarded from another site, for a node on this site.
      deliver: ({ fromNodeId, targetNodeId, kind, data }) => {
        if (isDenied(fromNodeId)) return false;
        const target = authenticatedByNodeId.get(targetNodeId);
        return target?.readyState === WebSocket.OPEN &&
          send(target, signalingEnvelope('SIGNAL', { from_node_id: fromNodeId, kind, data }));
      },
      // Another site could not deliver a signal from a node on this site.
      unavailable: ({ originNodeId, targetNodeId }) => {
        const origin = authenticatedByNodeId.get(originNodeId);
        if (origin) send(origin, signalingEnvelope('SIGNAL_UNAVAILABLE', { target_node_id: targetNodeId }));
      },
      ...federationOptions,
    })
    : null;

  // Registrations per client IP, as a token bucket refilled over an hour.
  const registrationBuckets = new Map();
  function takeRegistrationToken(ip) {
    const time = now();
    const capacity = limits.siteRegistrationsPerHour;
    const bucket = registrationBuckets.get(ip) ?? { tokens: capacity, updatedAt: time };
    bucket.tokens = Math.min(capacity, bucket.tokens + ((time - bucket.updatedAt) / 3_600_000) * capacity);
    bucket.updatedAt = time;
    registrationBuckets.delete(ip);
    if (registrationBuckets.size >= MAX_TRACKED_REGISTRATION_IPS) {
      registrationBuckets.delete(registrationBuckets.keys().next().value);
    }
    registrationBuckets.set(ip, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  function readBody(request) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      const onData = (chunk) => {
        size += chunk.length;
        if (size > MAX_REGISTRATION_BODY_BYTES) {
          // The rest is discarded, and the connection closes after the reply.
          request.off('data', onData);
          request.resume();
          reject(new RangeError('Request is too large.'));
        } else {
          chunks.push(chunk);
        }
      };
      request.on('data', onData);
      request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      request.on('error', reject);
    });
  }

  async function registerSite(request, reply) {
    const json = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };
    const fail = (status, error) => reply(status, json, JSON.stringify({ error }));
    // Requiring JSON makes browsers on other origins ask first, and this
    // server does not answer that question, so other pages cannot submit.
    if (!/^application\/json(;|$)/u.test(request.headers['content-type'] ?? '')) {
      return fail(415, 'Send the site address as JSON.');
    }
    let body;
    try {
      body = JSON.parse(await readBody(request));
    } catch (error) {
      if (error instanceof RangeError) return reply(413, { ...json, connection: 'close' }, JSON.stringify({ error: 'The request is too large.' }));
      return fail(400, 'Send the site address as JSON.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join() !== 'url' || typeof body.url !== 'string') {
      return fail(400, 'Send only the site address, as {"url": "https://…"}.');
    }
    if (!takeRegistrationToken(getClientIp(request))) {
      return fail(429, 'Too many registrations from this address. Try again later.');
    }
    try {
      const site = await siteRegistry.register(body.url);
      return reply(site.added ? 201 : 200, json, JSON.stringify(site));
    } catch (error) {
      if (error instanceof SiteCheckError) return fail(422, error.message);
      throw error;
    }
  }

  async function respond(request, response) {
    const headers = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    const reply = (status, extraHeaders = {}, body = '') => {
      response.writeHead(status, { ...headers, ...extraHeaders });
      response.end(request.method === 'HEAD' ? undefined : body);
    };
    const { pathname } = new URL(request.url, 'http://localhost');
    if (pathname === SITES_PATH && request.method === 'POST' && siteRegistry) {
      return registerSite(request, reply);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return reply(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' }, 'Method not allowed');
    }
    if (pathname === SITES_PATH && siteRegistry) {
      // This site first, then a sample of the sites it approved.
      const own = siteUrl ? [await currentAnnouncement()] : [];
      return reply(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
        'access-control-allow-origin': '*',
      }, JSON.stringify({ sites: [...own, ...siteRegistry.sample()] }));
    }
    if (pathname === ANNOUNCEMENT_PATH) {
      return reply(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
        // Other sites and browsers may read the announcement to verify it.
        'access-control-allow-origin': '*',
      }, JSON.stringify(await currentAnnouncement()));
    }
    if (pathname === OPERATOR_PATH && siteFile) {
      return reply(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-cache',
      }, JSON.stringify({ operator }));
    }
    const file = siteFile ? await siteFile(pathname) : { status: 404 };
    if (file.status !== 200) {
      return reply(file.status, { 'content-type': 'text/plain; charset=utf-8' }, siteFile ? 'Not found' : 'Vanilla signaling service');
    }
    return reply(200, file.headers, file.body);
  }

  const httpServer = createServer((request, response) => {
    respond(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Internal error');
    });
  });
  const webSocketServer = new WebSocketServer({
    server: httpServer,
    maxPayload: limits.messageBytes,
    perMessageDeflate: false,
  });
  const unauthenticatedByIp = new Map();
  const authenticatedByNodeId = new Map();
  const clientsByIp = new WeakMap();

  function send(socket, message) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const serialized = JSON.stringify(message);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > limits.messageBytes || socket.bufferedAmount + byteLength > limits.maxBufferedBytes) {
      socket.close(1013, 'Backpressure limit exceeded');
      return false;
    }
    socket.send(serialized, (error) => {
      if (error) socket.terminate();
    });
    return true;
  }

  function broadcast(type, payload, except = null) {
    const message = signalingEnvelope(type, payload);
    for (const socket of authenticatedByNodeId.values()) {
      if (socket !== except) send(socket, message);
    }
  }

  function releaseUnauthenticatedSlot(socket) {
    if (socket.slotReleased) return;
    socket.slotReleased = true;
    const ip = clientsByIp.get(socket) ?? 'unknown';
    const remaining = (unauthenticatedByIp.get(ip) ?? 1) - 1;
    if (remaining <= 0) unauthenticatedByIp.delete(ip);
    else unauthenticatedByIp.set(ip, remaining);
  }

  function fail(socket, code = 1008, reason = 'Invalid signaling message') {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.close(code, reason.slice(0, 120));
    }
  }

  async function authenticate(socket, payload) {
    if (!socket.pendingChallenge || socket.authenticated || socket.authenticating) throw new TypeError('No pending authentication challenge.');
    socket.authenticating = true;
    exactKeys(payload, ['envelope'], 'AUTH_RESPONSE payload');
    const envelope = payload.envelope;
    exactKeys(envelope, ['protocol', 'version', 'type', 'payload', 'signature'], 'Authentication envelope');
    const authPayload = envelope.payload;
    exactKeys(authPayload, ['server_id', 'node_id', 'nonce'], 'Authentication challenge payload');
    const challenge = socket.pendingChallenge;
    if (now() - challenge.issuedAt >= limits.challengeLifetimeMs) throw new TypeError('Authentication challenge expired.');
    if (authPayload.server_id !== serverId || authPayload.node_id !== socket.claimedNodeId ||
      authPayload.nonce !== challenge.nonce || challenge.used || envelope.type !== 'SIGNAL_AUTH' ||
      envelope.protocol !== 'vanilla' || envelope.version !== 1) {
      throw new TypeError('Authentication challenge does not match this connection.');
    }
    challenge.used = true;
    if (!(await verifyEnvelope(socket.publicKey, envelope))) throw new TypeError('Authentication signature is invalid.');
    if (isDenied(socket.claimedNodeId)) {
      fail(socket, NOT_ACCEPTED_CLOSE_CODE, 'This node is not accepted by this site');
      return;
    }
    // Resolve before registering the socket so that no presence broadcast can
    // reach this client ahead of its AUTHENTICATED message.
    const serverAnnouncement = await currentAnnouncement();
    if (socket.readyState !== WebSocket.OPEN) return;
    if (authenticatedByNodeId.size >= limits.maxAuthenticatedNodes && !authenticatedByNodeId.has(socket.claimedNodeId)) {
      throw new RangeError('Signaling server is full.');
    }

    const duplicateConnection = authenticatedByNodeId.get(socket.claimedNodeId);
    if (duplicateConnection && duplicateConnection !== socket) {
      duplicateConnection.close(4002, 'Node connected from another session');
    }
    releaseUnauthenticatedSlot(socket);
    socket.authenticated = true;
    socket.nodeId = socket.claimedNodeId;
    socket.pendingChallenge = null;
    clearTimeout(socket.authenticationTimer);
    const peers = [...authenticatedByNodeId.keys()].filter((nodeId) => nodeId !== socket.nodeId);
    authenticatedByNodeId.set(socket.nodeId, socket);
    send(socket, signalingEnvelope('AUTHENTICATED', {
      server_id: serverId,
      node_id: socket.nodeId,
      announcement: serverAnnouncement,
    }));
    send(socket, signalingEnvelope('NODE_LIST', { nodes: peers }));
    broadcast('NODE_AVAILABLE', { node_id: socket.nodeId }, socket);
  }

  async function handleMessage(socket, data, isBinary) {
    const time = now();
    if (!takeRateToken(socket, time, limits)) throw new Error('Message rate limit exceeded.');
    const message = parseSignalingMessage(data, isBinary, limits.messageBytes);
    validateSignalingPayload(message, socket.authenticated, limits);
    socket.lastActivityAt = time;

    if (!socket.authenticated) {
      if (message.type === 'AUTH_INIT') {
        if (socket.pendingChallenge || socket.claimedNodeId || socket.authStarting) throw new TypeError('Authentication has already started.');
        socket.authStarting = true;
        const { node_id: nodeId, public_key: publicKey, client_nonce: clientNonce } = message.payload;
        if (!NODE_ID_PATTERN.test(nodeId) || canonicalNodeId(publicKey) !== nodeId || await deriveNodeId(publicKey) !== nodeId) {
          throw new TypeError('Public key does not match node_id.');
        }
        decodeBase64Url(clientNonce, SIGNALING_LIMITS.challengeBytes);
        socket.claimedNodeId = nodeId;
        socket.publicKey = publicKey;
        const nonce = encodeBase64Url(sodium.randombytes_buf(SIGNALING_LIMITS.challengeBytes));
        socket.pendingChallenge = { nonce, issuedAt: now(), used: false };
        // Signing the client's fresh nonce proves possession of the server key.
        const envelope = await signEnvelope(serverIdentity, {
          protocol: 'vanilla',
          version: 1,
          type: 'SIGNAL_SERVER_AUTH',
          payload: {
            server_id: serverId,
            public_key: serverIdentity.publicKey,
            node_id: nodeId,
            client_nonce: clientNonce,
            nonce,
          },
        });
        send(socket, signalingEnvelope('CHALLENGE', { envelope }));
      } else if (message.type === 'AUTH_RESPONSE') {
        await authenticate(socket, message.payload);
      }
      return;
    }

    if (message.type === 'PING') {
      send(socket, signalingEnvelope('PONG', {}));
      return;
    }
    if (message.type === 'CANDIDATES_REQUEST') {
      // Requests closer than this are ignored, as the answer would barely change.
      const time = now();
      if (socket.candidatesAt && time - socket.candidatesAt < CANDIDATES_INTERVAL_MS) return;
      socket.candidatesAt = time;
      const local = [...authenticatedByNodeId.values()]
        .filter((other) => other !== socket && other.announcement && Date.parse(other.announcement.payload.expires_at) > time)
        .map((other) => other.announcement);
      const announcements = selectCandidates({
        announcements: [...local, ...(federation?.directory() ?? [])]
          .filter((other) => !isDenied(other.payload.node_id)),
        interests: socket.announcement?.payload.interests ?? [],
        excludeNodeIds: [socket.nodeId, ...message.payload.exclude_node_ids],
      });
      send(socket, signalingEnvelope('CANDIDATES', { announcements }));
      return;
    }
    if (message.type === 'ANNOUNCE') {
      // The node's own signed announcement, naming this server, is what lets
      // linked sites accept that the node is present here.
      const { announcement: nodeAnnouncement } = message.payload;
      if (!isRelayableAnnouncement(nodeAnnouncement)) throw new RangeError('Node announcement is too large.');
      const payload = await verifyNodeAnnouncement(nodeAnnouncement, { now: now() });
      if (payload.node_id !== socket.nodeId || !payload.server_ids.includes(serverId)) {
        throw new TypeError('Node announcement does not name this node and server.');
      }
      if (socket.announcement && Date.parse(socket.announcement.payload.issued_at) >= Date.parse(payload.issued_at)) return;
      socket.announcement = nodeAnnouncement;
      federation?.nodePresent(nodeAnnouncement);
      return;
    }
    if (message.type === 'GOODBYE') {
      socket.close(1000, 'Node disconnected');
      return;
    }
    if (message.type === 'SIGNAL') {
      const { target_node_id: targetNodeId, kind, data: signalData, target_server_ids: hints = [] } = message.payload;
      if (targetNodeId === socket.nodeId) throw new TypeError('A node cannot signal itself.');
      const target = authenticatedByNodeId.get(targetNodeId);
      // A node on another site is reached through federation.
      const delivered = !isDenied(targetNodeId) && (target
        ? target.readyState === WebSocket.OPEN &&
          send(target, signalingEnvelope('SIGNAL', { from_node_id: socket.nodeId, kind, data: signalData }))
        : Boolean(federation?.forward({ fromNodeId: socket.nodeId, targetNodeId, kind, data: signalData, hints })));
      if (!delivered) {
        send(socket, signalingEnvelope('SIGNAL_UNAVAILABLE', { target_node_id: targetNodeId }));
      }
    }
  }

  webSocketServer.on('connection', (socket, request) => {
    const ip = getClientIp(request);
    if (new URL(request.url, 'http://localhost').pathname === FEDERATION_PATH) {
      // Links to other sites have their own heartbeat (server/federation.js).
      socket.isFederationLink = true;
      if (federation) federation.accept(socket, ip);
      else socket.close(1008, 'This server does not federate');
      return;
    }
    const unauthenticatedCount = unauthenticatedByIp.get(ip) ?? 0;
    if (unauthenticatedCount >= limits.unauthenticatedConnectionsPerIp) {
      socket.close(1013, 'Unauthenticated connection limit exceeded');
      return;
    }
    unauthenticatedByIp.set(ip, unauthenticatedCount + 1);
    clientsByIp.set(socket, ip);
    socket.authenticated = false;
    socket.slotReleased = false;
    socket.rateTokens = limits.messageBurst;
    socket.rateUpdatedAt = now();
    socket.lastActivityAt = now();
    socket.isAlive = true;
    socket.authenticationTimer = setTimeout(() => fail(socket, 4001, 'Authentication timeout'), limits.authenticationTimeoutMs);
    socket.authenticationTimer.unref?.();
    socket.on('pong', () => {
      socket.isAlive = true;
      socket.lastActivityAt = now();
    });
    socket.on('message', (data, isBinary) => {
      handleMessage(socket, data, isBinary).catch((error) => {
        fail(socket, error instanceof RangeError ? 1009 : 1008, error.message);
      });
    });
    socket.on('error', () => {
      if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'WebSocket transport error');
    });
    socket.on('close', () => {
      clearTimeout(socket.authenticationTimer);
      releaseUnauthenticatedSlot(socket);
      if (socket.authenticated && authenticatedByNodeId.get(socket.nodeId) === socket) {
        authenticatedByNodeId.delete(socket.nodeId);
        broadcast('NODE_UNAVAILABLE', { node_id: socket.nodeId });
        if (socket.announcement) federation?.nodeAbsent(socket.nodeId);
      }
    });
    socket.on('ping', () => { socket.isAlive = true; });
  });

  const heartbeatTimer = setInterval(() => {
    const time = now();
    for (const socket of webSocketServer.clients) {
      if (socket.readyState !== WebSocket.OPEN || socket.isFederationLink) continue;
      if (time - socket.lastActivityAt >= limits.inactivityTimeoutMs) {
        socket.terminate();
      } else if (!socket.isAlive) {
        socket.terminate();
      } else {
        socket.isAlive = false;
        socket.ping();
      }
    }
  }, limits.heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, resolve);
  });
  endpoints ??= [loopbackEndpoint(host, httpServer.address().port)];
  try {
    // Fails now rather than on the first request if the site URL and the
    // endpoints do not match.
    await currentAnnouncement();
  } catch (error) {
    announcement = null;
    clearInterval(heartbeatTimer);
    await new Promise((resolve) => httpServer.close(() => resolve()));
    throw error;
  }

  return {
    serverId,
    publicKey: serverIdentity.publicKey,
    get endpoints() {
      return [...endpoints];
    },
    siteUrl: siteUrl ?? null,
    federation,
    host,
    port: httpServer.address().port,
    webSocketServer,
    async close() {
      federation?.stop();
      clearInterval(heartbeatTimer);
      for (const socket of webSocketServer.clients) socket.terminate();
      await new Promise((resolve) => webSocketServer.close(() => resolve()));
      await new Promise((resolve, reject) => httpServer.close((error) => error ? reject(error) : resolve()));
    },
    get connectedNodeIds() {
      return [...authenticatedByNodeId.keys()];
    },
    // Disconnects a node that this site has just started to refuse.
    refuse(nodeId) {
      authenticatedByNodeId.get(nodeId)?.close(NOT_ACCEPTED_CLOSE_CODE, 'This node is not accepted by this site');
    },
  };
}
