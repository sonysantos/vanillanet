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
  getPeerIdentity,
  getNodeSettings,
  saveNodeSettings,
  readLocalBackup,
  replaceLocalData,
  getInterests,
  saveInterests,
  getModerationSettings,
  saveModerationSettings,
} from '../src/storage.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
const passphrase = 'a longer test passphrase';

async function restore(database, serialized, secret) {
  const backup = await readLocalBackup(serialized, secret);
  await replaceLocalData(database, backup);
  return backup.identity;
}

async function createTestDatabase() {
  const name = `vanilla-backup-test-${crypto.randomUUID()}`;
  return { database: await openLocalDatabase({ indexedDB, name }) };
}

async function exportedData(database) {
  return decryptBackup(await exportLocalBackup(database, passphrase), passphrase);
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
    const restored = await restore(destination.database, serialized, passphrase);
    assert.equal(restored.nodeId, identity.nodeId);
    assert.deepEqual(await getLocalIdentity(destination.database), identity);
    assert.deepEqual(await listOwnPosts(destination.database), [post]);

    await restore(destination.database, serialized, passphrase);
    assert.equal((await listOwnPosts(destination.database)).length, 1);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('backup restores received posts and signed interaction history', async () => {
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
    assert.equal(backup.version, 3);
    await restore(destination.database, serialized, passphrase);
    assert.equal((await listAllPosts(destination.database)).length, 2);
    assert.equal((await getLocalIdentity(destination.database)).nodeId, owner.nodeId);
    const expectedEvents = [flag, clearFlag, share].sort((left, right) => left.payload.event_id.localeCompare(right.payload.event_id));
    assert.deepEqual(await listInteractionEvents(destination.database), expectedEvents);
    await restore(destination.database, serialized, passphrase);
    assert.equal((await listAllPosts(destination.database)).length, 2);
    assert.deepEqual(await listInteractionEvents(destination.database), expectedEvents);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('replaces all local data, even of a different identity, but keeps settings', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const [owner, other, peer] = await Promise.all([0, 1, 8].map((add) => identityFromSeed(Uint8Array.from(seed, (byte) => byte + add))));
    await saveLocalIdentity(source.database, owner);
    const kept = await createPost(owner, 'from the backup');
    await saveOwnPost(source.database, kept, 'from the backup');
    const serialized = await exportLocalBackup(source.database, passphrase);

    await saveLocalIdentity(destination.database, other);
    const lost = await createPost(other, 'shared text');
    await saveOwnPost(destination.database, lost, 'shared text');
    const received = await createPost(peer, 'received text');
    await saveReceivedPost(destination.database, peer.publicKey, received, 'received text');
    await saveInteractionEvent(destination.database, other.publicKey, await createInteractionEvent(other, received.payload.post_id, 'like', 1));
    const settings = { ...await getNodeSettings(destination.database), maxConnections: 7 };
    await saveNodeSettings(destination.database, settings);

    const backup = await readLocalBackup(serialized, passphrase);
    assert.equal((await getLocalIdentity(destination.database)).nodeId, other.nodeId, 'reading changes nothing');
    await replaceLocalData(destination.database, backup);
    assert.deepEqual(await getLocalIdentity(destination.database), owner);
    assert.deepEqual(await listAllPosts(destination.database), [kept]);
    assert.deepEqual(await listInteractionEvents(destination.database), []);
    assert.equal(await getPeerIdentity(destination.database, peer.nodeId), undefined);
    assert.deepEqual(await exportedData(destination.database), await exportedData(source.database));
    assert.deepEqual(await getNodeSettings(destination.database), settings);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('a replacement that fails leaves local data unchanged', async () => {
  const { database } = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    await saveLocalIdentity(database, identity);
    const post = await createPost(identity, 'still here');
    await saveOwnPost(database, post, 'still here');
    const before = await exportedData(database);
    await assert.rejects(replaceLocalData(database, {
      identity: await identityFromSeed(Uint8Array.from(seed, (byte) => byte + 1)),
      posts: [], contents: [], events: [{ payload: {} }], peerIdentities: [],
    }));
    assert.deepEqual(await exportedData(database), before);
  } finally {
    database.close();
  }
});

test('restores version 1 backups', async () => {
  const { database } = await createTestDatabase();
  try {
    const identity = await identityFromSeed(seed);
    const post = await createPost(identity, 'old backup');
    const serialized = await encryptBackup({
      format: 'vanilla-local-data', version: 1, identity, posts: [post],
      contents: [{ content_id: post.payload.content_id, text: 'old backup' }],
    }, passphrase);
    await restore(database, serialized, passphrase);
    assert.deepEqual(await listOwnPosts(database), [post]);
  } finally {
    database.close();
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

    const restored = await restore(destination.database, backup, passphrase);
    assert.equal(restored.nodeId, identity.nodeId);
    assert.deepEqual(await getLocalIdentity(destination.database), identity);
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
      restore(destination.database, invalidBackup, passphrase),
      /invalid, or unverifiable post/u,
    );
    assert.equal(await getLocalIdentity(destination.database), null);
    assert.deepEqual(await listOwnPosts(destination.database), []);
  } finally {
    source.database.close();
    destination.database.close();
  }
});

test('backups carry interests and blocks, which a restore replaces', async () => {
  const source = await createTestDatabase();
  const destination = await createTestDatabase();
  try {
    const owner = await identityFromSeed(seed);
    const blocked = await identityFromSeed(Uint8Array.from(seed, (byte) => byte + 3));
    await saveLocalIdentity(source.database, owner);
    await saveInterests(source.database, ['Free software', 'music']);
    await saveModerationSettings(source.database, { blockedWords: ['spam'], blockedAuthors: [blocked.nodeId] });
    const serialized = await exportLocalBackup(source.database, passphrase);

    await saveInterests(destination.database, ['cooking']);
    await saveModerationSettings(destination.database, { blockedWords: ['other'], blockedAuthors: [] });
    await restore(destination.database, serialized, passphrase);
    assert.deepEqual(await getInterests(destination.database), ['free software', 'music']);
    assert.deepEqual(await getModerationSettings(destination.database), { blockedWords: ['spam'], blockedAuthors: [blocked.nodeId] });

    // Older backups have neither, so the current ones stay.
    const { version: _version, interests: _interests, moderation: _moderation, ...older } = await decryptBackup(serialized, passphrase);
    await restore(source.database, await encryptBackup({ ...older, version: 2 }, passphrase), passphrase);
    assert.deepEqual(await getInterests(source.database), ['free software', 'music']);

    const tampered = { ...await decryptBackup(serialized, passphrase), interests: Array(11).fill('x').map((x, n) => x + n) };
    await assert.rejects(readLocalBackup(await encryptBackup(tampered, passphrase), passphrase), /10 interests/);
  } finally {
    source.database.close();
    destination.database.close();
  }
});
