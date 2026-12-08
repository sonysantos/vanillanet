import sodium from 'libsodium-wrappers-sumo';

import { decodeBase64Url, encodeBase64Url } from './identity.js';

const FORMAT_NAME = 'vanilla-backup';
const FORMAT_VERSION = 1;
const KDF_NAME = 'argon2id13';
const CIPHER_NAME = 'xsalsa20-poly1305';
const KDF_OPSLIMIT = 2;
const KDF_MEMLIMIT = 64 * 1024 * 1024;
export const MAX_BACKUP_FILE_BYTES = 32 * 1024 * 1024;
const MAX_BACKUP_DATA_BYTES = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

let sodiumReady;

function ready() {
  sodiumReady ??= sodium.ready;
  return sodiumReady;
}

function assertPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new TypeError('Enter the backup passphrase.');
  }
  const bytes = encoder.encode(passphrase);
  if (bytes.length > 4096) {
    throw new RangeError('Backup passphrases may not exceed 4096 UTF-8 bytes.');
  }
  return bytes;
}

function assertExactKeys(value, expected, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  const keys = Object.keys(value).sort();
  const expectedKeys = [...expected].sort();
  if (keys.length !== expectedKeys.length || keys.some((key, index) => key !== expectedKeys[index])) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

function deriveKey(passwordBytes, salt) {
  return sodium.crypto_pwhash(
    sodium.crypto_secretbox_KEYBYTES,
    passwordBytes,
    salt,
    KDF_OPSLIMIT,
    KDF_MEMLIMIT,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
}

export async function encryptBackup(data, passphrase) {
  await ready();
  const passwordBytes = assertPassphrase(passphrase);
  let plaintext;
  let salt;
  let nonce;
  let key;
  try {
    const json = JSON.stringify(data);
    if (typeof json !== 'string') throw new TypeError('Backup data must be a JSON value.');
    plaintext = encoder.encode(json);
    if (plaintext.length > MAX_BACKUP_DATA_BYTES) {
      throw new RangeError('Backup data exceeds the 16 MiB limit.');
    }

    salt = sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES);
    nonce = sodium.randombytes_buf(sodium.crypto_secretbox_NONCEBYTES);
    key = deriveKey(passwordBytes, salt);
    const ciphertext = sodium.crypto_secretbox_easy(plaintext, nonce, key);
    const backup = {
      format: FORMAT_NAME,
      version: FORMAT_VERSION,
      kdf: KDF_NAME,
      opslimit: KDF_OPSLIMIT,
      memlimit: KDF_MEMLIMIT,
      cipher: CIPHER_NAME,
      salt: encodeBase64Url(salt),
      nonce: encodeBase64Url(nonce),
      ciphertext: encodeBase64Url(ciphertext),
    };
    const serialized = JSON.stringify(backup);
    if (encoder.encode(serialized).length > MAX_BACKUP_FILE_BYTES) {
      throw new RangeError('Encrypted backup exceeds the 32 MiB file limit.');
    }
    return serialized;
  } finally {
    sodium.memzero(passwordBytes);
    if (plaintext) sodium.memzero(plaintext);
    if (key) sodium.memzero(key);
    if (salt) sodium.memzero(salt);
    if (nonce) sodium.memzero(nonce);
  }
}

export async function decryptBackup(serialized, passphrase) {
  await ready();
  if (typeof serialized !== 'string' || encoder.encode(serialized).length > MAX_BACKUP_FILE_BYTES) {
    throw new TypeError('Backup file is invalid or exceeds the 32 MiB limit.');
  }

  let backup;
  try {
    backup = JSON.parse(serialized);
  } catch {
    throw new TypeError('Backup file is not valid JSON.');
  }
  assertExactKeys(
    backup,
    ['format', 'version', 'kdf', 'opslimit', 'memlimit', 'cipher', 'salt', 'nonce', 'ciphertext'],
    'Backup header',
  );
  if (
    backup.format !== FORMAT_NAME ||
    backup.version !== FORMAT_VERSION ||
    backup.kdf !== KDF_NAME ||
    backup.opslimit !== KDF_OPSLIMIT ||
    backup.memlimit !== KDF_MEMLIMIT ||
    backup.cipher !== CIPHER_NAME
  ) {
    throw new TypeError('Backup format or cryptographic parameters are not supported.');
  }

  const salt = decodeBase64Url(backup.salt, sodium.crypto_pwhash_SALTBYTES);
  const nonce = decodeBase64Url(backup.nonce, sodium.crypto_secretbox_NONCEBYTES);
  const ciphertext = decodeBase64Url(backup.ciphertext);
  if (
    ciphertext.length <= sodium.crypto_secretbox_MACBYTES ||
    ciphertext.length > MAX_BACKUP_DATA_BYTES + sodium.crypto_secretbox_MACBYTES
  ) {
    throw new TypeError('Backup ciphertext has an invalid size.');
  }

  const passwordBytes = assertPassphrase(passphrase);
  let key;
  let plaintext;
  try {
    key = deriveKey(passwordBytes, salt);
    try {
      plaintext = sodium.crypto_secretbox_open_easy(ciphertext, nonce, key);
    } catch {
      throw new Error('Backup password is incorrect or the file is damaged.');
    }

    try {
      return JSON.parse(decoder.decode(plaintext));
    } catch {
      throw new Error('Backup password is incorrect or the file is damaged.');
    }
  } finally {
    sodium.memzero(passwordBytes);
    if (key) sodium.memzero(key);
    if (plaintext) sodium.memzero(plaintext);
    sodium.memzero(salt);
    sodium.memzero(nonce);
    sodium.memzero(ciphertext);
  }
}
