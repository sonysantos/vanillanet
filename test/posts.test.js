import assert from 'node:assert/strict';
import test from 'node:test';

import { identityFromSeed, verifyEnvelope } from '../src/identity.js';
import {
  contentIdForText,
  countPostCodePoints,
  createPost,
  normalizePostText,
  fitPostInsertion,
} from '../src/posts.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);

test('normalizes line endings and Unicode to NFC without trimming text', () => {
  assert.equal(normalizePostText('  cafe\u0301\r\nsecond\r'), '  café\nsecond\n');
});

test('counts Unicode code points instead of UTF-16 code units', () => {
  assert.equal(countPostCodePoints('😀'.repeat(255)), 255);
  assert.equal(countPostCodePoints('😀'.repeat(256)), 256);
});

test('creates stable raw CIDv1 identifiers for normalized UTF-8 content', async () => {
  const composed = await contentIdForText('café\r\n');
  const decomposed = await contentIdForText('cafe\u0301\n');

  assert.equal(composed, decomposed);
  assert.match(composed, /^bafkrei[a-z2-7]+$/u);
});

test('creates a signed first-class post with the approved identifiers', async () => {
  const identity = await identityFromSeed(seed);
  const post = await createPost(identity, 'hello\r\nworld', {
    createdAt: '2026-12-08T12:00:00.000Z',
    postId: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108',
  });

  assert.equal(post.type, 'post');
  assert.equal(post.payload.post_id, 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108');
  assert.equal(post.payload.author, identity.nodeId);
  assert.equal(post.payload.answer_to, null);
  assert.equal(post.payload.created_at, '2026-12-08T12:00:00.000Z');
  assert.equal(await verifyEnvelope(identity.publicKey, post), true);
});

test('rejects empty posts and text above the 255-code-point limit', async () => {
  const identity = await identityFromSeed(seed);

  await assert.rejects(createPost(identity, ''), /must not be empty/u);
  await assert.rejects(createPost(identity, '😀'.repeat(256)), /at most 255/u);
  await assert.rejects(createPost(identity, 17), /must be a string/u);
});

test('creates signed replies with a canonical target post ID', async () => {
  const identity = await identityFromSeed(seed);
  const reply = await createPost(identity, 'reply', { answerTo: 'C9E1F675-F0E1-4F25-A2DF-6B44D43EA108' });
  assert.equal(reply.payload.answer_to, 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108');
  assert.equal(await verifyEnvelope(identity.publicKey, reply), true);
  await assert.rejects(createPost(identity, 'reply', { answerTo: 'not-a-post-id' }), /Reply target/u);
  await assert.rejects(createPost(identity, 'self reply', { postId: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108', answerTo: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108' }), /cannot reply to itself/u);
});

test('cuts inserted text to the post length limit', () => {
  assert.equal(fitPostInsertion('', 'short', ''), 'short');
  assert.equal(fitPostInsertion('', 'x'.repeat(300), ''), 'x'.repeat(255));
  assert.equal(fitPostInsertion('a'.repeat(250), 'bcdefgh', 'zz'), 'bcd');
  assert.equal(fitPostInsertion('a'.repeat(255), 'b', ''), '');
  assert.equal(fitPostInsertion('', '🙂'.repeat(300), ''), '🙂'.repeat(255), 'never splits a code point');
  assert.equal(fitPostInsertion('a'.repeat(254), '\r\nb', ''), '\n');
  assert.equal(fitPostInsertion('a'.repeat(254) + 'e', '\u0301', ''), '\u0301', 'a combined accent needs no space');
});
