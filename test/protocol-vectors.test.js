// Checks that this implementation reproduces the fixed examples in
// docs/protocol-vectors.json, which other implementations can use to check
// that they are compatible. After an intended protocol change, rewrite the
// file with: UPDATE_PROTOCOL_VECTORS=1 node --test test/protocol-vectors.test.js
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import test from 'node:test';
import canonicalize from 'canonicalize';

import { decryptBackup, encryptBackup } from '../src/backup.js';
import { createNodeAnnouncement, createServerAnnouncement, verifyNodeAnnouncement, verifyServerAnnouncement } from '../src/discovery.js';
import { createInteractionEvent, createShareEvent, validateInteractionEvent } from '../src/events.js';
import { identityFromSeed, signEnvelope, verifyEnvelope } from '../src/identity.js';
import { contentIdForText, createPost, normalizePostText, validatePost } from '../src/posts.js';

const file = new URL('../docs/protocol-vectors.json', import.meta.url);
const seed = (byte) => Uint8Array.from({ length: 32 }, (_, index) => (byte + index) % 256);
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const at = (seconds) => new Date(NOW + seconds * 1000).toISOString();

async function buildVectors() {
  const node = await identityFromSeed(seed(1));
  const peer = await identityFromSeed(seed(101));
  const server = await identityFromSeed(seed(201));
  // A decomposed accent and a CRLF line break show normalization.
  const text = 'Ola\u0301,\r\nVanilla! 🌱';
  const post = await createPost(node, text, { createdAt: at(0), postId: '0f8fad5b-d9cb-469f-a165-70867728950e' });
  const reply = await createPost(peer, 'A reply', {
    createdAt: at(60), postId: '7c9e6679-7425-40de-944b-e07fc1f90ae7', answerTo: post.payload.post_id,
  });
  const target = post.payload.post_id;
  const fingerprint = (byte) => `sha-256 ${Array.from({ length: 32 }, (_, index) =>
    ((byte + index) % 256).toString(16).padStart(2, '0').toUpperCase()).join(':')}`;
  return {
    description: 'Fixed examples of Vanilla records. Seeds are Base64url Ed25519 private key seeds. Every signed record is a JCS-canonicalized envelope signed with Ed25519.',
    identities: [node, peer, server].map(({ nodeId, publicKey, privateSeed }) => ({ private_seed: privateSeed, public_key: publicKey, node_id: nodeId })),
    canonical_json: {
      value: { version: 1, type: 'example', payload: { b: [3, 'é'], a: 1.5 }, protocol: 'vanilla' },
      canonical: canonicalize({ version: 1, type: 'example', payload: { b: [3, 'é'], a: 1.5 }, protocol: 'vanilla' }),
    },
    post: {
      input_text: text,
      normalized_text: normalizePostText(text),
      content_id: await contentIdForText(text),
      signed: post,
    },
    reply: { text: 'A reply', signed: reply },
    events: {
      like: await createInteractionEvent(peer, target, 'like', 1, { createdAt: at(120), eventId: '16fd2706-8baf-433b-82eb-8c7fada847da' }),
      flag: await createInteractionEvent(peer, target, 'flag', 2, {
        createdAt: at(180), eventId: '886313e1-3b8a-4372-9b90-0c9aee199e5d', category: 'spam',
      }),
      clear: await createInteractionEvent(peer, target, 'clear', 3, { createdAt: at(240), eventId: 'a8098c1a-f86e-41d6-a6b2-31fd3b5d5c2b' }),
      share: await createShareEvent(peer, target, { createdAt: at(300), eventId: '6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b' }),
    },
    node_announcement: await createNodeAnnouncement(node, {
      serverIds: [server.nodeId], protocolVersion: 3, interests: ['free software', 'música'], now: NOW,
    }),
    server_announcement: await createServerAnnouncement(server, {
      endpoints: ['wss://vanilla.example.org/'], signalingVersion: 2, siteUrl: 'https://vanilla.example.org/', now: NOW,
    }),
    signaling_auth: {
      server_proof: await signEnvelope(server, {
        protocol: 'vanilla', version: 1, type: 'SIGNAL_SERVER_AUTH',
        payload: {
          server_id: server.nodeId, public_key: server.publicKey, node_id: node.nodeId,
          client_nonce: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8', nonce: 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8',
        },
      }),
      node_response: await signEnvelope(node, {
        protocol: 'vanilla', version: 1, type: 'SIGNAL_AUTH',
        payload: { server_id: server.nodeId, node_id: node.nodeId, nonce: 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8' },
      }),
    },
    peer_hello_proof: await signEnvelope(node, {
      protocol: 'vanilla', version: 1, type: 'peer_hello',
      payload: { node_id: node.nodeId, peer_node_id: peer.nodeId, fingerprint: fingerprint(1), peer_fingerprint: fingerprint(101) },
    }),
  };
}

// The backup salt and nonce are random, so the example is a fixed file that
// must decrypt to known data.
async function buildBackup(vectors) {
  const passphrase = 'correct horse battery staple';
  const data = {
    format: 'vanilla-local-data', version: 3,
    identity: { nodeId: vectors.identities[0].node_id, publicKey: vectors.identities[0].public_key, privateSeed: vectors.identities[0].private_seed },
    posts: [vectors.post.signed],
    contents: [{ content_id: vectors.post.content_id, text: vectors.post.normalized_text }],
    events: [], peer_identities: [], interests: ['free software'],
    moderation: { blocked_words: [], blocked_authors: [] },
  };
  return { passphrase, file: await encryptBackup(data, passphrase), data };
}

test('reproduces the documented protocol examples', async () => {
  const built = await buildVectors();
  if (process.env.UPDATE_PROTOCOL_VECTORS) {
    // The backup is random, so an unchanged one is kept to keep the diff small.
    const previous = await readFile(file, 'utf8').then(JSON.parse, () => null);
    const fresh = await buildBackup(built);
    const backup = previous && JSON.stringify(previous.backup?.data) === JSON.stringify(fresh.data) ? previous.backup : fresh;
    await writeFile(file, `${JSON.stringify({ ...built, backup }, null, 2)}\n`);
  }
  const { backup, ...documented } = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(built, documented);
  assert.deepEqual(await decryptBackup(backup.file, backup.passphrase), backup.data);
});

test('the documented examples verify', async () => {
  const vectors = JSON.parse(await readFile(file, 'utf8'));
  const [node, peer, server] = vectors.identities;
  const now = Date.parse(vectors.node_announcement.payload.issued_at);
  assert.equal(await validatePost(node.public_key, vectors.post.signed, vectors.post.normalized_text), true);
  assert.equal(await validatePost(peer.public_key, vectors.reply.signed, vectors.reply.text), true);
  for (const event of Object.values(vectors.events)) assert.equal(await validateInteractionEvent(peer.public_key, event), true);
  await verifyNodeAnnouncement(vectors.node_announcement, { now });
  await verifyServerAnnouncement(vectors.server_announcement, { now });
  assert.equal(await verifyEnvelope(server.public_key, vectors.signaling_auth.server_proof), true);
  assert.equal(await verifyEnvelope(node.public_key, vectors.signaling_auth.node_response), true);
  assert.equal(await verifyEnvelope(node.public_key, vectors.peer_hello_proof), true);
  const tampered = structuredClone(vectors.post.signed);
  tampered.payload.created_at = vectors.reply.signed.payload.created_at;
  assert.equal(await validatePost(node.public_key, tampered, vectors.post.normalized_text), false);
});
