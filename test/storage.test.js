import assert from 'node:assert/strict';
import test from 'node:test';
import { indexedDB } from 'fake-indexeddb';

import { identityFromSeed } from '../src/identity.js';
import { createPost } from '../src/posts.js';
import {
  getLocalIdentity,
  getPostText,
  listOwnPosts,
  openLocalDatabase,
  saveLocalIdentity,
  saveOwnPost,
} from '../src/storage.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);

async function createTestDatabase() {
  const name = `vanilla-test-${crypto.randomUUID()}`;
  return { name, database: await openLocalDatabase({ indexedDB, name }) };
}

test('persists and reloads the local identity', async () => {
  const { database } = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(database, identity);

    assert.deepEqual(await getLocalIdentity(database), identity);
  } finally {
    database.close();
  }
});

test('persists signed posts and deduplicates text content by content ID', async () => {
  const { database } = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(database, identity);
    const first = await createPost(identity, 'same text', {
      createdAt: '2026-12-08T10:00:00.000Z',
      postId: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108',
    });
    const second = await createPost(identity, 'same text', {
      createdAt: '2026-12-08T11:00:00.000Z',
      postId: '6234198d-25e2-4685-87b4-b479cd8688dc',
    });

    await saveOwnPost(database, first, 'same text');
    await saveOwnPost(database, second, 'same text');

    const posts = await listOwnPosts(database);
    assert.deepEqual(posts.map((post) => post.payload.post_id), [second.payload.post_id, first.payload.post_id]);
    assert.equal(await getPostText(database, first.payload.content_id), 'same text');
  } finally {
    database.close();
  }
});

test('rejects posts with changed signatures or text that does not match the content ID', async () => {
  const { database } = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(database, identity);
    const post = await createPost(identity, 'original text');

    await assert.rejects(
      saveOwnPost(database, { ...post, payload: { ...post.payload, author: 'sha256:' + '0'.repeat(64) } }, 'original text'),
      /invalid for this node/u,
    );
    await assert.rejects(saveOwnPost(database, post, 'different text'), /invalid for this node/u);
    assert.deepEqual(await listOwnPosts(database), []);
  } finally {
    database.close();
  }
});

test('does not save posts before a local identity exists', async () => {
  const { database } = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    const post = await createPost(identity, 'local only');
    await assert.rejects(saveOwnPost(database, post, 'local only'), /Create a node identity/u);
  } finally {
    database.close();
  }
});
