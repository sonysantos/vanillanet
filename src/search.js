// Search of post texts (PROJECT.md, Section 11.5). Queries and texts are
// compared after the normalization used for blocked words, and a post
// matches when its text contains every term.

import { comparableText } from './moderation.js';

export const MAX_QUERY_LENGTH = 64;
export const MAX_QUERY_TERMS = 8;

// Turns what the owner typed into a normalized query and its terms. An empty
// query has no terms.
export function parseQuery(input) {
  if (typeof input !== 'string') throw new TypeError('The search must be text.');
  const query = comparableText(input);
  if (query.length > MAX_QUERY_LENGTH) throw new RangeError(`A search may have at most ${MAX_QUERY_LENGTH} characters.`);
  const terms = [...new Set(query.split(' ').filter(Boolean))];
  if (terms.length > MAX_QUERY_TERMS) throw new RangeError(`A search may have at most ${MAX_QUERY_TERMS} words.`);
  return { query, terms };
}

export function matchesTerms(text, terms) {
  if (typeof text !== 'string' || terms.length === 0) return false;
  const comparable = comparableText(text);
  return terms.every((term) => comparable.includes(term));
}

// The posts whose text matches, newest first. `textOf` returns a post's text,
// or undefined when only its record is stored.
export function searchPosts(posts, textOf, terms) {
  return posts.filter((post) => matchesTerms(textOf(post), terms))
    .sort((left, right) => right.payload.created_at.localeCompare(left.payload.created_at));
}

// Whether a post found on another node fits the search's criterion:
// { terms } (the parsed query), { post_id } (the post or a reply to it), or
// { author }. Other nodes' answers are not trusted to fit.
export function fitsCriterion(criterion, post, text) {
  if (criterion.post_id) return post.payload.post_id === criterion.post_id || post.payload.answer_to === criterion.post_id;
  if (criterion.author) return post.payload.author === criterion.author;
  return matchesTerms(text, criterion.terms);
}

// Reads the query of a /search#q=… address. The query is after '#', which
// browsers do not send to the site.
export function queryFromHash(hash) {
  return new URLSearchParams(hash.replace(/^#/u, '')).get('q') ?? '';
}

export function searchHash(query) {
  return `#${new URLSearchParams({ q: query })}`;
}
