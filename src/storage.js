import canonicalize from 'canonicalize';

import { decryptBackup, encryptBackup } from './backup.js';
import { createIdentity, identityFromSeed } from './identity.js';
import { contentIdForText, normalizePostText, validateOwnPost } from './posts.js';

const DATABASE_NAME = 'vanilla-local';
const DATABASE_VERSION = 2;
export const DEFAULT_NETWORK_SETTINGS = Object.freeze({
  signalingUrl: 'ws://localhost:8787',
  serverId: 'vanilla-local',
  iceServers: [],
  autoConnect: true,
});
export const DEFAULT_NODE_SETTINGS = Object.freeze({
  maxConnections: 10,
  affinityShare: 0.7,
  retentionAgeWeight: 0.4,
  retentionLikesWeight: 0.25,
  retentionRepliesWeight: 0.2,
  retentionFlagsWeight: 0.15,
  temporaryStorageLimit: 1,
  minimumFlags: 100,
  reduceRatio: 1.1,
  suppressRatio: 2,
});

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function transactionResult(database, stores, mode, execute) {
  return new Promise((resolve, reject) => {
    let result;
    let transaction;
    let abortError;
    try {
      transaction = database.transaction(stores, mode);
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(abortError ?? transaction.error ?? new Error('IndexedDB transaction was aborted.'));
      transaction.onerror = () => reject(abortError ?? transaction.error ?? new Error('IndexedDB transaction failed.'));
      result = execute(transaction, {
        abort(error) {
          abortError = error;
          transaction.abort();
        },
        setResult(value) {
          result = value;
        },
      });
    } catch (error) {
      if (transaction) transaction.abort();
      reject(error);
    }
  });
}

export function openLocalDatabase({ indexedDB = globalThis.indexedDB, name = DATABASE_NAME } = {}) {
  if (!indexedDB) {
    return Promise.reject(new Error('IndexedDB is not available in this browser.'));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains('identity')) {
        database.createObjectStore('identity', { keyPath: 'key' });
      }
      if (!database.objectStoreNames.contains('posts')) {
        const posts = database.createObjectStore('posts', { keyPath: 'payload.post_id' });
        posts.createIndex('by_created_at', 'payload.created_at');
      }
      if (!database.objectStoreNames.contains('contents')) {
        database.createObjectStore('contents', { keyPath: 'content_id' });
      }
      if (!database.objectStoreNames.contains('settings')) {
        database.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error('Could not open local storage.'));
    request.onblocked = () => reject(new Error('Local storage upgrade is blocked by another open tab.'));
  });
}

export async function getLocalIdentity(database) {
  const record = await getLocalIdentityRecord(database);
  if (!record) return null;
  const verified = await identityFromSeed(record.privateSeed);
  if (verified.nodeId !== record.nodeId || verified.publicKey !== record.publicKey) {
    throw new Error('Stored node identity is inconsistent.');
  }
  return verified;
}

export function getLocalIdentityRecord(database) {
  return requestResult(database.transaction('identity').objectStore('identity').get('local'));
}

export async function saveLocalIdentity(database, identity, { autoCreated = false } = {}) {
  const verified = await identityFromSeed(identity.privateSeed);
  if (verified.nodeId !== identity.nodeId || verified.publicKey !== identity.publicKey) {
    throw new TypeError('Identity seed, public key, and node ID do not match.');
  }
  await transactionResult(database, ['identity'], 'readwrite', (transaction) => {
    transaction.objectStore('identity').put({ key: 'local', ...verified, autoCreated });
  });
}

export async function getOrCreateLocalIdentity(database) {
  const existing = await getLocalIdentity(database);
  if (existing) return existing;

  const candidate = await createIdentity();
  const record = await transactionResult(database, ['identity'], 'readwrite', (transaction, controls) => {
    const store = transaction.objectStore('identity');
    const request = store.get('local');
    request.onsuccess = () => {
      if (request.result) {
        controls.setResult(request.result);
      } else {
        const created = { key: 'local', ...candidate, autoCreated: true };
        store.put(created);
        controls.setResult(created);
      }
    };
  });
  const verified = await identityFromSeed(record.privateSeed);
  if (verified.nodeId !== record.nodeId || verified.publicKey !== record.publicKey) {
    throw new Error('Stored node identity is inconsistent.');
  }
  return verified;
}

function validateNetworkSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new TypeError('Network settings must be an object.');
  }
  const keys = Object.keys(settings).sort();
  const expected = ['autoConnect', 'iceServers', 'serverId', 'signalingUrl'].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new TypeError('Network settings contain unsupported or missing fields.');
  }
  if (typeof settings.autoConnect !== 'boolean') throw new TypeError('autoConnect must be a boolean.');
  if (typeof settings.signalingUrl !== 'string' || settings.signalingUrl.length > 2048) {
    throw new TypeError('Signaling URL is invalid.');
  }
  const url = new URL(settings.signalingUrl);
  if (!['ws:', 'wss:'].includes(url.protocol) ||
    (url.protocol === 'ws:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new TypeError('Signaling URL must use ws:// locally or wss:// remotely.');
  }
  if (typeof settings.serverId !== 'string' || settings.serverId.length === 0 ||
    new TextEncoder().encode(settings.serverId).length > 128) {
    throw new TypeError('Server ID must contain 1 to 128 UTF-8 bytes.');
  }
  if (!Array.isArray(settings.iceServers) || settings.iceServers.length > 8) {
    throw new TypeError('At most 8 ICE server entries may be saved.');
  }
  if (new TextEncoder().encode(JSON.stringify(settings.iceServers)).length > 16 * 1024) {
    throw new RangeError('ICE server settings exceed 16 KiB.');
  }
  for (const iceServer of settings.iceServers) {
    if (!iceServer || typeof iceServer !== 'object' || Array.isArray(iceServer)) {
      throw new TypeError('Each ICE server must be an object.');
    }
    const allowed = new Set(['urls', 'username', 'credential', 'credentialType']);
    if (Object.keys(iceServer).some((key) => !allowed.has(key)) ||
      !(typeof iceServer.urls === 'string' || (Array.isArray(iceServer.urls) && iceServer.urls.length > 0 &&
        iceServer.urls.length <= 8 && iceServer.urls.every((value) => typeof value === 'string')))) {
      throw new TypeError('ICE server settings are invalid.');
    }
    for (const key of ['username', 'credential', 'credentialType']) {
      if (iceServer[key] !== undefined && typeof iceServer[key] !== 'string') {
        throw new TypeError(`ICE server ${key} must be a string.`);
      }
    }
    if ((iceServer.username?.length ?? 0) > 1024 || (iceServer.credential?.length ?? 0) > 2048 ||
      ![undefined, 'password', 'oauth'].includes(iceServer.credentialType)) {
      throw new TypeError('ICE server credentials or credential type are invalid.');
    }
  }
  return {
    signalingUrl: url.href,
    serverId: settings.serverId,
    iceServers: structuredClone(settings.iceServers),
    autoConnect: settings.autoConnect,
  };
}

export async function getNetworkSettings(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('network'));
  if (!record) return { ...DEFAULT_NETWORK_SETTINGS, iceServers: [] };
  const { key: _key, ...settings } = record;
  return validateNetworkSettings(settings);
}

export async function saveNetworkSettings(database, settings) {
  const validated = validateNetworkSettings(settings);
  await transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').put({ key: 'network', ...validated });
  });
  return validated;
}

function validateNodeSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
    Object.keys(settings).sort().join(',') !== Object.keys(DEFAULT_NODE_SETTINGS).sort().join(',')) {
    throw new TypeError('Node settings contain unsupported or missing fields.');
  }
  const bounds = {
    maxConnections: [1, 50],
    affinityShare: [0, 1],
    retentionAgeWeight: [0, 1],
    retentionLikesWeight: [0, 1],
    retentionRepliesWeight: [0, 1],
    retentionFlagsWeight: [0, 1],
    temporaryStorageLimit: [0, 100],
    minimumFlags: [0, 1000],
    reduceRatio: [0, 5],
    suppressRatio: [0, 5],
  };
  for (const [key, [minimum, maximum]] of Object.entries(bounds)) {
    if (typeof settings[key] !== 'number' || !Number.isFinite(settings[key]) ||
      settings[key] < minimum || settings[key] > maximum) {
      throw new RangeError(`${key} must be between ${minimum} and ${maximum}.`);
    }
  }
  return { ...settings };
}

export async function getNodeSettings(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('node'));
  if (!record) return { ...DEFAULT_NODE_SETTINGS };
  const { key: _key, ...settings } = record;
  return validateNodeSettings(settings);
}

export async function saveNodeSettings(database, settings) {
  const validated = validateNodeSettings(settings);
  await transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').put({ key: 'node', ...validated });
  });
  return validated;
}

