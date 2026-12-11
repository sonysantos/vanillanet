import { activeInteractions } from './events.js';

export const MAX_BLOCKED_WORDS = 100;
export const MAX_BLOCKED_WORD_LENGTH = 64;
export const MAX_BLOCKED_AUTHORS = 500;
// Chance that a post with reduced propagation is offered to each neighbor.
export const REDUCED_PROPAGATION_SHARE = 0.5;

// Compatibility forms, letter case, invisible characters, and spacing do not
// distinguish blocked words. Accents do.
export function comparableText(text) {
  return text.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim();
}

// Turns owner input into a list of unique words or phrases.
export function normalizeBlockedWords(words) {
  const normalized = [...new Set(words.map(comparableText).filter(Boolean))];
  if (normalized.length > MAX_BLOCKED_WORDS) throw new RangeError(`At most ${MAX_BLOCKED_WORDS} words or phrases may be blocked.`);
  if (normalized.some((word) => Array.from(word).length > MAX_BLOCKED_WORD_LENGTH)) {
    throw new RangeError(`Blocked words may have at most ${MAX_BLOCKED_WORD_LENGTH} characters.`);
  }
  return normalized;
}

// Matches whole words, so blocking "art" does not block "party".
function containsWord(text, word) {
  const isWordCharacter = (character) => /[\p{L}\p{N}\p{M}_]/u.test(character ?? '');
  for (let start = text.indexOf(word); start !== -1; start = text.indexOf(word, start + 1)) {
    const before = Array.from(text.slice(0, start)).at(-1);
    const [after] = text.slice(start + word.length);
    const startsInside = isWordCharacter(Array.from(word)[0]) && isWordCharacter(before);
    const endsInside = isWordCharacter(Array.from(word).at(-1)) && isWordCharacter(after);
    if (!startsInside && !endsInside) return true;
  }
  return false;
}

// Whether the owner's policy discards a post. The node's own posts never match.
export function isBlockedPost(post, text, { blockedWords, blockedAuthors }, localNodeId) {
  const { author } = post.payload;
  if (author === localNodeId) return false;
  if (blockedAuthors.includes(author)) return true;
  if (typeof text !== 'string' || blockedWords.length === 0) return false;
  const searchable = comparableText(text);
  return blockedWords.some((word) => containsWord(searchable, word));
}

// Interaction counts for each post, ignoring events from blocked authors.
export function countInteractions(events, blockedAuthors = []) {
  const blocked = new Set(blockedAuthors);
  const countsByPost = new Map();
  for (const event of activeInteractions(events)) {
    if (blocked.has(event.payload.author)) continue;
    const targetId = event.payload.target_post_id;
    const counts = countsByPost.get(targetId) ?? { likes: 0, shares: 0, flags: 0 };
    if (event.type === 'like_event') counts.likes += 1;
    else if (event.type === 'share_event') counts.shares += 1;
    else if (event.type === 'flag_event') counts.flags += 1;
    countsByPost.set(targetId, counts);
  }
  return countsByPost;
}

// How widely to offer a post: 'normal', 'reduced', or 'none'.
export function propagationLevel({ likes, flags } = { likes: 0, flags: 0 }, { minimumFlags, reduceRatio, suppressRatio }) {
  if (flags < minimumFlags) return 'normal';
  if (flags > suppressRatio * likes) return 'none';
  if (flags > reduceRatio * likes) return 'reduced';
  return 'normal';
}

// Draws whether to offer a post to one neighbor.
export function shouldOffer(level, random = Math.random) {
  return level === 'normal' || (level === 'reduced' && random() < REDUCED_PROPAGATION_SHARE);
}
