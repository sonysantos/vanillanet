import canonicalize from 'canonicalize';

import { decryptBackup, encryptBackup } from './backup.js';
import { identityFromSeed } from './identity.js';
import { contentIdForText, normalizePostText, validateOwnPost } from './posts.js';

const DATABASE_NAME = 'vanilla-local';
const DATABASE_VERSION = 1;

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
    try {
      transaction = database.transaction(stores, mode);
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction was aborted.'));
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed.'));
      result = execute(transaction);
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
  const record = await requestResult(database.transaction('identity').objectStore('identity').get('local'));
  if (!record) return null;
  const verified = await identityFromSeed(record.privateSeed);
  if (verified.nodeId !== record.nodeId || verified.publicKey !== record.publicKey) {
    throw new Error('Stored node identity is inconsistent.');
  }
  return verified;
}

export async function saveLocalIdentity(database, identity) {
  const verified = await identityFromSeed(identity.privateSeed);
  if (verified.nodeId !== identity.nodeId || verified.publicKey !== identity.publicKey) {
    throw new TypeError('Identity seed, public key, and node ID do not match.');
  }
  await transactionResult(database, ['identity'], 'readwrite', (transaction) => {
    transaction.objectStore('identity').put({ key: 'local', ...verified });
  });
}

export async function saveOwnPost(database, signedPost, text) {
  const identity = await getLocalIdentity(database);
  if (!identity) throw new Error('Create a node identity before publishing posts.');
  if (!(await validateOwnPost(identity, signedPost, text))) {
    throw new TypeError('Post content or signature is invalid for this node.');
  }

  await transactionResult(database, ['posts', 'contents'], 'readwrite', (transaction) => {
    transaction.objectStore('posts').add(signedPost);
    transaction.objectStore('contents').put({
      content_id: signedPost.payload.content_id,
      text,
    });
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

function mergeBackupData(database, identity, posts, contents) {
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
        if (existingIdentity && (
          existingIdentity.nodeId !== identity.nodeId ||
          existingIdentity.publicKey !== identity.publicKey ||
          existingIdentity.privateSeed !== identity.privateSeed
        )) {
          abort(new Error('This browser already has a different node identity. Import was not applied.'));
          return;
        }
        if (!existingIdentity) identityStore.put({ key: 'local', ...identity });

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
          };
        }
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
  if (currentIdentity && (
    currentIdentity.nodeId !== identity.nodeId ||
    currentIdentity.publicKey !== identity.publicKey ||
    currentIdentity.privateSeed !== identity.privateSeed
  )) {
    throw new Error('This browser already has a different node identity. Import was not applied.');
  }
  await mergeBackupData(database, identity, data.posts, data.contents);
  return identity;
}
