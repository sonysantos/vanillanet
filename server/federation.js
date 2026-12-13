// Links between Vanilla sites (PROJECT.md, Section 9.8). Each site keeps
// authenticated WebSocket links with up to MAX_LINKS sites of its registry,
// dialing random sites while it has room and accepting links from approved
// sites. Both ends prove their server keys. Linked sites tell each other
// which sites they are linked to, so that a site can reach any site within
// two hops, and which nodes are present on them: a node is accepted as
// present on a linked site only while its own signed announcement lists that
// site. Presence travels one hop and is never stored on disk.
import sodium from 'libsodium-wrappers-sumo';
import WebSocket from 'ws';

import { isRelayableAnnouncement, isServerId, verifyNodeAnnouncement, verifyServerAnnouncement } from '../src/discovery.js';
import { decodeBase64Url, encodeBase64Url, signEnvelope, verifyEnvelope } from '../src/identity.js';
import { parseJsonMessage, validateSignalingPayload } from '../src/signaling-protocol.js';
import { siteConnectionLookup } from './site-registry.js';

export const FEDERATION_PATH = '/federation';
export const FEDERATION_PROTOCOL = 'vanilla-federation';
export const FEDERATION_VERSION = 1;
export const MAX_LINKS = 256;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const NONCE_BYTES = 32;
const AUTH_TIMEOUT_MS = 10_000;
const FILL_INTERVAL_MS = 30_000;
const DIALS_AT_ONCE = 8;
const FIRST_RETRY_MS = 10 * 60 * 1000;
const MAX_RETRY_MS = 6 * 60 * 60 * 1000;
const HEARTBEAT_MS = 30_000;
const MESSAGES_PER_SECOND = 100;
const MESSAGE_BURST = 400;
const PENDING_PER_IP = 4;
const LINKS_UPDATE_DELAY_MS = 1_000;
export const MAX_PRESENT_PER_LINK = 512;
export const MAX_DIRECTORY_NODES = 20_000;
const MAX_PRESENCE_ITEMS = 8;
const MAX_ABSENCE_ITEMS = 64;
const NODE_ID = /^sha256:[0-9a-f]{64}$/u;
// Signals pass at most two links: to the target's site, or through one site
// linked to it.
export const MAX_FORWARD_HOPS = 2;
const MAX_ROUTE_SITES = 8;
// The site a remote node's negotiation came from, kept so that answers can
// return the same way; it lasts longer than a negotiation may.
const RETURN_ROUTE_MS = 2 * 60 * 1000;
const MAX_RETURN_ROUTES = 4096;

// Closing codes of a link.
export const LINK_CLOSE = Object.freeze({
  notApproved: 4003,
  duplicate: 4004,
  full: 4005,
  invalid: 1008,
});

