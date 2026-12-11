// Indexes replies by the post they answer, oldest first. Records come from
// other nodes, so replies may form cycles or answer posts that are missing.
function indexReplies(posts) {
  const replies = new Map();
  const oldestFirst = [...posts].sort((left, right) =>
    left.payload.created_at.localeCompare(right.payload.created_at) ||
    left.payload.post_id.localeCompare(right.payload.post_id));
  for (const post of oldestFirst) {
    const { answer_to: target } = post.payload;
    if (!target) continue;
    if (!replies.has(target)) replies.set(target, []);
    replies.get(target).push(post);
  }
  return replies;
}

// Lists a post and all replies under it, each followed by its own replies.
// `visited` keeps every post in one place even when replies form a cycle.
function walk(start, replies, visited) {
  const entries = [];
  const pending = [{ post: start, level: 0 }];
  while (pending.length > 0) {
    const entry = pending.pop();
    const { post_id: postId } = entry.post.payload;
    if (visited.has(postId)) continue;
    visited.add(postId);
    entries.push(entry);
    const children = replies.get(postId) ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({ post: children[index], level: entry.level + 1 });
    }
  }
  return entries;
}

// A post and every stored reply under it, directly or not.
export function postWithReplies(posts, postId) {
  const start = posts.find((post) => post.payload.post_id === postId);
  return start ? walk(start, indexReplies(posts), new Set()) : [];
}

// Groups posts into conversations, most recently active first. Each is a list
// of `{ post, level }` in reading order, where level 0 is the first post. A
// reply whose target is not among the posts starts its own conversation.
export function groupConversations(posts) {
  const ids = new Set(posts.map((post) => post.payload.post_id));
  const replies = indexReplies(posts);
  const visited = new Set();
  const starts = posts.filter(({ payload }) => !ids.has(payload.answer_to));
  // Posts left over after the real starts belong to cycles.
  return [...starts, ...posts]
    .map((post) => walk(post, replies, visited))
    .filter((conversation) => conversation.length > 0)
    .map((conversation) => ({
      conversation,
      latest: conversation.reduce((latest, { post }) =>
        (post.payload.created_at > latest ? post.payload.created_at : latest), ''),
    }))
    .sort((left, right) => right.latest.localeCompare(left.latest))
    .map(({ conversation }) => conversation);
}
