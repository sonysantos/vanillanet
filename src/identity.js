import canonicalize from 'canonicalize';
import sodium from 'libsodium-wrappers-sumo';

const PROTOCOL_NAME = 'vanilla';
const PROTOCOL_VERSION = 1;
const PUBLIC_KEY_BYTES = 32;
const PRIVATE_SEED_BYTES = 32;
const SIGNATURE_BYTES = 64;
const encoder = new TextEncoder();

let sodiumReady;

function ready() {
  sodiumReady ??= sodium.ready;
  return sodiumReady;
}

function assertPlainObject(value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object.`);
  }
}

function assertValidUnicode(value, label) {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new TypeError(`${label} contains invalid Unicode.`);
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      throw new TypeError(`${label} contains invalid Unicode.`);
    }
  }
}

function assertJsonValue(value, label = 'payload', ancestors = new Set()) {
  if (value === null || typeof value === 'boolean') return;

  if (typeof value === 'string') {
    assertValidUnicode(value, label);
    return;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
      throw new TypeError(`${label} contains a number outside the supported JSON range.`);
    }
    return;
  }

  if (typeof value !== 'object') {
    throw new TypeError(`${label} contains a value that is not valid JSON.`);
  }

  if (ancestors.has(value)) {
    throw new TypeError(`${label} must not contain circular references.`);
  }

  ancestors.add(value);
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertJsonValue(item, `${label}[${index}]`, ancestors));
  } else {
    assertPlainObject(value, label);
    for (const [key, item] of Object.entries(value)) {
      assertValidUnicode(key, `${label} property name`);
      assertJsonValue(item, `${label}.${key}`, ancestors);
    }
  }
  ancestors.delete(value);
}

function toUint8Array(value, label) {
  if (!(value instanceof Uint8Array)) {
    throw new TypeError(`${label} must be a Uint8Array or Base64url string.`);
  }
  return new Uint8Array(value);
}

export function encodeBase64Url(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Value must be a Uint8Array.');
  }

  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

export function decodeBase64Url(value, expectedLength) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/u.test(value) || value.length % 4 === 1) {
    throw new TypeError('Value must be unpadded Base64url.');
  }

  let binary;
  try {
    const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
    binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  } catch {
    throw new TypeError('Value must be valid Base64url.');
  }

  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (encodeBase64Url(bytes) !== value) {
    throw new TypeError('Value must use canonical unpadded Base64url encoding.');
  }
  if (expectedLength !== undefined && bytes.length !== expectedLength) {
    throw new TypeError(`Value must contain exactly ${expectedLength} bytes.`);
  }
  return bytes;
}

function publicKeyBytes(publicKey) {
  return typeof publicKey === 'string'
    ? decodeBase64Url(publicKey, PUBLIC_KEY_BYTES)
    : toUint8Array(publicKey, 'Public key');
}

export async function deriveNodeId(publicKey) {
  const keyBytes = publicKeyBytes(publicKey);
  if (keyBytes.length !== PUBLIC_KEY_BYTES) {
    throw new TypeError(`Public key must contain exactly ${PUBLIC_KEY_BYTES} bytes.`);
  }
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto SHA-256 is unavailable in this environment.');
  }
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', keyBytes));
  return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function privateSeedBytes(seed) {
  return typeof seed === 'string'
    ? decodeBase64Url(seed, PRIVATE_SEED_BYTES)
    : toUint8Array(seed, 'Private key seed');
}

export async function identityFromSeed(seed) {
  await ready();
  const seedBytes = privateSeedBytes(seed);
  try {
    if (seedBytes.length !== PRIVATE_SEED_BYTES) {
      throw new TypeError(`Private key seed must contain exactly ${PRIVATE_SEED_BYTES} bytes.`);
    }
    const keyPair = sodium.crypto_sign_seed_keypair(seedBytes);
    return {
      nodeId: await deriveNodeId(keyPair.publicKey),
      publicKey: encodeBase64Url(keyPair.publicKey),
      privateSeed: encodeBase64Url(seedBytes),
    };
  } finally {
    sodium.memzero(seedBytes);
  }
}

export async function createIdentity() {
  await ready();
  const seed = sodium.randombytes_buf(PRIVATE_SEED_BYTES);
  try {
    return await identityFromSeed(seed);
  } finally {
    sodium.memzero(seed);
  }
}

function unsignedEnvelope(envelope) {
  assertPlainObject(envelope, 'Envelope');
  const keys = Object.keys(envelope).sort();
  const expectedKeys = ['payload', 'protocol', 'type', 'version'];
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw new TypeError('Envelope must contain exactly protocol, version, type, and payload.');
  }
  if (envelope.protocol !== PROTOCOL_NAME || envelope.version !== PROTOCOL_VERSION) {
    throw new TypeError('Envelope protocol or version is not supported.');
  }
  if (typeof envelope.type !== 'string' || envelope.type.length === 0) {
    throw new TypeError('Envelope type must be a non-empty string.');
  }
  assertValidUnicode(envelope.type, 'Envelope type');
  assertPlainObject(envelope.payload, 'Envelope payload');
  assertJsonValue(envelope.payload);
  return {
    protocol: envelope.protocol,
    version: envelope.version,
    type: envelope.type,
    payload: envelope.payload,
  };
}

function canonicalBytes(envelope) {
  const canonical = canonicalize(envelope);
  if (typeof canonical !== 'string') {
    throw new TypeError('Envelope could not be canonicalized as JCS JSON.');
  }
  return encoder.encode(canonical);
}

async function validateIdentity(identity) {
  assertPlainObject(identity, 'Identity');
  const seed = decodeBase64Url(identity.privateSeed, PRIVATE_SEED_BYTES);
  let keyPair;
  try {
    const claimedPublicKey = decodeBase64Url(identity.publicKey, PUBLIC_KEY_BYTES);
    keyPair = sodium.crypto_sign_seed_keypair(seed);
    const derivedNodeId = await deriveNodeId(keyPair.publicKey);
    if (
      !sodium.memcmp(keyPair.publicKey, claimedPublicKey) ||
      identity.nodeId !== derivedNodeId
    ) {
      throw new TypeError('Identity seed, public key, and node ID do not match.');
    }
    return keyPair;
  } catch (error) {
    if (keyPair) sodium.memzero(keyPair.privateKey);
    throw error;
  } finally {
    sodium.memzero(seed);
  }
}

export async function signEnvelope(identity, envelope) {
  await ready();
  const unsigned = unsignedEnvelope(envelope);
  const keyPair = await validateIdentity(identity);
  try {
    const signature = sodium.crypto_sign_detached(canonicalBytes(unsigned), keyPair.privateKey);
    return { ...unsigned, signature: encodeBase64Url(signature) };
  } finally {
    sodium.memzero(keyPair.privateKey);
  }
}

export async function verifyEnvelope(publicKey, envelope) {
  await ready();
  try {
    assertPlainObject(envelope, 'Signed envelope');
    const { signature, ...unsigned } = envelope;
    if (Object.keys(envelope).length !== 5 || typeof signature !== 'string') return false;
    const normalized = unsignedEnvelope(unsigned);
    const signatureBytes = decodeBase64Url(signature, SIGNATURE_BYTES);
    const keyBytes = publicKeyBytes(publicKey);
    return sodium.crypto_sign_verify_detached(signatureBytes, canonicalBytes(normalized), keyBytes);
  } catch {
    return false;
  }
}
