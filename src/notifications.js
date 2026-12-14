// Notifications (PROJECT.md, Section 15): the owner's posts that other nodes
// liked, shared, flagged, or answered, ordered by the time this node received
// the latest interaction. Times written inside events and posts come from other
// nodes' clocks, which may be wrong or forged, so each interaction's arrival is
// recorded locally instead.
import { activeInteractions } from './events.js';
import { countInteractions } from './moderation.js';

const NOTIFYING_EVENTS = new Set(['like_event', 'flag_event', 'share_event']);

// The interactions of other nodes with the owner's posts, as
// { id, post_id, created_at, author }: likes, flags, and shares in effect,
// and replies. `id` is the event ID or the reply's post ID.
export function interactionsWithOwnPosts({ posts, events, nodeId }) {
  const own = new Set(posts.filter((post) => post.payload.author === nodeId).map((post) => post.payload.post_id));
  const interactions = [];
  for (const event of activeInteractions(events)) {
    const { author, target_post_id: postId, event_id: id, created_at: createdAt } = event.payload;
    if (NOTIFYING_EVENTS.has(event.type) && author !== nodeId && own.has(postId)) {
      interactions.push({ id, post_id: postId, created_at: createdAt, author });
    }
  }
  for (const post of posts) {
    const { author, answer_to: postId, post_id: id, created_at: createdAt } = post.payload;
    if (postId && author !== nodeId && own.has(postId)) interactions.push({ id, post_id: postId, created_at: createdAt, author });
  }
  return interactions;
}

// When an interaction that was stored before arrivals were recorded is first
// seen: its own time, but never later than now.
export function backfilledArrival(createdAt, now) {
  const time = Date.parse(createdAt);
  return new Date(Number.isFinite(time) ? Math.min(time, now) : now).toISOString();
}

// The posts to list, newest interaction first: { post, likes, shares, flags,
// replies, lastAt, isNew }. Interactions of blocked nodes are left out, and
// a post is new when an interaction reached this node after `seenAt` and is
// not in `seenIds`, the interactions the owner already saw on the feed.
export function summarizeNotifications({ posts, events, nodeId, arrivals, blockedAuthors = [], seenAt = null, seenIds = new Set() }) {
  const blocked = new Set(blockedAuthors);
  const byPost = new Map();
  for (const interaction of interactionsWithOwnPosts({ posts, events, nodeId })) {
    if (blocked.has(interaction.author)) continue;
    const arrivedAt = arrivals.get(interaction.id);
    if (!arrivedAt) continue;
    const entry = byPost.get(interaction.post_id) ?? { likes: 0, shares: 0, flags: 0, replies: 0, lastAt: '', isNew: false };
    if (arrivedAt > entry.lastAt) entry.lastAt = arrivedAt;
    if ((!seenAt || arrivedAt > seenAt) && !seenIds.has(interaction.id)) entry.isNew = true;
    byPost.set(interaction.post_id, entry);
  }
  const postsById = new Map(posts.map((post) => [post.payload.post_id, post]));
  // The owner's own likes and shares of its posts are not notifications.
  const counts = countInteractions(events, [...blocked, nodeId]);
  for (const [postId, entry] of byPost) Object.assign(entry, counts.get(postId));
  for (const post of posts) {
    const entry = byPost.get(post.payload.answer_to);
    if (entry && post.payload.author !== nodeId && !blocked.has(post.payload.author)) entry.replies += 1;
  }
  return [...byPost].map(([postId, entry]) => ({ post: postsById.get(postId), ...entry }))
    .filter((item) => item.post)
    .sort((left, right) => right.lastAt.localeCompare(left.lastAt));
}
