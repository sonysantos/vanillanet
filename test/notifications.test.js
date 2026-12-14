import assert from 'node:assert/strict';
import test from 'node:test';

import { createInteractionEvent, createShareEvent } from '../src/events.js';
import { identityFromSeed } from '../src/identity.js';
import { backfilledArrival, interactionsWithOwnPosts, summarizeNotifications } from '../src/notifications.js';
import { createPost } from '../src/posts.js';

const seedOf = (value) => Uint8Array.from({ length: 32 }, (_, index) => (index + value) % 256);

async function scene() {
  const [owner, other, blocked] = await Promise.all([1, 2, 3].map((value) => identityFromSeed(seedOf(value))));
  const liked = await createPost(owner, 'Liked post', { createdAt: '2026-01-01T00:00:00.000Z' });
  const answered = await createPost(owner, 'Answered post', { createdAt: '2026-01-02T00:00:00.000Z' });
  const quiet = await createPost(owner, 'Quiet post', { createdAt: '2026-01-03T00:00:00.000Z' });
  const othersPost = await createPost(other, 'Not mine');
  const reply = await createPost(other, 'A reply', { answerTo: answered.payload.post_id });
  const ownReply = await createPost(owner, 'My own reply', { answerTo: answered.payload.post_id });
  const events = [
    await createInteractionEvent(other, liked.payload.post_id, 'like', 1),
    await createShareEvent(other, liked.payload.post_id),
    await createInteractionEvent(blocked, liked.payload.post_id, 'flag', 1),
    await createInteractionEvent(owner, quiet.payload.post_id, 'like', 1),
    await createInteractionEvent(owner, othersPost.payload.post_id, 'like', 1),
  ];
  return { owner, other, blocked, liked, answered, quiet, reply, events, posts: [liked, answered, quiet, othersPost, reply, ownReply] };
}

test('only interactions of other nodes with own posts notify', async () => {
  const { owner, posts, events, reply } = await scene();
  const interactions = interactionsWithOwnPosts({ posts, events, nodeId: owner.nodeId });
  assert.equal(interactions.length, 4, 'a like, a share, a flag, and a reply');
  assert.ok(interactions.some((interaction) => interaction.id === reply.payload.post_id));
  assert.ok(interactions.every((interaction) => interaction.author !== owner.nodeId));
});

test('a cleared like no longer notifies', async () => {
  const { owner, other, liked } = await scene();
  const events = [
    await createInteractionEvent(other, liked.payload.post_id, 'like', 1),
    await createInteractionEvent(other, liked.payload.post_id, 'clear', 2),
  ];
  assert.deepEqual(interactionsWithOwnPosts({ posts: [liked], events, nodeId: owner.nodeId }), []);
});

test('posts are ordered by the latest arrival and counted without blocked nodes', async () => {
  const { owner, blocked, posts, events, liked, answered } = await scene();
  const interactions = interactionsWithOwnPosts({ posts, events, nodeId: owner.nodeId });
  const arrivals = new Map(interactions.map((interaction) => [
    interaction.id, interaction.post_id === answered.payload.post_id ? '2026-03-02T00:00:00.000Z' : '2026-03-01T00:00:00.000Z',
  ]));
  const items = summarizeNotifications({
    posts, events, nodeId: owner.nodeId, arrivals, blockedAuthors: [blocked.nodeId], seenAt: '2026-03-01T12:00:00.000Z',
  });
  assert.deepEqual(items.map((item) => item.post.payload.post_id), [answered.payload.post_id, liked.payload.post_id]);
  assert.deepEqual(
    items.map(({ likes, shares, flags, replies, isNew }) => ({ likes, shares, flags, replies, isNew })),
    [{ likes: 0, shares: 0, flags: 0, replies: 1, isNew: true }, { likes: 1, shares: 1, flags: 0, replies: 0, isNew: false }],
  );
  // A post whose only interaction came from a blocked node is not listed.
  const flagOnly = summarizeNotifications({
    posts, events: events.filter((event) => event.type === 'flag_event'), nodeId: owner.nodeId, arrivals, blockedAuthors: [blocked.nodeId],
  });
  assert.ok(!flagOnly.some((item) => item.post.payload.post_id === liked.payload.post_id));
});

test('interactions already seen on the feed do not make a post new', async () => {
  const { owner, other, posts, events, liked, answered, reply } = await scene();
  const interactions = interactionsWithOwnPosts({ posts, events, nodeId: owner.nodeId });
  const arrivals = new Map(interactions.map((interaction) => [interaction.id, '2026-03-02T00:00:00.000Z']));
  const seenAt = '2026-03-01T00:00:00.000Z';
  const isNew = (items, post) => items.find((item) => item.post.payload.post_id === post.payload.post_id).isNew;
  // The reply was shown on the feed; its post has nothing else.
  const seenIds = new Set([reply.payload.post_id]);
  let items = summarizeNotifications({ posts, events, nodeId: owner.nodeId, arrivals, seenAt, seenIds });
  assert.equal(isNew(items, answered), false);
  assert.equal(isNew(items, liked), true);
  // A like that was not seen keeps a post new beside a seen reply.
  const like = await createInteractionEvent(other, answered.payload.post_id, 'like', 1);
  arrivals.set(like.payload.event_id, '2026-03-02T00:00:00.000Z');
  items = summarizeNotifications({ posts, events: [...events, like], nodeId: owner.nodeId, arrivals, seenAt, seenIds });
  assert.equal(isNew(items, answered), true);
});

test('an interaction without a recorded arrival waits until it is recorded', async () => {
  const { owner, posts, events } = await scene();
  assert.deepEqual(summarizeNotifications({ posts, events, nodeId: owner.nodeId, arrivals: new Map() }), []);
});

test('backfilled arrivals never lie in the future', () => {
  const now = Date.parse('2026-05-01T00:00:00.000Z');
  assert.equal(backfilledArrival('2026-04-01T00:00:00.000Z', now), '2026-04-01T00:00:00.000Z');
  assert.equal(backfilledArrival('2099-01-01T00:00:00.000Z', now), '2026-05-01T00:00:00.000Z');
});
