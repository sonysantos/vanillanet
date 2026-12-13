import assert from 'node:assert/strict';
import test from 'node:test';

import { affinity, chooseCandidate, normalizeInterests, sharedInterests } from '../src/affinity.js';

test('normalizes interests like blocked words', () => {
  assert.deepEqual(normalizeInterests([' Free  Software ', 'free software', '', 'Música', 'musica']), ['free software', 'musica']);
  assert.deepEqual(sharedInterests(['Música'], ['MUSICA']), ['musica']);
  assert.throws(() => normalizeInterests(Array.from({ length: 11 }, (_, n) => `topic ${n}`)), /10 interests/);
  assert.throws(() => normalizeInterests(['x'.repeat(65)]), /64 characters/);
});

test('measures affinity with Jaccard similarity', () => {
  assert.equal(affinity(['a', 'b', 'c'], ['B', 'c', 'd']), 2 / 4);
  assert.equal(affinity([], []), 0);
  assert.equal(affinity(['a'], []), 0);
  assert.deepEqual(sharedInterests(['Music', 'art'], ['music ']), ['music']);
});

const interests = { same: ['a', 'b'], half: ['a', 'x'], other: ['z'], silent: undefined };
const choose = (candidates, peers, options = {}) => chooseCandidate({
  candidates, peers, interestsOf: (nodeId) => interests[nodeId], ownInterests: ['a', 'b'],
  affinityShare: 0.5, maxConnections: 4, random: () => 0.5, ...options,
});

test('fills the affinity share with the most similar nodes first', () => {
  assert.equal(choose(['other', 'half', 'same'], []), 'same');
  assert.equal(choose(['other', 'half'], ['same']), 'half');
});

test('explores nodes without shared interests once the affinity share is full', () => {
  assert.equal(choose(['half', 'other', 'silent'], ['same', 'same2'].map(() => 'same')), 'other');
  assert.equal(choose(['half'], ['same', 'same']), 'half', 'a similar node is better than an unused connection');
  assert.equal(choose(['other'], []), 'other', 'and the other way around');
  assert.equal(choose(['half', 'other'], ['other', 'silent']), 'half');
  assert.equal(choose(['half', 'other'], [], { affinityShare: 0 }), 'other');
  assert.equal(choose([], []), undefined);
});

test('chooses at random among equal candidates', () => {
  const values = [0.9, 0.1];
  assert.equal(choose(['other', 'silent'], [], { affinityShare: 0, random: () => values.shift() }), 'silent');
});
