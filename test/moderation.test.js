import assert from 'node:assert/strict';
import test from 'node:test';

import { createIdentity } from '../src/identity.js';
import { createInteractionEvent, createShareEvent } from '../src/events.js';
import {
  AuthorRateLimit,
  countInteractions,
  isBlockedPost,
  normalizeBlockedWords,
  propagationLevel,
  shouldOffer,
} from '../src/moderation.js';

const post = { payload: { author: 'other' } };
const blocks = (text, ...words) => isBlockedPost(post, text, {
  blockedWords: normalizeBlockedWords(words), blockedAuthors: [],
}, 'local');

test('blocked words match whole words and phrases', () => {
  assert.equal(blocks('Great SPAM!', 'spam'), true);
  assert.equal(blocks('spammer', 'spam'), false);
  assert.equal(blocks('party and art', 'art'), true);
  assert.equal(blocks('buy\n  now', 'Buy now'), true);
  assert.equal(blocks('s\u200bpam', 'spam'), true);
  assert.equal(blocks('ｓｐａｍ', 'spam'), true);
  assert.equal(blocks('coração', 'cora'), false);
  // Accents of Latin letters are ignored in both directions.
  assert.equal(blocks('coracao', 'coração'), true);
  assert.equal(blocks('idíota', 'idiota'), true);
  assert.equal(blocks('AÇÃO', 'ação'), true);
  assert.equal(blocks('мой', 'мои'), false);
  assert.equal(blocks('C++ is fun', 'c++'), true);
  assert.equal(blocks('a.b', 'a+b'), false);
  assert.equal(blocks('𝒳 🙂', '🙂'), true);
  assert.equal(blocks('anything', '  ', ''), false);
});

test('blocked authors match, but the node never blocks itself', () => {
  const settings = { blockedWords: ['spam'], blockedAuthors: ['other', 'local'] };
  assert.equal(isBlockedPost(post, 'hello', settings, 'local'), true);
  assert.equal(isBlockedPost(post, undefined, settings, 'local'), true);
  assert.equal(isBlockedPost({ payload: { author: 'local' } }, 'spam', settings, 'local'), false);
});

test('blocked words are normalized, unique, and bounded', () => {
  assert.deepEqual(normalizeBlockedWords([' Spam ', 'spam', '', 'Ação', 'acao']), ['spam', 'acao']);
  assert.throws(() => normalizeBlockedWords(Array.from({ length: 101 }, (_, n) => `w${n}`)), RangeError);
  assert.throws(() => normalizeBlockedWords(['x'.repeat(65)]), RangeError);
});

test('counts interactions without those of blocked authors', async () => {
  const [a, b] = [await createIdentity(), await createIdentity()];
  const id = crypto.randomUUID();
  const events = [
    await createInteractionEvent(a, id, 'like', 1),
    await createInteractionEvent(a, id, 'flag', 2),
    await createInteractionEvent(b, id, 'like', 1),
    await createShareEvent(b, id),
  ];
  assert.deepEqual(countInteractions(events).get(id), { likes: 1, shares: 1, flags: 1 });
  assert.deepEqual(countInteractions(events, [b.nodeId]).get(id), { likes: 0, shares: 0, flags: 1 });
});

test('flags change propagation only past the configured thresholds', () => {
  const settings = { minimumFlags: 100, reduceRatio: 1.1, suppressRatio: 2 };
  const level = (flags, likes, overrides) => propagationLevel({ flags, likes }, { ...settings, ...overrides });
  assert.equal(level(99, 0), 'normal');
  assert.equal(level(100, 0), 'none');
  assert.equal(level(110, 100), 'normal');
  assert.equal(level(112, 100), 'reduced');
  assert.equal(level(200, 100), 'reduced');
  assert.equal(level(201, 100), 'none');
  assert.equal(level(0, 0, { minimumFlags: 0 }), 'normal');
  assert.equal(propagationLevel(undefined, settings), 'normal');
});

test('offers posts according to their propagation level', () => {
  assert.equal(shouldOffer('normal', () => 0.99), true);
  assert.equal(shouldOffer('reduced', () => 0.49), true);
  assert.equal(shouldOffer('reduced', () => 0.5), false);
  assert.equal(shouldOffer('none', () => 0), false);
});

test('limits new posts per author in a sliding hour', () => {
  const rate = new AuthorRateLimit({ limit: 2, windowMs: 1000, maxAuthors: 2 });
  rate.record('a', 0);
  rate.record('a', 500);
  assert.equal(rate.allows('a', 900), false);
  assert.equal(rate.allows('b', 900), true, 'each author has their own allowance');
  assert.equal(rate.allows('a', 1000), true, 'the oldest post leaves the window');
  rate.record('b', 1000);
  rate.record('c', 1000);
  rate.record('c', 1001);
  assert.equal(rate.allows('c', 1002), false);
  assert.equal(rate.allows('a', 1002), true, 'the least recent author was forgotten');
});
