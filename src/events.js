import { deriveNodeId, signEnvelope, verifyEnvelope } from './identity.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const FLAG_CATEGORIES = new Set(['hate_speech', 'misinformation', 'spam', 'harassment', 'illegal_content', 'other']);

export async function createInteractionEvent(identity, targetPostId, kind, revision, {
  createdAt = new Date().toISOString(),
  eventId = globalThis.crypto.randomUUID(),
  category = 'other',
} = {}) {
  if (!UUID_V4.test(targetPostId) || !UUID_V4.test(eventId)) throw new TypeError('Event and target IDs must be UUIDv4 values.');
  if (!['like', 'flag', 'clear'].includes(kind)) throw new TypeError('Interaction type must be like, flag, or clear.');
  if (!Number.isSafeInteger(revision) || revision < 1) throw new RangeError('Event revision must be a positive safe integer.');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new TypeError('Event timestamp is invalid.');
  if (kind === 'flag' && !FLAG_CATEGORIES.has(category)) throw new TypeError('Flag category is not supported.');
  const payload = {
    event_id: eventId.toLowerCase(),
    target_post_id: targetPostId.toLowerCase(),
    author: identity.nodeId,
    revision,
    created_at: new Date(createdAt).toISOString(),
  };
  if (kind === 'flag') payload.category = category;
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: `${kind}_event`,
    payload,
  });
}

export async function createShareEvent(identity, targetPostId, {
  createdAt = new Date().toISOString(),
  eventId = globalThis.crypto.randomUUID(),
} = {}) {
  if (!UUID_V4.test(targetPostId) || !UUID_V4.test(eventId)) throw new TypeError('Event and target IDs must be UUIDv4 values.');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new TypeError('Event timestamp is invalid.');
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: 'share_event',
    payload: {
      event_id: eventId.toLowerCase(),
      target_post_id: targetPostId.toLowerCase(),
      author: identity.nodeId,
      created_at: new Date(createdAt).toISOString(),
    },
  });
}

// A post's author withdraws it with a signed delete_event. It applies only
// to a post by the same author, so no node can delete another's post; nodes
// that receive it delete their copy and keep the event, which stops the post
// from being stored again and passes the deletion on to later nodes.
export async function createDeleteEvent(identity, targetPostId, {
  createdAt = new Date().toISOString(),
  eventId = globalThis.crypto.randomUUID(),
} = {}) {
  if (!UUID_V4.test(targetPostId) || !UUID_V4.test(eventId)) throw new TypeError('Event and target IDs must be UUIDv4 values.');
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) throw new TypeError('Event timestamp is invalid.');
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: 'delete_event',
    payload: {
      event_id: eventId.toLowerCase(),
      target_post_id: targetPostId.toLowerCase(),
      author: identity.nodeId,
      created_at: new Date(createdAt).toISOString(),
    },
  });
}

export async function validateDeleteEvent(publicKey, event) {
  try {
    const actual = Object.keys(event?.payload ?? {}).sort();
    const expected = ['author', 'created_at', 'event_id', 'target_post_id'];
    if (event?.type !== 'delete_event' || event.protocol !== 'vanilla' || event.version !== 1 ||
      Object.keys(event).length !== 5 || actual.length !== expected.length ||
      actual.some((key, index) => key !== expected[index])) return false;
    const { event_id: eventId, target_post_id: targetId, author, created_at: createdAt } = event.payload;
    if (!UUID_V4.test(eventId) || eventId !== eventId.toLowerCase() || !UUID_V4.test(targetId) || targetId !== targetId.toLowerCase() ||
      typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) || new Date(Date.parse(createdAt)).toISOString() !== createdAt ||
      author !== await deriveNodeId(publicKey)) return false;
    return await verifyEnvelope(publicKey, event);
  } catch {
    return false;
  }
}

export function nextInteractionKind(current, requestedKind) {
  if (requestedKind !== 'like' && requestedKind !== 'flag') {
    throw new TypeError('Interaction choice must be like or flag.');
  }
  return current?.type === `${requestedKind}_event` ? 'clear' : requestedKind;
}

export async function validateInteractionEvent(publicKey, event) {
  try {
    const kind = event?.type === 'like_event' ? 'like' : event?.type === 'flag_event' ? 'flag' :
      event?.type === 'clear_event' ? 'clear' : event?.type === 'share_event' ? 'share' : null;
    const expected = ['author', 'created_at', 'event_id', 'target_post_id'];
    if (kind !== 'share') expected.push('revision');
    if (kind === 'flag') expected.push('category');
    expected.sort();
    const actual = Object.keys(event?.payload ?? {}).sort();
    if (!kind || event.protocol !== 'vanilla' || event.version !== 1 || actual.length !== expected.length ||
      actual.some((key, index) => key !== expected[index])) return false;
    const { event_id: eventId, target_post_id: targetId, author, revision, created_at: createdAt, category } = event.payload;
    if (!UUID_V4.test(eventId) || eventId !== eventId.toLowerCase() || !UUID_V4.test(targetId) || targetId !== targetId.toLowerCase() ||
      (kind !== 'share' && (!Number.isSafeInteger(revision) || revision < 1)) ||
      typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) || new Date(Date.parse(createdAt)).toISOString() !== createdAt ||
      author !== await deriveNodeId(publicKey) || (kind === 'flag' && !FLAG_CATEGORIES.has(category))) return false;
    return await verifyEnvelope(publicKey, event);
  } catch {
    return false;
  }
}

export function activeInteractions(events) {
  const selected = new Map();
  const shares = [];
  for (const event of events) {
    if (event.type === 'share_event') {
      shares.push(event);
      continue;
    }
    const key = `${event.payload.author}\n${event.payload.target_post_id}`;
    const previous = selected.get(key);
    if (!previous || event.payload.revision > previous.payload.revision ||
      (event.payload.revision === previous.payload.revision && event.payload.event_id > previous.payload.event_id)) {
      selected.set(key, event);
    }
  }
  return [...selected.values(), ...shares];
}

export function interactionCounts(events, targetPostId) {
  const counts = { likes: 0, shares: 0, flags: 0 };
  for (const event of activeInteractions(events)) {
    if (event.payload.target_post_id !== targetPostId) continue;
    if (event.type === 'like_event') counts.likes += 1;
    else if (event.type === 'share_event') counts.shares += 1;
    else if (event.type === 'flag_event') counts.flags += 1;
  }
  return counts;
}
