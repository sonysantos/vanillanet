import { identityFromSeed } from './identity.js';
import { validateOwnPost } from './posts.js';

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
