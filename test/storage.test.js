import assert from 'node:assert/strict';
import test from 'node:test';
import { indexedDB } from 'fake-indexeddb';

import { identityFromSeed } from '../src/identity.js';
import { createPost } from '../src/posts.js';
import { createDeleteEvent, createInteractionEvent, createShareEvent } from '../src/events.js';
import {
  MAX_EVICTED_POSTS,
  MAX_STORED_EVENTS,
  addEvictedPostIds,
  clearEvictedPostIds,
  deleteReceivedPosts,
  getEvictedPostIds,
  getLocalIdentity,
  getModerationSettings,
  listEventsForPost,
  saveModerationSettings,
  getLocalIdentityRecord,
  getNetworkSettings,
  getNodeSettings,
  getPeerIdentity,
  getOrCreateLocalIdentity,
  getPostText,
  getPostRecord,
  listAllPosts,
  listInteractionEvents,
  listOwnPosts,
  openLocalDatabase,
  saveLocalIdentity,
  saveNetworkSettings,
  updateNetworkSettings,
  saveNodeSettings,
  saveOwnPost,
  saveReceivedPost,
  saveInteractionEvent,
  addInteractionArrivals,
  getNotificationsSeenAt,
  getPrivacyNoticeSeen,
  MINIMUM_AGE,
  savePrivacyNoticeSeen,
  deleteLocalDatabase,
  deleteOthersData,
  MAX_REMOVED_POSTS,
  addRemovedPostIds,
  getRemovedPostIds,
  MAX_STORED_DELETIONS,
  saveDeletion,
  getDeletion,
  listDeletions,
  readLocalBackup,
  exportLocalBackup,
  replaceLocalData,
  listInteractionArrivals,
  listSeenInteractions,
  markInteractionsSeen,
  saveNotificationsSeenAt,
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

test('creates one stable automatic identity when multiple tabs start together', async () => {
  const { name, database } = await createTestDatabase();
  const secondTab = await openLocalDatabase({ indexedDB, name });
  try {
    const [first, second] = await Promise.all([
      getOrCreateLocalIdentity(database),
      getOrCreateLocalIdentity(secondTab),
    ]);
    assert.deepEqual(first, second);
    assert.equal((await getLocalIdentityRecord(database)).autoCreated, true);
  } finally {
    database.close();
    secondTab.close();
  }
});

function serverEntry(url, overrides = {}) {
  return { url, serverId: '', source: 'manual', lastConnectedAt: null, failures: 0, announcement: null, ...overrides };
}

test('persists validated automatic network settings', async () => {
  const { database } = await createTestDatabase();
  try {
    const defaults = await getNetworkSettings(database);
    assert.deepEqual(defaults, {
      servers: [serverEntry('ws://localhost:8787/', { source: 'builtin' })],
      ignoredServerIds: [],
      maxServers: 3,
      iceServers: [],
      autoConnect: true,
    });
    const saved = await saveNetworkSettings(database, {
      servers: [
        serverEntry('wss://signal.example.net', { serverId: `sha256:${'a'.repeat(64)}` }),
        serverEntry('wss://other.example.net'),
      ],
      ignoredServerIds: [`sha256:${'c'.repeat(64)}`],
      maxServers: 2,
      iceServers: [{ urls: 'stun:stun.example.net:3478' }],
      autoConnect: false,
    });
    assert.equal(saved.servers[0].url, 'wss://signal.example.net/');
    assert.deepEqual(await getNetworkSettings(database), saved);

    const rejects = (changes, pattern) => assert.rejects(saveNetworkSettings(database, { ...defaults, ...changes }), pattern);
    await rejects({ servers: [serverEntry('ws://signal.example.net')] }, /must use wss/u);
    await rejects({ servers: [serverEntry('wss://a.example'), serverEntry('wss://a.example/')] }, /already in the list/u);
    await rejects({ servers: [serverEntry('wss://a.example', { serverId: 'vanilla-local' })] }, /sha256: identifier/u);
    await rejects({ servers: [serverEntry('wss://a.example', { announcement: { payload: 'x'.repeat(5000) } })] }, /announcement is invalid/u);
    await rejects({ ignoredServerIds: ['x'] }, /Ignored server IDs/u);
    await rejects({ maxServers: 9 }, /between 1 and 8/u);
    await rejects({ servers: Array.from({ length: 33 }, (_, n) => serverEntry(`wss://s${n}.example`)) }, /At most 32/u);
    assert.deepEqual(await getNetworkSettings(database), saved);
  } finally {
    database.close();
  }
});

test('concurrent network setting updates do not overwrite each other', async () => {
  const { database } = await createTestDatabase();
  try {
    await Promise.all([
      updateNetworkSettings(database, (settings) => ({ ...settings, maxServers: 5 })),
      updateNetworkSettings(database, (settings) => ({ ...settings, servers: [] })),
    ]);
    const settings = await getNetworkSettings(database);
    assert.equal(settings.maxServers, 5);
    assert.deepEqual(settings.servers, []);
  } finally {
    database.close();
  }
});

test('migrates the single signaling server of earlier versions', async () => {
  const { database } = await createTestDatabase();
  const store = (signalingUrl, serverId) => new Promise((resolve, reject) => {
    const transaction = database.transaction('settings', 'readwrite');
    transaction.objectStore('settings').put({ key: 'network', signalingUrl, serverId, iceServers: [], autoConnect: false });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  try {
    const pinned = `sha256:${'b'.repeat(64)}`;
    await store('wss://signal.example.net', pinned);
    const migrated = await getNetworkSettings(database);
    assert.deepEqual(migrated.servers, [serverEntry('wss://signal.example.net/', { serverId: pinned })]);
    assert.equal(migrated.autoConnect, false);

    // Free-form labels from signaling version 1 cannot pin a key.
    await store('ws://localhost:8787', 'vanilla-local');
    assert.deepEqual((await getNetworkSettings(database)).servers, [serverEntry('ws://localhost:8787/', { source: 'builtin' })]);

    await store('wss://user:pass@signal.example.net', pinned);
    assert.deepEqual((await getNetworkSettings(database)).servers, [serverEntry('ws://localhost:8787/', { source: 'builtin' })]);
  } finally {
    database.close();
  }
});

test('persists bounded local node preferences', async () => {
  const { database } = await createTestDatabase();
  try {
    const defaults = await getNodeSettings(database);
    assert.equal(defaults.affinityShare, 0.7);
    const settings = { ...defaults, affinityShare: 0.8, maxConnections: 20, retentionAgeWeight: 0.5, retentionLikesWeight: 0.15 };
    assert.deepEqual(await saveNodeSettings(database, settings), settings);
    assert.deepEqual(await getNodeSettings(database), settings);
    await assert.rejects(saveNodeSettings(database, { ...settings, affinityShare: 1.1 }), /affinityShare/u);
    await assert.rejects(saveNodeSettings(database, { ...settings, retentionFlagsWeight: 0 }), /100%/u);
    // Weights saved by an earlier version, which all read as zero, are reset.
    const zeroed = { key: 'node', ...settings, retentionAgeWeight: 0, retentionLikesWeight: 0, retentionRepliesWeight: 0, retentionFlagsWeight: 0 };
    await new Promise((resolve) => { database.transaction('settings', 'readwrite').objectStore('settings').put(zeroed).onsuccess = resolve; });
    assert.deepEqual(await getNodeSettings(database), { ...settings, ...Object.fromEntries(
      ['retentionAgeWeight', 'retentionLikesWeight', 'retentionRepliesWeight', 'retentionFlagsWeight'].map((key) => [key, defaults[key]])) });
  } finally {
    database.close();
  }
});

test('the search distance defaults to 3 hops, also for settings saved before it existed', async () => {
  const { database } = await createTestDatabase();
  try {
    const defaults = await getNodeSettings(database);
    assert.equal(defaults.searchHops, 3);
    await assert.rejects(saveNodeSettings(database, { ...defaults, searchHops: 7 }), /searchHops/u);
    await assert.rejects(saveNodeSettings(database, { ...defaults, searchHops: 0 }), /searchHops/u);
    await assert.rejects(saveNodeSettings(database, { ...defaults, searchHops: 2.5 }), /whole number/u);
    assert.equal((await saveNodeSettings(database, { ...defaults, searchHops: 6 })).searchHops, 6);
    const { searchHops: _searchHops, ...older } = defaults;
    await new Promise((resolve) => { database.transaction('settings', 'readwrite').objectStore('settings').put({ key: 'node', ...older }).onsuccess = resolve; });
    assert.equal((await getNodeSettings(database)).searchHops, 3);
  } finally {
    database.close();
  }
});

test('relay only is off by default, also for settings saved before it existed, and must be a boolean', async () => {
  const { database } = await createTestDatabase();
  try {
    const defaults = await getNodeSettings(database);
    assert.equal(defaults.relayOnly, false);
    await assert.rejects(saveNodeSettings(database, { ...defaults, relayOnly: 'yes' }), /relayOnly/u);
    assert.equal((await saveNodeSettings(database, { ...defaults, relayOnly: true })).relayOnly, true);
    const { relayOnly: _relayOnly, ...older } = defaults;
    await new Promise((resolve) => { database.transaction('settings', 'readwrite').objectStore('settings').put({ key: 'node', ...older }).onsuccess = resolve; });
    assert.equal((await getNodeSettings(database)).relayOnly, false);
  } finally {
    database.close();
  }
});

test("deleting other nodes' data keeps the owner's posts, events, and deletions", async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await getOrCreateLocalIdentity(database);
    const other = await identityFromSeed(otherSeed);
    const own = await createPost(owner, 'mine');
    const kept = await createPost(owner, 'mine, deleted later');
    const theirs = await createPost(other, 'theirs');
    const gone = await createPost(other, 'theirs, deleted');
    await saveOwnPost(database, own, 'mine');
    await saveOwnPost(database, kept, 'mine, deleted later');
    await saveReceivedPost(database, other.publicKey, theirs, 'theirs');
    await saveReceivedPost(database, other.publicKey, gone, 'theirs, deleted');
    const ownLike = await createInteractionEvent(owner, theirs.payload.post_id, 'like', 1);
    const theirLike = await createInteractionEvent(other, own.payload.post_id, 'like', 1);
    await saveInteractionEvent(database, owner.publicKey, ownLike);
    await saveInteractionEvent(database, other.publicKey, theirLike);
    const ownDeletion = await createDeleteEvent(owner, kept.payload.post_id);
    const theirDeletion = await createDeleteEvent(other, gone.payload.post_id);
    await saveDeletion(database, owner.publicKey, ownDeletion);
    await saveDeletion(database, other.publicKey, theirDeletion);
    await addInteractionArrivals(database, [{ id: theirLike.payload.event_id, received_at: '2026-01-01T00:00:00.000Z' }]);

    assert.equal(await deleteOthersData(database), 1);
    assert.deepEqual((await listAllPosts(database)).map(({ payload }) => payload.post_id), [own.payload.post_id]);
    assert.equal(await getPostText(database, theirs.payload.content_id), null);
    assert.equal(await getPostText(database, own.payload.content_id), 'mine');
    assert.deepEqual((await listInteractionEvents(database)).map(({ payload }) => payload.event_id), [ownLike.payload.event_id]);
    assert.deepEqual((await listDeletions(database)).map(({ event_id: id }) => id), [ownDeletion.payload.event_id]);
    assert.equal(await getPeerIdentity(database, other.nodeId), undefined);
    assert.equal((await listInteractionArrivals(database)).size, 0);
    assert.equal(await getLocalIdentity(database).then((identity) => identity.nodeId), owner.nodeId);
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

test('validates, stores, and deduplicates received posts and signed events', async () => {
  const { database } = await createTestDatabase();
  try {
    const author = await identityFromSeed(seed);
    const reply = await createPost(author, 'arrived over the peer link', { answerTo: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108' });
    await saveReceivedPost(database, author.publicKey, reply, 'arrived over the peer link');
    await saveReceivedPost(database, author.publicKey, reply, 'arrived over the peer link');
    assert.equal((await listAllPosts(database)).length, 1);
    assert.deepEqual(await getPostRecord(database, reply.payload.post_id), { post: reply, text: 'arrived over the peer link' });
    await assert.rejects(saveReceivedPost(database, author.publicKey, reply, 'tampered text'), /signature or content/u);

    const event = await createInteractionEvent(author, reply.payload.post_id, 'like', 1);
    const share = await createShareEvent(author, reply.payload.post_id);
    await saveInteractionEvent(database, author.publicKey, event);
    await saveInteractionEvent(database, author.publicKey, event);
    await saveInteractionEvent(database, author.publicKey, share);
    await saveInteractionEvent(database, author.publicKey, share);
    assert.deepEqual(await listInteractionEvents(database), [event, share].sort((left, right) =>
      left.payload.event_id.localeCompare(right.payload.event_id)));
  } finally {
    database.close();
  }
});

test('rejects a received post ID that conflicts with the local node history', async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await identityFromSeed(seed);
    const remoteSeed = Uint8Array.from(seed, (byte) => byte + 3);
    const remote = await identityFromSeed(remoteSeed);
    await saveLocalIdentity(database, owner);
    const id = 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108';
    const ownPost = await createPost(owner, 'local', { postId: id });
    const remotePost = await createPost(remote, 'remote', { postId: id });
    await saveOwnPost(database, ownPost, 'local');
    await assert.rejects(saveReceivedPost(database, remote.publicKey, remotePost, 'remote'), /conflicts with an existing local post/u);
    assert.deepEqual(await listAllPosts(database), [ownPost]);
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

test('migrates the first server list, which had no announcements', async () => {
  const { database } = await createTestDatabase();
  try {
    const { announcement: _announcement, ...server } = serverEntry('wss://signal.example.net/');
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('settings', 'readwrite');
      transaction.objectStore('settings').put({
        key: 'network', servers: [server], maxServers: 4, iceServers: [], autoConnect: true,
      });
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    const settings = await getNetworkSettings(database);
    assert.deepEqual(settings.servers, [serverEntry('wss://signal.example.net/')]);
    assert.deepEqual(settings.ignoredServerIds, []);
    assert.equal(settings.maxServers, 4);
  } finally {
    database.close();
  }
});

test('persists validated moderation settings', async () => {
  const { database } = await createTestDatabase();
  try {
    assert.deepEqual(await getModerationSettings(database), { blockedWords: [], blockedAuthors: [] });
    const author = `sha256:${'a'.repeat(64)}`;
    const saved = { blockedWords: ['spam'], blockedAuthors: [author] };
    assert.deepEqual(await saveModerationSettings(database, { blockedWords: ['SPAM', ''], blockedAuthors: [author, author] }), saved);
    assert.deepEqual(await getModerationSettings(database), saved);
    await assert.rejects(saveModerationSettings(database, { ...saved, blockedAuthors: ['x'] }), TypeError);
    await assert.rejects(saveModerationSettings(database, { ...saved, extra: 1 }), TypeError);
    assert.deepEqual(await getModerationSettings(database), saved);
  } finally {
    database.close();
  }
});

test('deletes received posts but keeps own posts and shared text', async () => {
  const { database } = await createTestDatabase();
  try {
    const local = await identityFromSeed(seed);
    await saveLocalIdentity(database, local);
    const author = await identityFromSeed(Uint8Array.from({ length: 32 }, () => 7));
    const own = await createPost(local, 'same text');
    const first = await createPost(author, 'same text');
    const second = await createPost(author, 'same text');
    await saveOwnPost(database, own, 'same text');
    await saveReceivedPost(database, author.publicKey, first, 'same text');
    await saveReceivedPost(database, author.publicKey, second, 'same text');
    const like = await createInteractionEvent(local, first.payload.post_id, 'like', 1);
    await saveInteractionEvent(database, local.publicKey, like);
    assert.deepEqual(await listEventsForPost(database, first.payload.post_id), [like]);

    const peerLike = await createInteractionEvent(author, first.payload.post_id, 'like', 1);
    await saveInteractionEvent(database, author.publicKey, peerLike);

    await deleteReceivedPosts(database, [first.payload.post_id, own.payload.post_id]);
    assert.equal(await getPostRecord(database, first.payload.post_id), null);
    assert.deepEqual(await listEventsForPost(database, first.payload.post_id), [like], 'the owner keeps their own events');
    assert.equal((await getPeerIdentity(database, author.nodeId)).public_key, author.publicKey, 'the author still has a post');
    assert.equal((await getPostRecord(database, second.payload.post_id)).text, 'same text');
    await deleteReceivedPosts(database, [second.payload.post_id]);
    assert.deepEqual(await listAllPosts(database), [own]);
    assert.equal(await getPeerIdentity(database, author.nodeId), undefined, 'nothing of the author is left');
    assert.equal((await getPostRecord(database, own.payload.post_id)).text, 'same text');
  } finally {
    database.close();
  }
});

test('remembers a bounded list of evicted posts', async () => {
  const { database } = await createTestDatabase();
  try {
    assert.deepEqual(await getEvictedPostIds(database), []);
    await Promise.all([addEvictedPostIds(database, ['a', 'b']), addEvictedPostIds(database, ['b', 'c'])]);
    assert.deepEqual(await getEvictedPostIds(database), ['a', 'b', 'c']);
    await addEvictedPostIds(database, Array.from({ length: MAX_EVICTED_POSTS - 1 }, (_, n) => `n${n}`));
    const ids = await getEvictedPostIds(database);
    assert.equal(ids.length, MAX_EVICTED_POSTS);
    assert.equal(ids[0], 'c');
    await clearEvictedPostIds(database);
    assert.deepEqual(await getEvictedPostIds(database), []);
  } finally {
    database.close();
  }
});

test('a full event store deletes the oldest events of other nodes', async () => {
  const { database } = await createTestDatabase();
  try {
    const local = await identityFromSeed(seed);
    await saveLocalIdentity(database, local);
    const peer = await identityFromSeed(Uint8Array.from({ length: 32 }, () => 9));
    const target = '6234198d-25e2-4685-87b4-b479cd8688dc';
    // Filling the store through validation would be slow, so the records are
    // written directly, as the store holds them.
    const at = (n) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('events', 'readwrite');
      const store = transaction.objectStore('events');
      for (let n = 0; n < MAX_STORED_EVENTS; n += 1) {
        store.put({ type: 'like_event', payload: { event_id: `e${String(n).padStart(5, '0')}`, target_post_id: target, author: n < 5 ? local.nodeId : peer.nodeId, created_at: at(n), revision: 1 } });
      }
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    const fresh = await createInteractionEvent(peer, target, 'like', 2);
    await saveInteractionEvent(database, peer.publicKey, fresh);
    const ids = (await listInteractionEvents(database)).map(({ payload }) => payload.event_id);
    assert.equal(ids.length, MAX_STORED_EVENTS - 1000 + 1);
    assert.ok(['e00000', 'e00004', 'e01005', fresh.payload.event_id].every((id) => ids.includes(id)));
    assert.equal(ids.includes('e00005') || ids.includes('e01004'), false);
  } finally {
    database.close();
  }
});

test('remembers a bounded list of posts removed from this node', async () => {
  const { database } = await createTestDatabase();
  try {
    assert.deepEqual(await getRemovedPostIds(database), []);
    const ids = Array.from({ length: MAX_REMOVED_POSTS + 1 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
    await addRemovedPostIds(database, ids.slice(0, 2));
    await addRemovedPostIds(database, ids.slice(1, 3));
    assert.deepEqual(await getRemovedPostIds(database), ids.slice(0, 3));
    await addRemovedPostIds(database, ids);
    const kept = await getRemovedPostIds(database);
    assert.equal(kept.length, MAX_REMOVED_POSTS);
    assert.equal(kept.at(-1), ids.at(-1));
    assert.ok(!kept.includes(ids[0]), 'the oldest removal goes first');
    await assert.rejects(addRemovedPostIds(database, ['not-a-uuid']), /UUIDv4/u);
    await assert.rejects(addRemovedPostIds(database, ['ABCDEF00-0000-4000-8000-000000000000']), /UUIDv4/u);
  } finally {
    database.close();
  }
});

test('records each interaction arrival once and remembers when notifications were seen', async () => {
  const { database } = await createTestDatabase();
  try {
    assert.equal(await getNotificationsSeenAt(database), null);
    await addInteractionArrivals(database, [{ id: 'a', received_at: '2026-01-01T00:00:00.000Z' }]);
    await addInteractionArrivals(database, [
      { id: 'a', received_at: '2026-02-01T00:00:00.000Z' }, { id: 'b', received_at: '2026-02-01T00:00:00.000Z' },
    ]);
    assert.deepEqual([...await listInteractionArrivals(database)], [
      ['a', '2026-01-01T00:00:00.000Z'], ['b', '2026-02-01T00:00:00.000Z'],
    ]);
    await saveNotificationsSeenAt(database, '2026-03-01T00:00:00.000Z');
    assert.equal(await getNotificationsSeenAt(database), '2026-03-01T00:00:00.000Z');
  } finally {
    database.close();
  }
});

test('remembers that the privacy notice was dismissed', async () => {
  const { database } = await createTestDatabase();
  try {
    assert.equal(await getPrivacyNoticeSeen(database), false);
    await savePrivacyNoticeSeen(database);
    assert.equal(await getPrivacyNoticeSeen(database), true);
  } finally {
    database.close();
  }
});

test('asks for the privacy notice again when it was dismissed without the minimum age', async () => {
  const { database } = await createTestDatabase();
  const put = (record) => new Promise((resolve, reject) => {
    const transaction = database.transaction('settings', 'readwrite');
    transaction.objectStore('settings').put({ key: 'privacy-notice', ...record });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
  });
  try {
    await put({ seen: true });
    assert.equal(await getPrivacyNoticeSeen(database), false);
    await put({ seen: true, minimumAge: 13 });
    assert.equal(await getPrivacyNoticeSeen(database), false);
    await put({ seen: true, minimumAge: '18' });
    assert.equal(await getPrivacyNoticeSeen(database), false);
    await put({ seen: true, minimumAge: MINIMUM_AGE });
    assert.equal(await getPrivacyNoticeSeen(database), true);
  } finally {
    database.close();
  }
});

test('deletes all local data, and a later start creates a new identity', async () => {
  const { name, database } = await createTestDatabase();
  const identity = await getOrCreateLocalIdentity(database);
  await saveOwnPost(database, await createPost(identity, 'to be deleted'), 'to be deleted');
  await savePrivacyNoticeSeen(database);
  database.close();

  await deleteLocalDatabase({ indexedDB, name });

  const reopened = await openLocalDatabase({ indexedDB, name });
  try {
    assert.equal(await getLocalIdentity(reopened), null);
    assert.deepEqual(await listAllPosts(reopened), []);
    assert.equal(await getPrivacyNoticeSeen(reopened), false);
  } finally {
    reopened.close();
  }
});

test('deleting local data closes the database in other tabs of the app', async () => {
  const { name, database } = await createTestDatabase();
  let blocked = 0;
  await deleteLocalDatabase({ indexedDB, name, onBlocked: () => { blocked += 1; } });
  assert.equal(blocked, 0);
  await assert.rejects(() => getPrivacyNoticeSeen(database));
});

test('deleting local data waits for a connection that stays open, and says so', async () => {
  const { name, database } = await createTestDatabase();
  database.close();
  const stubborn = await new Promise((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  let blocked = 0;
  const deletion = deleteLocalDatabase({ indexedDB, name, onBlocked: () => { blocked += 1; } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(blocked, 1);
  stubborn.close();
  await deletion;
});

test('marks recorded interactions as seen without changing their arrival', async () => {
  const { database } = await createTestDatabase();
  try {
    await addInteractionArrivals(database, [
      { id: 'a', received_at: '2026-01-01T00:00:00.000Z' }, { id: 'b', received_at: '2026-01-02T00:00:00.000Z' },
    ]);
    assert.deepEqual([...await listSeenInteractions(database)], []);
    await markInteractionsSeen(database, ['a', 'not-recorded']);
    assert.deepEqual([...await listSeenInteractions(database)], ['a']);
    // Recording an arrival again keeps the record as it was.
    await addInteractionArrivals(database, [{ id: 'a', received_at: '2026-02-01T00:00:00.000Z' }]);
    assert.deepEqual([...await listSeenInteractions(database)], ['a']);
    assert.deepEqual([...await listInteractionArrivals(database)], [
      ['a', '2026-01-01T00:00:00.000Z'], ['b', '2026-01-02T00:00:00.000Z'],
    ]);
  } finally {
    database.close();
  }
});

const otherSeed = Uint8Array.from({ length: 32 }, (_, index) => 100 + index);

test('a deletion by its author deletes the post, its text, and its events, but not replies', async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await getOrCreateLocalIdentity(database);
    const author = await identityFromSeed(otherSeed);
    const post = await createPost(author, 'regrettable');
    const reply = await createPost(owner, 'an answer', { answerTo: post.payload.post_id });
    await saveReceivedPost(database, author.publicKey, post, 'regrettable');
    await saveOwnPost(database, reply, 'an answer');
    await saveInteractionEvent(database, owner.publicKey, await createInteractionEvent(owner, post.payload.post_id, 'like', 1));
    const deletion = await createDeleteEvent(author, post.payload.post_id);

    assert.equal(await saveDeletion(database, author.publicKey, deletion), true);
    assert.equal(await saveDeletion(database, author.publicKey, deletion), false);
    assert.equal(await getPostRecord(database, post.payload.post_id), null);
    assert.equal(await getPostText(database, post.payload.content_id), null);
    assert.deepEqual(await listEventsForPost(database, post.payload.post_id), []);
    assert.deepEqual((await listAllPosts(database)).map(({ payload }) => payload.post_id), [reply.payload.post_id]);
    assert.equal((await getDeletion(database, deletion.payload.event_id)).public_key, author.publicKey);

    // The deleted post does not come back.
    assert.equal(await saveReceivedPost(database, author.publicKey, post, 'regrettable'), false);
    assert.equal(await getPostRecord(database, post.payload.post_id), null);
  } finally {
    database.close();
  }
});

test("a node cannot delete another node's post", async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await getOrCreateLocalIdentity(database);
    const intruder = await identityFromSeed(otherSeed);
    const post = await createPost(owner, 'mine');
    await saveOwnPost(database, post, 'mine');
    const forged = await createDeleteEvent(intruder, post.payload.post_id);
    await assert.rejects(() => saveDeletion(database, intruder.publicKey, forged), TypeError);
    assert.ok(await getPostRecord(database, post.payload.post_id));
    assert.deepEqual(await listDeletions(database), []);

    // A deletion of a post not stored here is kept, but applies only to a
    // post by the node that signed it.
    const absent = await createPost(owner, 'later');
    await saveDeletion(database, intruder.publicKey, await createDeleteEvent(intruder, absent.payload.post_id));
    await saveOwnPost(database, absent, 'later');
    assert.ok(await getPostRecord(database, absent.payload.post_id));
  } finally {
    database.close();
  }
});

test('the owner deletes an own post, and a deletion that arrives first refuses the post', async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await getOrCreateLocalIdentity(database);
    const post = await createPost(owner, 'my own');
    await saveOwnPost(database, post, 'my own');
    assert.equal(await saveDeletion(database, owner.publicKey, await createDeleteEvent(owner, post.payload.post_id)), true);
    assert.equal(await getPostRecord(database, post.payload.post_id), null);

    const author = await identityFromSeed(otherSeed);
    const early = await createPost(author, 'deleted before it arrived');
    await saveDeletion(database, author.publicKey, await createDeleteEvent(author, early.payload.post_id));
    assert.equal(await saveReceivedPost(database, author.publicKey, early, 'deleted before it arrived'), false);
    assert.equal(await getPostRecord(database, early.payload.post_id), null);
  } finally {
    database.close();
  }
});

test('keeps the newest deletions of other nodes and every deletion of the owner', async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await getOrCreateLocalIdentity(database);
    const author = await identityFromSeed(otherSeed);
    const own = await createDeleteEvent(owner, crypto.randomUUID(), { createdAt: '2026-01-01T00:00:00.000Z' });
    await saveDeletion(database, owner.publicKey, own, { now: () => '2000-01-01T00:00:00.000Z' });
    const first = await createDeleteEvent(author, crypto.randomUUID());
    await saveDeletion(database, author.publicKey, first, { now: () => '2001-01-01T00:00:00.000Z' });
    // Filling the store directly is much faster than signing 10,000 events.
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('deletions', 'readwrite');
      const store = transaction.objectStore('deletions');
      for (let index = 0; index < MAX_STORED_DELETIONS - 1; index += 1) {
        const id = crypto.randomUUID();
        store.put({ event_id: id, target_post_id: crypto.randomUUID(), author: author.nodeId, event: null, public_key: author.publicKey, received_at: '2002-01-01T00:00:00.000Z' });
      }
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    const last = await createDeleteEvent(author, crypto.randomUUID());
    await saveDeletion(database, author.publicKey, last, { now: () => '2003-01-01T00:00:00.000Z' });
    const ids = new Set((await listDeletions(database)).map(({ event_id: id }) => id));
    assert.equal(ids.size, MAX_STORED_DELETIONS + 1);
    assert.ok(ids.has(own.payload.event_id));
    assert.ok(ids.has(last.payload.event_id));
    assert.equal(ids.has(first.payload.event_id), false);
  } finally {
    database.close();
  }
});

test('restoring a backup leaves out posts deleted since and keeps the deletions', async () => {
  const { database } = await createTestDatabase();
  try {
    const owner = await getOrCreateLocalIdentity(database);
    const kept = await createPost(owner, 'kept');
    const gone = await createPost(owner, 'gone');
    await saveOwnPost(database, kept, 'kept');
    await saveOwnPost(database, gone, 'gone');
    const backup = await exportLocalBackup(database, 'a long enough passphrase');
    await saveDeletion(database, owner.publicKey, await createDeleteEvent(owner, gone.payload.post_id));

    await replaceLocalData(database, await readLocalBackup(backup, 'a long enough passphrase'));
    assert.deepEqual((await listAllPosts(database)).map(({ payload }) => payload.post_id), [kept.payload.post_id]);
    assert.equal((await listDeletions(database)).length, 1);
  } finally {
    database.close();
  }
});
