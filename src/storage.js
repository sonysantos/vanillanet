import canonicalize from 'canonicalize';

import { decryptBackup, encryptBackup } from './backup.js';
import { createIdentity, deriveNodeId, identityFromSeed } from './identity.js';
import { contentIdForText, normalizePostText, validateOwnPost, validatePost } from './posts.js';
import { MAX_KNOWN_SERVERS, isRelayableAnnouncement, isServerId, normalizeSignalingEndpoint } from './discovery.js';
import { validateInteractionEvent } from './events.js';
import { MAX_BLOCKED_AUTHORS, normalizeBlockedWords } from './moderation.js';

const DATABASE_NAME = 'vanilla-local';
const DATABASE_VERSION = 4;
export const DEFAULT_NETWORK_SETTINGS = Object.freeze({
  servers: Object.freeze([Object.freeze({
    url: 'ws://localhost:8787/', serverId: '', source: 'builtin', lastConnectedAt: null, failures: 0, announcement: null,
  })]),
  ignoredServerIds: Object.freeze([]),
  maxServers: 3,
  iceServers: [],
  autoConnect: true,
});
export const MAX_IGNORED_SERVERS = 64;
const SERVER_SOURCES = ['builtin', 'manual', 'discovered'];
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
      if (!database.objectStoreNames.contains('received-posts')) {
        database.createObjectStore('received-posts', { keyPath: 'payload.post_id' }).createIndex('by_created_at', 'payload.created_at');
      }
      if (!database.objectStoreNames.contains('received-contents')) {
        database.createObjectStore('received-contents', { keyPath: 'content_id' });
      }
      if (!database.objectStoreNames.contains('events')) {
        const events = database.createObjectStore('events', { keyPath: 'payload.event_id' });
        events.createIndex('by_target_post', 'payload.target_post_id');
        events.createIndex('by_author_target', ['payload.author', 'payload.target_post_id']);
      }
      if (!database.objectStoreNames.contains('peer-identities')) {
        database.createObjectStore('peer-identities', { keyPath: 'node_id' });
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

function validateServer(server) {
  if (!server || typeof server !== 'object' || Array.isArray(server) ||
    Object.keys(server).sort().join(',') !== 'announcement,failures,lastConnectedAt,serverId,source,url') {
    throw new TypeError('Signaling server entry contains unsupported or missing fields.');
  }
  if (typeof server.serverId !== 'string' || (server.serverId !== '' && !isServerId(server.serverId))) {
    throw new TypeError('Server ID must be empty or a sha256: identifier derived from the server key.');
  }
  if (server.announcement !== null && !(isRelayableAnnouncement(server.announcement) && server.announcement.payload)) {
    throw new TypeError('Server announcement is invalid.');
  }
  if (!SERVER_SOURCES.includes(server.source) || !Number.isSafeInteger(server.failures) || server.failures < 0 ||
    (server.lastConnectedAt !== null && (typeof server.lastConnectedAt !== 'string' || !Number.isFinite(Date.parse(server.lastConnectedAt))))) {
    throw new TypeError('Signaling server entry is invalid.');
  }
  return { ...server, url: normalizeSignalingEndpoint(server.url) };
}

function migrateNetworkSettings({ key: _key, ...settings }) {
  if (!Object.hasOwn(settings, 'signalingUrl')) {
    // The first server list had no announcements or ignored servers.
    return {
      ignoredServerIds: [],
      ...settings,
      servers: settings.servers.map((server) => ({ announcement: null, ...server })),
    };
  }
  // Earlier versions stored a single signalingUrl and serverId.
  const { signalingUrl, serverId, ...rest } = settings;
  const [builtin] = DEFAULT_NETWORK_SETTINGS.servers;
  let url = builtin.url;
  let pinnedId = '';
  try {
    url = normalizeSignalingEndpoint(signalingUrl);
    // Signaling version 1 used free-form labels, which cannot pin a key.
    if (isServerId(serverId)) pinnedId = serverId;
  } catch {
    // An endpoint that is no longer accepted falls back to the built-in one.
  }
  return {
    ...rest,
    ignoredServerIds: [],
    maxServers: DEFAULT_NETWORK_SETTINGS.maxServers,
    servers: [{ ...builtin, url, serverId: pinnedId, source: url === builtin.url ? 'builtin' : 'manual' }],
  };
}

function validateNetworkSettings(settings) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new TypeError('Network settings must be an object.');
  }
  const keys = Object.keys(settings).sort();
  const expected = ['autoConnect', 'iceServers', 'ignoredServerIds', 'maxServers', 'servers'];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new TypeError('Network settings contain unsupported or missing fields.');
  }
  if (typeof settings.autoConnect !== 'boolean') throw new TypeError('autoConnect must be a boolean.');
  if (!Number.isSafeInteger(settings.maxServers) || settings.maxServers < 1 || settings.maxServers > 8) {
    throw new RangeError('Simultaneous signaling servers must be between 1 and 8.');
  }
  if (!Array.isArray(settings.ignoredServerIds) || settings.ignoredServerIds.length > MAX_IGNORED_SERVERS ||
    !settings.ignoredServerIds.every(isServerId)) {
    throw new TypeError('Ignored server IDs are invalid.');
  }
  if (!Array.isArray(settings.servers) || settings.servers.length > MAX_KNOWN_SERVERS) {
    throw new RangeError(`At most ${MAX_KNOWN_SERVERS} signaling servers may be saved.`);
  }
  const servers = settings.servers.map(validateServer);
  if (new Set(servers.map(({ url }) => url)).size !== servers.length) {
    throw new TypeError('This signaling server is already in the list.');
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
    servers,
    ignoredServerIds: [...settings.ignoredServerIds],
    maxServers: settings.maxServers,
    iceServers: structuredClone(settings.iceServers),
    autoConnect: settings.autoConnect,
  };
}

