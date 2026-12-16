import canonicalize from 'canonicalize';

import { decryptBackup, encryptBackup } from './backup.js';
import { createIdentity, deriveNodeId, identityFromSeed } from './identity.js';
import { contentIdForText, normalizePostText, validateOwnPost, validatePost } from './posts.js';
import { MAX_KNOWN_SERVERS, isRelayableAnnouncement, isServerId, normalizeSignalingEndpoint } from './discovery.js';
import { validateDeleteEvent, validateInteractionEvent } from './events.js';
import { MAX_BLOCKED_AUTHORS, normalizeBlockedWords } from './moderation.js';
import { normalizeInterests } from './affinity.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DATABASE_NAME = 'vanilla-local';
const DATABASE_VERSION = 6;
// A build may set its built-in signaling server, for example a deployment or
// the browser tests, which must not reach a server already running locally.
// A build may name its signaling server. Otherwise a production build uses
// the signaling service of the site it is served from, and development uses
// a local server.
function builtinSignalingUrl() {
  const configured = import.meta.env?.VITE_VANILLA_SIGNALING_URL;
  if (configured) return normalizeSignalingEndpoint(configured);
  if (import.meta.env?.PROD && globalThis.location?.host) {
    try {
      return normalizeSignalingEndpoint(`${globalThis.location.protocol === 'https:' ? 'wss' : 'ws'}://${globalThis.location.host}/`);
    } catch {
      // A remote page over plain HTTP cannot use plain ws://.
    }
  }
  return normalizeSignalingEndpoint('ws://localhost:8787/');
}

const BUILTIN_SIGNALING_URL = builtinSignalingUrl();

export const DEFAULT_NETWORK_SETTINGS = Object.freeze({
  servers: Object.freeze([Object.freeze({
    url: BUILTIN_SIGNALING_URL, serverId: '', source: 'builtin', lastConnectedAt: null, failures: 0, announcement: null,
  })]),
  ignoredServerIds: Object.freeze([]),
  maxServers: 3,
  iceServers: [],
  autoConnect: true,
});
export const MAX_EVICTED_POSTS = 10_000;
// Posts of others that the owner removed from this node only, newest kept.
export const MAX_REMOVED_POSTS = 10_000;
export const MAX_STORED_EVENTS = 10_000;
// Deletions by other nodes kept to refuse their deleted posts; the oldest
// received go first. The owner's own deletions are always kept.
export const MAX_STORED_DELETIONS = 10_000;
// When the event store is full, this many of the oldest events of other
// nodes are deleted at once, so that a full store is not scanned per event.
const EVENT_EVICTION_BATCH = 1_000;
export const MAX_IGNORED_SERVERS = 64;
const SERVER_SOURCES = ['builtin', 'manual', 'site', 'discovered'];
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
  // Hops a search of other nodes may travel (PROJECT.md, Section 11.5).
  searchHops: 3,
  // A relay-only node passes other nodes' posts and events on without
  // storing them (PROJECT.md, Section 8).
  relayOnly: false,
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
      // When this node received each interaction with its own posts
      // (src/notifications.js): { id, received_at }, and `seen: true` once
      // the owner saw it on the feed. Older records have no `seen`.
      if (!database.objectStoreNames.contains('interaction-arrivals')) {
        database.createObjectStore('interaction-arrivals', { keyPath: 'id' });
      }
      // Signed delete_event records (src/events.js), with the author's key
      // and when they arrived: { event_id, target_post_id, author, event,
      // public_key, received_at }. Several may name one post, since a node
      // can sign a deletion of a post that is not its own; only the post's
      // own author's deletion applies.
      if (!database.objectStoreNames.contains('deletions')) {
        database.createObjectStore('deletions', { keyPath: 'event_id' }).createIndex('by_target_post', 'target_post_id');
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

export const RETENTION_WEIGHT_KEYS = ['retentionAgeWeight', 'retentionLikesWeight', 'retentionRepliesWeight', 'retentionFlagsWeight'];

const weightTotal = (settings) => RETENTION_WEIGHT_KEYS.reduce((total, key) => total + settings[key], 0);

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
    searchHops: [1, 6],
  };
  for (const [key, [minimum, maximum]] of Object.entries(bounds)) {
    if (typeof settings[key] !== 'number' || !Number.isFinite(settings[key]) ||
      settings[key] < minimum || settings[key] > maximum) {
      throw new RangeError(`${key} must be between ${minimum} and ${maximum}.`);
    }
  }
  if (!Number.isSafeInteger(settings.searchHops)) throw new RangeError('searchHops must be a whole number.');
  if (typeof settings.relayOnly !== 'boolean') throw new TypeError('relayOnly must be true or false.');
  if (Math.abs(weightTotal(settings) - 1) > 0.005) {
    throw new RangeError('Retention score weights must add up to 100%.');
  }
  return { ...settings };
}

