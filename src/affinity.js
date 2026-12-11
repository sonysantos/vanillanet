import { comparableText } from './moderation.js';

export const MAX_INTERESTS = 10;
export const MAX_INTEREST_LENGTH = 64;

// Turns owner input into unique interests, compared like blocked words.
export function normalizeInterests(interests) {
  const normalized = [...new Set(interests.map(comparableText).filter(Boolean))];
  if (normalized.length > MAX_INTERESTS) throw new RangeError(`At most ${MAX_INTERESTS} interests may be published.`);
  // Announcements limit each interest to 64 UTF-16 code units.
  if (normalized.some((interest) => interest.length > MAX_INTEREST_LENGTH)) {
    throw new RangeError(`Interests may have at most ${MAX_INTEREST_LENGTH} characters.`);
  }
  return normalized;
}

// Interests from other nodes are untrusted, so they are compared after the
// same normalization, and invalid ones are ignored.
function comparableSet(interests) {
  return new Set(interests.slice(0, MAX_INTERESTS).map(comparableText).filter(Boolean));
}

export function sharedInterests(own, other) {
  const theirs = comparableSet(other);
  return [...comparableSet(own)].filter((interest) => theirs.has(interest));
}

// Jaccard similarity: shared interests over all distinct interests.
export function affinity(own, other) {
  const union = new Set([...comparableSet(own), ...comparableSet(other)]);
  return union.size === 0 ? 0 : sharedInterests(own, other).length / union.size;
}

// Picks the next node to connect to. Affinity fills its share of the
// connections with the nodes most similar to this one; the rest explores
// nodes chosen at random, preferring those with no shared interest, so that
// nodes with different interests stay reachable. Neither part leaves a
// connection unused while the other has candidates.
export function chooseCandidate({
  candidates, peers, interestsOf, ownInterests, affinityShare, maxConnections, random = Math.random,
}) {
  if (candidates.length === 0) return undefined;
  const score = (nodeId) => affinity(ownInterests, interestsOf(nodeId) ?? []);
  const affinityPeers = peers.filter((nodeId) => score(nodeId) > 0).length;
  const affinitySlots = Math.round(maxConnections * affinityShare);
  const shuffled = candidates.map((nodeId) => ({ nodeId, order: random(), score: score(nodeId) }))
    .sort((left, right) => left.order - right.order);
  const similar = shuffled.filter((candidate) => candidate.score > 0).sort((left, right) => right.score - left.score);
  const different = shuffled.filter((candidate) => candidate.score === 0);
  const explorationFull = peers.length - affinityPeers >= maxConnections - affinitySlots;
  const pick = affinityPeers < affinitySlots && (similar.length > 0 || explorationFull)
    ? similar[0] ?? shuffled[0]
    : different[0] ?? shuffled[0];
  return pick.nodeId;
}