function readNetworkRecord(record) {
  return validateNetworkSettings(record ? migrateNetworkSettings(record) : structuredClone(DEFAULT_NETWORK_SETTINGS));
}

export async function getNetworkSettings(database) {
  return readNetworkRecord(await requestResult(database.transaction('settings').objectStore('settings').get('network')));
}

// Applies `update(settings) => settings` atomically, so that a server result
// recorded in the background cannot overwrite a change made by the owner.
export function updateNetworkSettings(database, update) {
  return transactionResult(database, ['settings'], 'readwrite', (transaction, { abort, setResult }) => {
    const store = transaction.objectStore('settings');
    const request = store.get('network');
    request.onsuccess = () => {
      try {
        const validated = validateNetworkSettings(update(readNetworkRecord(request.result)));
        store.put({ key: 'network', ...validated });
        setResult(validated);
      } catch (error) {
        abort(error);
      }
    };
  });
}

export async function saveNetworkSettings(database, settings) {
  return updateNetworkSettings(database, () => settings);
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

function validateModerationSettings(settings) {
  if (!settings || typeof settings !== 'object' || Object.keys(settings).sort().join(',') !== 'blockedAuthors,blockedWords' ||
    !Array.isArray(settings.blockedWords) || !settings.blockedWords.every((word) => typeof word === 'string') ||
    !Array.isArray(settings.blockedAuthors) ||
    !settings.blockedAuthors.every((author) => typeof author === 'string' && /^sha256:[0-9a-f]{64}$/u.test(author))) {
    throw new TypeError('Moderation settings are invalid.');
  }
  const blockedAuthors = [...new Set(settings.blockedAuthors)];
  if (blockedAuthors.length > MAX_BLOCKED_AUTHORS) throw new RangeError(`At most ${MAX_BLOCKED_AUTHORS} nodes may be blocked.`);
  return { blockedWords: normalizeBlockedWords(settings.blockedWords), blockedAuthors };
}

export async function getModerationSettings(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('moderation'));
  if (!record) return { blockedWords: [], blockedAuthors: [] };
  const { key: _key, ...settings } = record;
  return validateModerationSettings(settings);
}

export async function saveModerationSettings(database, settings) {
  const validated = validateModerationSettings(settings);
  await transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').put({ key: 'moderation', ...validated });
  });
  return validated;
}