export async function getNodeSettings(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('node'));
  if (!record) return { ...DEFAULT_NODE_SETTINGS };
  const { key: _key, ...settings } = record;
  // Settings saved before a setting existed get its default.
  for (const [name, value] of Object.entries(DEFAULT_NODE_SETTINGS)) settings[name] ??= value;
  // Earlier versions could save weights that do not add up to 100%.
  if (RETENTION_WEIGHT_KEYS.every((key) => typeof settings[key] === 'number') && Math.abs(weightTotal(settings) - 1) > 0.005) {
    for (const key of RETENTION_WEIGHT_KEYS) settings[key] = DEFAULT_NODE_SETTINGS[key];
  }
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

function validateInterests(interests) {
  if (!Array.isArray(interests) || !interests.every((interest) => typeof interest === 'string')) {
    throw new TypeError('Interests are invalid.');
  }
  return normalizeInterests(interests);
}

// Interests are public: they go into this node's announcements.
export async function getInterests(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('interests'));
  return record ? validateInterests(record.interests) : [];
}

export async function saveInterests(database, interests) {
  const validated = validateInterests(interests);
  await transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').put({ key: 'interests', interests: validated });
  });
  return validated;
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

// IDs of posts that the storage cleanup deleted, oldest first, so that this node
// does not download them again.
export async function getEvictedPostIds(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('evicted-posts'));
  return record?.ids ?? [];
}

export function addEvictedPostIds(database, ids) {
  return transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    const store = transaction.objectStore('settings');
    const request = store.get('evicted-posts');
    request.onsuccess = () => {
      const all = [...new Set([...request.result?.ids ?? [], ...ids])];
      store.put({ key: 'evicted-posts', ids: all.slice(-MAX_EVICTED_POSTS) });
    };
  });
}

// IDs of posts of others that the owner removed from this node, oldest first.
// They are never stored, shown, or passed on again. The list stays out of
// backups, whose format has no place for it, and a restore keeps it.
export async function getRemovedPostIds(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('removed-posts'));
  return record?.ids ?? [];
}

export function addRemovedPostIds(database, ids) {
  if (!ids.every((id) => typeof id === 'string' && UUID_V4.test(id) && id === id.toLowerCase())) {
    return Promise.reject(new TypeError('Removed post IDs must be lowercase UUIDv4 values.'));
  }
  return transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    const store = transaction.objectStore('settings');
    const request = store.get('removed-posts');
    request.onsuccess = () => {
      const all = [...new Set([...request.result?.ids ?? [], ...ids])];
      store.put({ key: 'removed-posts', ids: all.slice(-MAX_REMOVED_POSTS) });
    };
  });
}

// Arrival times of interactions with the node's own posts, by event or reply ID.
export async function listInteractionArrivals(database) {
  const records = await requestResult(database.transaction('interaction-arrivals').objectStore('interaction-arrivals').getAll());
  return new Map(records.map((record) => [record.id, record.received_at]));
}

// Records arrivals that are not recorded yet; a recorded time never changes.
export function addInteractionArrivals(database, arrivals) {
  return transactionResult(database, ['interaction-arrivals'], 'readwrite', (transaction) => {
    const store = transaction.objectStore('interaction-arrivals');
    for (const { id, received_at: receivedAt } of arrivals) {
      const request = store.get(id);
      request.onsuccess = () => {
        if (!request.result) store.put({ id, received_at: receivedAt });
      };
    }
  });
}

// The interactions the owner already saw on the feed, by ID.
export async function listSeenInteractions(database) {
  const records = await requestResult(database.transaction('interaction-arrivals').objectStore('interaction-arrivals').getAll());
  return new Set(records.filter((record) => record.seen === true).map((record) => record.id));
}

