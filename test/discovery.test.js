import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_KNOWN_NODES,
  MAX_KNOWN_SERVERS,
  NodeDirectory,
  createNodeAnnouncement,
  createServerAnnouncement,
  isLocalEndpoint,
  makeServerRoom,
  mergeDiscoveredServer,
  relayableAnnouncements,
  siteStunServers,
  verifyNodeAnnouncement,
  normalizeSignalingEndpoint,
  normalizeSiteUrl,
  verifyServerAnnouncement,
} from '../src/discovery.js';
import { createIdentity, signEnvelope } from '../src/identity.js';

const now = Date.parse('2026-12-10T12:00:00.000Z');
const hour = 60 * 60 * 1000;

async function announcement(options = {}) {
  const identity = await createIdentity();
  const envelope = await createServerAnnouncement(identity, {
    endpoints: ['wss://signal.example.net/', 'ws://localhost:8787'],
    signalingVersion: 2,
    now,
    ...options,
  });
  return { identity, envelope };
}

test('creates and verifies a signed server announcement', async () => {
  const { identity, envelope } = await announcement();
  const payload = await verifyServerAnnouncement(envelope, { now });
  assert.equal(payload.server_id, identity.nodeId);
  assert.equal(payload.public_key, identity.publicKey);
  assert.deepEqual(payload.endpoints, ['wss://signal.example.net/', 'ws://localhost:8787/']);
  assert.deepEqual(payload.capabilities, ['signaling']);
  assert.equal(payload.signaling_version, 2);
  assert.equal(payload.site_url, null);
  assert.equal(payload.issued_at, '2026-12-10T12:00:00.000Z');
  assert.equal(payload.expires_at, '2026-12-11T12:00:00.000Z');
});

test('rejects a tampered announcement or one signed by another key', async () => {
  const { envelope } = await announcement();
  const tampered = structuredClone(envelope);
  tampered.payload.endpoints = ['wss://attacker.example.net/'];
  await assert.rejects(verifyServerAnnouncement(tampered, { now }), /signature is invalid/u);

  const impostor = await createIdentity();
  const resigned = await signEnvelope(impostor, {
    protocol: envelope.protocol,
    version: envelope.version,
    type: envelope.type,
    payload: envelope.payload,
  });
  await assert.rejects(verifyServerAnnouncement(resigned, { now }), /signature is invalid/u);

  const wrongId = structuredClone(envelope);
  wrongId.payload.server_id = impostor.nodeId;
  await assert.rejects(verifyServerAnnouncement(wrongId, { now }), /does not match its server ID/u);

  const extraField = structuredClone(envelope);
  extraField.payload.note = 'x';
  await assert.rejects(verifyServerAnnouncement(extraField, { now }), /unsupported or missing fields/u);
});

test('enforces announcement expiration, lifetime, and clock skew', async () => {
  const { envelope } = await announcement();
  await assert.rejects(verifyServerAnnouncement(envelope, { now: now + 24 * hour }), /expired/u);
  await assert.rejects(verifyServerAnnouncement(envelope, { now: now - hour }), /in the future/u);
  await verifyServerAnnouncement(envelope, { now: now - 4 * 60 * 1000 });
  await assert.rejects(announcement({ lifetimeMs: 8 * 24 * hour }), /lifetime is out of range/u);
});

test('accepts plain ws:// endpoints only on loopback hosts', async () => {
  assert.equal(normalizeSignalingEndpoint('ws://127.0.0.1:8787'), 'ws://127.0.0.1:8787/');
  assert.throws(() => normalizeSignalingEndpoint('ws://signal.example.net'), /must use wss/u);
  assert.throws(() => normalizeSignalingEndpoint('https://signal.example.net'), /ws:\/\/ or wss/u);
  assert.throws(() => normalizeSignalingEndpoint('wss://user:pass@signal.example.net'), /credentials/u);
  await assert.rejects(announcement({ endpoints: ['wss://a.example.net', 'wss://a.example.net/'] }), /unique/u);
  await assert.rejects(announcement({ endpoints: [] }), /1 to 8 endpoints/u);
});