export async function saveOwnPost(database, signedPost, text) {
  const identity = await getLocalIdentity(database);
  if (!identity) throw new Error('Create a node identity before publishing posts.');
  if (!(await validateOwnPost(identity, signedPost, text))) {
    throw new TypeError('Post content or signature is invalid for this node.');
  }

  await transactionResult(database, ['identity', 'posts', 'contents'], 'readwrite', (transaction, controls) => {
    const identityRequest = transaction.objectStore('identity').get('local');
    identityRequest.onsuccess = () => {
      const current = identityRequest.result;
      if (!current || current.nodeId !== identity.nodeId || current.publicKey !== identity.publicKey ||
        current.privateSeed !== identity.privateSeed) {
        controls.abort(new Error('The local node identity changed before the post could be saved.'));
        return;
      }
      transaction.objectStore('posts').add(signedPost);
      transaction.objectStore('contents').put({
        content_id: signedPost.payload.content_id,
        text,
      });
    };
  });
}

export async function listOwnPosts(database) {
  const posts = await requestResult(database.transaction('posts').objectStore('posts').getAll());
  return posts.sort((left, right) => {
    const timeOrder = right.payload.created_at.localeCompare(left.payload.created_at);
    return timeOrder || right.payload.post_id.localeCompare(left.payload.post_id);
  });
}

export async function getPostText(database, contentId) {
  const record = await requestResult(database.transaction('contents').objectStore('contents').get(contentId));
  return record?.text ?? null;
}

export async function exportLocalBackup(database, passphrase) {
  const identity = await getLocalIdentity(database);
  if (!identity) throw new Error('Create a node identity before exporting a backup.');
  const [posts, contents] = await Promise.all([
    requestResult(database.transaction('posts').objectStore('posts').getAll()),
    requestResult(database.transaction('contents').objectStore('contents').getAll()),
  ]);
  return encryptBackup({
    format: 'vanilla-local-data',
    version: 1,
    identity,
    posts,
    contents,
  }, passphrase);
}