// Deletes received posts, and their texts unless another received post uses
// the same text. The node's own posts are in other stores and never affected.
export function deleteReceivedPosts(database, postIds) {
  return transactionResult(database, ['received-posts', 'received-contents'], 'readwrite', (transaction) => {
    const posts = transaction.objectStore('received-posts');
    const contents = transaction.objectStore('received-contents');
    const request = posts.getAll();
    request.onsuccess = () => {
      const deletedIds = new Set(postIds);
      const isDeleted = ({ payload }) => deletedIds.has(payload.post_id);
      const keptContents = new Set(request.result.filter((post) => !isDeleted(post)).map(({ payload }) => payload.content_id));
      for (const { payload } of request.result.filter(isDeleted)) {
        posts.delete(payload.post_id);
        if (!keptContents.has(payload.content_id)) contents.delete(payload.content_id);
      }
    };
  });
}

export async function saveOwnPost(database, signedPost, text) {
  const identity = await getLocalIdentity(database);
  if (!identity) throw new Error('Create a node identity before publishing posts.');
  if (!(await validateOwnPost(identity, signedPost, text))) {
    throw new TypeError('Post content or signature is invalid for this node.');
  }

  await transactionResult(database, ['identity', 'posts', 'contents', 'received-posts'], 'readwrite', (transaction, controls) => {
    const identityRequest = transaction.objectStore('identity').get('local');
    identityRequest.onsuccess = () => {
      const current = identityRequest.result;
      if (!current || current.nodeId !== identity.nodeId || current.publicKey !== identity.publicKey ||
        current.privateSeed !== identity.privateSeed) {
        controls.abort(new Error('The local node identity changed before the post could be saved.'));
        return;
      }
      const receivedRequest = transaction.objectStore('received-posts').get(signedPost.payload.post_id);
      receivedRequest.onsuccess = () => {
        if (receivedRequest.result) {
          controls.abort(new Error('This post ID already exists as a received post.'));
          return;
        }
        transaction.objectStore('posts').add(signedPost);
        transaction.objectStore('contents').put({ content_id: signedPost.payload.content_id, text });
      };
    };
  });
}

export async function saveReceivedPost(database, publicKey, signedPost, text) {
  if (!(await validatePost(publicKey, signedPost, text))) throw new TypeError('Received post signature or content is invalid.');
  const localIdentity = await getLocalIdentity(database);
  await transactionResult(database, ['posts', 'received-posts', 'received-contents', 'peer-identities'], 'readwrite', (transaction, controls) => {
    const posts = transaction.objectStore('received-posts');
    const contentStore = transaction.objectStore('received-contents');
    const postRequest = posts.get(signedPost.payload.post_id);
    const ownPostRequest = transaction.objectStore('posts').get(signedPost.payload.post_id);
    let identityReads = 0;
    const checkIdentity = () => {
      identityReads += 1;
      if (identityReads !== 2) return;
      if (ownPostRequest.result) {
        if (!sameJsonValue(ownPostRequest.result, signedPost)) {
          controls.abort(new Error('A post ID conflicts with an existing local post.'));
        }
        return;
      }
      if (postRequest.result && !sameJsonValue(postRequest.result, signedPost)) {
        controls.abort(new Error('A received post ID conflicts with an existing record.'));
        return;
      }
      const contentRequest = contentStore.get(signedPost.payload.content_id);
      contentRequest.onsuccess = () => {
        if (contentRequest.result && contentRequest.result.text !== text) {
          controls.abort(new Error('A received content ID conflicts with existing text.'));
          return;
        }
        const save = () => {
          if (!postRequest.result) posts.put(signedPost);
          if (!contentRequest.result) contentStore.put({ content_id: signedPost.payload.content_id, text });
          if (signedPost.payload.author !== localIdentity?.nodeId) {
            transaction.objectStore('peer-identities').put({ node_id: signedPost.payload.author, public_key: publicKey });
          }
        };
        if (postRequest.result) {
          save();
        } else {
          const countRequest = posts.count();
          countRequest.onsuccess = () => {
            if (countRequest.result >= 10_000) controls.abort(new RangeError('This node has reached its 10,000 received-post limit.'));
            else save();
          };
        }
      };
    };
    postRequest.onerror = () => controls.abort(postRequest.error ?? new Error('Could not check received posts.'));
    ownPostRequest.onerror = () => controls.abort(ownPostRequest.error ?? new Error('Could not check local posts.'));
    postRequest.onsuccess = checkIdentity;
    ownPostRequest.onsuccess = checkIdentity;
  });
}