// Marks recorded interactions as seen; IDs without a record are ignored.
export function markInteractionsSeen(database, ids) {
  return transactionResult(database, ['interaction-arrivals'], 'readwrite', (transaction) => {
    const store = transaction.objectStore('interaction-arrivals');
    for (const id of ids) {
      const request = store.get(id);
      request.onsuccess = () => {
        if (request.result && request.result.seen !== true) store.put({ ...request.result, seen: true });
      };
    }
  });
}

// Vanilla is not meant for anyone younger (privacy.html, docs/LEGAL.md).
export const MINIMUM_AGE = 18;

// Whether the owner dismissed the short privacy notice of the feed and
// confirmed being at least MINIMUM_AGE. A notice dismissed before the age
// was asked, or under a lower minimum, counts as not dismissed, so it is
// shown again. Only the confirmed minimum is kept, never an age or a date
// of birth, and it never leaves the browser.
export async function getPrivacyNoticeSeen(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('privacy-notice'));
  return record?.seen === true && Number.isInteger(record.minimumAge) && record.minimumAge >= MINIMUM_AGE;
}

export function savePrivacyNoticeSeen(database) {
  return transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').put({ key: 'privacy-notice', seen: true, minimumAge: MINIMUM_AGE });
  });
}

// Deletes the whole local database: identity, posts, settings, everything
// this site's app keeps in the browser. Close the app's own connection
// first; the app in other tabs closes its own when asked (openLocalDatabase).
// A connection that stays open blocks the deletion until it closes:
// onBlocked is called then, and the promise settles when the deletion is
// done.
export function deleteLocalDatabase({ indexedDB = globalThis.indexedDB, name = DATABASE_NAME, onBlocked = () => {} } = {}) {
  if (!indexedDB) return Promise.reject(new Error('IndexedDB is not available in this browser.'));
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error('Could not delete the local data.'));
    request.onblocked = () => onBlocked();
  });
}

// When the owner last opened the notifications, or null before the first time
// notifications were computed.
export async function getNotificationsSeenAt(database) {
  const record = await requestResult(database.transaction('settings').objectStore('settings').get('notifications-seen'));
  return record?.seen_at ?? null;
}

export function saveNotificationsSeenAt(database, seenAt) {
  return transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').put({ key: 'notifications-seen', seen_at: seenAt });
  });
}

export function clearEvictedPostIds(database) {
  return transactionResult(database, ['settings'], 'readwrite', (transaction) => {
    transaction.objectStore('settings').delete('evicted-posts');
  });
}

// Deletes received posts, and their texts unless another received post uses
// the same text. The node's own posts are in other stores and never affected.
// Deletes received posts, their text unless another post shares it, and the
// events of other nodes about them. The owner's own events are kept. Public
// keys of authors with nothing left stored are deleted too.
export function deleteReceivedPosts(database, postIds) {
  const stores = ['identity', 'received-posts', 'received-contents', 'events', 'peer-identities'];
  return transactionResult(database, stores, 'readwrite', (transaction) => {
    const posts = transaction.objectStore('received-posts');
    const contents = transaction.objectStore('received-contents');
    const events = transaction.objectStore('events');
    const identityRequest = transaction.objectStore('identity').get('local');
    const request = posts.getAll();
    request.onsuccess = () => {
      const deletedIds = new Set(postIds);
      const isDeleted = ({ payload }) => deletedIds.has(payload.post_id);
      const kept = request.result.filter((post) => !isDeleted(post));
      const keptContents = new Set(kept.map(({ payload }) => payload.content_id));
      for (const { payload } of request.result.filter(isDeleted)) {
        posts.delete(payload.post_id);
        if (!keptContents.has(payload.content_id)) contents.delete(payload.content_id);
      }
      const localNodeId = identityRequest.result?.nodeId;
      const eventsRequest = events.getAll();
      eventsRequest.onsuccess = () => {
        const keptEvents = eventsRequest.result.filter(({ payload }) =>
          payload.author === localNodeId || !deletedIds.has(payload.target_post_id));
        for (const { payload } of eventsRequest.result) {
          if (payload.author !== localNodeId && deletedIds.has(payload.target_post_id)) events.delete(payload.event_id);
        }
        pruneUnusedPeerIdentities(transaction, kept, keptEvents);
      };
    };
  });
}

