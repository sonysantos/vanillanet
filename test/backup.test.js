import assert from 'node:assert/strict';
import test from 'node:test';
import { indexedDB } from 'fake-indexeddb';

import { decryptBackup, encryptBackup } from '../src/backup.js';
import { identityFromSeed } from '../src/identity.js';
import { createPost } from '../src/posts.js';
import { createInteractionEvent, createShareEvent } from '../src/events.js';
import {
  exportLocalBackup,
  getLocalIdentity,
  listAllPosts,
  listInteractionEvents,
  getOrCreateLocalIdentity,
  listOwnPosts,
  openLocalDatabase,
  saveLocalIdentity,
  saveOwnPost,
  saveReceivedPost,
  saveInteractionEvent,
  importLocalBackup,
} from '../src/storage.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
const passphrase = 'a longer test passphrase';

async function createTestDatabase() {
  const name = `vanilla-backup-test-${crypto.randomUUID()}`;
  return { database: await openLocalDatabase({ indexedDB, name }) };
}

test('encrypts and restores backup data with the right passphrase only', async () => {
  const data = { marker: 'private-seed-must-not-appear-in-cleartext' };
  const serialized = await encryptBackup(data, passphrase);
  const backup = JSON.parse(serialized);

  assert.equal(backup.format, 'vanilla-backup');
  assert.equal(backup.version, 1);
  assert.equal(backup.kdf, 'argon2id13');
  assert.equal(backup.cipher, 'xsalsa20-poly1305');
  assert.equal(serialized.includes(data.marker), false);
  assert.deepEqual(await decryptBackup(serialized, passphrase), data);
  await assert.rejects(decryptBackup(serialized, 'wrong passphrase'), /incorrect or the file is damaged/u);
});

test('rejects unsupported KDF settings before doing password work', async () => {
  const serialized = await encryptBackup({ ok: true }, passphrase);
  const backup = JSON.parse(serialized);
  backup.memlimit *= 2;

  await assert.rejects(decryptBackup(JSON.stringify(backup), passphrase), /parameters are not supported/u);
});

test('exports and restores identity, signed posts, and content idempotently', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(source.database, identity);
    const post = await createPost(identity, 'backup post', {
      createdAt: '2026-12-08T12:00:00.000Z',
      postId: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108',
    });
    await saveOwnPost(source.database, post, 'backup post');

    const serialized = await exportLocalBackup(source.database, passphrase);
    const restored = await importLocalBackup(destination.database, serialized, passphrase);
    assert.equal(restored.nodeId, identity.nodeId);
    assert.deepEqual(await getLocalIdentity(destination.database), identity);
    assert.deepEqual(await listOwnPosts(destination.database), [post]);

    await importLocalBackup(destination.database, serialized, passphrase);
    assert.equal((await listOwnPosts(destination.database)).length, 1);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('version 2 backup restores received posts and signed interaction history', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const owner = await identityFromSeed(seed);
    const remoteSeed = Uint8Array.from(seed, (byte) => byte + 8);
    const remote = await identityFromSeed(remoteSeed);
    await saveLocalIdentity(source.database, owner);
    const ownPost = await createPost(owner, 'owner content');
    await saveOwnPost(source.database, ownPost, 'owner content');
    const remotePost = await createPost(remote, 'peer content');
    await saveReceivedPost(source.database, remote.publicKey, remotePost, 'peer content');
    const flag = await createInteractionEvent(remote, remotePost.payload.post_id, 'flag', 1);
    await saveInteractionEvent(source.database, remote.publicKey, flag);
    const clearFlag = await createInteractionEvent(remote, remotePost.payload.post_id, 'clear', 2, {
      eventId: 'dbff4bb8-1dd6-44e4-ae31-6b46c410be75',
    });
    await saveInteractionEvent(source.database, remote.publicKey, clearFlag);
    const share = await createShareEvent(remote, remotePost.payload.post_id, {
      eventId: 'e4e2c851-013c-4bb2-9187-dbb59601dd4c',
    });
    await saveInteractionEvent(source.database, remote.publicKey, share);

    const serialized = await exportLocalBackup(source.database, passphrase);
    const backup = await decryptBackup(serialized, passphrase);
    assert.equal(backup.version, 2);
    await importLocalBackup(destination.database, serialized, passphrase);
    assert.equal((await listAllPosts(destination.database)).length, 2);
    assert.equal((await getLocalIdentity(destination.database)).nodeId, owner.nodeId);
    const expectedEvents = [flag, clearFlag, share].sort((left, right) => left.payload.event_id.localeCompare(right.payload.event_id));
    assert.deepEqual(await listInteractionEvents(destination.database), expectedEvents);
    await importLocalBackup(destination.database, serialized, passphrase);
    assert.equal((await listAllPosts(destination.database)).length, 2);
    assert.deepEqual(await listInteractionEvents(destination.database), expectedEvents);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('rejects a different identity without modifying the destination', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const firstIdentity = await identityFromSeed(seed);
    const otherSeed = Uint8Array.from(seed, (byte) => byte + 1);
    const otherIdentity = await identityFromSeed(otherSeed);
    await saveLocalIdentity(source.database, firstIdentity);
    await saveLocalIdentity(destination.database, otherIdentity);
    const backup = await exportLocalBackup(source.database, passphrase);

    await assert.rejects(
      importLocalBackup(destination.database, backup, passphrase),
      /different node identity/u,
    );
    assert.equal((await getLocalIdentity(destination.database)).nodeId, otherIdentity.nodeId);
    assert.deepEqual(await listOwnPosts(destination.database), []);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('restores a backup over an unused automatically created identity', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(source.database, identity);
    const backup = await exportLocalBackup(source.database, passphrase);
    await getOrCreateLocalIdentity(destination.database);

    const restored = await importLocalBackup(destination.database, backup, passphrase);
    assert.equal(restored.nodeId, identity.nodeId);
    assert.deepEqual(await getLocalIdentity(destination.database), identity);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('does not replace an automatic identity once it has local posts', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(source.database, identity);
    const backup = await exportLocalBackup(source.database, passphrase);

    const autoIdentity = await getOrCreateLocalIdentity(destination.database);
    const post = await createPost(autoIdentity, 'keep this automatic identity');
    await saveOwnPost(destination.database, post, 'keep this automatic identity');

    await assert.rejects(
      importLocalBackup(destination.database, backup, passphrase),
      /already has local data/u,
    );
    assert.equal((await getLocalIdentity(destination.database)).nodeId, autoIdentity.nodeId);
    assert.deepEqual(await listOwnPosts(destination.database), [post]);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('does not import records with invalid signatures', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(source.database, identity);
    const post = await createPost(identity, 'backup post');
    await saveOwnPost(source.database, post, 'backup post');

    const encrypted = await exportLocalBackup(source.database, passphrase);
    const data = await decryptBackup(encrypted, passphrase);
    data.posts[0].payload.author = 'sha256:' + '0'.repeat(64);
    const invalidBackup = await encryptBackup(data, passphrase);

    await assert.rejects(
      importLocalBackup(destination.database, invalidBackup, passphrase),
      /invalid, or unverifiable post/u,
    );
    assert.equal(await getLocalIdentity(destination.database), null);
    assert.deepEqual(await listOwnPosts(destination.database), []);
  } finally {
    source.database.close();
    destination.database.close();
  }
});
