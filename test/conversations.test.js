import assert from 'node:assert/strict';
import test from 'node:test';

import { groupConversations, postWithReplies } from '../src/conversations.js';

// The minute orders the posts in time.
const post = (id, minute, answerTo = null) => ({
  payload: { post_id: id, answer_to: answerTo, created_at: new Date(minute * 60_000).toISOString() },
});
const outline = (posts) => groupConversations(posts).map((conversation) =>
  conversation.map(({ post: { payload }, level }) => `${payload.post_id}${level}`).join(' '));

test('groups each post with its replies in reading order', () => {
  const posts = [
    post('a', 1), post('b', 2, 'a'), post('c', 3, 'b'), post('d', 4, 'a'), post('e', 5, 'c'), post('f', 6, 'e'),
  ];
  assert.deepEqual(outline(posts), ['a0 b1 c2 e3 f4 d1']);
  assert.deepEqual(outline([...posts].reverse()), ['a0 b1 c2 e3 f4 d1']);
});

test('orders conversations by their latest post', () => {
  assert.deepEqual(outline([post('old', 1), post('new', 2)]), ['new0', 'old0']);
  assert.deepEqual(outline([post('old', 1), post('new', 2), post('reply', 3, 'old')]), ['old0 reply1', 'new0']);
});

test('a reply to a missing post starts its own conversation', () => {
  assert.deepEqual(outline([post('a', 1, 'missing'), post('b', 2, 'a')]), ['a0 b1']);
});

test('shows every post once even when replies form a cycle', () => {
  assert.deepEqual(outline([post('a', 1, 'b'), post('b', 2, 'a'), post('self', 0, 'self')]).map((line) => line.length), [5, 5]);
  assert.deepEqual(postWithReplies([post('a', 1, 'b'), post('b', 2, 'a')], 'a').length, 2);
});

test('lists one post with all replies under it', () => {
  const posts = [post('a', 1), post('b', 2, 'a'), post('c', 3, 'b'), post('d', 4, 'a')];
  assert.deepEqual(postWithReplies(posts, 'b').map(({ post: { payload } }) => payload.post_id), ['b', 'c']);
  assert.deepEqual(postWithReplies(posts, 'missing'), []);
});

test('handles a very long chain of replies', () => {
  const posts = Array.from({ length: 10_000 }, (_, n) => post(`p${n}`, n, n ? `p${n - 1}` : null));
  const [conversation] = groupConversations(posts);
  assert.equal(conversation.length, 10_000);
  assert.equal(conversation.at(-1).level, 9_999);
});