// A peer public key verifies that author's stored posts and events, so it
// is kept only while there are some.
function pruneUnusedPeerIdentities(transaction, receivedPosts, events) {
  const authors = new Set([...receivedPosts, ...events].map(({ payload }) => payload.author));
  const identities = transaction.objectStore('peer-identities');
  const request = identities.getAllKeys();
  request.onsuccess = () => {
    for (const nodeId of request.result) if (!authors.has(nodeId)) identities.delete(nodeId);
  };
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

// Returns false, saving nothing, when the post's author deleted it.
export async function saveReceivedPost(database, publicKey, signedPost, text) {
  if (!(await validatePost(publicKey, signedPost, text))) throw new TypeError('Received post signature or content is invalid.');
  const localIdentity = await getLocalIdentity(database);
  let saved = true;
  const stores = ['posts', 'received-posts', 'received-contents', 'peer-identities', 'deletions'];
  await transactionResult(database, stores, 'readwrite', (transaction, controls) => {
    const posts = transaction.objectStore('received-posts');
    const contentStore = transaction.objectStore('received-contents');
    const postRequest = posts.get(signedPost.payload.post_id);
    const ownPostRequest = transaction.objectStore('posts').get(signedPost.payload.post_id);
    const deletionsRequest = transaction.objectStore('deletions').index('by_target_post').getAll(signedPost.payload.post_id);
    let identityReads = 0;
    const checkIdentity = () => {
      identityReads += 1;
      if (identityReads !== 3) return;
      if (deletionsRequest.result.some(({ author }) => author === signedPost.payload.author)) {
        saved = false;
        return;
      }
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
    deletionsRequest.onerror = () => controls.abort(deletionsRequest.error ?? new Error('Could not check deleted posts.'));
    postRequest.onsuccess = checkIdentity;
    ownPostRequest.onsuccess = checkIdentity;
    deletionsRequest.onsuccess = checkIdentity;
  });
  return saved;
}

// Keeps a delete_event and deletes the post it names, with its text and
// every interaction event about it; replies, which are other posts, stay.
// Returns whether the deletion is new. A deletion of a post stored here by
// another author is refused with a TypeError; one of a post not stored here
// is kept, so that the post is refused if it arrives later.
export async function saveDeletion(database, publicKey, event, { now = () => new Date().toISOString() } = {}) {
  if (!(await validateDeleteEvent(publicKey, event))) throw new TypeError('Delete event signature or schema is invalid.');
  const localIdentity = await getLocalIdentity(database);
  const { event_id: eventId, target_post_id: postId, author } = event.payload;
  let added = false;
  const stores = ['posts', 'contents', 'received-posts', 'received-contents', 'events', 'deletions'];
  await transactionResult(database, stores, 'readwrite', (transaction, controls) => {
    const deletions = transaction.objectStore('deletions');
    const existing = deletions.get(eventId);
    existing.onsuccess = () => {
      if (existing.result) {
        if (!sameJsonValue(existing.result.event, event)) controls.abort(new Error('An event ID conflicts with an existing record.'));
        return;
      }
      const own = transaction.objectStore('posts').get(postId);
      const received = transaction.objectStore('received-posts').get(postId);
      received.onsuccess = () => {
        const post = own.result ?? received.result;
        if (post && post.payload.author !== author) {
          controls.abort(new TypeError("A delete event may only delete its own author's post."));
          return;
        }
        added = true;
        deletions.put({ event_id: eventId, target_post_id: postId, author, event, public_key: publicKey, received_at: now() });
        if (post) deletePostRecord(transaction, own.result ? 'posts' : 'received-posts', own.result ? 'contents' : 'received-contents', post);
        const events = transaction.objectStore('events');
        const eventKeys = events.index('by_target_post').getAllKeys(postId);
        eventKeys.onsuccess = () => {
          for (const key of eventKeys.result) events.delete(key);
        };
        if (author !== localIdentity?.nodeId) evictOldDeletions(deletions, localIdentity?.nodeId);
      };
    };
  });
  return added;
}

// Deletes a post, and its text unless another post in the same store uses it.
function deletePostRecord(transaction, postStoreName, contentStoreName, post) {
  const posts = transaction.objectStore(postStoreName);
  posts.delete(post.payload.post_id);
  const all = posts.getAll();
  all.onsuccess = () => {
    const shared = all.result.some(({ payload }) => payload.post_id !== post.payload.post_id &&
      payload.content_id === post.payload.content_id);
    if (!shared) transaction.objectStore(contentStoreName).delete(post.payload.content_id);
  };
}

function evictOldDeletions(deletions, localNodeId) {
  const all = deletions.getAll();
  all.onsuccess = () => {
    const others = all.result.filter(({ author }) => author !== localNodeId);
    if (others.length <= MAX_STORED_DELETIONS) return;
    others.sort((left, right) => left.received_at.localeCompare(right.received_at) || left.event_id.localeCompare(right.event_id));
    for (const { event_id: id } of others.slice(0, others.length - MAX_STORED_DELETIONS)) deletions.delete(id);
  };
}

// Deletes everything this node keeps from other nodes: their posts and
// texts, events, deletions, public keys, and notification arrivals. The
// owner's identity, posts, events, deletions, and settings stay. Returns the
// number of posts deleted.
export async function deleteOthersData(database) {
  const localIdentity = await getLocalIdentity(database);
  let deletedPosts = 0;
  const stores = ['received-posts', 'received-contents', 'events', 'deletions', 'peer-identities', 'interaction-arrivals'];
  await transactionResult(database, stores, 'readwrite', (transaction) => {
    const posts = transaction.objectStore('received-posts');
    const count = posts.count();
    count.onsuccess = () => { deletedPosts = count.result; };
    posts.clear();
    for (const name of ['received-contents', 'peer-identities', 'interaction-arrivals']) transaction.objectStore(name).clear();
    const events = transaction.objectStore('events');
    const allEvents = events.getAll();
    allEvents.onsuccess = () => {
      for (const { payload } of allEvents.result) if (payload.author !== localIdentity?.nodeId) events.delete(payload.event_id);
    };
    const deletions = transaction.objectStore('deletions');
    const allDeletions = deletions.getAll();
    allDeletions.onsuccess = () => {
      for (const { event_id: id, author } of allDeletions.result) if (author !== localIdentity?.nodeId) deletions.delete(id);
    };
  });
  return deletedPosts;
}

export async function getDeletion(database, eventId) {
  return requestResult(database.transaction('deletions').objectStore('deletions').get(eventId));
}

export async function listDeletions(database) {
  return requestResult(database.transaction('deletions').objectStore('deletions').getAll());
}

export async function listDeletionsForPost(database, postId) {
  return requestResult(database.transaction('deletions').objectStore('deletions').index('by_target_post').getAll(postId));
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
          const save = () => {
            store.put(event);
            if (event.payload.author !== localIdentity?.nodeId) {
              transaction.objectStore('peer-identities').put({ node_id: event.payload.author, public_key: publicKey });
            }
          };
          if (countRequest.result < MAX_STORED_EVENTS) {
            save();
            return;
          }
          // A full store makes room by deleting the oldest events of other
          // nodes. The owner's events are never deleted.
          const allRequest = store.getAll();
          allRequest.onsuccess = () => {
            const oldest = allRequest.result
              .filter(({ payload }) => payload.author !== localIdentity?.nodeId)
              .sort((left, right) => left.payload.created_at.localeCompare(right.payload.created_at) ||
                left.payload.event_id.localeCompare(right.payload.event_id))
              .slice(0, EVENT_EVICTION_BATCH);
            if (oldest.length === 0) {
              controls.abort(new RangeError(`This node has reached its ${MAX_STORED_EVENTS.toLocaleString('en')} event limit.`));
              return;
            }
            for (const { payload } of oldest) store.delete(payload.event_id);
            save();
          };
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
  const [posts, localContents, remoteContents, events, peerIdentities, interests, moderation] = await Promise.all([
    listAllPosts(database),
    requestResult(database.transaction('contents').objectStore('contents').getAll()),
    requestResult(database.transaction('received-contents').objectStore('received-contents').getAll()),
    listInteractionEvents(database),
    listPeerIdentities(database),
    getInterests(database),
    getModerationSettings(database),
  ]);
  const contentById = new Map([...localContents, ...remoteContents].map((content) => [content.content_id, content]));
  return encryptBackup({
    format: 'vanilla-local-data',
    version: 3,
    identity,
    posts,
    contents: [...contentById.values()],
    events,
    peer_identities: peerIdentities,
    // The owner's public interests and private blocks; device settings stay out.
    interests,
    moderation: { blocked_words: moderation.blockedWords, blocked_authors: moderation.blockedAuthors },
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
  const keys = ['format', 'version', 'identity', 'posts', 'contents'];
  if (data?.version >= 2) keys.push('events', 'peer_identities');
  if (data?.version === 3) keys.push('interests', 'moderation');
  assertExactKeys(data, keys, 'Backup data');
  if (data.format !== 'vanilla-local-data' || ![1, 2, 3].includes(data.version) || !Array.isArray(data.posts) ||
    !Array.isArray(data.contents) || (data.version >= 2 && (!Array.isArray(data.events) || !Array.isArray(data.peer_identities)))) {
    throw new TypeError('Backup data format is not supported.');
  }
  if (data.version === 3) assertExactKeys(data.moderation, ['blocked_words', 'blocked_authors'], 'Backup moderation');
  assertExactKeys(data.identity, ['nodeId', 'publicKey', 'privateSeed'], 'Backup identity');
}

async function validateBackupRecords(data) {
  validateBackupData(data);
  if (data.posts.length > 10_000 || data.contents.length > 10_000 ||
    (data.version >= 2 && (data.events.length > 10_000 || data.peer_identities.length > 10_000))) {
    throw new RangeError('Backup may contain at most 10,000 posts and content records.');
  }
  const identity = await identityFromSeed(data.identity.privateSeed);
  if (identity.nodeId !== data.identity.nodeId || identity.publicKey !== data.identity.publicKey) {
    throw new TypeError('Backup identity is inconsistent.');
  }

  const publicKeyByNodeId = new Map([[identity.nodeId, identity.publicKey]]);
  if (data.version >= 2) {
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

// Decrypts and validates a backup without changing local data.
export async function readLocalBackup(serialized, passphrase) {
  const data = await decryptBackup(serialized, passphrase);
  const { identity } = await validateBackupRecords(data);
  // Version 1 backups contain no events or peer identities, and versions 1 and
  // 2 no interests or moderation, so a restore keeps the current ones.
  const { posts, contents, events = [], peer_identities: peerIdentities = [] } = data;
  const interests = data.version === 3 ? validateInterests(data.interests) : null;
  const moderation = data.version === 3
    ? validateModerationSettings({ blockedWords: data.moderation.blocked_words, blockedAuthors: data.moderation.blocked_authors })
    : null;
  return { identity, posts, contents, events, peerIdentities, interests, moderation };
}

// Replaces the identity, posts, and events with those of a backup returned by
// readLocalBackup(). Settings are kept, and so are deletions: a post in the
// backup that its author deleted since is left out. If anything fails,
// nothing changes.
export function replaceLocalData(database, { identity, posts, contents, events, peerIdentities, interests = null, moderation = null }) {
  const isOwn = (post) => post.payload.author === identity.nodeId;
  const contentIds = (list) => new Set(list.map((post) => post.payload.content_id));
  const storeNames = ['identity', 'posts', 'contents', 'received-posts', 'received-contents', 'events', 'peer-identities'];
  return transactionResult(database, [...storeNames, 'deletions', 'settings', 'interaction-arrivals'], 'readwrite', (transaction) => {
    const deletionsRequest = transaction.objectStore('deletions').getAll();
    deletionsRequest.onsuccess = () => {
      const deleted = new Set(deletionsRequest.result.map(({ author, target_post_id: id }) => `${author}\n${id}`));
      const kept = posts.filter(({ payload }) => !deleted.has(`${payload.author}\n${payload.post_id}`));
      const removedIds = new Set(posts.filter(({ payload }) => deleted.has(`${payload.author}\n${payload.post_id}`)).map(({ payload }) => payload.post_id));
      const ownPosts = kept.filter(isOwn);
      const receivedPosts = kept.filter((post) => !isOwn(post));
      const ownContents = contentIds(ownPosts);
      const receivedContents = contentIds(receivedPosts);
      const records = {
        identity: [{ key: 'local', ...identity }],
        posts: ownPosts,
        contents: contents.filter(({ content_id: id }) => ownContents.has(id)),
        'received-posts': receivedPosts,
        'received-contents': contents.filter(({ content_id: id }) => receivedContents.has(id)),
        events: events.filter(({ payload }) => !removedIds.has(payload.target_post_id)),
        'peer-identities': peerIdentities,
      };
      for (const [name, values] of Object.entries(records)) {
        const store = transaction.objectStore(name);
        store.clear();
        for (const value of values) store.put(value);
      }
    };
    // Notifications start over from the restored posts and events.
    transaction.objectStore('interaction-arrivals').clear();
    const settings = transaction.objectStore('settings');
    settings.delete('notifications-seen');
    if (interests) settings.put({ key: 'interests', interests });
    if (moderation) settings.put({ key: 'moderation', ...moderation });
  });
}
