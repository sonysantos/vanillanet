import { MAX_ANNOUNCEMENT_BYTES } from './discovery.js';
import { parseQuery } from './search.js';
import { parseJsonMessage, utf8Length } from './signaling-protocol.js';

export const MAX_PEER_MESSAGE_BYTES = 64 * 1024;
export const MAX_CATALOG_ITEMS = 256;
export const MAX_REQUEST_ITEMS = 16;
// Version 4 adds search (PROJECT.md, Section 11.5); version 5 adds post
// deletion, a delete_event carried by GOSSIP_EVENT (Section 11.6).
export const PEER_PROTOCOL_VERSION = 5;
export const MAX_GOSSIP_HOPS = 5;
export const MAX_ANNOUNCEMENT_ITEMS = 8;
export const MAX_SEARCH_HOPS = 6;
export const MAX_SEARCH_RESULT_ITEMS = 10;
const NODE_ID = /^sha256:[0-9a-f]{64}$/u;
// A time as posts record it: an ISO 8601 string in UTC, as toISOString gives.
const isTimestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(Date.parse(value)).toISOString() === value;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function exactKeys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

export function peerEnvelope(type, payload) {
  return { protocol: 'vanilla', version: PEER_PROTOCOL_VERSION, type, payload };
}

export function parsePeerMessage(data) {
  const message = parseJsonMessage(data, MAX_PEER_MESSAGE_BYTES);
  if (!exactKeys(message, ['protocol', 'version', 'type', 'payload']) || message.protocol !== 'vanilla' ||
    message.version !== PEER_PROTOCOL_VERSION || typeof message.type !== 'string' || !message.payload || typeof message.payload !== 'object' ||
    Array.isArray(message.payload)) throw new TypeError('Peer message envelope is invalid.');
  const { type, payload } = message;
  if (type === 'HELLO') {
    if (!exactKeys(payload, ['node_id', 'public_key', 'proof']) || !NODE_ID.test(payload.node_id) ||
      !payload.proof || typeof payload.proof !== 'object' || Array.isArray(payload.proof) ||
      typeof payload.public_key !== 'string' || payload.public_key.length > 128) throw new TypeError('HELLO is invalid.');
  } else if (type === 'BOOTSTRAP_LIST' || type === 'NODE_LIST') {
    if (!exactKeys(payload, ['announcements']) || !Array.isArray(payload.announcements) ||
      payload.announcements.length === 0 || payload.announcements.length > MAX_ANNOUNCEMENT_ITEMS ||
      !payload.announcements.every((item) => item && typeof item === 'object' && !Array.isArray(item) &&
        utf8Length(JSON.stringify(item)) <= MAX_ANNOUNCEMENT_BYTES)) throw new TypeError(`${type} is invalid.`);
  } else if (type === 'PING' || type === 'PONG') {
    if (!exactKeys(payload, ['node_id']) || !NODE_ID.test(payload.node_id)) throw new TypeError(`${type} is invalid.`);
  } else if (type === 'POST_CATALOG' || type === 'EVENT_CATALOG') {
    if (!exactKeys(payload, ['ids']) || !Array.isArray(payload.ids) || payload.ids.length > MAX_CATALOG_ITEMS ||
      !payload.ids.every((id) => UUID_V4.test(id) && id === id.toLowerCase())) throw new TypeError(`${type} is invalid.`);
  } else if (type === 'POST_REQUEST' || type === 'EVENT_REQUEST') {
    const validKeys = exactKeys(payload, ['ids']) ||
      (type === 'POST_REQUEST' && exactKeys(payload, ['ids', 'request_id']));
    if (!validKeys || (payload.request_id !== undefined &&
      (!UUID_V4.test(payload.request_id) || payload.request_id !== payload.request_id.toLowerCase())) ||
      !Array.isArray(payload.ids) || payload.ids.length === 0 ||
      payload.ids.length > MAX_REQUEST_ITEMS || !payload.ids.every((id) => UUID_V4.test(id) && id === id.toLowerCase())) throw new TypeError(`${type} is invalid.`);
  } else if (type === 'POST_DATA') {
    const optionalKeys = ['public_key', 'request_id'].filter((key) => payload[key] !== undefined);
    const validKeys = exactKeys(payload, ['hop_count', 'post', 'text', ...optionalKeys]);
    if (!validKeys || typeof payload.text !== 'string' || utf8Length(payload.text) > 2048 ||
      !Number.isSafeInteger(payload.hop_count) || payload.hop_count < 0 || payload.hop_count > MAX_GOSSIP_HOPS ||
      (payload.public_key !== undefined && (typeof payload.public_key !== 'string' || payload.public_key.length > 128)) ||
      (payload.request_id !== undefined &&
        (!UUID_V4.test(payload.request_id) || payload.request_id !== payload.request_id.toLowerCase())) ||
      !payload.post || typeof payload.post !== 'object' || Array.isArray(payload.post)) throw new TypeError('POST_DATA is invalid.');
  } else if (type === 'GOSSIP_POST') {
    if (!exactKeys(payload, ['hop_count', 'post', 'public_key', 'text']) ||
      !Number.isSafeInteger(payload.hop_count) || payload.hop_count < 1 || payload.hop_count > MAX_GOSSIP_HOPS ||
      typeof payload.public_key !== 'string' || payload.public_key.length > 128 ||
      typeof payload.text !== 'string' || utf8Length(payload.text) > 2048 ||
      !payload.post || typeof payload.post !== 'object' || Array.isArray(payload.post) ||
      !UUID_V4.test(payload.post.payload?.post_id ?? '') || payload.post.payload.post_id !== payload.post.payload.post_id.toLowerCase()) {
      throw new TypeError('GOSSIP_POST is invalid.');
    }
  } else if (type === 'GOSSIP_EVENT') {
    if (!exactKeys(payload, ['event', 'hop_count', 'public_key']) ||
      !Number.isSafeInteger(payload.hop_count) || payload.hop_count < 1 || payload.hop_count > MAX_GOSSIP_HOPS ||
      typeof payload.public_key !== 'string' || payload.public_key.length > 128 ||
      !payload.event || typeof payload.event !== 'object' || Array.isArray(payload.event) ||
      !['like_event', 'flag_event', 'share_event', 'clear_event', 'delete_event'].includes(payload.event.type) ||
      !UUID_V4.test(payload.event.payload?.event_id ?? '') || payload.event.payload.event_id !== payload.event.payload.event_id.toLowerCase()) {
      throw new TypeError('GOSSIP_EVENT is invalid.');
    }
  } else if (type === 'SEARCH_REQUEST') {
    // A search is for posts whose text has every term of `query`, for the
    // post `post_id` and its replies, or for posts by the node `author`,
    // optionally only those created `before` a time, for older pages.
    const criterionKey = ['post_id', 'author'].find((key) => Object.hasOwn(payload, key)) ?? 'query';
    let validCriterion = false;
    if (criterionKey === 'post_id') {
      validCriterion = typeof payload.post_id === 'string' && UUID_V4.test(payload.post_id) &&
        payload.post_id === payload.post_id.toLowerCase();
    } else if (criterionKey === 'author') {
      validCriterion = typeof payload.author === 'string' && NODE_ID.test(payload.author) &&
        (!Object.hasOwn(payload, 'before') || isTimestamp(payload.before));
    } else {
      try {
        const { query, terms } = parseQuery(payload.query);
        validCriterion = query === payload.query && terms.length > 0;
      } catch {
        // Reported below as an invalid query.
      }
    }
    if (!exactKeys(payload, ['search_id', criterionKey, ...(criterionKey === 'author' && Object.hasOwn(payload, 'before') ? ['before'] : []), 'hop_limit']) || !UUID_V4.test(payload.search_id) ||
      payload.search_id !== payload.search_id.toLowerCase() || !validCriterion ||
      !Number.isSafeInteger(payload.hop_limit) || payload.hop_limit < 1 || payload.hop_limit > MAX_SEARCH_HOPS) {
      throw new TypeError('SEARCH_REQUEST is invalid.');
    }
  } else if (type === 'SEARCH_RESULT') {
    if (!exactKeys(payload, ['search_id', 'results']) || !UUID_V4.test(payload.search_id) ||
      payload.search_id !== payload.search_id.toLowerCase() || !Array.isArray(payload.results) ||
      payload.results.length === 0 || payload.results.length > MAX_SEARCH_RESULT_ITEMS ||
      !payload.results.every((result) => exactKeys(result, ['post', 'text', 'public_key']) &&
        typeof result.text === 'string' && utf8Length(result.text) <= 2048 &&
        typeof result.public_key === 'string' && result.public_key.length <= 128 &&
        result.post && typeof result.post === 'object' && !Array.isArray(result.post) &&
        UUID_V4.test(result.post.payload?.post_id ?? '') && result.post.payload.post_id === result.post.payload.post_id.toLowerCase())) {
      throw new TypeError('SEARCH_RESULT is invalid.');
    }
  } else if (type === 'POST_NOT_FOUND') {
    if (!exactKeys(payload, ['request_id', 'post_id']) || !UUID_V4.test(payload.request_id) ||
      !UUID_V4.test(payload.post_id) || payload.request_id !== payload.request_id.toLowerCase() ||
      payload.post_id !== payload.post_id.toLowerCase()) throw new TypeError('POST_NOT_FOUND is invalid.');
  } else if (type === 'LIKE_EVENT' || type === 'FLAG_EVENT' || type === 'SHARE_EVENT' || type === 'CLEAR_EVENT') {
    if (!exactKeys(payload, ['event']) || !payload.event || typeof payload.event !== 'object' || Array.isArray(payload.event) ||
      payload.event.type !== ({
        LIKE_EVENT: 'like_event',
        FLAG_EVENT: 'flag_event',
        SHARE_EVENT: 'share_event',
        CLEAR_EVENT: 'clear_event',
      })[type]) {
      throw new TypeError(`${type} is invalid.`);
    }
  } else {
    throw new TypeError('Peer message type is not supported.');
  }
  return message;
}

export function serializePeerMessage(type, payload) {
  const serialized = JSON.stringify(peerEnvelope(type, payload));
  if (utf8Length(serialized) > MAX_PEER_MESSAGE_BYTES) throw new RangeError('Peer message exceeds 64 KiB.');
  return serialized;
}
