// Chooses the neighbor candidates a server suggests to a node (PROJECT.md,
// Section 9.8): about half with the highest affinity to the node's announced
// interests, and the rest at random, so that nodes with other interests stay
// reachable. The node verifies each announcement and decides by itself.

import { affinity } from '../src/affinity.js';
import { MAX_CANDIDATES } from '../src/signaling-protocol.js';

// Keeps a CANDIDATES message well under the 64 KiB frame limit.
export const MAX_CANDIDATE_BYTES = 56 * 1024;

export function selectCandidates({
  announcements, interests = [], excludeNodeIds = [], max = MAX_CANDIDATES, maxBytes = MAX_CANDIDATE_BYTES, random = Math.random,
}) {
  const excluded = new Set(excludeNodeIds);
  const pool = new Map();
  for (const item of announcements) {
    const nodeId = item.payload.node_id;
    if (!excluded.has(nodeId) && !pool.has(nodeId)) pool.set(nodeId, item);
  }
  const shuffled = [...pool.values()].map((item) => ({ item, order: random() }))
    .sort((left, right) => left.order - right.order).map(({ item }) => item);
  const similar = shuffled.map((item) => ({ item, score: affinity(interests, item.payload.interests ?? []) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, Math.ceil(max / 2))
    .map(({ item }) => item);
  const chosen = new Set(similar);
  for (const item of shuffled) {
    if (chosen.size >= max) break;
    chosen.add(item);
  }
  const result = [];
  let bytes = 0;
  for (const item of chosen) {
    const size = Buffer.byteLength(JSON.stringify(item));
    if (bytes + size > maxBytes) break;
    bytes += size;
    result.push(item);
  }
  return result;
}