test('a site announcement names its address, and its endpoints use that address', async () => {
  const { envelope } = await announcement({ siteUrl: 'https://Vanilla.Example.org', endpoints: ['wss://vanilla.example.org/signal'] });
  const payload = await verifyServerAnnouncement(envelope, { now });
  assert.equal(payload.site_url, 'https://vanilla.example.org/');
  await announcement({ siteUrl: 'http://127.0.0.1:8787/', endpoints: ['ws://127.0.0.1:8787/'] });
  await assert.rejects(
    announcement({ siteUrl: 'https://vanilla.example.org/', endpoints: ['wss://vanilla.example.org/', 'wss://other.example.org/'] }),
    /must use the site address/u,
  );
  await assert.rejects(
    announcement({ siteUrl: 'https://vanilla.example.org/', endpoints: ['wss://vanilla.example.org:8443/'] }),
    /must use the site address/u,
  );

  // The check holds for announcements signed by other implementations too.
  const { identity } = await announcement();
  const forged = await signEnvelope(identity, {
    protocol: 'vanilla', version: 1, type: 'bootstrap_announce',
    payload: { ...payload, server_id: identity.nodeId, public_key: identity.publicKey, endpoints: ['wss://other.example.org/'] },
  });
  await assert.rejects(verifyServerAnnouncement(forged, { now }), /must use the site address/u);
  const withPath = await signEnvelope(identity, {
    protocol: 'vanilla', version: 1, type: 'bootstrap_announce',
    payload: { ...payload, server_id: identity.nodeId, public_key: identity.publicKey, site_url: 'https://vanilla.example.org/app' },
  });
  await assert.rejects(verifyServerAnnouncement(withPath, { now }), /site address alone/u);
});

test('a site URL is an HTTPS address alone, or HTTP on loopback', () => {
  assert.equal(normalizeSiteUrl('https://vanilla.example.org'), 'https://vanilla.example.org/');
  assert.equal(normalizeSiteUrl('http://localhost:5173/'), 'http://localhost:5173/');
  assert.throws(() => normalizeSiteUrl('http://vanilla.example.org/'), /must use https/u);
  assert.throws(() => normalizeSiteUrl('wss://vanilla.example.org/'), /must use https/u);
  for (const value of ['https://vanilla.example.org/app', 'https://vanilla.example.org/?a=1', 'https://vanilla.example.org/#x', 'https://u:p@vanilla.example.org/']) {
    assert.throws(() => normalizeSiteUrl(value), /site address alone/u, value);
  }
  assert.throws(() => normalizeSiteUrl(''), /at most 2048/u);
});

test('recognizes endpoints on this machine or a private network', () => {
  for (const host of ['localhost', 'printer.local', '127.0.0.1', '127.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.1.1', '[::1]', '[fd00::1]', '[::ffff:127.0.0.1]']) {
    assert.equal(isLocalEndpoint(`wss://${host}/`), true, host);
  }
  for (const host of ['signal.example.net', '172.32.0.1', '11.0.0.1', '[2001:db8::1]', 'fd.example.net']) {
    assert.equal(isLocalEndpoint(`wss://${host}/`), false, host);
  }
});

test('a Vanilla site becomes a site server, and a learned server can become a site', async () => {
  const { identity, envelope } = await announcement({ siteUrl: 'https://vanilla.example.org/', endpoints: ['wss://vanilla.example.org/'] });
  const [site] = mergeDiscoveredServer([], envelope);
  assert.equal(site.source, 'site');
  assert.equal(site.url, 'wss://vanilla.example.org/');

  const plain = await createServerAnnouncement(identity, { endpoints: ['wss://vanilla.example.org/'], signalingVersion: 2, now: now - 2 * hour });
  const [discovered] = mergeDiscoveredServer([], plain);
  assert.equal(discovered.source, 'discovered');
  assert.equal(mergeDiscoveredServer([discovered], envelope)[0].source, 'site');
  // A server the owner chose keeps its source.
  assert.equal(mergeDiscoveredServer([{ ...discovered, source: 'manual' }], envelope)[0].source, 'manual');
  // A full list may drop a learned site, never an owner's server.
  const full = Array.from({ length: MAX_KNOWN_SERVERS }, (_, index) => ({
    url: `wss://s${index}.example.net/`, serverId: `sha256:${String(index).padStart(64, '0')}`,
    source: index === 0 ? 'site' : 'manual', lastConnectedAt: null, failures: 0, announcement: null,
  }));
  assert.equal(makeServerRoom(full).some(({ source }) => source === 'site'), false);
});

