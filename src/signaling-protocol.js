export const SIGNALING_PROTOCOL = 'vanilla';
// Version 3 adds node presence for federation (PROJECT.md, Section 9.8).
export const SIGNALING_VERSION = 3;
export const MAX_SIGNALING_MESSAGE_BYTES = 64 * 1024;
export const MAX_SDP_BYTES = 48 * 1024;
export const MAX_ICE_CANDIDATE_BYTES = 4 * 1024;
export const MAX_SOCKET_BUFFERED_BYTES = 256 * 1024;
export const MAX_TARGET_SERVERS = 8;
export const MAX_CANDIDATES = 32;
export const MAX_CANDIDATE_EXCLUSIONS = 64;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const nodeIdPattern = /^sha256:[0-9a-f]{64}$/u;

function exactKeys(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

function assertValidUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new TypeError('Message contains invalid Unicode.');
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      throw new TypeError('Message contains invalid Unicode.');
    }
  }
}

function validateUnicodeTree(value) {
  if (typeof value === 'string') assertValidUnicode(value);
  else if (Array.isArray(value)) value.forEach(validateUnicodeTree);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assertValidUnicode(key);
      validateUnicodeTree(child);
    }
  }
}

function readJsonString(source, state) {
  const start = state.index;
  state.index += 1;
  let escaped = false;
  while (state.index < source.length) {
    const character = source[state.index];
    if (!escaped && character === '"') {
      state.index += 1;
      return JSON.parse(source.slice(start, state.index));
    }
    if (!escaped && character === '\\') escaped = true;
    else escaped = false;
    state.index += 1;
  }
  throw new TypeError('Message contains an unterminated JSON string.');
}

function skipWhitespace(source, state) {
  while (/\s/u.test(source[state.index] ?? '')) state.index += 1;
}

function scanJsonValue(source, state) {
  skipWhitespace(source, state);
  const character = source[state.index];
  if (character === '"') {
    readJsonString(source, state);
    return;
  }
  if (character === '{') {
    state.index += 1;
    skipWhitespace(source, state);
    const names = new Set();
    if (source[state.index] === '}') {
      state.index += 1;
      return;
    }
    while (state.index < source.length) {
      skipWhitespace(source, state);
      if (source[state.index] !== '"') throw new TypeError('Message contains malformed JSON.');
      const name = readJsonString(source, state);
      if (names.has(name)) throw new TypeError('Message contains duplicate JSON property names.');
      names.add(name);
      skipWhitespace(source, state);
      if (source[state.index] !== ':') throw new TypeError('Message contains malformed JSON.');
      state.index += 1;
      scanJsonValue(source, state);
      skipWhitespace(source, state);
      const separator = source[state.index++];
      if (separator === '}') return;
      if (separator !== ',') throw new TypeError('Message contains malformed JSON.');
    }
    throw new TypeError('Message contains malformed JSON.');
  }
  if (character === '[') {
    state.index += 1;
    skipWhitespace(source, state);
    if (source[state.index] === ']') {
      state.index += 1;
      return;
    }
    while (state.index < source.length) {
      scanJsonValue(source, state);
      skipWhitespace(source, state);
      const separator = source[state.index++];
      if (separator === ']') return;
      if (separator !== ',') throw new TypeError('Message contains malformed JSON.');
    }
    throw new TypeError('Message contains malformed JSON.');
  }
  const start = state.index;
  while (state.index < source.length && !/[\s,\]}]/u.test(source[state.index])) state.index += 1;
  if (state.index === start) throw new TypeError('Message contains malformed JSON.');
}

function rejectDuplicateProperties(source) {
  const state = { index: 0 };
  scanJsonValue(source, state);
  skipWhitespace(source, state);
  if (state.index !== source.length) throw new TypeError('Message contains trailing data.');
}

export function parseJsonMessage(data, maxBytes = MAX_SIGNALING_MESSAGE_BYTES) {
  const bytes = typeof data === 'string'
    ? encoder.encode(data)
    : data instanceof Uint8Array
      ? data
      : new Uint8Array(data);
  if (bytes.byteLength > maxBytes) throw new RangeError('Message exceeds its byte limit.');
  const source = decoder.decode(bytes);
  rejectDuplicateProperties(source);
  const message = JSON.parse(source);
  validateUnicodeTree(message);
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    throw new TypeError('Message must be a JSON object.');
  }
  return message;
}

export function parseSignalingMessage(data, isBinary = false, maxBytes = MAX_SIGNALING_MESSAGE_BYTES) {
  if (isBinary) throw new TypeError('Binary signaling messages are not supported.');
  const bytes = typeof data === 'string'
    ? encoder.encode(data)
    : data instanceof Uint8Array
      ? data
      : new Uint8Array(data);
  if (bytes.byteLength > maxBytes) {
    throw new RangeError('Signaling message exceeds 64 KiB.');
  }
  const message = parseJsonMessage(bytes, maxBytes);
  exactKeys(message, ['protocol', 'version', 'type', 'payload'], 'Signaling message');
  if (message.protocol !== SIGNALING_PROTOCOL || message.version !== SIGNALING_VERSION) {
    throw new TypeError('Signaling protocol or version is not supported.');
  }
  if (!message.payload || typeof message.payload !== 'object' || Array.isArray(message.payload)) {
    throw new TypeError('Signaling payload must be an object.');
  }
  if (typeof message.type !== 'string' || message.type.length === 0 || message.type.length > 64) {
    throw new TypeError('Signaling message type is invalid.');
  }
  return message;
}