export async function saveInteractionEvent(database, publicKey, event) {
  if (!(await validateInteractionEvent(publicKey, event))) throw new TypeError('Interaction event signature or schema is invalid.');
  const localIdentity = await getLocalIdentity(database);
  await transactionResult(database, ['events', 'peer-identities'], 'readwrite', (transaction, controls) => {
    const store = transaction.objectStore('events');
    const request = store.get(event.payload.event_id);
    request.onsuccess = () => {
      if (request.result && !sameJsonValue(request.result, event)) {
        controls.abort(new Error('An event ID conflicts with an existing record.'));
      } else if (!request.result) {
        const countRequest = store.count();
        countRequest.onsuccess = () => {
          if (countRequest.result >= 10_000) controls.abort(new RangeError('This node has reached its 10,000 received-event limit.'));
          else store.put(event);
          if (countRequest.result < 10_000 && event.payload.author !== localIdentity?.nodeId) {
            transaction.objectStore('peer-identities').put({ node_id: event.payload.author, public_key: publicKey });
          }
        };
      }
    };
  });
}

export async function listInteractionEvents(database) {
  const events = await requestResult(database.transaction('events').objectStore('events').getAll());
  return events.sort((left, right) => left.payload.event_id.localeCompare(right.payload.event_id));
}

export async function listEventsForPost(database, postId) {
  return requestResult(database.transaction('events').objectStore('events').index('by_target_post').getAll(postId));
}

export async function listAllPosts(database) {
  const [own, received] = await Promise.all([
    requestResult(database.transaction('posts').objectStore('posts').getAll()),
    requestResult(database.transaction('received-posts').objectStore('received-posts').getAll()),
  ]);
  const byId = new Map([...own, ...received].map((post) => [post.payload.post_id, post]));
  return [...byId.values()].sort((left, right) => right.payload.created_at.localeCompare(left.payload.created_at) ||
    right.payload.post_id.localeCompare(left.payload.post_id));
}

export async function getPostRecord(database, postId) {
  const own = await requestResult(database.transaction(['posts', 'contents']).objectStore('posts').get(postId));
  if (own) {
    const content = await requestResult(database.transaction('contents').objectStore('contents').get(own.payload.content_id));
    return { post: own, text: content?.text ?? null };
  }
  const received = await requestResult(database.transaction(['received-posts', 'received-contents']).objectStore('received-posts').get(postId));
  if (!received) return null;
  const content = await requestResult(database.transaction('received-contents').objectStore('received-contents').get(received.payload.content_id));
  return { post: received, text: content?.text ?? null };
}

export async function getInteractionEvent(database, eventId) {
  return requestResult(database.transaction('events').objectStore('events').get(eventId));
}

export async function getPeerIdentity(database, nodeId) {
  return requestResult(database.transaction('peer-identities').objectStore('peer-identities').get(nodeId));
}

export async function listPeerIdentities(database) {
  return requestResult(database.transaction('peer-identities').objectStore('peer-identities').getAll());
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
  if (record) return record.text;
  const received = await requestResult(database.transaction('received-contents').objectStore('received-contents').get(contentId));
  return received?.text ?? null;
}

export async function getAllPostContents(database) {
  const [own, received] = await Promise.all([
    requestResult(database.transaction('contents').objectStore('contents').getAll()),
    requestResult(database.transaction('received-contents').objectStore('received-contents').getAll()),
  ]);
  return new Map([...own, ...received].map((content) => [content.content_id, content.text]));
}

