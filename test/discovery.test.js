import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createServerAnnouncement,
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
