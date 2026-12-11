import { activeInteractions } from './events.js';
import { countInteractions } from './moderation.js';

// A cleanup frees a little more than needed, so it does not run on every post.
const CLEANUP_TARGET = 0.9;
// Below the hard limit of received posts, which would refuse new ones.
export const MAX_TEMPORARY_POSTS = 9_000;
const RECENCY_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
// Counts are compared on a logarithmic scale that reaches 1 here.
const SATURATION_COUNT = 100;
const encoder = new TextEncoder();

// Changes one weight, in whole percents, and moves the difference to the other
// weights in order, so that the total stays 100. A raise takes from the first
// other weights; a cut gives to the first one with room.
export function balanceWeights(percents, index, value) {
  const result = [...percents];
  let rest = Math.max(0, Math.min(100, Math.round(value))) - result[index];
  result[index] += rest;
  for (let other = 0; other < result.length && rest !== 0; other += 1) {
    if (other === index) continue;
    const change = rest > 0 ? Math.min(rest, result[other]) : Math.max(rest, result[other] - 100);
    result[other] -= change;
    rest -= change;
  }
  return result;
}

// Bytes of a post for the storage limit: its signed record and its text.
export function postSize(post, text = '') {
  return encoder.encode(JSON.stringify(post)).length + encoder.encode(text).length;
}

function normalizedCount(count) {
  return Math.min(1, Math.log1p(count) / Math.log1p(SATURATION_COUNT));
}

// Creation times are claimed by authors, so a time in the future earns nothing.
function recency(createdAt, now) {
  const age = now - Date.parse(createdAt);
  return age < -MAX_CLOCK_SKEW_MS ? 0 : 2 ** (-Math.max(0, age) / RECENCY_HALF_LIFE_MS);
}

// How much a post deserves to stay stored, by the owner's weights.
export function retentionScore({ createdAt, positive, replies, flags }, settings, now) {
  return settings.retentionAgeWeight * recency(createdAt, now) +
    settings.retentionLikesWeight * normalizedCount(positive) +
    settings.retentionRepliesWeight * normalizedCount(replies) -
    settings.retentionFlagsWeight * normalizedCount(flags);
}

// Chooses the temporary posts to delete so the rest fits the owner's limit.
// Posts written, liked, or replied to by the local node are never temporary.
export function planRetention({
  posts, contents, events, settings, localNodeId, blockedAuthors = [], keepIds = new Set(), now = Date.now(),
}) {
  const related = new Set();
  const replies = new Map();
  for (const { payload } of posts) {
    if (!payload.answer_to) continue;
    replies.set(payload.answer_to, (replies.get(payload.answer_to) ?? 0) + 1);
    if (payload.author === localNodeId) related.add(payload.answer_to);
  }
  for (const { type, payload } of activeInteractions(events)) {
    if (type === 'like_event' && payload.author === localNodeId) related.add(payload.target_post_id);
  }
  const counts = countInteractions(events, blockedAuthors);

  const temporary = posts
    .filter(({ payload }) => payload.author !== localNodeId && !related.has(payload.post_id))
    .map((post) => {
      const { post_id: id, created_at: createdAt, content_id: contentId } = post.payload;
      const { likes = 0, shares = 0, flags = 0 } = counts.get(id) ?? {};
      return {
        id,
        createdAt,
        size: postSize(post, contents.get(contentId)),
        score: retentionScore({ createdAt, positive: likes + shares, replies: replies.get(id) ?? 0, flags }, settings, now),
      };
    });
  let usedBytes = temporary.reduce((total, { size }) => total + size, 0);
  let count = temporary.length;
  const limitBytes = settings.temporaryStorageLimit * 1024 * 1024;
  const deleteIds = [];
  if (usedBytes > limitBytes || count > MAX_TEMPORARY_POSTS) {
    const worstFirst = temporary.filter(({ id }) => !keepIds.has(id)).sort((left, right) =>
      left.score - right.score || left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
    for (const { id, size } of worstFirst) {
      if (usedBytes <= limitBytes * CLEANUP_TARGET && count <= MAX_TEMPORARY_POSTS * CLEANUP_TARGET) break;
      deleteIds.push(id);
      usedBytes -= size;
      count -= 1;
    }
  }
  return { deleteIds, usedBytes, limitBytes };
}
