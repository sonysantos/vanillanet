import assert from 'node:assert/strict';
import test from 'node:test';

import { matchesTerms, parseQuery, queryFromHash, searchHash, searchPosts } from '../src/search.js';

test('normalizes a query into unique terms, within its limits', () => {
  assert.deepEqual(parseQuery('  Vanilla​  P2P vanilla '), { query: 'vanilla p2p vanilla', terms: ['vanilla', 'p2p'] });
  assert.deepEqual(parseQuery('   ').terms, []);
  assert.deepEqual(parseQuery('ＡＢＣ').terms, ['abc']);
  assert.throws(() => parseQuery('x'.repeat(65)), /64 characters/u);
  assert.throws(() => parseQuery('a b c d e f g h i'), /8 words/u);
  assert.throws(() => parseQuery(null), TypeError);
});

test('a text matches when it contains every term', () => {
  const { terms } = parseQuery('music POETRY');
  assert.equal(matchesTerms('Poetry and music tonight', terms), true);
  assert.equal(matchesTerms('Some music', terms), false);
  assert.equal(matchesTerms('MUSICAL poetry', terms), true, 'terms match inside words');
  assert.equal(matchesTerms('música poetry', terms), false, 'accents distinguish, as for blocked words');
  assert.equal(matchesTerms(undefined, terms), false);
  assert.equal(matchesTerms('anything', []), false);
});

test('returns the matching posts, newest first', () => {
  const post = (id, createdAt) => ({ payload: { post_id: id, created_at: createdAt } });
  const texts = { a: 'hello world', b: 'hello there', c: 'goodbye' };
  const found = searchPosts([post('a', '2026-01-01T00:00:00Z'), post('b', '2026-02-01T00:00:00Z'), post('c', '2026-03-01T00:00:00Z'), post('d', '2026-04-01T00:00:00Z')],
    ({ payload }) => texts[payload.post_id], ['hello']);
  assert.deepEqual(found.map(({ payload }) => payload.post_id), ['b', 'a']);
});

test('the query travels after # and survives special characters', () => {
  const hash = searchHash('café & tea #1');
  assert.ok(hash.startsWith('#q='));
  assert.equal(queryFromHash(hash), 'café & tea #1');
  assert.equal(queryFromHash(''), '');
  assert.equal(queryFromHash('#other=1'), '');
});