export function signalingEnvelope(type, payload) {
  return { protocol: SIGNALING_PROTOCOL, version: SIGNALING_VERSION, type, payload };
}

export function utf8Length(value) {
  return encoder.encode(value).length;
}

export function validateSignalingPayload(message, authenticated = false, limits = {}) {
  const { type, payload } = message;
  if (!authenticated && type !== 'AUTH_INIT' && type !== 'AUTH_RESPONSE') {
    throw new TypeError('Authenticate before sending signaling messages.');
  }

  if (type === 'AUTH_INIT') {
    exactKeys(payload, ['node_id', 'public_key', 'client_nonce'], 'AUTH_INIT payload');
    if (!nodeIdPattern.test(payload.node_id) || typeof payload.public_key !== 'string' || payload.public_key.length > 128 ||
      typeof payload.client_nonce !== 'string' || payload.client_nonce.length > 64) {
      throw new TypeError('AUTH_INIT payload is invalid.');
    }
    return;
  }
  if (type === 'AUTH_RESPONSE') {
    exactKeys(payload, ['envelope'], 'AUTH_RESPONSE payload');
    return;
  }
  if (!authenticated) throw new TypeError('Authenticate before sending signaling messages.');

  if (type === 'SIGNAL') {
    // A node may add the servers named in the target's signed announcement,
    // so that its server can forward the signal to another site.
    const keys = ['target_node_id', 'kind', 'data'];
    if (Object.hasOwn(payload ?? {}, 'target_server_ids')) keys.push('target_server_ids');
    exactKeys(payload, keys, 'SIGNAL payload');
    if (!nodeIdPattern.test(payload.target_node_id) || !['offer', 'answer', 'ice'].includes(payload.kind)) {
      throw new TypeError('SIGNAL target or kind is invalid.');
    }
    if (Object.hasOwn(payload, 'target_server_ids') && (!Array.isArray(payload.target_server_ids) ||
      payload.target_server_ids.length > MAX_TARGET_SERVERS || !payload.target_server_ids.every((id) => typeof id === 'string' && nodeIdPattern.test(id)))) {
      throw new TypeError('SIGNAL target servers are invalid.');
    }
    if (payload.kind === 'offer' || payload.kind === 'answer') {
      exactKeys(payload.data, ['type', 'sdp'], 'SDP description');
      if (payload.data.type !== payload.kind || typeof payload.data.sdp !== 'string' ||
        utf8Length(payload.data.sdp) === 0 || utf8Length(payload.data.sdp) > (limits.sdpBytes ?? MAX_SDP_BYTES)) {
        throw new RangeError('SDP is invalid or exceeds 48 KiB.');
      }
      return;
    }
    const candidateKeys = ['candidate', 'sdpMid', 'sdpMLineIndex'];
    if (Object.hasOwn(payload.data ?? {}, 'usernameFragment')) candidateKeys.push('usernameFragment');
    exactKeys(payload.data, candidateKeys, 'ICE candidate');
    if (typeof payload.data.candidate !== 'string' || utf8Length(payload.data.candidate) > (limits.iceCandidateBytes ?? MAX_ICE_CANDIDATE_BYTES) ||
      !(payload.data.sdpMid === null || (typeof payload.data.sdpMid === 'string' && utf8Length(payload.data.sdpMid) <= 256)) ||
      !(payload.data.sdpMLineIndex === null || (Number.isSafeInteger(payload.data.sdpMLineIndex) && payload.data.sdpMLineIndex >= 0 && payload.data.sdpMLineIndex <= 255)) ||
      (Object.hasOwn(payload.data, 'usernameFragment') && !(payload.data.usernameFragment === null || (typeof payload.data.usernameFragment === 'string' && utf8Length(payload.data.usernameFragment) <= 256)))) {
      throw new RangeError('ICE candidate is invalid or exceeds its 4 KiB limit.');
    }
    return;
  }
  if (type === 'CANDIDATES_REQUEST') {
    exactKeys(payload, ['exclude_node_ids'], 'CANDIDATES_REQUEST payload');
    if (!Array.isArray(payload.exclude_node_ids) || payload.exclude_node_ids.length > MAX_CANDIDATE_EXCLUSIONS ||
      !payload.exclude_node_ids.every((id) => typeof id === 'string' && nodeIdPattern.test(id))) {
      throw new TypeError('CANDIDATES_REQUEST exclusions are invalid.');
    }
    return;
  }
  if (type === 'ANNOUNCE') {
    exactKeys(payload, ['announcement'], 'ANNOUNCE payload');
    if (!payload.announcement || typeof payload.announcement !== 'object' || Array.isArray(payload.announcement)) {
      throw new TypeError('ANNOUNCE announcement is invalid.');
    }
    return;
  }
  if (type === 'PING' || type === 'GOODBYE') {
    exactKeys(payload, [], `${type} payload`);
    return;
  }
  throw new TypeError('Signaling message type is not supported.');
}
