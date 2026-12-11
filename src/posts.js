import { base32 } from 'multiformats/bases/base32';
import { CID } from 'multiformats/cid';
import * as raw from 'multiformats/codecs/raw';
import { sha256 } from 'multiformats/hashes/sha2';

import { deriveNodeId, signEnvelope, verifyEnvelope } from './identity.js';

const MAX_POST_CODE_POINTS = 255;
const encoder = new TextEncoder();

export function normalizePostText(text) {
  if (typeof text !== 'string') {
    throw new TypeError('Post text must be a string.');
  }
  return text.replace(/\r\n?/gu, '\n').normalize('NFC');
}

export function countPostCodePoints(text) {
  return Array.from(normalizePostText(text)).length;
}

// Returns the longest start of `inserted` that keeps a post within the length
// limit when placed between `before` and `after`.
export function fitPostInsertion(before, inserted, after) {
  // The cut leaves room for characters that normalization combines.
  const points = Array.from(normalizePostText(inserted).slice(0, 8 * MAX_POST_CODE_POINTS));
  const fits = (length) => countPostCodePoints(before + points.slice(0, length).join('') + after) <= MAX_POST_CODE_POINTS;
  let length = points.length;
  while (length > 0 && !fits(length)) length -= 1;
  return points.slice(0, length).join('');
}

export async function contentIdForText(text) {
  const normalized = normalizePostText(text);
  const bytes = encoder.encode(normalized);
  const digest = await sha256.digest(bytes);
  return CID.createV1(raw.code, digest).toString(base32);
}

export async function createPost(identity, text, {
  createdAt = new Date().toISOString(),
  postId = globalThis.crypto.randomUUID(),
  answerTo = null,
} = {}) {
  const normalizedText = normalizePostText(text);
  if (normalizedText.length === 0) {
    throw new TypeError('Post text must not be empty.');
  }

  const codePoints = Array.from(normalizedText).length;
  if (codePoints > MAX_POST_CODE_POINTS) {
    throw new RangeError(`Posts may contain at most ${MAX_POST_CODE_POINTS} Unicode code points.`);
  }
  if (typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
    throw new TypeError('Post creation time must be a valid timestamp.');
  }
  if (typeof postId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(postId)) {
    throw new TypeError('Post ID must be a UUIDv4.');
  }
  if (answerTo !== null && (typeof answerTo !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(answerTo))) {
    throw new TypeError('Reply target must be a post UUIDv4.');
  }
  if (answerTo !== null && answerTo.toLowerCase() === postId.toLowerCase()) {
    throw new TypeError('A post cannot reply to itself.');
  }

  const contentId = await contentIdForText(normalizedText);
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: 'post',
    payload: {
      post_id: postId.toLowerCase(),
      content_id: contentId,
      author: identity.nodeId,
      created_at: new Date(createdAt).toISOString(),
      answer_to: answerTo?.toLowerCase() ?? null,
    },
  });
}

export async function validatePost(publicKey, signedPost, text) {
  const expectedPayloadKeys = ['answer_to', 'author', 'content_id', 'created_at', 'post_id'];
  const payloadKeys = Object.keys(signedPost?.payload ?? {}).sort();
  if (
    signedPost?.protocol !== 'vanilla' ||
    signedPost?.version !== 1 ||
    signedPost?.type !== 'post' ||
    payloadKeys.length !== expectedPayloadKeys.length ||
    payloadKeys.some((key, index) => key !== expectedPayloadKeys[index]) ||
    typeof signedPost?.payload?.author !== 'string' || !/^sha256:[0-9a-f]{64}$/u.test(signedPost.payload.author) ||
    !(signedPost?.payload?.answer_to === null || (typeof signedPost?.payload?.answer_to === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(signedPost.payload.answer_to) &&
      signedPost.payload.answer_to === signedPost.payload.answer_to.toLowerCase())) ||
    typeof signedPost?.payload?.post_id !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(signedPost.payload.post_id) ||
    signedPost.payload.post_id !== signedPost.payload.post_id.toLowerCase() ||
    typeof signedPost?.payload?.content_id !== 'string'
  ) {
    return false;
  }

  if (typeof signedPost.payload.created_at !== 'string') return false;
  const parsedDate = Date.parse(signedPost.payload.created_at);
  if (!Number.isFinite(parsedDate) || new Date(parsedDate).toISOString() !== signedPost.payload.created_at) return false;

  let normalizedText;
  try {
    normalizedText = normalizePostText(text);
    if (
      normalizedText !== text ||
      normalizedText.length === 0 ||
      Array.from(normalizedText).length > MAX_POST_CODE_POINTS
    ) return false;
    if (await contentIdForText(normalizedText) !== signedPost.payload.content_id) return false;
    if (await deriveNodeId(publicKey) !== signedPost.payload.author) return false;
    return await verifyEnvelope(publicKey, signedPost);
  } catch {
    return false;
  }
}

export async function validateOwnPost(identity, signedPost, text) {
  return signedPost?.payload?.author === identity.nodeId &&
    validatePost(identity.publicKey, signedPost, text);
}