test('keeps a newly discovered server as a pinned candidate', async () => {
  const { identity, envelope } = await announcement({ endpoints: ['ws://localhost:8787', 'wss://signal.example.net'] });
  const servers = mergeDiscoveredServer([], envelope);
  assert.deepEqual(servers, [{
    url: 'wss://signal.example.net/', serverId: identity.nodeId, source: 'discovered', lastConnectedAt: null, failures: 0, announcement: envelope,
  }]);
  assert.equal(mergeDiscoveredServer(servers, envelope), servers, 'a repeated announcement changes nothing');
  assert.equal(mergeDiscoveredServer([], envelope, { ignoredServerIds: [identity.nodeId] }).length, 0);
  const taken = [{ ...servers[0], serverId: '', source: 'manual', announcement: null }];
  assert.equal(mergeDiscoveredServer(taken, envelope), taken, 'another node cannot pin a key for an owner server');
});

test('accepts a local endpoint from another node only when allowed', async () => {
  const { envelope } = await announcement({ endpoints: ['ws://localhost:8788'] });
  assert.equal(mergeDiscoveredServer([], envelope).length, 0);
  assert.equal(mergeDiscoveredServer([], envelope, { allowLocal: true })[0].url, 'ws://localhost:8788/');
});

test('updates a known server only with a meaningfully newer announcement', async () => {
  const identity = await createIdentity();
  const announce = (issued, url) => createServerAnnouncement(identity, { endpoints: [url], signalingVersion: 2, now: issued });
  const first = mergeDiscoveredServer([], await announce(now, 'wss://old.example'));
  assert.equal(mergeDiscoveredServer(first, await announce(now + hour - 1, 'wss://new.example')), first);
  const moved = mergeDiscoveredServer(first, await announce(now + hour, 'wss://new.example'));
  assert.equal(moved[0].url, 'wss://new.example/');
  const manual = mergeDiscoveredServer([{ ...first[0], source: 'manual' }], await announce(now + hour, 'wss://new.example'));
  assert.equal(manual[0].url, 'wss://old.example/', 'a server chosen by the owner keeps its URL');
});

test('invented announcements cannot push out known servers', async () => {
  const { envelope } = await announcement();
  const discovered = (n, failures) => ({ url: `wss://s${n}.example/`, serverId: '', source: 'discovered', lastConnectedAt: null, failures, announcement: null });
  const full = Array.from({ length: MAX_KNOWN_SERVERS }, (_, n) => discovered(n, 4));
  assert.equal(mergeDiscoveredServer(full, envelope), full);
  full[3].failures = 5;
  const merged = mergeDiscoveredServer(full, envelope);
  assert.equal(merged.length, MAX_KNOWN_SERVERS);
  assert.equal(merged.some(({ url }) => url === 'wss://s3.example/'), false);

  assert.equal(makeServerRoom(full).length, MAX_KNOWN_SERVERS - 1);
  const manual = full.map((server) => ({ ...server, source: 'manual' }));
  assert.equal(makeServerRoom(manual), manual);
});

test('relays one unexpired announcement per server', async () => {
  const { envelope } = await announcement();
  const servers = [{ announcement: envelope }, { announcement: envelope }, { announcement: null }];
  assert.deepEqual(relayableAnnouncements(servers, now), [envelope]);
  assert.deepEqual(relayableAnnouncements(servers, now + 24 * hour), []);
});

const serverIds = [`sha256:${'a'.repeat(64)}`, `sha256:${'b'.repeat(64)}`];

async function nodeAnnouncement(options = {}) {
  const identity = await createIdentity();
  return { identity, envelope: await createNodeAnnouncement(identity, { serverIds, protocolVersion: 3, now, ...options }) };
}