export async function exportLocalBackup(database, passphrase) {
  const identity = await getLocalIdentity(database);
  if (!identity) throw new Error('Create a node identity before exporting a backup.');
  const [posts, localContents, remoteContents, events, peerIdentities] = await Promise.all([
    listAllPosts(database),
    requestResult(database.transaction('contents').objectStore('contents').getAll()),
    requestResult(database.transaction('received-contents').objectStore('received-contents').getAll()),
    listInteractionEvents(database),
    listPeerIdentities(database),
  ]);
  const contentById = new Map([...localContents, ...remoteContents].map((content) => [content.content_id, content]));
  return encryptBackup({
    format: 'vanilla-local-data',
    version: 2,
    identity,
    posts,
    contents: [...contentById.values()],
    events,
    peer_identities: peerIdentities,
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
  const keys = data?.version === 1
    ? ['format', 'version', 'identity', 'posts', 'contents']
    : ['format', 'version', 'identity', 'posts', 'contents', 'events', 'peer_identities'];
  assertExactKeys(data, keys, 'Backup data');
  if (data.format !== 'vanilla-local-data' || ![1, 2].includes(data.version) || !Array.isArray(data.posts) ||
    !Array.isArray(data.contents) || (data.version === 2 && (!Array.isArray(data.events) || !Array.isArray(data.peer_identities)))) {
    throw new TypeError('Backup data format is not supported.');
  }
  assertExactKeys(data.identity, ['nodeId', 'publicKey', 'privateSeed'], 'Backup identity');
}

async function validateBackupRecords(data) {
  validateBackupData(data);
  if (data.posts.length > 10_000 || data.contents.length > 10_000 ||
    (data.version === 2 && (data.events.length > 10_000 || data.peer_identities.length > 10_000))) {
    throw new RangeError('Backup may contain at most 10,000 posts and content records.');
  }
  const identity = await identityFromSeed(data.identity.privateSeed);
  if (identity.nodeId !== data.identity.nodeId || identity.publicKey !== data.identity.publicKey) {
    throw new TypeError('Backup identity is inconsistent.');
  }

  const publicKeyByNodeId = new Map([[identity.nodeId, identity.publicKey]]);
  if (data.version === 2) {
    for (const peerIdentity of data.peer_identities) {
      assertExactKeys(peerIdentity, ['node_id', 'public_key'], 'Backup peer identity');
      if (await deriveNodeId(peerIdentity.public_key) !== peerIdentity.node_id ||
        (publicKeyByNodeId.has(peerIdentity.node_id) && publicKeyByNodeId.get(peerIdentity.node_id) !== peerIdentity.public_key)) {
        throw new TypeError('Backup peer identity is inconsistent.');
      }
      publicKeyByNodeId.set(peerIdentity.node_id, peerIdentity.public_key);
    }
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
      !(data.version === 1
        ? await validateOwnPost(identity, post, contentById.get(contentId))
        : await validatePost(publicKeyByNodeId.get(post?.payload?.author), post, contentById.get(contentId)))
    ) {
      throw new TypeError('Backup contains a duplicate, invalid, or unverifiable post.');
    }
    postIds.add(post.payload.post_id);
    referencedContentIds.add(contentId);
  }
  if (referencedContentIds.size !== contentById.size) {
    throw new TypeError('Backup contains unreferenced content.');
  }

  const eventIds = new Set();
  if (data.version === 2) {
    for (const event of data.events) {
      if (eventIds.has(event?.payload?.event_id) ||
        !(await validateInteractionEvent(publicKeyByNodeId.get(event?.payload?.author), event))) {
        throw new TypeError('Backup contains a duplicate, invalid, or unverifiable interaction event.');
      }
      eventIds.add(event.payload.event_id);
    }
  }

  return { identity, contentById, publicKeyByNodeId };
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

function mergeCompleteBackupData(database, identity, posts, contents, events, peerIdentities, allowReplaceAutoCreatedIdentity) {
  const storeNames = ['identity', 'posts', 'contents', 'received-posts', 'received-contents', 'events', 'peer-identities'];
  return new Promise((resolve, reject) => {
    let transaction;
    let abortError;
    try {
      transaction = database.transaction(storeNames, 'readwrite');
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
        const different = existingIdentity && (existingIdentity.nodeId !== identity.nodeId ||
          existingIdentity.publicKey !== identity.publicKey || existingIdentity.privateSeed !== identity.privateSeed);
        const applyRecords = () => {
          if (!existingIdentity || different) identityStore.put({ key: 'local', ...identity });
          const ownedContentIds = new Set(posts.filter((post) => post.payload.author === identity.nodeId)
            .map((post) => post.payload.content_id));
          const receivedContentIds = new Set(posts.filter((post) => post.payload.author !== identity.nodeId)
            .map((post) => post.payload.content_id));
          for (const content of contents) {
            const destinations = [];
            if (ownedContentIds.has(content.content_id)) destinations.push('contents');
            if (receivedContentIds.has(content.content_id)) destinations.push('received-contents');
            for (const name of destinations) {
              const store = transaction.objectStore(name);
              const request = store.get(content.content_id);
              request.onerror = () => abort(request.error ?? new Error('Could not check backup content.'));
              request.onsuccess = () => {
                if (request.result && request.result.text !== content.text) abort(new Error('A local content ID conflicts with the backup. Import was not applied.'));
                else if (!request.result) store.put(content);
              };
            }
          }
          for (const post of posts) {
            const destination = post.payload.author === identity.nodeId ? 'posts' : 'received-posts';
            const other = destination === 'posts' ? 'received-posts' : 'posts';
            const current = transaction.objectStore(destination).get(post.payload.post_id);
            const duplicate = transaction.objectStore(other).get(post.payload.post_id);
            let reads = 0;
            const merge = () => {
              reads += 1;
              if (reads !== 2) return;
              for (const record of [current.result, duplicate.result]) {
                if (record && !sameJsonValue(record, post)) {
                  abort(new Error('A local post ID conflicts with the backup. Import was not applied.'));
                  return;
                }
              }
              if (!current.result && !duplicate.result) transaction.objectStore(destination).put(post);
            };
            current.onerror = () => abort(current.error ?? new Error('Could not check existing posts.'));
            current.onsuccess = merge;
            duplicate.onerror = () => abort(duplicate.error ?? new Error('Could not check existing posts.'));
            duplicate.onsuccess = merge;
          }
          const eventStore = transaction.objectStore('events');
          for (const event of events) {
            const request = eventStore.get(event.payload.event_id);
            request.onerror = () => abort(request.error ?? new Error('Could not check existing events.'));
            request.onsuccess = () => {
              if (request.result && !sameJsonValue(request.result, event)) abort(new Error('An event ID conflicts with the backup. Import was not applied.'));
              else if (!request.result) eventStore.put(event);
            };
          }
          const peerStore = transaction.objectStore('peer-identities');
          for (const peerIdentity of peerIdentities) {
            const request = peerStore.get(peerIdentity.node_id);
            request.onerror = () => abort(request.error ?? new Error('Could not check backup peer identities.'));
            request.onsuccess = () => {
              if (request.result && request.result.public_key !== peerIdentity.public_key) abort(new Error('A peer identity conflicts with the backup. Import was not applied.'));
              else if (!request.result) peerStore.put(peerIdentity);
            };
          }
        };

        if (!different) {
          applyRecords();
          return;
        }
        if (!allowReplaceAutoCreatedIdentity || existingIdentity.autoCreated !== true) {
          abort(new Error('This browser already has a different node identity. Import was not applied.'));
          return;
        }
        const names = ['posts', 'contents', 'received-posts', 'received-contents', 'events'];
        let countsRead = 0;
        let containsData = false;
        for (const name of names) {
          const request = transaction.objectStore(name).count();
          request.onerror = () => abort(request.error ?? new Error('Could not check existing local data.'));
          request.onsuccess = () => {
            containsData ||= request.result > 0;
            countsRead += 1;
            if (countsRead === names.length) {
              if (containsData) abort(new Error('The automatically created identity already has local data and cannot be replaced.'));
              else applyRecords();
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
  if (data.version === 2) {
    await mergeCompleteBackupData(database, identity, data.posts, data.contents, data.events, data.peer_identities, allowReplaceAutoCreatedIdentity);
  } else {
    await mergeBackupData(database, identity, data.posts, data.contents, allowReplaceAutoCreatedIdentity);
  }
  return identity;
}
