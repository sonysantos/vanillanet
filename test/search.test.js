import assert from 'node:assert/strict';
import test from 'node:test';

import { fitsCriterion, matchesTerms, parseQuery, queryFromHash, searchHash, searchPosts, splitHashtags } from '../src/search.js';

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
  assert.equal(matchesTerms('música poetry', terms), true, 'accents of Latin letters are ignored, as for blocked words');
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

test('a result found on another node must fit the search', () => {
  const author = `sha256:${'b'.repeat(64)}`;
  const postId = 'aaaaaaaa-0000-4000-8000-000000000001';
  const post = (id, extra = {}) => ({ payload: { post_id: id, author, ...extra } });
  assert.equal(fitsCriterion({ terms: ['coffee'] }, post(postId), 'Fresh coffee'), true);
  assert.equal(fitsCriterion({ terms: ['coffee'] }, post(postId), 'Tea'), false);
  assert.equal(fitsCriterion({ post_id: postId }, post(postId), 'x'), true);
  assert.equal(fitsCriterion({ post_id: postId }, post('aaaaaaaa-0000-4000-8000-000000000002', { answer_to: postId }), 'x'), true);
  assert.equal(fitsCriterion({ post_id: postId }, post('aaaaaaaa-0000-4000-8000-000000000002'), 'x'), false);
  assert.equal(fitsCriterion({ author }, post(postId), 'x'), true);
  assert.equal(fitsCriterion({ author: `sha256:${'c'.repeat(64)}` }, post(postId), 'x'), false);
  const dated = post(postId, { created_at: '2026-01-01T00:00:00.000Z' });
  assert.equal(fitsCriterion({ author, before: '2026-02-01T00:00:00.000Z' }, dated, 'x'), true);
  assert.equal(fitsCriterion({ author, before: '2026-01-01T00:00:00.000Z' }, dated, 'x'), false);
});

test('a hashtag term matches only the whole tag', () => {
  assert.equal(matchesTerms('Painting today #Art', ['#art']), true);
  assert.equal(matchesTerms('#art, then coffee', ['#art']), true);
  assert.equal(matchesTerms('Reading about #artificial life', ['#art']), false);
  assert.equal(matchesTerms('A#art is not a tag', ['#art']), false);
  assert.equal(matchesTerms('#artificial and later #art', ['#art']), true);
  assert.equal(matchesTerms('Visiting the #café', parseQuery('#café').terms), true);
  assert.equal(matchesTerms('Reading about #artificial life', ['art']), true);
});

test('hashtags in a post become searches for them', () => {
  assert.deepEqual(splitHashtags('Hello #Vanilla, see #p2p_net!'), [
    'Hello ', { tag: '#Vanilla', hash: '#q=%23vanilla' }, ', see ', { tag: '#p2p_net', hash: '#q=%23p2p_net' }, '!',
  ]);
  assert.deepEqual(splitHashtags('No tags: a#b, # alone'), ['No tags: a#b, # alone']);
  assert.deepEqual(splitHashtags(`#${'x'.repeat(64)}`), [`#${'x'.repeat(64)}`]);
  assert.deepEqual(splitHashtags('<b>#tag</b>'), ['<b>', { tag: '#tag', hash: '#q=%23tag' }, '</b>']);
});

test('accents of Latin letters are ignored, other marks are kept', () => {
  assert.equal(matchesTerms('Um CAFÉ e uma ação', ['cafe', 'acao']), true);
  assert.equal(matchesTerms('Um cafe', parseQuery('Café').terms), true);
  assert.equal(matchesTerms('Smørrebrød in Łódź', parseQuery('smorrebrod lodz').terms), true);
  assert.equal(matchesTerms('Visiting the #cafe', parseQuery('#Café').terms), true);
  assert.equal(parseQuery('İstanbul').query, 'istanbul');
  // Marks that are vowels or distinct letters in other scripts stay.
  assert.equal(parseQuery('नमस्ते').query, 'नमस्ते');
  assert.equal(parseQuery('й').query, 'й');
  assert.equal(matchesTerms('мой', ['мои']), false);
});