test('creates and verifies a signed node announcement', async () => {
  const { identity, envelope } = await nodeAnnouncement();
  const payload = await verifyNodeAnnouncement(envelope, { now });
  assert.equal(payload.node_id, identity.nodeId);
  assert.deepEqual(payload.server_ids, serverIds);
  assert.deepEqual(payload.interests, []);
  await assert.rejects(verifyNodeAnnouncement(envelope, { now: now + hour }), /expired/u);
  await assert.rejects(verifyNodeAnnouncement(envelope, { now: now - hour }), /in the future/u);
});

test('rejects invalid node announcements', async () => {
  const { identity, envelope } = await nodeAnnouncement();
  const other = await createIdentity();
  const resign = (changes, signer = identity) => signEnvelope(signer, {
    protocol: 'vanilla', version: 1, type: 'node_announce', payload: { ...envelope.payload, ...changes },
  });
  const invalid = [
    [{ ...envelope, payload: { ...envelope.payload, server_ids: [serverIds[0]] } }, /signature is invalid/u],
    [await resign({}, other), /signature is invalid/u],
    [await resign({ node_id: other.nodeId }), /does not match its node ID/u],
    [await resign({ server_ids: [] }), /servers are invalid/u],
    [await resign({ server_ids: [serverIds[0], serverIds[0]] }), /servers are invalid/u],
    [await resign({ interests: Array(11).fill('x') }), /interests are invalid/u],
    [await resign({ extra: 1 }), /is invalid/u],
    [await resign({ expires_at: new Date(now + 3 * hour).toISOString() }), /lifetime is invalid/u],
  ];
  for (const [candidate, pattern] of invalid) await assert.rejects(verifyNodeAnnouncement(candidate, { now }), pattern);
  await assert.rejects(verifyNodeAnnouncement(null, { now }), TypeError);
});

test('the node directory keeps only fresh news about other nodes', async () => {
  const { identity, envelope } = await nodeAnnouncement();
  const later = (ms) => createNodeAnnouncement(identity, { serverIds: [serverIds[0]], protocolVersion: 3, now: now + ms });
  assert.equal(new NodeDirectory(identity.nodeId).add(envelope, now), false, 'its own announcement is ignored');

  const directory = new NodeDirectory('local');
  assert.equal(directory.add(envelope, now), true);
  assert.equal(directory.add(envelope, now), false);
  assert.equal(directory.add(await later(59_999), now), false);
  assert.deepEqual([...directory.serverIds(now)], serverIds);
  assert.equal(directory.add(await later(60_000), now), true);
  assert.equal(directory.add(envelope, now), false, 'an older announcement does not return');
  assert.deepEqual([...directory.serverIds(now)], [serverIds[0]]);
  assert.equal(directory.list(now + hour).length, 1);
  assert.equal(directory.list(now + hour + 60_000).length, 0);
});

test('the node directory is bounded', () => {
  const directory = new NodeDirectory('local');
  const entry = (id) => ({ payload: {
    node_id: id, server_ids: [], issued_at: new Date(now).toISOString(), expires_at: new Date(now + hour).toISOString(),
  } });
  for (let index = 0; index < MAX_KNOWN_NODES; index += 1) assert.equal(directory.add(entry(`n${index}`), now), true);
  assert.equal(directory.add(entry('extra'), now), false);
  assert.equal(directory.add(entry('extra'), now + hour), true, 'expired nodes make room');
});

test('uses the STUN servers of at most two sites that announce one', async () => {
  const site = async (url, capabilities) => (await announcement({
    endpoints: [url.replace('https', 'wss')], siteUrl: url, capabilities,
  })).envelope;
  const withStun = await site('https://one.example.org/', ['signaling', 'stun']);
  const payload = await verifyServerAnnouncement(withStun, { now });
  assert.deepEqual(payload.capabilities, ['signaling', 'stun']);
  const plain = await site('https://plain.example.org/', ['signaling']);
  const signalingOnly = (await announcement({ capabilities: ['signaling', 'stun'] })).envelope;
  const announcements = [
    plain, signalingOnly, withStun, withStun,
    await site('https://two.example.org/', ['signaling', 'stun']),
    await site('https://three.example.org/', ['signaling', 'stun']),
  ];
  assert.deepEqual(siteStunServers(announcements), [
    { urls: 'stun:one.example.org:3478' },
    { urls: 'stun:two.example.org:3478' },
  ]);
  assert.deepEqual(siteStunServers([null, {}]), []);
});