export function federationUrl(siteUrl) {
  const url = new URL(FEDERATION_PATH, siteUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

function message(type, payload) {
  return { protocol: FEDERATION_PROTOCOL, version: FEDERATION_VERSION, type, payload };
}

function exactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

export function parseFederationMessage(data, isBinary) {
  if (isBinary) throw new TypeError('Binary federation messages are not supported.');
  const parsed = parseJsonMessage(data, MAX_MESSAGE_BYTES);
  exactKeys(parsed, ['protocol', 'version', 'type', 'payload'], 'Federation message');
  if (parsed.protocol !== FEDERATION_PROTOCOL || parsed.version !== FEDERATION_VERSION) {
    throw new TypeError('Federation protocol or version is not supported.');
  }
  if (typeof parsed.type !== 'string' || !parsed.payload || typeof parsed.payload !== 'object' || Array.isArray(parsed.payload)) {
    throw new TypeError('Federation message is invalid.');
  }
  return parsed;
}

// Verifies the announcement a site presents when linking: a valid, unexpired
// Vanilla site announcement. Returns its payload.
async function verifySiteAnnouncement(announcement, now) {
  const payload = await verifyServerAnnouncement(announcement, { now });
  if (payload.site_url === null) throw new TypeError('Only Vanilla sites can link.');
  return payload;
}

function verifyLinkList(serverIds) {
  if (!Array.isArray(serverIds) || serverIds.length > MAX_LINKS || !serverIds.every(isServerId) ||
    new Set(serverIds).size !== serverIds.length) {
    throw new TypeError('Link list is invalid.');
  }
  return new Set(serverIds);
}

export function createFederation({
  identity,
  registry,
  // Returns this site's current signed announcement.
  announcement,
  // Returns the signed announcements of the nodes present on this site.
  localAnnouncements = () => [],
  // Delivers a forwarded signal to a node on this site; returns whether it could.
  deliver = () => false,
  // Tells a node on this site that its signal could not be delivered.
  unavailable = () => {},
  maxPresentPerLink = MAX_PRESENT_PER_LINK,
  maxDirectoryNodes = MAX_DIRECTORY_NODES,
  maxLinks = MAX_LINKS,
  allowLoopback = false,
  now = Date.now,
  random = Math.random,
  connect = (url, options) => new WebSocket(url, options),
}) {
  const ownId = identity.nodeId;
  // Server ID -> { serverId, socket, dialerId, linkedIds, present, queue, tokens, updatedAt, isAlive }
  // `present` maps node IDs to the announcements of nodes present on that site.
  const links = new Map();
  let directorySize = 0;
  // Node ID -> { serverId, expiresAt }: the site a remote node signaled from.
  const returnRoutes = new Map();
  const dialing = new Set();
  const retries = new Map();
  const pendingByIp = new Map();
  const listeners = new Set();
  let timers = [];
  let linksUpdate = null;
  let running = false;

  function emit(event) {
    for (const listener of listeners) listener(event);
  }

  function send(socket, type, payload) {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const serialized = JSON.stringify(message(type, payload));
    if (Buffer.byteLength(serialized) > MAX_MESSAGE_BYTES || socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.close(1013, 'Backpressure limit exceeded');
      return false;
    }
    socket.send(serialized, (error) => { if (error) socket.terminate(); });
    return true;
  }

  function close(socket, code, reason) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason.slice(0, 120));
  }

  function linkList(exceptId) {
    return [...links.keys()].filter((serverId) => serverId !== exceptId);
  }

  // Link lists change in bursts when several links open or close, so the
  // update is sent once after a short delay.
  function scheduleLinksUpdate() {
    if (linksUpdate) return;
    linksUpdate = setTimeout(() => {
      linksUpdate = null;
      for (const link of links.values()) send(link.socket, 'LINKS', { server_ids: linkList(link.serverId) });
    }, LINKS_UPDATE_DELAY_MS);
    linksUpdate.unref?.();
  }

  function takeToken(link) {
    const time = now();
    link.tokens = Math.min(MESSAGE_BURST, link.tokens + ((time - link.updatedAt) / 1000) * MESSAGES_PER_SECOND);
    link.updatedAt = time;
    if (link.tokens < 1) return false;
    link.tokens -= 1;
    return true;
  }

  // Both ends of a pair may dial each other at the same time. Both keep the
  // link dialed by the lower server ID.
  function establish(socket, serverId, dialerId, peerAnnouncement) {
    const existing = links.get(serverId);
    if (existing) {
      if (existing.dialerId <= dialerId) {
        close(socket, LINK_CLOSE.duplicate, 'Already linked');
        return null;
      }
      links.delete(serverId);
      close(existing.socket, LINK_CLOSE.duplicate, 'Already linked');
    }
    const link = {
      serverId, socket, dialerId, linkedIds: new Set(), present: new Map(), queue: Promise.resolve(),
      tokens: MESSAGE_BURST, updatedAt: now(), isAlive: true,
    };
    links.set(serverId, link);
    retries.delete(serverId);
    void registry.markLinked(serverId, peerAnnouncement);
    const reject = (error) => {
      // A site that breaks the protocol waits before it is linked again.
      failed(serverId);
      close(socket, LINK_CLOSE.invalid, error.message || 'Invalid federation message');
    };
    socket.on('message', (data, isBinary) => {
      let received;
      try {
        if (!takeToken(link)) throw new RangeError('Message rate limit exceeded.');
        received = parseFederationMessage(data, isBinary);
      } catch (error) {
        reject(error);
        return;
      }
      // Messages of a link are handled in order, so that a node's absence
      // is never overtaken by its earlier presence.
      link.queue = link.queue.then(() => handle(link, received)).catch(reject);
    });
    socket.on('pong', () => { link.isAlive = true; });
    socket.on('close', () => {
      if (links.get(serverId) !== link) return;
      links.delete(serverId);
      directorySize -= link.present.size;
      // Another site takes the free place first.
      if (!retries.has(serverId)) retries.set(serverId, { failures: 0, retryAt: now() + FILL_INTERVAL_MS });
      scheduleLinksUpdate();
      emit({ type: 'unlinked', serverId });
      fill();
    });
    send(socket, 'LINKS', { server_ids: linkList(serverId) });
    if (existing) directorySize -= existing.present.size;
    sendPresence(link, localAnnouncements());
    scheduleLinksUpdate();
    // A link that replaces a duplicate leaves the site linked as before.
    if (!existing) emit({ type: 'linked', serverId });
    return link;
  }

  function sendPresence(link, announcements) {
    const time = now();
    const current = announcements.filter((item) => Date.parse(item.payload.expires_at) > time);
    for (let index = 0; index < current.length; index += MAX_PRESENCE_ITEMS) {
      send(link.socket, 'PRESENT', { announcements: current.slice(index, index + MAX_PRESENCE_ITEMS) });
    }
  }

  // Makes room in a full directory by forgetting a random node of a random
  // link; it may be learned again when it renews its announcement.
  function forgetRandomNode() {
    const holders = [...links.values()].filter(({ present }) => present.size > 0);
    if (holders.length === 0) return;
    const { present } = holders[Math.floor(random() * holders.length)];
    const nodeIds = [...present.keys()];
    present.delete(nodeIds[Math.floor(random() * nodeIds.length)]);
    directorySize -= 1;
  }

  async function receivePresence(link, announcements) {
    if (!Array.isArray(announcements) || announcements.length === 0 || announcements.length > MAX_PRESENCE_ITEMS) {
      throw new TypeError('PRESENT announcements are invalid.');
    }
    for (const nodeAnnouncement of announcements) {
      if (!isRelayableAnnouncement(nodeAnnouncement)) throw new RangeError('Node announcement is too large.');
      let payload;
      try {
        payload = await verifyNodeAnnouncement(nodeAnnouncement, { now: now() });
      } catch {
        // An expired announcement, or one in transit while it was renewed.
        continue;
      }
      // A site may only say that it hosts nodes that name it themselves.
      if (!payload.server_ids.includes(link.serverId)) continue;
      const previous = link.present.get(payload.node_id);
      if (previous && Date.parse(previous.payload.issued_at) >= Date.parse(payload.issued_at)) continue;
      if (!previous) {
        if (link.present.size >= maxPresentPerLink) throw new RangeError('The site announced too many nodes.');
        if (directorySize >= maxDirectoryNodes) forgetRandomNode();
        directorySize += 1;
      }
      link.present.set(payload.node_id, nodeAnnouncement);
    }
  }

  function receiveAbsence(link, nodeIds) {
    if (!Array.isArray(nodeIds) || nodeIds.length === 0 || nodeIds.length > MAX_ABSENCE_ITEMS ||
      !nodeIds.every((nodeId) => typeof nodeId === 'string' && NODE_ID.test(nodeId))) {
      throw new TypeError('ABSENT node IDs are invalid.');
    }
    for (const nodeId of nodeIds) {
      if (link.present.delete(nodeId)) directorySize -= 1;
    }
  }

  function purgeExpired() {
    const time = now();
    for (const link of links.values()) {
      for (const [nodeId, item] of link.present) {
        if (Date.parse(item.payload.expires_at) > time) continue;
        link.present.delete(nodeId);
        directorySize -= 1;
      }
    }
  }

  function rememberReturnRoute(nodeId, serverId) {
    returnRoutes.delete(nodeId);
    if (returnRoutes.size >= MAX_RETURN_ROUTES) returnRoutes.delete(returnRoutes.keys().next().value);
    returnRoutes.set(nodeId, { serverId, expiresAt: now() + RETURN_ROUTE_MS });
  }

  function returnRoute(nodeId) {
    const route = returnRoutes.get(nodeId);
    if (!route) return null;
    if (route.expiresAt > now()) return route.serverId;
    returnRoutes.delete(nodeId);
    return null;
  }

  // Sends a message toward a site, directly or through a neighbor.
  function sendToward(serverId, type, payload) {
    const hop = nextHop(serverId);
    if (!hop) return false;
    return send(links.get(hop).socket, type, { ...payload, hops: hop === serverId ? 0 : MAX_FORWARD_HOPS - 1 });
  }

  function nextHop(serverId) {
    if (links.has(serverId)) return serverId;
    const relays = [...links.values()].filter(({ linkedIds }) => linkedIds.has(serverId));
    if (relays.length === 0) return null;
    return relays[Math.floor(random() * relays.length)].serverId;
  }

  function presentOn(nodeId) {
    const time = now();
    return [...links.values()].filter(({ present }) => {
      const item = present.get(nodeId);
      return item && Date.parse(item.payload.expires_at) > time;
    }).map(({ serverId }) => serverId);
  }

  function verifySignal(payload) {
    validateSignalingPayload({
      type: 'SIGNAL', payload: { target_node_id: payload.target_node_id, kind: payload.kind, data: payload.data },
    }, true);
  }

  // `hops` counts the links a message may still pass after the current one:
  // 1 when it reached a relay, 0 when it reached its destination. A message
  // sent straight to its destination starts at 0.
  function receiveForward(link, payload) {
    exactKeys(payload, ['from_server_id', 'from_node_id', 'target_server_id', 'target_node_id', 'kind', 'data', 'hops'], 'FORWARD payload');
    const { from_server_id: fromServerId, from_node_id: fromNodeId, target_server_id: targetServerId, target_node_id: targetNodeId, hops } = payload;
    if (![fromServerId, targetServerId].every(isServerId) || ![fromNodeId, targetNodeId].every((id) => NODE_ID.test(id)) ||
      ![0, 1].includes(hops) || (fromServerId !== link.serverId && hops !== 0)) {
      throw new TypeError('FORWARD route is invalid.');
    }
    verifySignal(payload);
    const fail = () => sendToward(fromServerId, 'UNDELIVERABLE', {
      origin_server_id: fromServerId, origin_node_id: fromNodeId, target_node_id: targetNodeId,
    });
    if (targetServerId === ownId) {
      rememberReturnRoute(fromNodeId, fromServerId);
      if (!deliver({ fromNodeId, targetNodeId, kind: payload.kind, data: payload.data })) fail();
      return;
    }
    // A relay passes it on only to a site it is linked to.
    if (hops === 1 && links.has(targetServerId)) {
      send(links.get(targetServerId).socket, 'FORWARD', { ...payload, hops: 0 });
      return;
    }
    fail();
  }

  function receiveUndeliverable(link, payload) {
    exactKeys(payload, ['origin_server_id', 'origin_node_id', 'target_node_id', 'hops'], 'UNDELIVERABLE payload');
    const { origin_server_id: originServerId, origin_node_id: originNodeId, target_node_id: targetNodeId, hops } = payload;
    if (!isServerId(originServerId) || ![originNodeId, targetNodeId].every((id) => NODE_ID.test(id)) || ![0, 1].includes(hops)) {
      throw new TypeError('UNDELIVERABLE route is invalid.');
    }
    if (originServerId === ownId) {
      unavailable({ originNodeId, targetNodeId });
    } else if (hops === 1 && links.has(originServerId)) {
      send(links.get(originServerId).socket, 'UNDELIVERABLE', { ...payload, hops: 0 });
    }
  }

  async function handle(link, received) {
    if (links.get(link.serverId) !== link) return;
    if (received.type === 'FORWARD') {
      receiveForward(link, received.payload);
      return;
    }
    if (received.type === 'UNDELIVERABLE') {
      receiveUndeliverable(link, received.payload);
      return;
    }
    if (received.type === 'LINKS') {
      exactKeys(received.payload, ['server_ids'], 'LINKS payload');
      link.linkedIds = verifyLinkList(received.payload.server_ids);
      link.linkedIds.delete(ownId);
      return;
    }
    if (received.type === 'PRESENT') {
      exactKeys(received.payload, ['announcements'], 'PRESENT payload');
      await receivePresence(link, received.payload.announcements);
      return;
    }
    if (received.type === 'ABSENT') {
      exactKeys(received.payload, ['node_ids'], 'ABSENT payload');
      receiveAbsence(link, received.payload.node_ids);
      return;
    }
    throw new TypeError('Unknown federation message.');
  }

  function failed(serverId) {
    const failures = (retries.get(serverId)?.failures ?? 0) + 1;
    retries.set(serverId, { failures, retryAt: now() + Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** (failures - 1)) });
  }

  // Opens a link to a site of the registry.
  function dial({ serverId, siteUrl }) {
    const url = new URL(federationUrl(siteUrl));
    let socket;
    try {
      socket = connect(url.href, {
        lookup: siteConnectionLookup(url, allowLoopback),
        handshakeTimeout: AUTH_TIMEOUT_MS,
        maxPayload: MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
        followRedirects: false,
      });
    } catch {
      failed(serverId);
      return;
    }
    dialing.add(serverId);
    const clientNonce = encodeBase64Url(sodium.randombytes_buf(NONCE_BYTES));
    let linked = false;
    const timer = setTimeout(() => close(socket, 4001, 'Link authentication timeout'), AUTH_TIMEOUT_MS);
    timer.unref?.();
    const done = (ok) => {
      clearTimeout(timer);
      dialing.delete(serverId);
      if (!ok) failed(serverId);
    };
    socket.on('error', () => {});
    socket.on('close', () => {
      if (!linked) {
        done(false);
        fill();
      }
    });
    socket.on('open', async () => {
      send(socket, 'LINK_INIT', { announcement: await announcement(), client_nonce: clientNonce });
    });
    socket.once('message', async (data, isBinary) => {
      try {
        const challenge = parseFederationMessage(data, isBinary);
        if (challenge.type !== 'LINK_CHALLENGE') throw new TypeError('Expected a link challenge.');
        exactKeys(challenge.payload, ['envelope', 'announcement'], 'LINK_CHALLENGE payload');
        const peer = await verifySiteAnnouncement(challenge.payload.announcement, now());
        const proof = challenge.payload.envelope;
        exactKeys(proof, ['protocol', 'version', 'type', 'payload', 'signature'], 'Link proof');
        exactKeys(proof.payload, ['server_id', 'peer_server_id', 'client_nonce', 'nonce'], 'Link proof payload');
        if (peer.server_id !== serverId || peer.site_url !== siteUrl || proof.type !== 'LINK_SERVER_AUTH' ||
          proof.protocol !== 'vanilla' || proof.version !== 1 || proof.payload.server_id !== serverId ||
          proof.payload.peer_server_id !== ownId || proof.payload.client_nonce !== clientNonce) {
          throw new TypeError('Link challenge does not match this site.');
        }
        decodeBase64Url(proof.payload.nonce, NONCE_BYTES);
        if (!(await verifyEnvelope(peer.public_key, proof))) throw new TypeError('Link challenge signature is invalid.');
        const response = await signEnvelope(identity, {
          protocol: 'vanilla', version: 1, type: 'LINK_AUTH',
          payload: { server_id: ownId, peer_server_id: serverId, nonce: proof.payload.nonce },
        });
        send(socket, 'LINK_RESPONSE', { envelope: response });
        socket.once('message', (confirmation, binary) => {
          try {
            if (parseFederationMessage(confirmation, binary).type !== 'LINKED') throw new TypeError('Expected a link confirmation.');
            linked = true;
            done(true);
            establish(socket, serverId, ownId, challenge.payload.announcement);
          } catch (error) {
            close(socket, LINK_CLOSE.invalid, error.message);
          }
        });
      } catch (error) {
        close(socket, LINK_CLOSE.invalid, error.message || 'Invalid link challenge');
      }
    });
  }

  // Dials random sites of the registry while there is room.
  function fill() {
    if (!running) return;
    const time = now();
    const room = maxLinks - links.size - dialing.size;
    if (room <= 0) return;
    const candidates = registry.entries().filter(({ serverId }) => serverId !== ownId &&
      !links.has(serverId) && !dialing.has(serverId) && (retries.get(serverId)?.retryAt ?? 0) <= time);
    for (let index = candidates.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [candidates[index], candidates[other]] = [candidates[other], candidates[index]];
    }
    for (const candidate of candidates.slice(0, Math.min(room, DIALS_AT_ONCE))) dial(candidate);
  }

  // Handles a link opened by another site. It must be an approved site, or
  // prove its address now; the registry fetches its announcement for that.
  function accept(socket, ip) {
    const pending = pendingByIp.get(ip) ?? 0;
    if (pending >= PENDING_PER_IP) {
      close(socket, 1013, 'Too many pending links');
      return;
    }
    pendingByIp.set(ip, pending + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (pendingByIp.get(ip) ?? 1) - 1;
      if (remaining <= 0) pendingByIp.delete(ip);
      else pendingByIp.set(ip, remaining);
    };
    const timer = setTimeout(() => close(socket, 4001, 'Link authentication timeout'), AUTH_TIMEOUT_MS);
    timer.unref?.();
    socket.on('close', () => {
      clearTimeout(timer);
      release();
    });
    socket.on('error', () => {});
    socket.once('message', async (data, isBinary) => {
      try {
        const init = parseFederationMessage(data, isBinary);
        if (init.type !== 'LINK_INIT') throw new TypeError('Expected a link request.');
        exactKeys(init.payload, ['announcement', 'client_nonce'], 'LINK_INIT payload');
        const peer = await verifySiteAnnouncement(init.payload.announcement, now());
        decodeBase64Url(init.payload.client_nonce, NONCE_BYTES);
        if (peer.server_id === ownId) throw new TypeError('A site cannot link to itself.');
        if (!registry.has(peer.server_id, peer.site_url)) {
          try {
            await registry.register(peer.site_url);
          } catch {
            // Checked below.
          }
          if (!registry.has(peer.server_id, peer.site_url)) {
            close(socket, LINK_CLOSE.notApproved, 'Site is not approved');
            return;
          }
        }
        if (links.size >= maxLinks && !links.has(peer.server_id)) {
          close(socket, LINK_CLOSE.full, 'Link limit reached');
          return;
        }
        const nonce = encodeBase64Url(sodium.randombytes_buf(NONCE_BYTES));
        const proof = await signEnvelope(identity, {
          protocol: 'vanilla', version: 1, type: 'LINK_SERVER_AUTH',
          payload: { server_id: ownId, peer_server_id: peer.server_id, client_nonce: init.payload.client_nonce, nonce },
        });
        send(socket, 'LINK_CHALLENGE', { envelope: proof, announcement: await announcement() });
        socket.once('message', async (answer, binary) => {
          try {
            const response = parseFederationMessage(answer, binary);
            if (response.type !== 'LINK_RESPONSE') throw new TypeError('Expected a link response.');
            exactKeys(response.payload, ['envelope'], 'LINK_RESPONSE payload');
            const envelope = response.payload.envelope;
            exactKeys(envelope, ['protocol', 'version', 'type', 'payload', 'signature'], 'Link response');
            exactKeys(envelope.payload, ['server_id', 'peer_server_id', 'nonce'], 'Link response payload');
            if (envelope.type !== 'LINK_AUTH' || envelope.protocol !== 'vanilla' || envelope.version !== 1 ||
              envelope.payload.server_id !== peer.server_id || envelope.payload.peer_server_id !== ownId ||
              envelope.payload.nonce !== nonce) {
              throw new TypeError('Link response does not match this link.');
            }
            if (!(await verifyEnvelope(peer.public_key, envelope))) throw new TypeError('Link response signature is invalid.');
            clearTimeout(timer);
            release();
            if (links.size >= maxLinks && !links.has(peer.server_id)) {
              close(socket, LINK_CLOSE.full, 'Link limit reached');
              return;
            }
            send(socket, 'LINKED', {});
            establish(socket, peer.server_id, peer.server_id, init.payload.announcement);
          } catch (error) {
            close(socket, LINK_CLOSE.invalid, error.message || 'Invalid link response');
          }
        });
      } catch (error) {
        close(socket, LINK_CLOSE.invalid, error.message || 'Invalid link request');
      }
    });
  }

  function heartbeat() {
    purgeExpired();
    for (const link of links.values()) {
      if (!link.isAlive) {
        link.socket.terminate();
        continue;
      }
      link.isAlive = false;
      if (link.socket.readyState === WebSocket.OPEN) link.socket.ping();
    }
  }

  registry.useLinkCheck((serverId) => links.has(serverId));

  return {
    accept,
    fill,

    start({ fillIntervalMs = FILL_INTERVAL_MS } = {}) {
      running = true;
      fill();
      const every = setInterval(fill, fillIntervalMs);
      const beat = setInterval(heartbeat, HEARTBEAT_MS);
      every.unref?.();
      beat.unref?.();
      timers = [every, beat];
    },

    stop() {
      running = false;
      for (const timer of timers) clearInterval(timer);
      timers = [];
      clearTimeout(linksUpdate);
      linksUpdate = null;
      for (const link of links.values()) link.socket.close(1001, 'Site stopping');
      links.clear();
    },

    get linkedServerIds() {
      return [...links.keys()];
    },

    // The linked site through which `serverId` can be reached: the site
    // itself when linked, or a linked site that is linked to it.
    nextHop,

    // Sends a signal from a node on this site to a node on another site:
    // the site it last signaled from, the linked sites where it is present,
    // then the servers its announcement names. Returns whether it was sent.
    forward({ fromNodeId, targetNodeId, kind, data, hints = [] }) {
      const sites = [...new Set([returnRoute(targetNodeId), ...presentOn(targetNodeId), ...hints])]
        .filter((serverId) => serverId && serverId !== ownId).slice(0, MAX_ROUTE_SITES);
      for (const serverId of sites) {
        const sent = sendToward(serverId, 'FORWARD', {
          from_server_id: ownId, from_node_id: fromNodeId, target_server_id: serverId, target_node_id: targetNodeId, kind, data,
        });
        if (sent) return true;
      }
      return false;
    },

    // A node on this site gave its announcement, new or renewed.
    nodePresent(nodeAnnouncement) {
      for (const link of links.values()) sendPresence(link, [nodeAnnouncement]);
    },

    nodeAbsent(nodeId) {
      for (const link of links.values()) send(link.socket, 'ABSENT', { node_ids: [nodeId] });
    },

    // The linked sites where a node is present.
    presentOn,

    // The newest unexpired announcement of each node present on linked sites.
    directory() {
      const time = now();
      const newest = new Map();
      for (const { present } of links.values()) {
        for (const [nodeId, item] of present) {
          if (Date.parse(item.payload.expires_at) <= time) continue;
          const known = newest.get(nodeId);
          if (!known || Date.parse(item.payload.issued_at) > Date.parse(known.payload.issued_at)) newest.set(nodeId, item);
        }
      }
      return [...newest.values()];
    },

    get directorySize() {
      return directorySize;
    },

    // Called with { type: 'linked' | 'unlinked', serverId }.
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
