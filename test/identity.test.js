import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createIdentity,
  decodeBase64Url,
  deriveNodeId,
  encodeBase64Url,
  identityFromSeed,
  signEnvelope,
  verifyEnvelope,
} from '../src/identity.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
const envelope = {
  protocol: 'vanilla',
  version: 1,
  type: 'post',
  payload: { author: 'example', text: 'Hello, Vanilla!' },
};

test('creates Ed25519 identities with the approved byte formats', async () => {
  const identity = await createIdentity();

  assert.match(identity.nodeId, /^sha256:[0-9a-f]{64}$/u);
  assert.equal(decodeBase64Url(identity.publicKey).length, 32);
  assert.equal(decodeBase64Url(identity.privateSeed).length, 32);
  assert.equal(await deriveNodeId(identity.publicKey), identity.nodeId);
});

test('derives the same identity from the same 32-byte seed', async () => {
  const first = await identityFromSeed(seed);
  const second = await identityFromSeed(seed);

  assert.deepEqual(second, first);
  assert.equal(first.publicKey, 'A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg');
  assert.equal(first.nodeId, 'sha256:56475aa75463474c0285df5dbf2bcab73da651358839e9b77481b2eab107708c');
  assert.equal(decodeBase64Url(first.publicKey).length, 32);
});

test('signs and verifies a detached signature over a JCS envelope', async () => {
  const identity = await identityFromSeed(seed);
  const signed = await signEnvelope(identity, envelope);

  assert.equal(decodeBase64Url(signed.signature).length, 64);
  assert.equal(await verifyEnvelope(identity.publicKey, signed), true);
});

test('canonicalizes envelope property order before signing', async () => {
  const identity = await identityFromSeed(seed);
  const signed = await signEnvelope(identity, envelope);
  const reordered = {
    payload: { text: 'Hello, Vanilla!', author: 'example' },
    type: 'post',
    version: 1,
    protocol: 'vanilla',
    signature: signed.signature,
  };

  assert.equal(await verifyEnvelope(identity.publicKey, reordered), true);
});

test('rejects a changed payload and a signature checked with another key', async () => {
  const identity = await identityFromSeed(seed);
  const otherIdentity = await identityFromSeed(Uint8Array.from(seed, (byte) => byte + 1));
  const signed = await signEnvelope(identity, envelope);

  assert.equal(
    await verifyEnvelope(identity.publicKey, { ...signed, payload: { ...signed.payload, text: 'Changed' } }),
    false,
  );
  assert.equal(await verifyEnvelope(otherIdentity.publicKey, signed), false);
});

test('rejects malformed identities, envelope versions, and non-JSON payloads', async () => {
  const identity = await identityFromSeed(seed);

  await assert.rejects(identityFromSeed(new Uint8Array(31)), /exactly 32 bytes/u);
  await assert.rejects(
    signEnvelope({ ...identity, nodeId: 'sha256:' + '0'.repeat(64) }, envelope),
    /do not match/u,
  );
  await assert.rejects(
    signEnvelope(identity, { ...envelope, version: 2 }),
    /not supported/u,
  );
  await assert.rejects(
    signEnvelope(identity, { ...envelope, payload: { invalid: Number.NaN } }),
    /supported JSON range/u,
  );
});

test('uses canonical unpadded Base64url and rejects malformed encodings', () => {
  const bytes = Uint8Array.of(0xfb, 0xff, 0x00);
  const encoded = encodeBase64Url(bytes);

  assert.equal(encoded, '-_8A');
  assert.deepEqual(decodeBase64Url(encoded), bytes);
  assert.throws(() => decodeBase64Url('+/8A'), /Base64url/u);
  assert.throws(() => decodeBase64Url('-_8A='), /Base64url/u);
  assert.throws(() => decodeBase64Url('A'), /Base64url/u);
});
