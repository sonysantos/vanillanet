import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  MAX_KNOWN_SERVERS,
  createServerAnnouncement,
  isLocalEndpoint,
  makeServerRoom,
  mergeDiscoveredServer,
  relayableAnnouncements,
  normalizeSignalingEndpoint,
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

test('recognizes endpoints on this machine or a private network', () => {
  for (const host of ['localhost', 'printer.local', '127.0.0.1', '127.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.1.1', '[::1]', '[fd00::1]', '[::ffff:127.0.0.1]']) {
    assert.equal(isLocalEndpoint(`wss://${host}/`), true, host);
  }
  for (const host of ['signal.example.net', '172.32.0.1', '11.0.0.1', '[2001:db8::1]', 'fd.example.net']) {
    assert.equal(isLocalEndpoint(`wss://${host}/`), false, host);
  }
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