function assertExactKeys(value, expected, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} is invalid.`);
  }
  const keys = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  if (keys.length !== sortedExpected.length || keys.some((key, index) => key !== sortedExpected[index])) {
    throw new TypeError(`${label} contains unsupported or missing fields.`);
  }
}

function validateBackupData(data) {
  assertExactKeys(data, ['format', 'version', 'identity', 'posts', 'contents'], 'Backup data');
  if (
    data.format !== 'vanilla-local-data' ||
    data.version !== 1 ||
    !Array.isArray(data.posts) ||
    !Array.isArray(data.contents)
  ) {
    throw new TypeError('Backup data format is not supported.');
  }
  assertExactKeys(data.identity, ['nodeId', 'publicKey', 'privateSeed'], 'Backup identity');
}

async function validateBackupRecords(data) {
  validateBackupData(data);
  if (data.posts.length > 10_000 || data.contents.length > 10_000) {
    throw new RangeError('Backup may contain at most 10,000 posts and content records.');
  }
  const identity = await identityFromSeed(data.identity.privateSeed);
  if (identity.nodeId !== data.identity.nodeId || identity.publicKey !== data.identity.publicKey) {
    throw new TypeError('Backup identity is inconsistent.');
  }

  const contentById = new Map();
  for (const content of data.contents) {
    assertExactKeys(content, ['content_id', 'text'], 'Backup content');
    if (typeof content.content_id !== 'string' || typeof content.text !== 'string') {
      throw new TypeError('Backup content is invalid.');
    }
    const normalized = normalizePostText(content.text);
    if (
      normalized !== content.text ||
      normalized.length === 0 ||
      Array.from(normalized).length > 255 ||
      await contentIdForText(normalized) !== content.content_id ||
      contentById.has(content.content_id)
    ) {
      throw new TypeError('Backup content does not match its content ID.');
    }
    contentById.set(content.content_id, content.text);
  }

  const postIds = new Set();
  const referencedContentIds = new Set();
  for (const post of data.posts) {
    const contentId = post?.payload?.content_id;
    if (
      typeof contentId !== 'string' ||
      !contentById.has(contentId) ||
      postIds.has(post?.payload?.post_id) ||
      !(await validateOwnPost(identity, post, contentById.get(contentId)))
    ) {
      throw new TypeError('Backup contains a duplicate, invalid, or unverifiable post.');
    }
    postIds.add(post.payload.post_id);
    referencedContentIds.add(contentId);
  }
  if (referencedContentIds.size !== contentById.size) {
    throw new TypeError('Backup contains unreferenced content.');
  }

  return { identity, contentById };
}

function sameJsonValue(left, right) {
  return canonicalize(left) === canonicalize(right);
}

function mergeBackupData(database, identity, posts, contents, allowReplaceAutoCreatedIdentity) {
  return new Promise((resolve, reject) => {
    let transaction;
    let abortError;
    try {
      transaction = database.transaction(['identity', 'posts', 'contents'], 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(abortError ?? transaction.error ?? new Error('Backup import failed.'));
      transaction.onabort = () => reject(abortError ?? transaction.error ?? new Error('Backup import was aborted.'));

      const abort = (error) => {
        if (abortError) return;
        abortError = error;
        transaction.abort();
      };

      const identityStore = transaction.objectStore('identity');
      const identityRequest = identityStore.get('local');
      identityRequest.onerror = () => abort(identityRequest.error ?? new Error('Could not read the local identity.'));
      identityRequest.onsuccess = () => {
        const existingIdentity = identityRequest.result;
        const isDifferentIdentity = existingIdentity && (
          existingIdentity.nodeId !== identity.nodeId ||
          existingIdentity.publicKey !== identity.publicKey ||
          existingIdentity.privateSeed !== identity.privateSeed
        );
        const applyRecords = () => {
          const contentStore = transaction.objectStore('contents');
          for (const content of contents) {
            const request = contentStore.get(content.content_id);
            request.onerror = () => abort(request.error ?? new Error('Could not check existing content.'));
            request.onsuccess = () => {
              if (request.result && request.result.text !== content.text) {
                abort(new Error('A local content ID conflicts with the backup. Import was not applied.'));
              } else if (!request.result) {
                contentStore.put(content);
              }
            };
          }

          const postStore = transaction.objectStore('posts');
          for (const post of posts) {
            const request = postStore.get(post.payload.post_id);
            request.onerror = () => abort(request.error ?? new Error('Could not check existing posts.'));
            request.onsuccess = () => {
              if (request.result && !sameJsonValue(request.result, post)) {
                abort(new Error('A local post ID conflicts with the backup. Import was not applied.'));
              } else if (!request.result) {
                postStore.add(post);
              }
            }
          };
        };

        const acceptIdentity = () => {
          if (!existingIdentity || isDifferentIdentity) identityStore.put({ key: 'local', ...identity });
          applyRecords();
        };

        if (!isDifferentIdentity) {
          acceptIdentity();
          return;
        }
        if (!allowReplaceAutoCreatedIdentity || existingIdentity.autoCreated !== true) {
          abort(new Error('This browser already has a different node identity. Import was not applied.'));
          return;
        }

        let countsRead = 0;
        let existingPostCount;
        let existingContentCount;
        const verifyEmptyAutoIdentity = () => {
          countsRead += 1;
          if (countsRead !== 2) return;
          if (existingPostCount !== 0 || existingContentCount !== 0) {
            abort(new Error('The automatically created identity already has local data and cannot be replaced.'));
            return;
          }
          acceptIdentity();
        };
        const postCountRequest = transaction.objectStore('posts').count();
        postCountRequest.onerror = () => abort(postCountRequest.error ?? new Error('Could not check local posts.'));
        postCountRequest.onsuccess = () => {
          existingPostCount = postCountRequest.result;
          verifyEmptyAutoIdentity();
        };
        const contentCountRequest = transaction.objectStore('contents').count();
        contentCountRequest.onerror = () => abort(contentCountRequest.error ?? new Error('Could not check local content.'));
        contentCountRequest.onsuccess = () => {
          existingContentCount = contentCountRequest.result;
          verifyEmptyAutoIdentity();
        };
      };
    } catch (error) {
      if (transaction) transaction.abort();
      reject(error);
    }
  });
}

export async function importLocalBackup(database, serialized, passphrase) {
  const data = await decryptBackup(serialized, passphrase);
  const { identity } = await validateBackupRecords(data);
  const currentIdentity = await getLocalIdentity(database);
  let allowReplaceAutoCreatedIdentity = false;
  if (currentIdentity && (
    currentIdentity.nodeId !== identity.nodeId ||
    currentIdentity.publicKey !== identity.publicKey ||
    currentIdentity.privateSeed !== identity.privateSeed
  )) {
    const currentRecord = await getLocalIdentityRecord(database);
    if (currentRecord?.autoCreated !== true) {
      throw new Error('This browser already has a different node identity. Import was not applied.');
    }
    allowReplaceAutoCreatedIdentity = true;
  }
  await mergeBackupData(database, identity, data.posts, data.contents, allowReplaceAutoCreatedIdentity);
  return identity;
}
