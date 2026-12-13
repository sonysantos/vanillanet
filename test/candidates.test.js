import assert from 'node:assert/strict';
import test from 'node:test';

import { selectCandidates } from '../server/candidates.js';

const nodeId = (index) => `sha256:${index.toString(16).padStart(64, '0')}`;
const announcement = (index, interests = []) => ({ payload: { node_id: nodeId(index), interests } });

test('suggests about half by affinity and the rest at random', () => {
  const similar = Array.from({ length: 30 }, (_, index) => announcement(index, ['music']));
  const other = Array.from({ length: 30 }, (_, index) => announcement(100 + index, ['chess']));
  const chosen = selectCandidates({ announcements: [...other, ...similar], interests: ['music'] });
  assert.equal(chosen.length, 32);
  const affine = chosen.filter(({ payload }) => payload.interests.includes('music')).length;
  assert.ok(affine >= 16, `${affine} similar candidates`);
  assert.ok(affine < 32, 'some candidates are chosen at random');
});

test('the most similar nodes come first and excluded nodes are left out', () => {
  const chosen = selectCandidates({
    announcements: [announcement(1, ['a']), announcement(2, ['a', 'b']), announcement(3, ['c']), announcement(4, ['a', 'b'])],
    interests: ['a', 'b'],
    excludeNodeIds: [nodeId(4)],
    max: 2,
  });
  assert.equal(chosen[0].payload.node_id, nodeId(2));
  assert.equal(chosen.length, 2);
  assert.ok(!chosen.some(({ payload }) => payload.node_id === nodeId(4)));
});

test('without interests the choice is random, and repeated nodes count once', () => {
  const chosen = selectCandidates({ announcements: [announcement(1), announcement(1), announcement(2)] });
  assert.deepEqual(chosen.map(({ payload }) => payload.node_id).sort(), [nodeId(1), nodeId(2)]);
});

test('keeps the answer under its byte limit', () => {
  const large = Array.from({ length: 10 }, (_, index) => ({ ...announcement(index), padding: 'x'.repeat(1000) }));
  assert.equal(selectCandidates({ announcements: large, maxBytes: 3_500 }).length, 3);
});
