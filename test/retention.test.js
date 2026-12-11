import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_TEMPORARY_POSTS, balanceWeights, planRetention, postSize, retentionScore } from '../src/retention.js';

const now = Date.UTC(2026, 11, 11);
const day = 24 * 60 * 60 * 1000;
const settings = {
  retentionAgeWeight: 0.4, retentionLikesWeight: 0.25, retentionRepliesWeight: 0.2, retentionFlagsWeight: 0.15,
  temporaryStorageLimit: 1,
};
const post = (id, { author = 'peer', age = 0, answerTo = null } = {}) => ({
  payload: { post_id: id, author, content_id: `c-${id}`, answer_to: answerTo, created_at: new Date(now - age * day).toISOString() },
});
const event = (type, target, author = 'peer', revision = 1) => ({
  type: `${type}_event`, payload: { event_id: `${type}-${target}-${author}-${revision}`, target_post_id: target, author, revision },
});
// Limits are whole megabytes, so each text takes a large part of one.
const plan = (posts, { events = [], textBytes = 400 * 1024, ...overrides } = {}) => planRetention({
  posts, events, settings, localNodeId: 'local', now,
  contents: new Map(posts.map(({ payload }) => [payload.content_id, 'x'.repeat(textBytes)])),
  ...overrides,
});

test('measures posts in UTF-8 bytes', () => {
  assert.equal(postSize({ a: 'é' }, '🙂'), 10 + 4);
});

test('keeps everything within the limit', () => {
  const { deleteIds, usedBytes, limitBytes } = plan([post('a'), post('b')]);
  assert.deepEqual(deleteIds, []);
  assert.equal(usedBytes > 800 * 1024 && usedBytes < limitBytes, true);
});

test('deletes the oldest posts first when the rest is equal', () => {
  const { deleteIds, usedBytes } = plan([post('new', { age: 1 }), post('old', { age: 30 }), post('middle', { age: 10 })]);
  assert.deepEqual(deleteIds, ['old']);
  assert.equal(usedBytes < 1024 * 1024, true);
});

test('never deletes posts that the owner wrote, liked, or replied to', () => {
  const posts = [post('mine', { author: 'local', answerTo: 'answered' }), post('answered', { age: 90 }), post('liked', { age: 90 }), post('other')];
  const events = [event('like', 'liked', 'local')];
  assert.deepEqual(plan(posts, { events, settings: { ...settings, temporaryStorageLimit: 0 } }).deleteIds, ['other']);
  const cleared = [...events, event('clear', 'liked', 'local', 2)];
  assert.deepEqual(plan(posts, { events: cleared, settings: { ...settings, temporaryStorageLimit: 0 } }).deleteIds, ['liked', 'other']);
  const flagged = [event('flag', 'liked', 'local'), event('like', 'other', 'peer')];
  assert.deepEqual(plan(posts, { events: flagged, settings: { ...settings, temporaryStorageLimit: 0 } }).deleteIds.length, 2);
});

test('keeps posts that are in use on the page', () => {
  assert.deepEqual(plan([post('a', { age: 30 }), post('b'), post('c')], { keepIds: new Set(['a']) }).deleteIds.includes('a'), false);
});

test('ignores interactions of blocked authors', () => {
  const posts = [post('a', { age: 2 }), post('b', { age: 1 }), post('c', { age: 1 })];
  const events = [event('like', 'a', 'x')];
  assert.notDeepEqual(plan(posts, { events }).deleteIds, ['a']);
  assert.deepEqual(plan(posts, { events, blockedAuthors: ['x'] }).deleteIds, ['a']);
});

test('also limits the number of temporary posts', () => {
  const posts = Array.from({ length: MAX_TEMPORARY_POSTS + 1 }, (_, n) => post(`p${n}`));
  const { deleteIds } = plan(posts, { textBytes: 0, settings: { ...settings, temporaryStorageLimit: 100 } });
  assert.equal(posts.length - deleteIds.length, MAX_TEMPORARY_POSTS * 0.9);
});

test('scores posts by the configured weights', () => {
  const base = { createdAt: new Date(now - 7 * day).toISOString(), positive: 0, replies: 0, flags: 0 };
  const score = (changes, weights) => retentionScore({ ...base, ...changes }, { ...settings, ...weights }, now);
  assert.ok(Math.abs(score({}) - 0.2) < 1e-9, 'recency halves every seven days');
  assert.ok(score({ positive: 1 }) > score({}));
  assert.ok(score({ replies: 1 }) > score({}));
  assert.ok(score({ flags: 1 }) < score({}));
  assert.equal(score({ positive: 100 }), score({ positive: 100_000 }), 'counts saturate');
  assert.equal(score({ flags: 5 }, { retentionFlagsWeight: 0 }), score({}));
  assert.equal(score({ createdAt: new Date(now + day).toISOString() }), 0, 'a future date earns no recency');
});

test('balances weights to keep a total of 100%', () => {
  assert.deepEqual(balanceWeights([40, 25, 20, 15], 1, 35), [30, 35, 20, 15], 'a raise takes from the first');
  assert.deepEqual(balanceWeights([10, 25, 50, 15], 2, 80), [0, 5, 80, 15], 'then from the next ones');
  assert.deepEqual(balanceWeights([40, 25, 20, 15], 0, 30), [30, 35, 20, 15], 'a cut gives to the first other');
  assert.deepEqual(balanceWeights([40, 25, 20, 15], 2, 0), [60, 25, 0, 15]);
  assert.deepEqual(balanceWeights([90, 0, 0, 10], 3, 0), [100, 0, 0, 0]);
  assert.deepEqual(balanceWeights([0, 100, 0, 0], 1, 0), [100, 0, 0, 0]);
  assert.deepEqual(balanceWeights([40, 25, 20, 15], 3, 100), [0, 0, 0, 100]);
  assert.deepEqual(balanceWeights([40, 25, 20, 15], 0, 140), [100, 0, 0, 0]);
});
