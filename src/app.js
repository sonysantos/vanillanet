import { createIdentity, deriveNodeId, signEnvelope } from './identity.js';
import { createPost, countPostCodePoints, fitPostInsertion, normalizePostText, validatePost } from './posts.js';
import { createIdenticon } from './identicon.js';
import { createIcon } from './icons.js';
import { groupConversations, postWithReplies } from './conversations.js';
import { announcesNewerProtocol, checkForNewerApp } from './app-version.js';
import { SIGNALING_VERSION } from './signaling-protocol.js';
import {
  activeInteractions, createDeleteEvent, createInteractionEvent, createShareEvent, nextInteractionKind,
  validateDeleteEvent, validateInteractionEvent,
} from './events.js';
import {
  AuthorRateLimit,
  MAX_NEW_POSTS_PER_AUTHOR,
  countInteractions,
  isBlockedPost,
  normalizeBlockedWords,
  propagationLevel,
  shouldOffer,
} from './moderation.js';
import { balanceWeights, planRetention } from './retention.js';
import { fitsCriterion, parseQuery, queryFromHash, searchHash, searchPosts, splitHashtags } from './search.js';
import { MAX_RESULTS_PER_SEARCH, SearchRouter } from './network-search.js';
import { MAX_RELAYED_CATALOG, RequestRelay } from './request-relay.js';
import { chooseCandidate, sharedInterests } from './affinity.js';
import { MAX_BACKUP_FILE_BYTES } from './backup.js';
import { exportLocalBackup, readLocalBackup, replaceLocalData } from './storage.js';
import { SignalingPool } from './signaling-pool.js';
import {
  MIN_NODE_ANNOUNCEMENT_INTERVAL_MS,
  NODE_ANNOUNCEMENT_LIFETIME_MS,
  NodeDirectory,
  createNodeAnnouncement,
  isLocalEndpoint,
  isLearnedSource,
  isNewerAnnouncement,
  isRelayableAnnouncement,
  makeServerRoom,
  mergeDiscoveredServer,
  normalizeSignalingEndpoint,
  relayableAnnouncements,
  siteStunServers,
  verifyNodeAnnouncement,
  verifyServerAnnouncement,
} from './discovery.js';
import { PeerConnections } from './webrtc.js';
import {
  MAX_ANNOUNCEMENT_ITEMS, MAX_GOSSIP_HOPS, MAX_SEARCH_HOPS, MAX_SEARCH_RESULT_ITEMS, PEER_PROTOCOL_VERSION,
} from './peer-protocol.js';
import {
  MAX_IGNORED_SERVERS,
  RETENTION_WEIGHT_KEYS,
  addEvictedPostIds,
  clearEvictedPostIds,
  deleteReceivedPosts,
  getInterests,
  saveInterests,
  getEvictedPostIds,
  getLocalIdentity,
  getAllPostContents,
  openLocalDatabase,
  saveLocalIdentity,
  saveOwnPost,
  getOrCreateLocalIdentity,
  getNetworkSettings,
  updateNetworkSettings,
  getNodeSettings,
  saveNodeSettings,
  getModerationSettings,
  saveModerationSettings,
  getPostRecord,
  getInteractionEvent,
  getPeerIdentity,
  listAllPosts,
  listEventsForPost,
  listInteractionEvents,
  saveInteractionEvent,
  saveReceivedPost,
  addInteractionArrivals,
  getNotificationsSeenAt,
  listInteractionArrivals,
  listSeenInteractions,
  markInteractionsSeen,
  saveNotificationsSeenAt,
  getPrivacyNoticeSeen,
  savePrivacyNoticeSeen,
  deleteLocalDatabase,
  deleteOthersData,
  addRemovedPostIds,
  getRemovedPostIds,
  saveDeletion,
  getDeletion,
  listDeletions,
  listDeletionsForPost,
} from './storage.js';
import { backfilledArrival, interactionsWithOwnPosts, summarizeNotifications } from './notifications.js';

const elements = {
  status: document.querySelector('#app-status'),
  privacyNotice: document.querySelector('#privacy-notice'),
  reloadHint: document.querySelector('#reload-hint'),
  reloadHintText: document.querySelector('#reload-hint-text'),
  reloadPage: document.querySelector('#reload-page'),
  dismissPrivacyNotice: document.querySelector('#dismiss-privacy-notice'),
  confirmAge: document.querySelector('#confirm-age'),
  deleteLocalData: document.querySelector('#delete-local-data'),
  deleteLocalDataStatus: document.querySelector('#delete-local-data-status'),
  setup: document.querySelector('#identity-setup'),
  createIdentity: document.querySelector('#create-identity'),
  backupPanel: document.querySelector('#backup-panel'),
  exportForm: document.querySelector('#export-form'),
  exportPassphrase: document.querySelector('#export-passphrase'),
  importForm: document.querySelector('#import-form'),
  importFile: document.querySelector('#import-file'),
  importPassphrase: document.querySelector('#import-passphrase'),
  exportButton: document.querySelector('#export-backup'),
  importButton: document.querySelector('#import-backup'),
  nodePanel: document.querySelector('#node-panel'),
  nodeId: document.querySelector('#node-id'),
  networkPanel: document.querySelector('#network-panel'),
  signalingForm: document.querySelector('#signaling-form'),
  serverForm: document.querySelector('#server-form'),
  serverUrl: document.querySelector('#server-url'),
  serverId: document.querySelector('#server-id'),
  serverList: document.querySelector('#server-list'),
  siteList: document.querySelector('#known-sites'),
  maxServers: document.querySelector('#max-servers'),
  signalingConnect: document.querySelector('#signaling-connect'),
  signalingDisconnect: document.querySelector('#signaling-disconnect'),
  autoConnect: document.querySelector('#auto-connect'),
  sidebarToggle: document.querySelector('#sidebar-toggle'),
  technicalSidebar: document.querySelector('#technical-sidebar'),
  sidebarBackdrop: document.querySelector('#sidebar-backdrop'),
  saveNodeSettings: document.querySelector('#save-node-settings'),
  temporaryUsage: document.querySelector('#temporary-usage'),
  nodeSettingsStatus: document.querySelector('#node-settings-status'),
  relayOnly: document.querySelector('#relay-only'),
  iceServers: document.querySelector('#ice-servers'),
  signalingStatus: document.querySelector('#signaling-status'),
  moderationForm: document.querySelector('#moderation-form'),
  blockedWords: document.querySelector('#blocked-words'),
  rateLimited: document.querySelector('#rate-limited'),
  interestsForm: document.querySelector('#interests-form'),
  interests: document.querySelector('#interests'),
  interestsStatus: document.querySelector('#interests-status'),
  blockedAuthors: document.querySelector('#blocked-authors'),
  moderationStatus: document.querySelector('#moderation-status'),
  nodeIdenticon: document.querySelector('#node-identicon'),
  knownNodes: document.querySelector('#known-nodes'),
  availableNodes: document.querySelector('#available-nodes'),
  peerConnections: document.querySelector('#peer-connections'),
  copyNodeId: document.querySelector('#copy-node-id'),
  replyContext: document.querySelector('#reply-context'),
  cancelReply: document.querySelector('#cancel-reply'),
  composer: document.querySelector('#composer-panel'),
  composerTitle: document.querySelector('#composer-title'),
  form: document.querySelector('#post-form'),
  text: document.querySelector('#post-text'),
  characterCount: document.querySelector('#character-count'),
  publish: document.querySelector('#publish-post'),
  postsPanel: document.querySelector('#posts-panel'),
  notificationsLink: document.querySelector('#notifications-link'),
  notificationsCount: document.querySelector('#notifications-count'),
  notificationsPanel: document.querySelector('#notifications-panel'),
  notificationList: document.querySelector('#notification-list'),
  emptyNotifications: document.querySelector('#empty-notifications'),
  postNotFound: document.querySelector('#post-not-found'),
  postNotFoundId: document.querySelector('#post-not-found-id'),
  postCount: document.querySelector('#post-count'),
  postsHeading: document.querySelector('#posts-heading'),
  postsEyebrow: document.querySelector('#posts-eyebrow'),
  searchForm: document.querySelector('#search-form'),
  networkSearch: document.querySelector('#network-search'),
  networkSearchStatus: document.querySelector('#network-search-status'),
  searchFurther: document.querySelector('#search-further'),
  olderPosts: document.querySelector('#older-posts'),
  searchInput: document.querySelector('#search-input'),
  nodeProfile: document.querySelector('#node-profile'),
  emptyPosts: document.querySelector('#empty-posts'),
  postList: document.querySelector('#post-list'),
  newPosts: document.querySelector('#new-posts'),
  newPostsAnnouncement: document.querySelector('#new-posts-announcement'),
  replyContext: document.querySelector('#reply-context'),
  cancelReply: document.querySelector('#cancel-reply'),
};

let database;
let identity;
let signaling;
let peerConnections;
let networkGeneration = 0;
let networkSettings;
let nodeSettings;
let moderationSettings = { blockedWords: [], blockedAuthors: [] };
// Published in this node's announcements.
let ownInterests = [];
let replyTargetId = null;
let syncRequestChain = Promise.resolve();
let catalogSendChain = Promise.resolve();
let peerRetryTimer;
let nodeDirectory;
let ownAnnouncement = null;
let announcementPending = false;
let announcementTimer = null;
let isolationTimer = null;
const ISOLATION_DELAY_MS = 30_000;
let automaticConnectionEnabled = true;
let peerAttemptPending = false;
let shareTipTimeout;
let statusMessage = '';
let statusIsError = false;
const peerStates = new Map();
const peerErrors = new Map();
const peerRetryAfter = new Map();
// Node ID -> time until which a node suggested by a server stays a candidate.
const suggestedNodes = new Map();
// Node ID -> time until which a node of another site that could not be
// reached is not tried again, unless a server suggests it again.
const unreachableUntil = new Map();
const UNREACHABLE_COOLDOWN_MS = 10 * 60 * 1000;
let candidateTimer = null;
const CANDIDATE_LIFETIME_MS = 10 * 60 * 1000;
const CANDIDATE_REQUEST_INTERVAL_MS = 60 * 1000;
const seenGossipHops = new Map();
// Posts discarded since the page opened, so catalogs do not request them again.
const discardedPostIds = new Set();
const authorRate = new AuthorRateLimit();
let rateLimitedPosts = 0;
const MAX_DISCARDED_POSTS = 10_000;
// Posts deleted by the storage cleanup, also kept in the local database.
let evictedPostIds = new Set();
// Posts named by a stored delete_event. Only a deletion by the post's own
// author applies (deletedByAuthor); this set only saves a lookup.
let deletedPostIds = new Set();
// Posts of others that the owner removed from this node only.
let removedPostIds = new Set();
// Post IDs that each connected peer offered or sent, so that posts skipped by the
// storage cleanup can be requested again if the owner raises the limit.
const offeredPostIds = new Map();
const MAX_OFFERED_POSTS_PER_PEER = 10_000;
const RETENTION_DELAY_MS = 2_000;
let retentionTimer = null;
// Whether the owner dismissed the privacy notice; the node connects only then.
let privacyNoticeSeen = false;
let retentionChain = Promise.resolve();
const routePostId = (() => {
  const match = window.location.pathname.match(/^\/posts\/([^/]+)\/?$/u);
  if (!match) return null;
  try {
    const id = decodeURIComponent(match[1]);
    return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)
      ? id.toLowerCase() : '';
  } catch {
    return '';
  }
})();
// The node whose posts /nodes/{id} shows: null on other pages, '' if invalid.
const routeNodeId = (() => {
  const match = window.location.pathname.match(/^\/nodes\/([^/]+)\/?$/u);
  if (!match) return null;
  try {
    const hash = /^(?:sha256:)?([0-9a-f]{64})$/iu.exec(decodeURIComponent(match[1]))?.[1];
    return hash ? `sha256:${hash.toLowerCase()}` : '';
  } catch {
    return '';
  }
})();
// True on the /search page, whose query is after '#' (PROJECT.md, 11.5).
const routeSearch = /^\/search\/?$/u.test(window.location.pathname);
// True on /notifications, which lists the owner's posts that others answered.
const routeNotifications = /^\/notifications\/?$/u.test(window.location.pathname);
// Pages other than the feed show the composer only while replying.
const isSubpage = routePostId !== null || routeNodeId !== null || routeSearch || routeNotifications;
// Progress of the search for the post of a /posts/{id} page: null when there
// is nothing to report, 'searching', or 'missing'.
let postSearch = null;
// The main feed does not change under the reader: posts from other nodes that
// arrive after it was shown wait behind the new posts button. Own posts,
// counters, and removals by moderation still show at once. null until the
// feed is first shown, or after the reader asks for the new posts.
let feedShownIds = null;
// Whether an empty feed is still filling up to FEED_FILL_POSTS posts.
let feedFilling = false;
const FEED_FILL_POSTS = 10;
const isFeed = routePostId === null && routeNodeId === null && !routeSearch && !routeNotifications;
// Deeper replies keep the indent of this level.
const MAX_REPLY_INDENT = 3;

function shouldForwardGossip(id, hopCount) {
  const previousHopCount = seenGossipHops.get(id);
  if (previousHopCount !== undefined && previousHopCount <= hopCount) return false;
  seenGossipHops.set(id, hopCount);
  if (seenGossipHops.size > 20_000) seenGossipHops.delete(seenGossipHops.keys().next().value);
  return true;
}

// A relay-only node checks what it receives and passes it on, but keeps
// nothing from other nodes (PROJECT.md, Section 8).
const relayOnly = () => nodeSettings?.relayOnly === true;

// What a relay-only node passes between neighbors that ask each other for
// history through it: only IDs, in memory.
const requestRelay = new RequestRelay({
  send: (nodeId, type, payload) => peerConnections.sendMessage(nodeId, type, payload),
  notFound: (nodeId, requestId, postId) => {
    try {
      peerConnections?.sendMessage(nodeId, 'POST_NOT_FOUND', { request_id: requestId, post_id: postId });
    } catch {
      // The requester left.
    }
  },
});
let relayAnnounceChain = Promise.resolve();

// Tells the other connected neighbors about records a neighbor offers that
// none offered before, so that they can ask for them through this node.
function announceRelayed(kind, ids, fromNodeId) {
  if (!ids.length) return;
  relayAnnounceChain = relayAnnounceChain.then(async () => {
    for (let index = 0; index < ids.length; index += 256) {
      broadcastPeerMessage(kind === 'post' ? 'POST_CATALOG' : 'EVENT_CATALOG', { ids: ids.slice(index, index + 256) }, { excludeNodeId: fromNodeId });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  });
}

// Sends a relayed record to the neighbors that asked for it.
function passRelayed(waiting, type, payload) {
  for (const [nodeId, requestId] of waiting) {
    try {
      peerConnections?.sendMessage(nodeId, type, type === 'POST_DATA' && requestId ? { ...payload, request_id: requestId } : payload);
    } catch {
      // The requester left.
    }
  }
}

function connectedPeerCount() {
  return [...peerStates.values()].filter((state) => state === 'connected').length;
}

function renderAppStatus() {
  const connected = connectedPeerCount();
  const connectedLabel = `${connected} connected ${connected === 1 ? 'node' : 'nodes'}`;
  elements.status.textContent = statusMessage ? `${statusMessage} · ${connectedLabel}` : connectedLabel;
  elements.status.classList.toggle('is-error', statusIsError);
  updateReloadHint();
}

// After a while with no connected node, the page suggests a reload, which
// also loads a newer app, as after a change of the protocol. It shows when
// no signaling server is reachable, or when other nodes are known but none
// connects; a node alone on its servers has nobody to reach. The page never
// reloads by itself: the owner may be reading or writing.
const RELOAD_HINT_DELAY_MS = Number(import.meta.env?.VITE_VANILLA_RELOAD_HINT_MS) || 60_000;
let disconnectedSince = null;

// The site serves a newer app than this page runs (src/app-version.js). It
// is checked every 30 minutes, when the tab comes back into view, and at
// once when announcements name a higher protocol version.
const VERSION_CHECK_INTERVAL_MS = 30 * 60_000;
const runningScriptPaths = [...document.querySelectorAll('script[type="module"][src]')].map((script) => new URL(script.src).pathname);
let newerAppAvailable = false;
let lastVersionCheck = 0;

async function checkAppVersion(minimumIntervalMs) {
  if (newerAppAvailable || Date.now() - lastVersionCheck < minimumIntervalMs) return;
  lastVersionCheck = Date.now();
  if (!(await checkForNewerApp({ runningPaths: runningScriptPaths }))) return;
  newerAppAvailable = true;
  updateReloadHint();
}

function updateReloadHint() {
  if (newerAppAvailable) {
    elements.reloadHintText.textContent = 'A new version of Vanilla is available. Reload the page to update.';
    elements.reloadHint.hidden = false;
    return;
  }
  if (announcesNewerProtocol({
    nodeAnnouncements: nodeDirectory?.list() ?? [],
    serverAnnouncements: [
      ...(networkSettings?.servers ?? []).map(({ announcement }) => announcement).filter(Boolean),
      ...(signaling?.connectedAnnouncements ?? []),
    ],
    peerVersion: PEER_PROTOCOL_VERSION,
    signalingVersion: SIGNALING_VERSION,
  })) void checkAppVersion(60_000);
  if (!networkWanted || connectedPeerCount() > 0) {
    disconnectedSince = null;
    elements.reloadHint.hidden = true;
    return;
  }
  disconnectedSince ??= Date.now();
  const waitedLongEnough = Date.now() - disconnectedSince >= RELOAD_HINT_DELAY_MS;
  const nobodyReachable = !signaling?.authenticated || reachableNodeIds().length > 0;
  elements.reloadHint.hidden = !(waitedLongEnough && nobodyReachable);
}

setInterval(updateReloadHint, 5_000);
setInterval(() => void checkAppVersion(VERSION_CHECK_INTERVAL_MS), VERSION_CHECK_INTERVAL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') void checkAppVersion(5 * 60_000);
});

function report(message, isError = false) {
  statusMessage = message;
  statusIsError = isError;
  renderAppStatus();
}

function showNode() {
  elements.setup.hidden = true;
  elements.backupPanel.hidden = false;
  elements.exportForm.hidden = false;
  elements.nodePanel.hidden = false;
  elements.networkPanel.hidden = false;
  elements.composer.hidden = routeNotifications;
  elements.postsPanel.hidden = routeNotifications;
  elements.notificationsPanel.hidden = !routeNotifications;
  if (routeNotifications) document.title = 'Notifications | Vanilla';
  elements.nodeId.textContent = identity.nodeId;
  const identicon = createIdenticon(identity.nodeId, { size: 180 });
  identicon.setAttribute('aria-label', `Identicon of your node ${identity.nodeId}`);
  const label = document.createElement('code');
  label.textContent = `${identity.nodeId.slice(0, 15)}…`;
  elements.nodeIdenticon.replaceChildren(identicon, label);
  elements.nodeIdenticon.title = identity.nodeId;
}

function shortNodeId(nodeId) {
  const hash = nodeId.replace(/^sha256:/u, '');
  return `${hash.slice(0, 8)}…${hash.slice(-8)}`;
}

// Interests that other nodes published in their announcements.
function knownInterests() {
  const byNode = new Map((nodeDirectory?.list() ?? []).map(({ payload }) => [payload.node_id, payload.interests]));
  return (nodeId) => byNode.get(nodeId);
}

// Nodes this node may connect to: those on its servers, those its servers
// suggested, and those whose announcements it learned from other nodes,
// which may be on sites its servers reach through federation.
function reachableNodeIds() {
  const now = Date.now();
  for (const [nodeId, until] of suggestedNodes) {
    if (until <= now) suggestedNodes.delete(nodeId);
  }
  for (const [nodeId, until] of unreachableUntil) {
    if (until <= now) unreachableUntil.delete(nodeId);
  }
  const announced = (nodeDirectory?.list() ?? []).map(({ payload }) => payload.node_id)
    .filter((nodeId) => !unreachableUntil.has(nodeId));
  return [...new Set([...(signaling?.nodes ?? []), ...suggestedNodes.keys(), ...announced])];
}

// A node on none of this node's servers that could not be reached waits
// before it is tried again.
function markUnreachable(nodeId) {
  if (signaling?.nodes.has(nodeId)) return;
  suggestedNodes.delete(nodeId);
  unreachableUntil.set(nodeId, Date.now() + UNREACHABLE_COOLDOWN_MS);
}

function renderNetworkNodes(nodeIds = reachableNodeIds()) {
  elements.availableNodes.replaceChildren();
  const interestsOf = knownInterests();
  for (const nodeId of nodeIds) {
    const item = document.createElement('li');
    const label = document.createElement('code');
    label.textContent = shortNodeId(nodeId);
    label.title = nodeId;
    const button = document.createElement('button');
    button.className = 'button button-quiet button-small';
    button.type = 'button';
    const state = peerStates.get(nodeId);
    if (state === 'connected') button.textContent = 'Connected';
    else if (state === 'connecting') button.textContent = 'Connecting…';
    else button.textContent = 'Connect';
    button.disabled = !peerConnections || state === 'connected' || state === 'connecting' ||
      peerConnections.peers.size >= peerConnections.maxConnections;
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await peerConnections.connect(nodeId);
      } catch (error) {
        elements.signalingStatus.textContent = error.message || 'Could not start the peer connection.';
        button.disabled = false;
      }
    });
    const theirs = interestsOf(nodeId);
    const shared = theirs ? sharedInterests(ownInterests, theirs) : [];
    const note = document.createElement('span');
    note.className = 'peer-status';
    note.textContent = shared.length > 0 ? `${shared.length} shared ${shared.length === 1 ? 'interest' : 'interests'}` : '';
    note.title = theirs ? `Interests: ${theirs.join(', ') || 'none'}` : 'Interests not announced yet';
    item.append(label, note, button);
    elements.availableNodes.append(item);
  }
}

function renderPeerStates() {
  elements.peerConnections.replaceChildren();
  for (const [nodeId, state] of peerStates) {
    const item = document.createElement('li');
    const label = document.createElement('code');
    label.textContent = shortNodeId(nodeId);
    label.title = nodeId;
    const status = document.createElement('span');
    status.className = 'peer-status';
    const error = peerErrors.get(nodeId);
    status.textContent = error ? `${state}: ${error}` : state;
    if (error) status.title = error;
    item.append(createIdenticon(nodeId), label, status);
    elements.peerConnections.append(item);
  }
}

function stopNetwork({ disableAuto = false } = {}) {
  networkGeneration += 1;
  clearTimeout(peerRetryTimer);
  clearTimeout(announcementTimer);
  clearTimeout(isolationTimer);
  clearInterval(candidateTimer);
  candidateTimer = null;
  suggestedNodes.clear();
  unreachableUntil.clear();
  announcementTimer = null;
  isolationTimer = null;
  ownAnnouncement = null;
  peerRetryTimer = null;
  if (disableAuto) automaticConnectionEnabled = false;
  networkWanted = false;
  const oldPeers = peerConnections;
  peerConnections = null;
  oldPeers?.close();
  const oldSignaling = signaling;
  signaling = null;
  peerStates.clear();
  lastPresentNodes = new Set();
  offeredPostIds.clear();
  requestRelay.clear();
  peerErrors.clear();
  peerRetryAfter.clear();
  peerAttemptPending = false;
  oldSignaling?.stop();
  renderNetworkNodes([]);
  renderServers();
  renderPeerStates();
  renderAppStatus();
  elements.signalingConnect.disabled = false;
  elements.signalingDisconnect.disabled = true;
  elements.signalingStatus.textContent = 'Not connected to a signaling server.';
}

function schedulePeerRetry(delay = 5_000) {
  if (!automaticConnectionEnabled || !networkSettings?.autoConnect || peerRetryTimer) return;
  peerRetryTimer = setTimeout(() => {
    peerRetryTimer = null;
    maybeConnectToPeer();
  }, delay);
}

function maybeConnectToPeer() {
  if (!automaticConnectionEnabled || !networkSettings?.autoConnect || !signaling?.authenticated ||
    !peerConnections || peerAttemptPending || peerConnections.peers.size >= peerConnections.maxConnections) return;
  const now = Date.now();
  const candidates = reachableNodeIds()
    .filter((nodeId) => !peerConnections.peers.has(nodeId))
    .sort();
  const candidate = chooseCandidate({
    candidates: candidates.filter((nodeId) => (peerRetryAfter.get(nodeId) ?? 0) <= now),
    peers: [...peerConnections.peers.keys()],
    interestsOf: knownInterests(),
    ownInterests,
    affinityShare: nodeSettings.affinityShare,
    maxConnections: peerConnections.maxConnections,
  });
  if (!candidate) {
    const nextRetry = candidates.reduce((earliest, nodeId) => Math.min(earliest, peerRetryAfter.get(nodeId) ?? Infinity), Infinity);
    if (Number.isFinite(nextRetry)) schedulePeerRetry(Math.max(250, nextRetry - now));
    return;
  }

  peerAttemptPending = true;
  const attemptGeneration = networkGeneration;
  peerStates.set(candidate, 'connecting');
  renderPeerStates();
  renderNetworkNodes();
  peerConnections.connect(candidate).catch((error) => {
    elements.signalingStatus.textContent = error.message || 'Could not connect to the available node.';
  }).finally(() => {
    if (attemptGeneration !== networkGeneration) return;
    peerAttemptPending = false;
    maybeConnectToPeer();
  });
}

// A node that left every server and came back may have restarted, leaving
// this node with a dead connection to it, so the connection must answer.
let lastPresentNodes = new Set();
function checkReturningPeers(present) {
  for (const nodeId of present) {
    if (!lastPresentNodes.has(nodeId) && peerConnections?.peers.has(nodeId)) peerConnections.checkAlive(nodeId);
  }
  lastPresentNodes = present;
}

// A node that waits for a retry and is no longer on any server has left, so
// its state is dropped instead of piling up for the life of the page.
function forgetDepartedPeers(present) {
  let changed = false;
  for (const [nodeId, state] of peerStates) {
    if (state !== 'retrying' || present.has(nodeId)) continue;
    peerStates.delete(nodeId);
    peerRetryAfter.delete(nodeId);
    peerErrors.delete(nodeId);
    changed = true;
  }
  if (changed) renderPeerStates();
}

function attachSignalingHandlers(activeSignaling) {
  activeSignaling.addEventListener('nodes', (event) => {
    if (signaling !== activeSignaling) return;
    const present = new Set(event.detail);
    forgetDepartedPeers(new Set(reachableNodeIds()));
    checkReturningPeers(present);
    renderNetworkNodes();
    maybeConnectToPeer();
  });
  activeSignaling.addEventListener('signal', (event) => {
    if (signaling !== activeSignaling) return;
    if (event.detail.kind === 'offer' && !peerStates.has(event.detail.from_node_id)) {
      peerStates.set(event.detail.from_node_id, 'negotiating');
      renderPeerStates();
    }
  });
  activeSignaling.addEventListener('unavailable', (event) => {
    if (signaling !== activeSignaling) return;
    markUnreachable(event.detail);
    elements.signalingStatus.textContent = 'The target node is no longer available.';
  });
  activeSignaling.addEventListener('candidates', (event) => {
    if (signaling !== activeSignaling) return;
    void receiveCandidates(event.detail.announcements);
  });
  activeSignaling.addEventListener('status', () => {
    if (signaling !== activeSignaling) return;
    if (peerConnections) peerConnections.iceServers = currentIceServers();
    renderServers();
    renderSignalingSummary();
    void announceSelf();
  });
  activeSignaling.addEventListener('server-connected', (event) => {
    if (signaling !== activeSignaling) return;
    const { url, serverId, announcement: received } = event.detail;
    const announcement = isRelayableAnnouncement(received) ? received : null;
    void readSiteList();
    let spread = false;
    // Trust on first use: the first key a server proves is pinned, so a
    // different key at the same URL is rejected later.
    void changeServer(url, (server) => {
      spread = Boolean(announcement) && isNewerAnnouncement(announcement, server.announcement);
      return {
        ...server,
        serverId: server.serverId || serverId,
        lastConnectedAt: new Date().toISOString(),
        failures: 0,
        announcement: announcement ?? server.announcement,
      };
    }).then(() => {
      if (spread) broadcastServers([announcement]);
    });
  });
  activeSignaling.addEventListener('server-failed', (event) => {
    if (signaling !== activeSignaling) return;
    void changeServer(event.detail.url, (server) => ({ ...server, failures: Math.min(server.failures + 1, 1000) }));
  });
}

// The STUN servers of the connected sites that offer one (PROJECT.md,
// Section 10), then the owner's own STUN/TURN entries. New connections use
// the list as it is when they start.
function currentIceServers() {
  return [...siteStunServers(signaling?.connectedAnnouncements ?? []), ...networkSettings.iceServers];
}

async function changeNetworkSettings(update) {
  networkSettings = await updateNetworkSettings(database, update);
  signaling?.setServers(networkSettings.servers);
  renderServers();
}

async function changeServer(url, update) {
  try {
    await changeNetworkSettings((settings) => ({
      ...settings,
      servers: settings.servers.map((server) => (server.url === url ? update(server) : server)),
    }));
  } catch (error) {
    elements.signalingStatus.textContent = error.message || 'Could not save the signaling server.';
  }
}

async function removeServer(url) {
  try {
    await changeNetworkSettings((settings) => ({
      ...settings,
      servers: settings.servers.filter((server) => server.url !== url),
      // Other nodes still announce a removed server; do not rediscover it.
      ignoredServerIds: [...new Set([
        ...settings.ignoredServerIds,
        ...settings.servers.filter((server) => server.url === url && server.serverId).map(({ serverId }) => serverId),
      ])].slice(-MAX_IGNORED_SERVERS),
    }));
  } catch (error) {
    elements.signalingStatus.textContent = error.message || 'Could not remove the signaling server.';
  }
}

function announcementMessages(announcements) {
  const messages = [];
  for (let index = 0; index < announcements.length; index += MAX_ANNOUNCEMENT_ITEMS) {
    messages.push({ announcements: announcements.slice(index, index + MAX_ANNOUNCEMENT_ITEMS) });
  }
  return messages;
}

function broadcastServers(announcements, options) {
  for (const message of announcementMessages(announcements)) broadcastPeerMessage('BOOTSTRAP_LIST', message, options);
}

function broadcastNodes(announcements, options) {
  for (const message of announcementMessages(announcements)) broadcastPeerMessage('NODE_LIST', message, options);
}

// Announces this node when its connected servers change and before its
// announcement expires, at most once per minimum interval.
async function announceSelf() {
  clearTimeout(announcementTimer);
  announcementTimer = null;
  const serverIds = [...new Set(signaling?.connectedServerIds ?? [])].sort();
  if (serverIds.length === 0 || announcementPending) return;
  if (ownAnnouncement) {
    const { payload } = ownAnnouncement;
    const unchanged = payload.server_ids.join() === serverIds.join() &&
      JSON.stringify(payload.interests) === JSON.stringify(ownInterests);
    const interval = unchanged ? NODE_ANNOUNCEMENT_LIFETIME_MS / 2 : MIN_NODE_ANNOUNCEMENT_INTERVAL_MS;
    const remaining = Date.parse(payload.issued_at) + interval - Date.now();
    if (remaining > 0) {
      announcementTimer = setTimeout(() => void announceSelf(), remaining);
      return;
    }
  }
  announcementPending = true;
  const activeSignaling = signaling;
  try {
    const announcement = await createNodeAnnouncement(identity, { serverIds, protocolVersion: PEER_PROTOCOL_VERSION, interests: ownInterests });
    if (signaling === activeSignaling) {
      ownAnnouncement = announcement;
      broadcastNodes([announcement]);
      signaling.announce(announcement);
      requestCandidates();
      candidateTimer ??= setInterval(requestCandidates, CANDIDATE_REQUEST_INTERVAL_MS);
    }
  } catch (error) {
    elements.signalingStatus.textContent = error.message || 'Could not announce this node.';
    return;
  } finally {
    announcementPending = false;
  }
  void announceSelf();
}

// Asks the servers for neighbor candidates while this node has room for
// more connections. Servers choose them by affinity and at random.
function requestCandidates() {
  if (!signaling || !peerConnections || !networkSettings?.autoConnect) return;
  if (peerConnections.peers.size >= peerConnections.maxConnections) return;
  signaling.requestCandidates([...peerConnections.peers.keys()]);
}

async function receiveCandidates(announcements) {
  const activeSignaling = signaling;
  let added = false;
  for (const announcement of announcements) {
    try {
      const payload = await verifyNodeAnnouncement(announcement);
      if (payload.node_id === identity.nodeId) continue;
      // Known announcements give the candidate's interests and servers.
      nodeDirectory.add(announcement);
      suggestedNodes.set(payload.node_id, Math.min(Date.parse(payload.expires_at), Date.now() + CANDIDATE_LIFETIME_MS));
      unreachableUntil.delete(payload.node_id);
      added = true;
    } catch {
      // A server cannot vouch for a node: an invalid announcement is skipped.
    }
  }
  if (!added || signaling !== activeSignaling) return;
  renderNetworkNodes();
  maybeConnectToPeer();
}

async function receiveNodeList(nodeId, announcements) {
  const accepted = [];
  for (const announcement of announcements) {
    try {
      await verifyNodeAnnouncement(announcement);
      if (nodeDirectory.add(announcement)) accepted.push(announcement);
    } catch {
      // An expired or invalid announcement does not invalidate the others.
    }
  }
  if (accepted.length === 0) return;
  renderKnownNodes();
  renderNetworkNodes();
  broadcastNodes(accepted, { excludeNodeId: nodeId });
  maybeConnectToPeer();
}

function renderKnownNodes() {
  const count = nodeDirectory?.list().length ?? 0;
  elements.knownNodes.textContent = `${count} recently active ${count === 1 ? 'node' : 'nodes'} announced by neighbors.`;
}

// Without neighbors for a while, this node also looks for others on reserve
// servers, starting with those where it recently knew nodes.
function updateIsolation() {
  if (!signaling || !networkSettings.autoConnect) return;
  if ([...peerStates.values()].includes('connected')) {
    clearTimeout(isolationTimer);
    isolationTimer = null;
    signaling.setIsolation(false);
  } else {
    isolationTimer ??= setTimeout(() => signaling?.setIsolation(true, nodeDirectory.serverIds()), ISOLATION_DELAY_MS);
  }
}

async function receiveServerList(nodeId, announcements) {
  const valid = [];
  for (const announcement of announcements) {
    try {
      await verifyServerAnnouncement(announcement);
      valid.push(announcement);
    } catch {
      // An expired or invalid announcement does not invalidate the others.
    }
  }
  if (valid.length === 0) return;
  // Local endpoints matter only to nodes that already use a local server.
  const statuses = signaling?.statuses ?? new Map();
  const allowLocal = networkSettings.servers.some(({ url, source }) =>
    !isLearnedSource(source) && isLocalEndpoint(url) && statuses.get(url)?.status === 'connected');
  let accepted = [];
  await changeNetworkSettings((settings) => {
    let { servers } = settings;
    accepted = valid.filter((announcement) => {
      const merged = mergeDiscoveredServer(servers, announcement, {
        allowLocal, ignoredServerIds: settings.ignoredServerIds,
      });
      const changed = merged !== servers;
      servers = merged;
      return changed;
    });
    return { ...settings, servers };
  });
  if (accepted.length) broadcastServers(accepted, { excludeNodeId: nodeId });
}

// The site this page is served from lists the Vanilla sites it knows at
// SITES_PATH. The list is read when a server first connects and then every
// hour; each announcement is verified like one received from a node. A page
// not served by a Vanilla site (such as the development server) has no list.
const SITES_PATH = '/api/sites';
const SITE_LIST_INTERVAL_MS = 60 * 60 * 1000;
let siteListReadAt = 0;
let siteListTimer = null;
// More than the client keeps, so that a few invalid entries do not crowd out valid ones.
const MAX_KNOWN_SITES_READ = 64;

async function readSiteList() {
  if (Date.now() - siteListReadAt < SITE_LIST_INTERVAL_MS) return;
  siteListReadAt = Date.now();
  try {
    const response = await fetch(SITES_PATH, { headers: { accept: 'application/json' } });
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) return;
    const body = await response.json();
    if (Array.isArray(body?.sites)) await receiveServerList(null, body.sites.slice(0, MAX_KNOWN_SITES_READ));
  } catch {
    // The list is a convenience; nodes also learn sites from each other.
  }
}


function renderSignalingSummary() {
  const states = [...signaling.statuses.values()];
  const connected = states.filter(({ status }) => status === 'connected').length;
  if (states.length === 0) elements.signalingStatus.textContent = 'Add a signaling server to find other nodes.';
  else if (connected > 0) {
    elements.signalingStatus.textContent = `Connected to ${connected} of ${states.length} known signaling servers.`;
  } else if (states.some(({ status }) => status === 'connecting')) {
    elements.signalingStatus.textContent = 'Connecting and authenticating…';
  } else {
    elements.signalingStatus.textContent = 'No signaling server is connected. Established peer channels may remain open.';
  }
}

function serverButton(label, url, onClick) {
  const button = document.createElement('button');
  button.className = 'button button-quiet button-small';
  button.type = 'button';
  button.textContent = label;
  button.setAttribute('aria-label', `${label}: ${url}`);
  button.addEventListener('click', onClick);
  return button;
}

function renderServers() {
  elements.serverList.replaceChildren();
  const statuses = signaling?.statuses ?? new Map();
  for (const { url, serverId, source } of networkSettings?.servers ?? []) {
    const item = document.createElement('li');
    const label = document.createElement('code');
    label.textContent = url;
    label.title = serverId ? `Server ID: ${serverId}` : 'Server ID not learned yet';
    const status = document.createElement('span');
    status.className = 'peer-status';
    const { status: state = 'idle', error } = statuses.get(url) ?? {};
    const origin = { discovered: 'discovered · ', site: 'site · ' }[source] ?? '';
    const idleLabel = { discovered: 'reserve', site: 'not in use' }[source] ?? state;
    const stateLabel = state === 'idle' ? idleLabel : state;
    status.textContent = `${origin}${error ? `${stateLabel}: ${error}` : stateLabel}`;
    item.append(label, status);
    if (serverId && !isLearnedSource(source)) {
      item.append(serverButton('Forget key', url, () => changeServer(url, (server) => ({ ...server, serverId: '' }))));
    }
    item.append(serverButton('Remove', url, () => removeServer(url)));
    elements.serverList.append(item);
  }
  renderSites();
}

// Vanilla sites known to this node, from its own site and from other nodes.
function renderSites() {
  const statuses = signaling?.statuses ?? new Map();
  const sites = new Map();
  for (const { url, announcement } of networkSettings?.servers ?? []) {
    const siteUrl = announcement?.payload?.site_url;
    if (typeof siteUrl !== 'string' || !/^https?:\/\//u.test(siteUrl)) continue;
    const connected = statuses.get(url)?.status === 'connected';
    sites.set(siteUrl, (sites.get(siteUrl) ?? false) || connected);
  }
  const items = [...sites].map(([siteUrl, connected]) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = siteUrl;
    link.rel = 'noopener noreferrer';
    link.textContent = siteUrl;
    const status = document.createElement('span');
    status.className = 'peer-status';
    status.textContent = siteUrl === `${window.location.origin}/` ? 'this site' : connected ? 'signaling in use' : '';
    item.append(link, status);
    return item;
  });
  elements.siteList.replaceChildren(...items);
  if (items.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No Vanilla sites known yet.';
    elements.siteList.append(item);
  }
}

// The owner's propagation policy for a post. The node always offers its own.
function postPropagation(post, counts) {
  return post.payload.author === identity.nodeId ? 'normal' : propagationLevel(counts, nodeSettings);
}

function rememberDiscarded(ids) {
  for (const id of ids) discardedPostIds.add(id);
  for (const id of discardedPostIds) {
    if (discardedPostIds.size <= MAX_DISCARDED_POSTS) break;
    discardedPostIds.delete(id);
  }
}

// Returns true when the author already sent the most new posts allowed this
// hour. Only a valid signature counts, so nobody can spend another node's
// allowance with forged posts. Skipped posts are not remembered: a node may
// offer them again later.
async function exceedsAuthorRate(publicKey, post, text) {
  const author = post.payload?.author;
  if (author === identity.nodeId || authorRate.allows(author)) return false;
  if (!(await validatePost(publicKey, post, text))) throw new TypeError('Received post signature or content is invalid.');
  rateLimitedPosts += 1;
  elements.rateLimited.hidden = false;
  elements.rateLimited.textContent = `${rateLimitedPosts} ${rateLimitedPosts === 1 ? 'post was' : 'posts were'} skipped since this page opened because their node sent more than ${MAX_NEW_POSTS_PER_AUTHOR} new posts in an hour.`;
  return true;
}

// Returns true when the owner's policy discards a received post. Only posts
// with a valid signature are remembered as discarded.
async function discardIfBlocked(publicKey, post, text) {
  if (!post.payload || !(removedPostIds.has(post.payload.post_id) || isBlockedPost(post, text, moderationSettings, identity.nodeId))) return false;
  if (!(await validatePost(publicKey, post, text))) throw new TypeError('Received post signature or content is invalid.');
  rememberDiscarded([post.payload.post_id]);
  return true;
}

async function blockedPostIds(settings) {
  const [posts, contents] = await Promise.all([listAllPosts(database), getAllPostContents(database)]);
  return posts.filter((post) => (post.payload.author !== identity.nodeId && removedPostIds.has(post.payload.post_id)) ||
    isBlockedPost(post, contents.get(post.payload.content_id), settings, identity.nodeId))
    .map((post) => post.payload.post_id);
}

async function deleteBlockedPosts() {
  const ids = await blockedPostIds(moderationSettings);
  rememberDiscarded(ids);
  if (ids.length) await deleteReceivedPosts(database, ids);
}

// Saves new blocks, asking first when they would delete stored posts. Returns
// whether the owner went ahead.
async function changeModeration(changes, question) {
  // Normalize first, so the question counts exactly what will be deleted.
  const settings = { ...changes, blockedWords: normalizeBlockedWords(changes.blockedWords) };
  const { length } = await blockedPostIds(settings);
  const consequence = length
    ? `${length} stored ${length === 1 ? 'post' : 'posts'} will be permanently deleted from this device, including any you liked or replied to.` : '';
  const prompt = [question, consequence].filter(Boolean).join(' ');
  if (prompt && !window.confirm(prompt)) return false;
  moderationSettings = await saveModerationSettings(database, settings);
  discardedPostIds.clear();
  await deleteBlockedPosts();
  renderModeration();
  await renderPosts();
  return true;
}

async function blockAuthor(nodeId) {
  try {
    await changeModeration({
      ...moderationSettings, blockedAuthors: [...moderationSettings.blockedAuthors, nodeId],
    }, `Block node ${shortNodeId(nodeId)}?`);
  } catch (error) {
    report(error.message || 'Could not block this node.', true);
  }
}

async function planLocalRetention(settings) {
  const [posts, contents, events] = await Promise.all([
    listAllPosts(database), getAllPostContents(database), listInteractionEvents(database),
  ]);
  // Do not delete what the owner is reading or answering right now.
  const keepIds = new Set(routePostId ? postWithReplies(posts, routePostId).map(({ post }) => post.payload.post_id) : []);
  for (const postId of networkSearch?.accepted ?? []) keepIds.add(postId);
  for (const postId of networkSearch?.kept ?? []) keepIds.add(postId);
  // Posts on the feed are not removed while they are being read.
  for (const postId of feedShownIds ?? []) keepIds.add(postId);
  if (replyTargetId) keepIds.add(replyTargetId);
  return planRetention({
    posts, contents, events, settings, keepIds, localNodeId: identity.nodeId, blockedAuthors: moderationSettings.blockedAuthors,
  });
}

// Deletes temporary posts over the storage limit, one run at a time.
function applyRetention() {
  retentionChain = retentionChain.then(async () => {
    const { deleteIds, usedBytes, limitBytes } = await planLocalRetention(nodeSettings);
    if (deleteIds.length > 0) {
      // Recorded first, so an interrupted cleanup does not download them again.
      await addEvictedPostIds(database, deleteIds);
      evictedPostIds = new Set(await getEvictedPostIds(database));
      await deleteReceivedPosts(database, deleteIds);
      await renderPosts();
    }
    elements.temporaryUsage.textContent = `${Math.ceil(usedBytes / 1024)} KB of ${limitBytes / 1024} KB in use by temporary posts.`;
  }).catch((error) => {
    elements.temporaryUsage.textContent = error.message || 'Could not clean up temporary posts.';
  });
  return retentionChain;
}

function rememberOffer(nodeId, postId) {
  const offered = offeredPostIds.get(nodeId) ?? new Set();
  if (offered.size < MAX_OFFERED_POSTS_PER_PEER) offered.add(postId);
  offeredPostIds.set(nodeId, offered);
}

// Asks connected peers again for posts they offered that this node lacks.
async function requestOfferedPosts() {
  if (relayOnly()) return;
  for (const [nodeId, ids] of offeredPostIds) {
    if (peerStates.get(nodeId) !== 'connected') continue;
    const missing = [];
    for (const id of ids) if (!discardedPostIds.has(id) && !removedPostIds.has(id) && !(await getPostRecord(database, id))) missing.push(id);
    if (missing.length) await queueSyncRequests(nodeId, 'POST_REQUEST', missing);
  }
}

function scheduleRetention() {
  retentionTimer ??= setTimeout(() => {
    retentionTimer = null;
    void applyRetention();
  }, RETENTION_DELAY_MS);
}

function renderInterests() {
  elements.interests.value = ownInterests.join('\n');
}

function renderModeration() {
  elements.blockedWords.value = moderationSettings.blockedWords.join('\n');
  elements.blockedAuthors.replaceChildren();
  for (const nodeId of moderationSettings.blockedAuthors) {
    const item = document.createElement('li');
    const label = document.createElement('code');
    label.textContent = shortNodeId(nodeId);
    label.title = nodeId;
    const button = document.createElement('button');
    button.className = 'button button-quiet button-small';
    button.type = 'button';
    button.textContent = 'Unblock';
    button.addEventListener('click', () => {
      changeModeration({
        ...moderationSettings, blockedAuthors: moderationSettings.blockedAuthors.filter((id) => id !== nodeId),
      }).catch((error) => {
        elements.moderationStatus.textContent = error.message || 'Could not unblock this node.';
      });
    });
    item.append(createIdenticon(nodeId), label, button);
    elements.blockedAuthors.append(item);
  }
}

function sendCatalog(nodeId) {
  catalogSendChain = catalogSendChain.then(async () => {
    const events = (await listInteractionEvents(database)).slice(0, 10_000);
    const counts = countInteractions(events, moderationSettings.blockedAuthors);
    const posts = (await listAllPosts(database))
      .filter((post) => shouldOffer(postPropagation(post, counts.get(post.payload.post_id))))
      .slice(0, 10_000);
    // A relay-only node also offers what its other neighbors offer.
    const relayed = (kind, own) => (relayOnly()
      ? [...new Set([...own, ...requestRelay.catalogFor(nodeId, kind)])].slice(0, MAX_RELAYED_CATALOG)
      : own);
    const postIds = relayed('post', posts.map((post) => post.payload.post_id));
    for (let index = 0; index < postIds.length; index += 256) {
      peerConnections.sendMessage(nodeId, 'POST_CATALOG', { ids: postIds.slice(index, index + 256) });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const eventIds = relayed('event', [
      ...events.map((event) => event.payload.event_id),
      ...(await listDeletions(database)).map(({ event_id: id }) => id),
    ]);
    for (let index = 0; index < eventIds.length; index += 256) {
      peerConnections.sendMessage(nodeId, 'EVENT_CATALOG', { ids: eventIds.slice(index, index + 256) });
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }).catch((error) => {
    elements.signalingStatus.textContent = error.message || 'Could not send peer catalogs.';
  });
  return catalogSendChain;
}

function queueSyncRequests(nodeId, type, ids) {
  syncRequestChain = syncRequestChain.then(async () => {
    for (let index = 0; index < ids.length; index += 16) {
      const payload = { ids: ids.slice(index, index + 16) };
      if (type === 'POST_REQUEST') payload.request_id = crypto.randomUUID();
      peerConnections.sendMessage(nodeId, type, payload);
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
  }).catch((error) => {
    elements.signalingStatus.textContent = error.message || 'Could not request missing history.';
  });
  return syncRequestChain;
}

// The public key that verifies an author's records, if this node knows it.
async function authorPublicKeyFor(nodeId) {
  if (nodeId === identity.nodeId) return identity.publicKey;
  return (await getPeerIdentity(database, nodeId))?.public_key;
}

// Whether the author of a post deleted it.
async function deletedByAuthor(post) {
  const postId = post?.payload?.post_id;
  if (!deletedPostIds.has(postId)) return false;
  return (await listDeletionsForPost(database, postId)).some(({ author }) => author === post.payload.author);
}

// Keeps a deletion from another node and passes it on. A deletion that names
// a post stored here by someone else is dropped, and not passed on.
async function receiveDeletion(fromNodeId, event, hopCount, authorPublicKey) {
  if (relayOnly()) {
    if (!(await validateDeleteEvent(authorPublicKey, event))) throw new TypeError('Delete event signature or schema is invalid.');
    requestRelay.offer(fromNodeId, 'event', [event.payload.event_id]);
    passRelayed(requestRelay.receive(fromNodeId, 'event', event.payload.event_id), 'GOSSIP_EVENT',
      { event, hop_count: MAX_GOSSIP_HOPS, public_key: authorPublicKey });
    if (shouldForwardGossip(event.payload.event_id, hopCount) && hopCount < MAX_GOSSIP_HOPS) {
      broadcastPeerMessage('GOSSIP_EVENT', { event, hop_count: hopCount + 1, public_key: authorPublicKey }, { excludeNodeId: fromNodeId });
    }
    return;
  }
  let added;
  try {
    added = await saveDeletion(database, authorPublicKey, event);
  } catch (error) {
    if (error instanceof TypeError) return;
    throw error;
  }
  if (added) {
    deletedPostIds.add(event.payload.target_post_id);
    if (replyTargetId === event.payload.target_post_id) cancelReply();
    await renderPosts();
  }
  if (shouldForwardGossip(event.payload.event_id, hopCount) && hopCount < MAX_GOSSIP_HOPS) {
    broadcastPeerMessage('GOSSIP_EVENT', { event, hop_count: hopCount + 1, public_key: authorPublicKey }, { excludeNodeId: fromNodeId });
  }
}

// A relay-only node keeps no history of others: it passes catalogs and
// requests between its neighbors instead, and checks each record it passes
// on. Returns whether the message was handled here.
async function handleRelayedHistory(nodeId, publicKey, message) {
  const { type, payload } = message;
  if (type === 'POST_CATALOG' || type === 'EVENT_CATALOG') {
    const kind = type === 'POST_CATALOG' ? 'post' : 'event';
    announceRelayed(kind, requestRelay.offer(nodeId, kind, payload.ids), nodeId);
    return true;
  }
  if (type === 'POST_REQUEST' || type === 'EVENT_REQUEST') {
    // The node's own records are answered as usual; the rest are relayed.
    const kind = type === 'POST_REQUEST' ? 'post' : 'event';
    const own = [];
    const others = [];
    for (const id of payload.ids) {
      const stored = kind === 'post' ? await getPostRecord(database, id) : await getInteractionEvent(database, id) ?? await getDeletion(database, id);
      (stored ? own : others).push(id);
    }
    if (others.length) requestRelay.request(nodeId, kind, others, payload.request_id ?? null);
    if (!own.length) return true;
    message.payload = { ...payload, ids: own };
    return false;
  }
  if (type === 'POST_DATA') {
    const { post, text, public_key: authorPublicKey } = payload;
    const postId = post.payload?.post_id;
    const waiting = requestRelay.receive(nodeId, 'post', postId);
    if (!waiting.length) return true;
    const author = post.payload?.author;
    const key = authorPublicKey ?? (author === nodeId ? publicKey : null);
    if (!key || await deriveNodeId(key) !== author || !(await validatePost(key, post, text))) {
      throw new TypeError('Received post signature or content is invalid.');
    }
    if (await deletedByAuthor(post) || await discardIfBlocked(key, post, text)) {
      for (const [requester, requestId] of waiting) if (requestId) requestRelay.notFound(requester, requestId, postId);
      return true;
    }
    passRelayed(waiting, 'POST_DATA', { post, text, hop_count: MAX_GOSSIP_HOPS, public_key: key });
    return true;
  }
  if (type === 'POST_NOT_FOUND') {
    requestRelay.missing(nodeId, payload.request_id, payload.post_id);
    return true;
  }
  if (['LIKE_EVENT', 'FLAG_EVENT', 'SHARE_EVENT', 'CLEAR_EVENT'].includes(type)) {
    // A neighbor's own event, in answer to a relayed request: it goes on
    // with the key that verifies it, like any event of another author.
    const { event } = payload;
    if (event.payload?.author !== nodeId || !(await validateInteractionEvent(publicKey, event))) {
      throw new TypeError('Event author does not match the authenticated peer.');
    }
    passRelayed(requestRelay.receive(nodeId, 'event', event.payload.event_id), 'GOSSIP_EVENT',
      { event, hop_count: MAX_GOSSIP_HOPS, public_key: publicKey });
    return true;
  }
  return false;
}

async function handlePeerMessage({ nodeId, publicKey, message, type }) {
  if (type === 'HELLO') {
    for (const message of announcementMessages(relayableAnnouncements(networkSettings.servers))) {
      peerConnections.sendMessage(nodeId, 'BOOTSTRAP_LIST', message);
    }
    for (const message of announcementMessages([...(ownAnnouncement ? [ownAnnouncement] : []), ...nodeDirectory.list()])) {
      peerConnections.sendMessage(nodeId, 'NODE_LIST', message);
    }
    await sendCatalog(nodeId);
    return;
  }
  if (type === 'PONG') {
    elements.signalingStatus.textContent = `WebRTC DataChannel is active with ${nodeId.slice(0, 20)}…`;
    return;
  }
  if (message.type === 'NODE_LIST') {
    await receiveNodeList(nodeId, message.payload.announcements);
    return;
  }
  if (message.type === 'BOOTSTRAP_LIST') {
    await receiveServerList(nodeId, message.payload.announcements);
    return;
  }
  if (message.type === 'GOSSIP_POST') {
    const { hop_count: hopCount, post, public_key: authorPublicKey, text } = message.payload;
    const postId = post.payload?.post_id;
    if (await deletedByAuthor(post)) return;
    if (await discardIfBlocked(authorPublicKey, post, text)) return;
    if (relayOnly()) {
      // Seen before: already counted, and already forwarded by a path at
      // least as short.
      const previousHops = seenGossipHops.get(postId);
      if (previousHops !== undefined && previousHops <= hopCount) return;
      if (previousHops === undefined) {
        if (await exceedsAuthorRate(authorPublicKey, post, text)) return;
        if (!(await validatePost(authorPublicKey, post, text))) throw new TypeError('Received post signature or content is invalid.');
        authorRate.record(post.payload.author);
      }
      requestRelay.offer(nodeId, 'post', [postId]);
    } else {
      const alreadyStored = Boolean(await getPostRecord(database, postId));
      rememberOffer(nodeId, postId);
      if (!alreadyStored && evictedPostIds.has(postId)) return;
      if (!alreadyStored && await exceedsAuthorRate(authorPublicKey, post, text)) return;
      await saveReceivedPost(database, authorPublicKey, post, text);
      if (!alreadyStored) authorRate.record(post.payload.author);
      scheduleRetention();
      if (!alreadyStored) await renderPosts();
    }
    if (shouldForwardGossip(postId, hopCount) && hopCount < MAX_GOSSIP_HOPS) {
      const counts = countInteractions(await listEventsForPost(database, postId), moderationSettings.blockedAuthors);
      const level = postPropagation(post, counts.get(postId));
      broadcastPeerMessage('GOSSIP_POST', {
        hop_count: hopCount + 1,
        post,
        public_key: authorPublicKey,
        text,
      }, { excludeNodeId: nodeId, accept: () => shouldOffer(level) });
    }
    return;
  }
  if (message.type === 'GOSSIP_EVENT') {
    const { event, hop_count: hopCount, public_key: authorPublicKey } = message.payload;
    if (event.type === 'delete_event') {
      await receiveDeletion(nodeId, event, hopCount, authorPublicKey);
      return;
    }
    const eventId = event.payload?.event_id;
    if (relayOnly()) {
      if (!(await validateInteractionEvent(authorPublicKey, event))) throw new TypeError('Interaction event signature or schema is invalid.');
      requestRelay.offer(nodeId, 'event', [eventId]);
      passRelayed(requestRelay.receive(nodeId, 'event', eventId), 'GOSSIP_EVENT',
        { event, hop_count: MAX_GOSSIP_HOPS, public_key: authorPublicKey });
    } else {
      const alreadyStored = Boolean(await getInteractionEvent(database, eventId));
      await saveInteractionEvent(database, authorPublicKey, event);
      if (!alreadyStored) await renderPosts();
    }
    if (shouldForwardGossip(eventId, hopCount) && hopCount < MAX_GOSSIP_HOPS) {
      broadcastPeerMessage('GOSSIP_EVENT', {
        event,
        hop_count: hopCount + 1,
        public_key: authorPublicKey,
      }, { excludeNodeId: nodeId });
    }
    return;
  }
  if (message.type === 'SEARCH_REQUEST') {
    await searchRouter.receiveRequest(nodeId, message.payload);
    return;
  }
  if (message.type === 'SEARCH_RESULT') {
    await searchRouter.receiveResult(nodeId, message.payload);
    return;
  }
  if (relayOnly() && await handleRelayedHistory(nodeId, publicKey, message)) return;
  const { ids } = message.payload;
  if (message.type === 'POST_CATALOG') {
    for (const id of ids) rememberOffer(nodeId, id);
    const missing = [];
    for (const id of ids) if (!discardedPostIds.has(id) && !removedPostIds.has(id) && !evictedPostIds.has(id) && !(await getPostRecord(database, id))) missing.push(id);
    if (missing.length) await queueSyncRequests(nodeId, 'POST_REQUEST', missing);
  } else if (message.type === 'EVENT_CATALOG') {
    const missing = [];
    for (const id of ids) if (!(await getInteractionEvent(database, id)) && !(await getDeletion(database, id))) missing.push(id);
    if (missing.length) await queueSyncRequests(nodeId, 'EVENT_REQUEST', missing);
  } else if (message.type === 'POST_REQUEST') {
    const requestId = message.payload.request_id;
    for (const id of ids) {
      const record = await getPostRecord(database, id);
      if (record?.text !== null && record?.post) {
        const authorPublicKey = await authorPublicKeyFor(record.post.payload.author);
        if (authorPublicKey) {
          const payload = { ...record, hop_count: MAX_GOSSIP_HOPS, public_key: authorPublicKey };
          if (requestId) payload.request_id = requestId;
          peerConnections.sendMessage(nodeId, 'POST_DATA', payload);
        } else if (requestId) {
          peerConnections.sendMessage(nodeId, 'POST_NOT_FOUND', { request_id: requestId, post_id: id });
        }
      } else if (requestId) {
        peerConnections.sendMessage(nodeId, 'POST_NOT_FOUND', { request_id: requestId, post_id: id });
      }
    }
  } else if (message.type === 'EVENT_REQUEST') {
    for (const id of ids) {
      const deletion = await getDeletion(database, id);
      if (deletion) {
        peerConnections.sendMessage(nodeId, 'GOSSIP_EVENT', { event: deletion.event, hop_count: MAX_GOSSIP_HOPS, public_key: deletion.public_key });
        continue;
      }
      const event = await getInteractionEvent(database, id);
      if (event && event.payload.author !== identity.nodeId) {
        // An event by another author travels with the key that verifies it.
        // At the hop limit, the receiver keeps it without forwarding it.
        const authorPublicKey = await authorPublicKeyFor(event.payload.author);
        if (authorPublicKey) {
          peerConnections.sendMessage(nodeId, 'GOSSIP_EVENT', { event, hop_count: MAX_GOSSIP_HOPS, public_key: authorPublicKey });
        }
      } else if (event) {
        const eventType = {
          like_event: 'LIKE_EVENT',
          flag_event: 'FLAG_EVENT',
          share_event: 'SHARE_EVENT',
          clear_event: 'CLEAR_EVENT',
        }[event.type];
        peerConnections.sendMessage(nodeId, eventType, { event });
      }
    }
  } else if (message.type === 'POST_DATA') {
    const author = message.payload.post.payload?.author;
    const authorPublicKey = message.payload.public_key ?? (author === nodeId ? publicKey : null);
    if (!authorPublicKey || await deriveNodeId(authorPublicKey) !== author) {
      throw new TypeError('Post author key does not match the signed post.');
    }
    const postId = message.payload.post.payload.post_id;
    rememberOffer(nodeId, postId);
    if (evictedPostIds.has(postId) || await deletedByAuthor(message.payload.post)) return;
    const discarded = await discardIfBlocked(authorPublicKey, message.payload.post, message.payload.text);
    const alreadyStored = Boolean(await getPostRecord(database, postId));
    if (!discarded && !alreadyStored &&
      await exceedsAuthorRate(authorPublicKey, message.payload.post, message.payload.text)) return;
    if (!discarded) {
      await saveReceivedPost(database, authorPublicKey, message.payload.post, message.payload.text);
      if (!alreadyStored) authorRate.record(author);
      scheduleRetention();
    }
    if (!discarded) await renderPosts();
  } else if (message.type === 'POST_NOT_FOUND') {
    // Requests for missing history need no answer when a post is missing;
    // a post page searches other nodes instead (loadPostRoute).
  } else if (message.type === 'LIKE_EVENT' || message.type === 'FLAG_EVENT' ||
    message.type === 'SHARE_EVENT' || message.type === 'CLEAR_EVENT') {
    if (message.payload.event.payload?.author !== nodeId) throw new TypeError('Event author does not match the authenticated peer.');
    await saveInteractionEvent(database, publicKey, message.payload.event);
    await renderPosts();
  }
}

function broadcastPeerMessage(type, payload, { excludeNodeId, accept = () => true } = {}) {
  let sent = false;
  for (const nodeId of peerConnections?.peers.keys() ?? []) {
    if (nodeId === excludeNodeId || !accept()) continue;
    try {
      peerConnections.sendMessage(nodeId, type, payload);
      sent = true;
    } catch (error) {
      elements.signalingStatus.textContent = error.message || 'Could not send the update to the peer.';
    }
  }
  return sent;
}

function attachPeerHandlers(activePeerConnections) {
  activePeerConnections.addEventListener('peer-state', (event) => {
    if (peerConnections !== activePeerConnections) return;
    const { nodeId, state, error } = event.detail;
    if (error) {
      peerErrors.set(nodeId, error);
      elements.signalingStatus.textContent = `Peer ${nodeId.slice(0, 20)}…: ${error}`;
    } else if (state === 'connected') {
      peerErrors.delete(nodeId);
    }
    if (state === 'failed' || state === 'timeout' || state === 'closed' || state === 'stale') {
      offeredPostIds.delete(nodeId);
      requestRelay.forget(nodeId);
      if (state !== 'closed' && state !== 'stale') markUnreachable(nodeId);
      peerStates.set(nodeId, 'retrying');
      // A stale connection belongs to a node that came back, so it is
      // replaced at once.
      peerRetryAfter.set(nodeId, Date.now() + (state === 'stale' ? 0 : 5_000));
      schedulePeerRetry();
    } else {
      peerStates.set(nodeId, state);
    }
    renderPeerStates();
    renderNetworkNodes();
    renderAppStatus();
    updateIsolation();
    maybeConnectToPeer();
  });
  activePeerConnections.addEventListener('peer-message', (event) => {
    if (peerConnections !== activePeerConnections) return;
    void handlePeerMessage(event.detail).catch((error) => {
      elements.signalingStatus.textContent = error.message || 'Could not process a peer update.';
    });
  });
}

// Tabs of one browser profile share the node identity, and a signaling server
// keeps one connection per node, so only one tab may run the network. The tab
// that holds this lock keeps it until it closes; the others wait for it.
const NETWORK_LOCK = 'vanilla-node-network';
let networkLock = 'none';
let networkWanted = false;
// Whether this tab told the owner that it waits for another tab.
let waitingReported = false;

// Set when the owner asked to connect before reading the privacy notice:
// Got it then connects.
let connectAfterNotice = false;

function startNetwork() {
  if (!privacyNoticeSeen) {
    // Other nodes and servers learn this node's IP address once it
    // connects, so nothing connects before the notice is read.
    connectAfterNotice = true;
    elements.privacyNotice.hidden = false;
    elements.confirmAge.focus();
    report('Read the note above, confirm your age, and press Got it to connect.');
    elements.signalingStatus.textContent = 'Waiting for the privacy notice to be read.';
    elements.signalingConnect.disabled = false;
    return;
  }
  networkWanted = true;
  if (!navigator.locks || networkLock === 'held') {
    startNetworkNow();
    return;
  }
  if (networkLock === 'none') {
    networkLock = 'waiting';
    navigator.locks.request(NETWORK_LOCK, () => {
      networkLock = 'held';
      if (networkWanted) {
        startNetworkNow();
        if (waitingReported) report('The other tab closed, so this tab now connects this node.');
      }
      return new Promise(() => {});
    });
  }
  setTimeout(() => {
    if (networkLock === 'waiting' && networkWanted) {
      const message = 'This node is already connected in another tab of this browser. It will connect here when that tab closes.';
      elements.signalingStatus.textContent = message;
      report(message);
      waitingReported = true;
    }
  }, 300);
}

function startNetworkNow() {
  stopNetwork();
  networkWanted = true;
  nodeDirectory = new NodeDirectory(identity.nodeId);
  renderKnownNodes();
  signaling = new SignalingPool({
    identity,
    servers: networkSettings.servers,
    maxActive: networkSettings.maxServers,
    autoReconnect: networkSettings.autoConnect,
    serverHintsFor: (nodeId) => nodeDirectory?.get(nodeId)?.payload.server_ids ?? [],
  });
  peerConnections = new PeerConnections({
    nodeId: identity.nodeId,
    publicKey: identity.publicKey,
    sign: (envelope) => signEnvelope(identity, envelope),
    signaling,
    iceServers: currentIceServers(),
    maxConnections: nodeSettings.maxConnections,
  });
  attachPeerHandlers(peerConnections);
  attachSignalingHandlers(signaling);
  elements.signalingDisconnect.disabled = false;
  signaling.start();
  updateIsolation();
  renderSignalingSummary();
  siteListTimer ??= setInterval(() => { if (signaling) void readSiteList(); }, SITE_LIST_INTERVAL_MS);
}

// Shows an icon and a count, with the action spelled out for tooltips and
// screen readers.
function setActionContent(button, icon, label, count) {
  const number = document.createElement('span');
  number.textContent = String(count);
  button.replaceChildren(createIcon(icon), number);
  button.title = label;
  button.setAttribute('aria-label', `${label} (${count})`);
}

// When the notifications page opened, so that interactions newer than the
// previous visit stay marked as new while it is open.
let notificationsOpenedAfter;

// Records when interactions with the owner's posts arrived, then shows the
// number of posts with new ones on the feed, or the list on /notifications.
async function renderNotifications(posts, events, contents) {
  let [seenAt, arrivals, seenIds] = await Promise.all([
    getNotificationsSeenAt(database), listInteractionArrivals(database), listSeenInteractions(database),
  ]);
  const now = new Date();
  const missing = interactionsWithOwnPosts({ posts, events, nodeId: identity.nodeId })
    .filter((interaction) => !arrivals.has(interaction.id));
  // Interactions stored before notifications existed are not news: they get
  // their own time, never later than now, and count as seen.
  const records = missing.map((interaction) => ({
    id: interaction.id,
    received_at: seenAt === null ? backfilledArrival(interaction.created_at, now.getTime()) : now.toISOString(),
  }));
  if (records.length) {
    await addInteractionArrivals(database, records);
    for (const record of records) if (!arrivals.has(record.id)) arrivals.set(record.id, record.received_at);
  }
  if (seenAt === null || routeNotifications) {
    if (routeNotifications && notificationsOpenedAfter === undefined) notificationsOpenedAfter = seenAt;
    seenAt = now.toISOString();
    await saveNotificationsSeenAt(database, seenAt);
  }
  const items = summarizeNotifications({
    posts, events, nodeId: identity.nodeId, arrivals, blockedAuthors: moderationSettings.blockedAuthors,
    seenAt: routeNotifications ? notificationsOpenedAfter ?? seenAt : seenAt, seenIds,
  });
  if (isFeed) {
    const unread = items.filter((item) => item.isNew).length;
    elements.notificationsLink.hidden = false;
    elements.notificationsCount.hidden = unread === 0;
    elements.notificationsCount.textContent = String(unread);
    elements.notificationsLink.setAttribute('aria-label', unread ? `Notifications, ${unread} new` : 'Notifications');
    const title = 'Vanilla — a peer-to-peer social network';
    document.title = unread ? `(${unread}) ${title}` : title;
  }
  if (!routeNotifications) return;
  elements.emptyNotifications.hidden = items.length > 0;
  elements.notificationList.replaceChildren(...items.map((item) => notificationItem(item, contents.get(item.post.payload.content_id))));
}

function notificationItem({ post, likes, shares, flags, replies, lastAt, isNew }, text) {
  const card = document.createElement('li');
  card.className = 'post-card';
  const item = document.createElement('article');
  item.className = 'post';
  const meta = document.createElement('div');
  meta.className = 'post-meta';
  const link = document.createElement('a');
  link.href = `/posts/${encodeURIComponent(post.payload.post_id)}`;
  link.title = 'Open this post and its replies';
  const time = document.createElement('time');
  time.dateTime = lastAt;
  time.textContent = `Last interaction ${new Date(lastAt).toLocaleString()}`;
  link.append(time);
  meta.append(link);
  if (isNew) {
    const badge = document.createElement('span');
    badge.className = 'count-pill notification-new';
    badge.textContent = 'New';
    meta.append(badge);
  }
  const body = document.createElement('p');
  body.className = 'post-body';
  body.textContent = text ?? '[Post text is unavailable]';
  const counts = document.createElement('p');
  counts.className = 'notification-counts';
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  counts.textContent = [
    likes && plural(likes, 'like'), shares && plural(shares, 'share'),
    replies && `${replies} ${replies === 1 ? 'reply' : 'replies'}`, flags && plural(flags, 'flag'),
  ].filter(Boolean).join(' · ');
  item.append(meta, body, counts);
  card.append(item);
  return card;
}

async function renderPosts() {
  const [posts, events, contents] = await Promise.all([
    listAllPosts(database), listInteractionEvents(database), getAllPostContents(database),
  ]);
  await renderNotifications(posts, events, contents);
  const active = activeInteractions(events);
  const countsByPost = countInteractions(events, moderationSettings.blockedAuthors);
  const repliesByPost = new Map();
  for (const post of posts) {
    const parentId = post.payload.answer_to;
    if (parentId) repliesByPost.set(parentId, (repliesByPost.get(parentId) ?? 0) + 1);
  }
  let visiblePosts = posts;
  if (routePostId !== null) visiblePosts = postWithReplies(posts, routePostId).map(({ post }) => post);
  else if (routeNodeId !== null) visiblePosts = posts.filter((post) => post.payload.author === routeNodeId);
  else if (routeSearch) visiblePosts = currentSearchResults(posts, contents);
  if (isFeed) {
    feedShownIds ??= new Set(posts.map((post) => post.payload.post_id));
    for (const post of posts) {
      if (post.payload.author === identity.nodeId) feedShownIds.add(post.payload.post_id);
    }
    const shown = (post) => feedShownIds.has(post.payload.post_id);
    // An empty feed has nothing being read, so it fills with the newest posts
    // that arrive, up to 10, before new ones wait behind the button.
    if (!posts.some(shown)) feedFilling = true;
    if (feedFilling) {
      for (const post of posts) {
        if (posts.filter(shown).length >= FEED_FILL_POSTS) break;
        feedShownIds.add(post.payload.post_id);
      }
      if (posts.filter(shown).length >= FEED_FILL_POSTS) feedFilling = false;
    }
    visiblePosts = posts.filter(shown);
    const waiting = posts.length - visiblePosts.length;
    // Screen readers hear once that new posts are waiting, when the button
    // appears, not every time the count changes.
    if (waiting > 0 && elements.newPosts.hidden) {
      elements.newPostsAnnouncement.textContent = 'New posts are waiting at the top of the feed.';
    } else if (waiting === 0) {
      elements.newPostsAnnouncement.textContent = '';
    }
    elements.newPosts.hidden = waiting === 0;
    elements.newPosts.textContent = `Show ${waiting} new ${waiting === 1 ? 'post' : 'posts'}`;
  }
  // Redrawing removes a composer that sits in a post, so its focus is noted
  // first and given back once the composer is in place again.
  const composerFocus = document.activeElement === elements.text
    ? { start: elements.text.selectionStart, end: elements.text.selectionEnd } : null;
  elements.postList.replaceChildren();
  elements.postCount.textContent = String(visiblePosts.length);
  elements.emptyPosts.hidden = visiblePosts.length > 0 || routePostId !== null;
  if (postSearch && visiblePosts.some((post) => post.payload.post_id === routePostId)) {
    // The post can arrive after the search ended, when another node connects.
    postSearch = null;
    clearTimeout(networkSearch?.timer);
    networkSearch = null;
    document.title = 'Post | Vanilla';
    report('Post found.');
  }
  elements.postNotFound.hidden = postSearch !== 'missing';
  // Other pages show the composer only while replying.
  if (isSubpage) elements.composer.hidden = !replyTargetId;
  if (routePostId !== null) {
    elements.postsPanel.hidden = false;
    elements.postsPanel.querySelector('.section-heading').hidden = true;
    elements.postList.hidden = false;
  } else {
    elements.postsPanel.querySelector('.section-heading').hidden = false;
    elements.postList.hidden = false;
  }

  for (const conversation of groupConversations(visiblePosts)) {
    const card = document.createElement('li');
    card.className = 'post-card';
    for (const { post, level } of conversation) {
      const item = document.createElement('article');
      item.className = `post post-level-${Math.min(level, MAX_REPLY_INDENT)}`;
      item.dataset.postId = post.payload.post_id;

      const meta = document.createElement('div');
      meta.className = 'post-meta';
      const timestamp = document.createElement('time');
      timestamp.dateTime = post.payload.created_at;
      timestamp.textContent = new Date(post.payload.created_at).toLocaleString();
      const postLink = document.createElement('a');
      postLink.href = `/posts/${encodeURIComponent(post.payload.post_id)}`;
      postLink.title = 'Open this post';
      postLink.append(timestamp);
      const author = document.createElement('span');
      author.className = 'post-author';
      const signed = document.createElement('span');
      signed.className = 'signed-label';
      signed.textContent = post.payload.author === identity.nodeId ? 'Your node' : `Node ${post.payload.author.slice(0, 15)}…`;
      const authorLink = document.createElement('a');
      authorLink.className = 'post-author';
      authorLink.href = `/nodes/${post.payload.author}`;
      authorLink.title = `Show posts from ${post.payload.author}`;
      authorLink.append(createIdenticon(post.payload.author), signed);
      author.append(authorLink);
      if (post.payload.author !== identity.nodeId) {
        const block = document.createElement('button');
        block.className = 'block-node';
        block.type = 'button';
        block.title = 'Block node';
        block.setAttribute('aria-label', `Block node ${shortNodeId(post.payload.author)}`);
        block.append(createIcon('block'));
        block.addEventListener('click', () => void blockAuthor(post.payload.author));
        author.append(block);
      }
      meta.append(postLink, author);

      const body = document.createElement('p');
      body.className = 'post-body';
      const bodyText = contents.get(post.payload.content_id);
      if (bodyText === undefined) body.textContent = '[Post text is unavailable]';
      // Hashtags link to a search for them; the text stays text nodes.
      else body.append(...splitHashtags(bodyText).map((part) => {
        if (typeof part === 'string') return part;
        const link = document.createElement('a');
        link.className = 'hashtag';
        link.href = `/search${part.hash}`;
        link.textContent = part.tag;
        return link;
      }));

      const counts = countsByPost.get(post.payload.post_id) ?? { likes: 0, shares: 0, flags: 0 };
      const replyCount = repliesByPost.get(post.payload.post_id) ?? 0;
      const localEvent = active.find((event) => event.payload.author === identity.nodeId &&
        event.payload.target_post_id === post.payload.post_id &&
        (event.type === 'like_event' || event.type === 'flag_event'));
      const actions = document.createElement('div');
      actions.className = 'post-actions';
      const like = document.createElement('button');
      like.className = 'button button-quiet button-small';
      like.type = 'button';
      const ownLike = localEvent?.type === 'like_event';
      setActionContent(like, 'like', 'Like', counts.likes);
      like.classList.toggle('is-own-interaction', ownLike);
      like.setAttribute('aria-pressed', String(ownLike));
      like.addEventListener('click', () => void setInteraction(post.payload.post_id, 'like'));
      const flag = document.createElement('button');
      flag.className = 'button button-quiet button-small';
      flag.type = 'button';
      const ownFlag = localEvent?.type === 'flag_event';
      setActionContent(flag, 'flag', 'Flag as inappropriate', counts.flags);
      flag.classList.toggle('is-own-interaction', ownFlag);
      flag.setAttribute('aria-pressed', String(ownFlag));
      flag.addEventListener('click', () => void setInteraction(post.payload.post_id, 'flag'));
      const reply = document.createElement('button');
      reply.className = 'button button-quiet button-small';
      reply.type = 'button';
      setActionContent(reply, 'reply', 'Reply', replyCount);
      reply.addEventListener('click', () => beginReply(post));
      const shareControl = document.createElement('span');
      shareControl.className = 'share-control';
      const share = document.createElement('button');
      share.className = 'button button-quiet button-small';
      share.type = 'button';
      setActionContent(share, 'share', 'Copy link to share', counts.shares ?? 0);
      share.dataset.sharePostId = post.payload.post_id;
      share.addEventListener('click', () => void sharePost(post.payload.post_id));
      const shareTip = document.createElement('span');
      shareTip.className = 'share-tip';
      shareTip.setAttribute('role', 'status');
      shareTip.textContent = 'Post link copied.';
      shareTip.hidden = true;
      shareControl.append(share, shareTip);
      actions.append(like, flag, reply, shareControl);
      if (post.payload.author === identity.nodeId) {
        const remove = document.createElement('button');
        remove.className = 'button button-quiet button-small delete-post';
        remove.type = 'button';
        remove.replaceChildren(createIcon('delete'));
        remove.title = 'Delete this post';
        remove.setAttribute('aria-label', 'Delete this post');
        remove.addEventListener('click', () => void deleteOwnPost(post.payload.post_id));
        actions.append(remove);
      } else {
        const remove = document.createElement('button');
        remove.className = 'button button-quiet button-small delete-post';
        remove.type = 'button';
        remove.replaceChildren(createIcon('delete'));
        remove.title = 'Remove from this node';
        remove.setAttribute('aria-label', 'Remove from this node');
        remove.addEventListener('click', () => void removeOthersPost(post.payload.post_id));
        actions.append(remove);
      }

      item.append(meta);
      if (level === 0 && post.payload.answer_to && deletedPostIds.has(post.payload.answer_to)) {
        const context = document.createElement('span');
        context.className = 'reply-link';
        context.textContent = 'In reply to a deleted post';
        item.append(context);
      } else if (level === 0 && post.payload.answer_to) {
        const context = document.createElement('a');
        context.className = 'reply-link';
        context.href = `/posts/${encodeURIComponent(post.payload.answer_to)}`;
        context.textContent = 'In reply to another post';
        item.append(context);
      }
      item.append(body, actions);
      card.append(item);
    }
    elements.postList.append(card);
  }
  placeComposer(composerFocus);
}

// Prepares the page that lists the stored posts of one node.
function showNodeRoute() {
  if (routeNodeId === null) return;
  document.title = 'Node | Vanilla';
  const own = routeNodeId === identity.nodeId;
  elements.postsHeading.textContent = own ? 'Your posts' : 'Posts from this node';
  elements.emptyPosts.querySelector('p').textContent = routeNodeId
    ? 'No posts from this node are stored on this device.' : 'This node ID is not valid.';
  const details = document.createElement('div');
  if (routeNodeId) {
    const id = document.createElement('code');
    id.textContent = routeNodeId;
    details.append(id);
  }
  const back = document.createElement('a');
  back.href = '/';
  back.textContent = 'Return to the feed';
  details.append(back);
  elements.nodeProfile.replaceChildren(...(routeNodeId ? [createIdenticon(routeNodeId, { size: 64 })] : []), details);
  elements.nodeProfile.hidden = false;
}

// The posts of this node that match the search in the address, and the
// texts of the search page. An invalid query is reported, not thrown.
function currentSearchResults(posts, contents) {
  let terms = [];
  let problem = '';
  const input = queryFromHash(window.location.hash);
  try {
    ({ terms } = parseQuery(input));
  } catch (error) {
    problem = error.message;
  }
  elements.searchInput.value = input;
  document.title = input ? `${input} | Search | Vanilla` : 'Search | Vanilla';
  elements.emptyPosts.querySelector('p').textContent = problem ||
    (terms.length ? 'No posts stored on this device match this search.' : 'Type words to search the posts stored on this device.');
  return terms.length ? searchPosts(posts, (post) => contents.get(post.payload.content_id), terms) : [];
}

function showSearchRoute() {
  if (!routeSearch) return;
  elements.postsEyebrow.textContent = 'Search · stored in this browser';
  elements.postsHeading.textContent = 'Search results';
  elements.composer.hidden = true;
}

// Search of other nodes (PROJECT.md, Section 11.5). The search page, and a
// post page whose post is not stored here, ask neighbors in rings of 1, 2, …
// hops up to the search distance. The next ring starts only while the search
// has fewer than 20 results, or while the post has not been found.
const ENOUGH_SEARCH_RESULTS = 20;
const SEARCH_RING_SPACING_MS = 5_000;
const SEARCH_PEER_WAIT_MS = 15_000;
// The search on this page, or null: { criterion ({ query } or { post_id }),
// terms, ring, limit, state, ids, accepted, kept (posts accepted by earlier
// pages of the same node), timer, waitUntil }.
let networkSearch = null;
let lastSearchRingAt = 0;

const connectedPeerIds = () => [...peerStates].filter(([, state]) => state === 'connected').map(([nodeId]) => nodeId);
const hopsLabel = (count) => `${count} ${count === 1 ? 'hop' : 'hops'}`;

const searchRouter = new SearchRouter({
  send: (nodeId, type, payload) => peerConnections.sendMessage(nodeId, type, payload),
  neighbors: connectedPeerIds,
  localResults: searchResultsToShare,
  verify: ({ post, text, public_key: publicKey }) => validatePost(publicKey, post, text),
  onResults: receiveSearchResults,
});

async function shareableResult(post, text) {
  const publicKey = await authorPublicKeyFor(post.payload.author);
  return publicKey && typeof text === 'string' ? { post, text, public_key: publicKey } : null;
}

// What this node answers to a neighbor's search: the newest stored posts that
// match a query, or are by an author, and that it would offer anyway, or a
// post and its newest replies, as it would answer a request for that post.
async function searchResultsToShare({ query, post_id: postId, author, before }) {
  const [posts, contents] = await Promise.all([listAllPosts(database), getAllPostContents(database)]);
  const textOf = (post) => contents.get(post.payload.content_id);
  const results = [];
  if (postId) {
    const record = await getPostRecord(database, postId);
    const found = record?.post && await shareableResult(record.post, record.text);
    if (!found) return [];
    results.push(found);
    for (const reply of posts.filter((post) => post.payload.answer_to === postId)) {
      if (results.length >= MAX_SEARCH_RESULT_ITEMS) break;
      const item = await shareableResult(reply, textOf(reply));
      if (item) results.push(item);
    }
    return results;
  }
  const counts = countInteractions(await listInteractionEvents(database), moderationSettings.blockedAuthors);
  const candidates = author
    ? posts.filter((post) => post.payload.author === author && (!before || post.payload.created_at < before))
      .sort((left, right) => right.payload.created_at.localeCompare(left.payload.created_at))
    : searchPosts(posts, textOf, parseQuery(query).terms);
  for (const post of candidates) {
    if (results.length >= MAX_SEARCH_RESULT_ITEMS) break;
    if (!shouldOffer(postPropagation(post, counts.get(post.payload.post_id)))) continue;
    const item = await shareableResult(post, textOf(post));
    if (item) results.push(item);
  }
  return results;
}

// Results of this node's search, already verified by the router. They pass
// this node's moderation and are kept as temporary received posts.
async function receiveSearchResults(searchId, results) {
  const session = networkSearch;
  if (!session?.ids.has(searchId) || relayOnly()) return;
  let added = false;
  for (const { post, text, public_key: publicKey } of results) {
    const postId = post.payload.post_id;
    if (session.accepted.has(postId)) continue;
    if (session.accepted.size >= MAX_RESULTS_PER_SEARCH) break;
    if (!fitsCriterion({ ...session.criterion, terms: session.terms }, post, text)) continue;
    if (await deletedByAuthor(post)) continue;
    if (await discardIfBlocked(publicKey, post, text)) continue;
    await saveReceivedPost(database, publicKey, post, text);
    session.accepted.add(postId);
    added = true;
  }
  if (!added) return;
  scheduleRetention();
  await renderPosts();
}

// Whether the search has found enough to stop growing.
async function searchSatisfied(session) {
  if (session.criterion.post_id) {
    const record = await getPostRecord(database, session.criterion.post_id);
    return Boolean(record?.post && record.text !== null);
  }
  const [posts, contents] = await Promise.all([listAllPosts(database), getAllPostContents(database)]);
  if (session.criterion.author) {
    const { author, before } = session.criterion;
    const found = posts.filter((post) => post.payload.author === author && (!before || post.payload.created_at < before));
    // An older page is enough with one answer's worth of posts.
    return found.length >= (before ? MAX_SEARCH_RESULT_ITEMS : ENOUGH_SEARCH_RESULTS);
  }
  return searchPosts(posts, (post) => contents.get(post.payload.content_id), session.terms).length >= ENOUGH_SEARCH_RESULTS;
}

function renderNetworkSearch() {
  const session = networkSearch;
  elements.networkSearch.hidden = !session;
  if (!session) return;
  elements.networkSearchStatus.textContent = {
    waiting: 'Waiting for a connected node to search other nodes…',
    direct: 'This node is connected, so its posts arrive directly.',
    searching: `Searching other nodes up to ${hopsLabel(session.ring)} away…`,
    done: session.ring ? `Searched other nodes up to ${hopsLabel(session.ring)} away.` : 'No connected nodes to ask.',
  }[session.state];
  elements.searchFurther.hidden = session.state !== 'done' || session.ring >= MAX_SEARCH_HOPS;
  elements.searchFurther.textContent = session.ring ? 'Search further' : 'Search other nodes';
  // A page of older posts is offered while the last one found any.
  elements.olderPosts.hidden = !session.criterion.author || session.state !== 'done' || session.ring === 0 ||
    (session.criterion.before && session.accepted.size === 0);
  if (session.criterion.before && session.state === 'done' && session.accepted.size === 0) {
    elements.networkSearchStatus.textContent = `No older posts were found on other nodes up to ${hopsLabel(session.ring)} away.`;
  }
  if (!session.criterion.post_id || postSearch === null) return;
  // A post page reports the search in the status line, and a miss on its
  // not-found page, which holds the search controls.
  if (session.state === 'done') {
    // The not-found message already says how far the search went.
    elements.networkSearchStatus.textContent = '';
    showPostNotFound(session.ring
      ? `The post was not found on this device or on other nodes up to ${hopsLabel(session.ring)} away.`
      : 'This post was not found on this device, and there are no connected nodes to ask.');
  } else {
    report(elements.networkSearchStatus.textContent);
  }
}

function beginNetworkSearch(criterion, terms = [], kept = new Set()) {
  clearTimeout(networkSearch?.timer);
  networkSearch = {
    criterion, terms, ring: 0, limit: nodeSettings.searchHops, state: 'waiting', ids: new Set(), accepted: new Set(), kept,
    timer: null, waitUntil: Date.now() + (networkSettings.autoConnect ? SEARCH_PEER_WAIT_MS : 0),
  };
  runSearchRing(networkSearch);
  renderNetworkSearch();
}

// A node page searches other nodes for that node's posts, unless the node is
// this one (PROJECT.md, Section 11.5).
function startAuthorSearch() {
  if (!routeNodeId || routeNodeId === identity.nodeId) return;
  beginNetworkSearch({ author: routeNodeId });
}

// Starts the search of the search page's address, if it has terms.
function startNetworkSearch() {
  let parsed = null;
  try {
    parsed = parseQuery(queryFromHash(window.location.hash));
  } catch {
    // The page already reports an invalid query.
  }
  if (parsed?.terms.length) {
    beginNetworkSearch({ query: parsed.query }, parsed.terms);
    return;
  }
  clearTimeout(networkSearch?.timer);
  networkSearch = null;
  renderNetworkSearch();
}

function runSearchRing(session) {
  if (networkSearch !== session) return;
  const spacing = lastSearchRingAt + SEARCH_RING_SPACING_MS - Date.now();
  if (spacing > 0) {
    session.timer = setTimeout(() => runSearchRing(session), spacing);
    return;
  }
  // A connected author sends its whole history when the catalogs are
  // exchanged, so its posts are not searched for.
  if (session.criterion.author && peerStates.get(session.criterion.author) === 'connected') {
    session.state = 'direct';
    renderNetworkSearch();
    return;
  }
  if (connectedPeerIds().length === 0) {
    session.state = Date.now() < session.waitUntil ? 'waiting' : 'done';
    if (session.state === 'waiting') session.timer = setTimeout(() => runSearchRing(session), 1_000);
    renderNetworkSearch();
    return;
  }
  session.ring += 1;
  session.state = 'searching';
  lastSearchRingAt = Date.now();
  const searchId = crypto.randomUUID();
  session.ids.add(searchId);
  searchRouter.start(searchId, session.criterion, session.ring);
  renderNetworkSearch();
  session.timer = setTimeout(() => void finishSearchRing(session), Math.max(SEARCH_RING_SPACING_MS, 2_000 * session.ring));
}

async function finishSearchRing(session) {
  if (networkSearch !== session) return;
  const satisfied = await searchSatisfied(session);
  if (networkSearch !== session) return;
  if (!satisfied && session.ring < session.limit) {
    runSearchRing(session);
    return;
  }
  session.state = 'done';
  renderNetworkSearch();
}

elements.newPosts.addEventListener('click', async () => {
  // The replies to own posts that this shows are seen: they no longer count
  // as notifications. Only posts that waited are marked, not the whole feed.
  if (feedShownIds) {
    const waiting = (await listAllPosts(database)).map((post) => post.payload.post_id).filter((id) => !feedShownIds.has(id));
    await markInteractionsSeen(database, waiting);
  }
  feedShownIds = null;
  feedFilling = false;
  await renderPosts();
  elements.postsPanel.scrollIntoView({ block: 'start' });
});

// The next page of a node's posts: those created before the oldest one
// stored here.
elements.olderPosts.addEventListener('click', async () => {
  const session = networkSearch;
  if (!session?.criterion.author || session.state !== 'done') return;
  const { author } = session.criterion;
  const oldest = (await listAllPosts(database))
    .filter((post) => post.payload.author === author)
    .reduce((first, post) => (!first || post.payload.created_at < first ? post.payload.created_at : first), null);
  if (networkSearch !== session) return;
  const kept = new Set([...session.kept, ...session.accepted]);
  beginNetworkSearch(oldest ? { author, before: oldest } : { author }, [], kept);
});

elements.searchFurther.addEventListener('click', () => {
  const session = networkSearch;
  if (!session || session.state !== 'done') return;
  session.limit = Math.min(MAX_SEARCH_HOPS, session.ring + 1);
  session.waitUntil = Date.now() + SEARCH_PEER_WAIT_MS;
  session.state = 'waiting';
  if (session.criterion.post_id) {
    postSearch = 'searching';
    elements.postNotFound.hidden = true;
  }
  runSearchRing(session);
  renderNetworkSearch();
});

// A search opens /search#q=…; on the search page only the '#' part changes.
elements.searchForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const query = elements.searchInput.value.trim();
  if (routeSearch) window.location.hash = searchHash(query);
  else window.location.assign(`/search${searchHash(query)}`);
});
window.addEventListener('hashchange', () => {
  if (!routeSearch || !database || !identity) return;
  void renderPosts();
  startNetworkSearch();
});

async function loadPostRoute() {
  if (routePostId === null) return;
  document.title = routePostId ? 'Post | Vanilla' : 'Post not found | Vanilla';
  elements.composer.hidden = true;
  elements.postsPanel.hidden = false;
  elements.postsPanel.querySelector('.section-heading').hidden = true;
  if (!routePostId) {
    showPostNotFound('This post ID is not valid.');
    return;
  }
  const local = await getPostRecord(database, routePostId);
  if (local?.post && local.text !== null) {
    await renderPosts();
    return;
  }
  if (deletedPostIds.has(routePostId)) {
    showPostNotFound('This post was deleted.');
    return;
  }
  // The post is searched on other nodes in rings, like a search by terms.
  postSearch = 'searching';
  elements.postNotFound.insertBefore(elements.networkSearch, elements.postNotFound.lastElementChild);
  beginNetworkSearch({ post_id: routePostId });
}

function showPostNotFound(message) {
  postSearch = 'missing';
  document.title = 'Post not found | Vanilla';
  elements.postList.hidden = true;
  elements.postNotFound.hidden = false;
  elements.postNotFoundId.textContent = routePostId || 'invalid ID';
  elements.postNotFound.querySelector('#post-not-found-message').textContent = message;
  elements.postCount.textContent = '404';
  report('Post not found.', true);
}

// A reply is written right below the post it answers: the composer moves into
// that post's card and back to its place at the top afterwards. Each reply's
// draft is kept, in memory, until it is published or the page closes, and
// the draft of a new post waits meanwhile; one never becomes the other.
const composerHome = { parent: elements.composer.parentNode, next: elements.composer.nextSibling };
const replyDrafts = new Map();
let newPostDraft = '';

function setComposerText(text) {
  elements.text.value = text;
  elements.text.dispatchEvent(new Event('input'));
}

// Puts the composer below the post being answered, or at the top when there is
// no reply or its post is not on the page. Typing focus survives the move:
// `focus` is { start, end } when the composer had it before a redraw.
function placeComposer(focus = undefined) {
  const typing = focus !== undefined ? focus !== null : document.activeElement === elements.text;
  const { start, end } = focus ?? { start: elements.text.selectionStart, end: elements.text.selectionEnd };
  const target = replyTargetId &&
    [...elements.postList.querySelectorAll('article[data-post-id]')].find((item) => item.dataset.postId === replyTargetId);
  if (target) {
    if (target.nextSibling !== elements.composer) target.after(elements.composer);
  } else if (elements.composer.parentNode !== composerHome.parent) {
    composerHome.parent.insertBefore(elements.composer, composerHome.next);
  }
  if (typing && document.activeElement !== elements.text) {
    elements.text.focus({ preventScroll: true });
    elements.text.setSelectionRange(start, end);
  }
}

function beginReply(post) {
  if (replyTargetId) saveReplyDraft();
  else newPostDraft = elements.text.value;
  replyTargetId = post.payload.post_id;
  setComposerText(replyDrafts.get(replyTargetId) ?? '');
  elements.replyContext.hidden = false;
  elements.composerTitle.textContent = 'Your reply';
  elements.publish.textContent = 'Publish reply';
  elements.text.placeholder = 'Write your reply…';
  elements.composer.hidden = false;
  placeComposer();
  elements.composer.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  elements.text.focus({ preventScroll: true });
}

function saveReplyDraft() {
  if (elements.text.value) replyDrafts.set(replyTargetId, elements.text.value);
  else replyDrafts.delete(replyTargetId);
}

// Ends the reply, keeping its draft. With `restoreFocus`, focus returns to the
// post's Reply button, so that keyboard users stay where they were.
function cancelReply({ restoreFocus = false } = {}) {
  if (!replyTargetId) return;
  const postId = replyTargetId;
  saveReplyDraft();
  replyTargetId = null;
  if (isSubpage) elements.composer.hidden = true;
  elements.replyContext.hidden = true;
  elements.composerTitle.textContent = 'A new post';
  elements.publish.textContent = 'Publish post';
  elements.text.placeholder = 'What would you like to share?';
  setComposerText(newPostDraft);
  newPostDraft = '';
  placeComposer();
  if (restoreFocus) {
    const item = [...elements.postList.querySelectorAll('article[data-post-id]')].find((entry) => entry.dataset.postId === postId);
    item?.querySelector('button[title="Reply"]')?.focus();
  }
}

// Deletes one of the owner's posts here and asks every node to delete its
// copy. Nodes that are offline get the deletion later, with the catalog of
// events; a node that ignores the protocol may keep the post.
async function deleteOwnPost(postId) {
  const question = 'Delete this post? It is deleted here and on the nodes it reaches, now or when they connect later. ' +
    'Replies from other nodes stay. A node that is modified, or that never connects again, may keep a copy.';
  if (!window.confirm(question)) return;
  try {
    const event = await createDeleteEvent(identity, postId);
    await saveDeletion(database, identity.publicKey, event);
    deletedPostIds.add(postId);
    if (replyTargetId === postId) cancelReply();
    const delivered = broadcastPeerMessage('GOSSIP_EVENT', { event, hop_count: 1, public_key: identity.publicKey });
    shouldForwardGossip(event.payload.event_id, 0);
    await renderPosts();
    report(delivered ? 'Post deleted and the deletion sent to connected nodes.' : 'Post deleted on this device. Other nodes get the deletion when they connect.');
  } catch (error) {
    report(error.message || 'Could not delete the post.', true);
  }
}

// Removes a post of another node from this node only: nothing is sent, and
// the post is not stored, shown, or passed on again here.
async function removeOthersPost(postId) {
  const question = 'Remove this post from this node only? Other nodes keep their copies: only its author can delete it ' +
    'from the network. This node will not store, show, or pass it on again. Replies to it stay.';
  if (!window.confirm(question)) return;
  try {
    await addRemovedPostIds(database, [postId]);
    removedPostIds.add(postId);
    rememberDiscarded([postId]);
    await deleteReceivedPosts(database, [postId]);
    if (replyTargetId === postId) cancelReply();
    await renderPosts();
    report('Post removed from this node.');
  } catch (error) {
    report(error.message || 'Could not remove the post.', true);
  }
}

async function setInteraction(targetPostId, kind) {
  try {
    const events = await listInteractionEvents(database);
    const stream = events.filter((event) => event.payload.author === identity.nodeId &&
      event.payload.target_post_id === targetPostId);
    const revised = stream.filter((event) =>
      event.type === 'like_event' || event.type === 'flag_event' || event.type === 'clear_event');
    const currentRevision = Math.max(0, ...revised.map((event) => event.payload.revision));
    const current = activeInteractions(revised)[0];
    const nextKind = nextInteractionKind(current, kind);
    const signedEvent = await createInteractionEvent(identity, targetPostId, nextKind, currentRevision + 1);
    await saveInteractionEvent(database, identity.publicKey, signedEvent);
    // Removing a like can make the post temporary again.
    scheduleRetention();
    const delivered = broadcastPeerMessage('GOSSIP_EVENT', {
      event: signedEvent,
      hop_count: 1,
      public_key: identity.publicKey,
    });
    shouldForwardGossip(signedEvent.payload.event_id, 0);
    await renderPosts();
    const actionLabel = nextKind === 'clear' ? `${kind === 'like' ? 'Like' : 'Flag'} removed` : `${kind === 'like' ? 'Like' : 'Flag'} saved`;
    report(delivered ? `${actionLabel} and sent to the connected peer.` : `${actionLabel} on this device.`);
  } catch (error) {
    report(error.message || 'Could not save this interaction.', true);
  }
}

function showShareTip(targetPostId) {
  const shareButton = elements.postList.querySelector(`[data-share-post-id="${targetPostId}"]`);
  const tip = shareButton?.parentElement?.querySelector('.share-tip');
  if (!tip) return;
  clearTimeout(shareTipTimeout);
  tip.hidden = false;
  shareTipTimeout = setTimeout(() => { tip.hidden = true; }, 3_000);
}

async function sharePost(targetPostId) {
  let copied = false;
  try {
    const link = new URL(`/posts/${encodeURIComponent(targetPostId)}`, window.location.origin).href;
    await navigator.clipboard.writeText(link);
    copied = true;
    const event = await createShareEvent(identity, targetPostId);
    await saveInteractionEvent(database, identity.publicKey, event);
    broadcastPeerMessage('GOSSIP_EVENT', { event, hop_count: 1, public_key: identity.publicKey });
    shouldForwardGossip(event.payload.event_id, 0);
    await renderPosts();
    showShareTip(targetPostId);
  } catch (error) {
    if (copied) showShareTip(targetPostId);
    report(error.message || 'Could not copy the post link.', true);
  }
}

async function initialize() {
  try {
    // Firefox asks the owner first, and the answer may never come, so the
    // node starts without waiting for it.
    navigator.storage?.persist?.().catch(() => {});
    database = await openLocalDatabase();
    identity = await getLocalIdentity(database);

    if (!identity) {
      elements.setup.hidden = false;
      elements.backupPanel.hidden = false;
      elements.exportForm.hidden = true;
      report('Creating a local node identity…');
      identity = await getOrCreateLocalIdentity(database);
    }

    networkSettings = await getNetworkSettings(database);
    nodeSettings = await getNodeSettings(database);
    applyNodeSettings(nodeSettings);
    moderationSettings = await getModerationSettings(database);
    renderModeration();
    ownInterests = await getInterests(database);
    renderInterests();
    await deleteBlockedPosts();
    evictedPostIds = new Set(await getEvictedPostIds(database));
    deletedPostIds = new Set((await listDeletions(database)).map(({ target_post_id: id }) => id));
    removedPostIds = new Set(await getRemovedPostIds(database));
    scheduleRetention();
    elements.maxServers.value = String(networkSettings.maxServers);
    renderServers();
    elements.iceServers.value = JSON.stringify(networkSettings.iceServers);
    elements.autoConnect.checked = networkSettings.autoConnect;
    automaticConnectionEnabled = networkSettings.autoConnect;
    showNode();
    privacyNoticeSeen = await getPrivacyNoticeSeen(database);
    elements.privacyNotice.hidden = privacyNoticeSeen;
    showNodeRoute();
    showSearchRoute();
    await renderPosts();
    void loadPostRoute();
    if (routeSearch) startNetworkSearch();
    startAuthorSearch();
    if (!privacyNoticeSeen) {
      // Other nodes learn this node's IP address once it connects, so it
      // waits until the owner has read the privacy notice.
      report('Your local node is ready. Read the note above, confirm your age, and press Got it to connect.');
      elements.signalingStatus.textContent = 'Waiting for the privacy notice to be read.';
    } else if (networkSettings.autoConnect) {
      report('Your local node is ready. Connecting to signaling servers…');
      startNetwork();
    } else {
      report('Your local node is ready. Automatic connection is paused.');
      elements.signalingStatus.textContent = 'Automatic connection is paused. Press Connect to resume.';
    }
  } catch (error) {
    elements.setup.hidden = false;
    elements.createIdentity.hidden = false;
    report(error.message || 'The local application could not start.', true);
  }
}

// Slider positions of the retention weights, which always add up to 100.
let retentionPercents = {};

const nodeSettingControls = {
  maxConnections: ['max-connections', 'max-connections-value', (value) => String(value)],
  searchHops: ['search-hops', 'search-hops-value', (value) => String(value)],
  affinityShare: ['affinity-share', 'affinity-share-value', (value) => `${Math.round(value * 100)}%`],
  retentionAgeWeight: ['retention-age-weight', 'retention-age-weight-value', (value) => `${Math.round(value * 100)}%`],
  retentionLikesWeight: ['retention-likes-weight', 'retention-likes-weight-value', (value) => `${Math.round(value * 100)}%`],
  retentionRepliesWeight: ['retention-replies-weight', 'retention-replies-weight-value', (value) => `${Math.round(value * 100)}%`],
  retentionFlagsWeight: ['retention-flags-weight', 'retention-flags-weight-value', (value) => `${Math.round(value * 100)}%`],
  temporaryStorageLimit: ['temporary-storage-limit', 'temporary-storage-limit-value', (value) => String(value)],
  minimumFlags: ['minimum-flags', 'minimum-flags-value', (value) => String(value)],
  reduceRatio: ['reduce-ratio', 'reduce-ratio-value', (value) => Number(value).toFixed(1)],
  suppressRatio: ['suppress-ratio', 'suppress-ratio-value', (value) => Number(value).toFixed(1)],
};

// Settings stored as fractions are shown on sliders from 0 to 100.
const PERCENT_SETTINGS = new Set(['affinityShare', ...RETENTION_WEIGHT_KEYS]);
const sliderValue = (key, value) => (PERCENT_SETTINGS.has(key) ? Math.round(value * 100) : value);
const settingValue = (key, value) => (PERCENT_SETTINGS.has(key) ? value / 100 : value);

function showNodeSetting(key, sliderNumber) {
  const [inputId, outputId, format] = nodeSettingControls[key];
  document.querySelector(`#${inputId}`).value = String(sliderNumber);
  document.querySelector(`#${outputId}`).value = format(settingValue(key, sliderNumber));
}

function applyNodeSettings(settings) {
  for (const [key, [inputId]] of Object.entries(nodeSettingControls)) {
    const input = document.querySelector(`#${inputId}`);
    showNodeSetting(key, sliderValue(key, settings[key]));
    input.oninput = () => {
      const value = Number(input.value);
      if (RETENTION_WEIGHT_KEYS.includes(key)) {
        // Weights keep adding up to 100%, so moving one moves others.
        const previous = RETENTION_WEIGHT_KEYS.map((weightKey) => retentionPercents[weightKey]);
        const balanced = balanceWeights(previous, RETENTION_WEIGHT_KEYS.indexOf(key), value);
        RETENTION_WEIGHT_KEYS.forEach((weightKey, index) => {
          retentionPercents[weightKey] = balanced[index];
          showNodeSetting(weightKey, balanced[index]);
        });
        return;
      }
      showNodeSetting(key, value);
      if (key === 'affinityShare') document.querySelector('#exploration-share-value').value = `${100 - value}%`;
    };
  }
  elements.relayOnly.checked = settings.relayOnly;
  retentionPercents = Object.fromEntries(RETENTION_WEIGHT_KEYS.map((key) => [key, sliderValue(key, settings[key])]));
  document.querySelector('#exploration-share-value').value = `${Math.round((1 - settings.affinityShare) * 100)}%`;
}

function setSidebarOpen(open) {
  elements.technicalSidebar.classList.toggle('is-open', open);
  elements.technicalSidebar.setAttribute('aria-hidden', String(!open));
  elements.technicalSidebar.inert = !open;
  elements.sidebarToggle.setAttribute('aria-expanded', String(open));
  elements.sidebarToggle.title = open ? 'Close node menu' : 'Open node menu';
  elements.sidebarToggle.setAttribute('aria-label', elements.sidebarToggle.title);
  document.body.classList.toggle('sidebar-open', open);
  if (open) elements.technicalSidebar.querySelector('summary')?.focus();
  else elements.sidebarToggle.focus();
}

elements.sidebarToggle.addEventListener('click', () => {
  setSidebarOpen(elements.sidebarToggle.getAttribute('aria-expanded') !== 'true');
});
elements.sidebarBackdrop.addEventListener('click', () => setSidebarOpen(false));
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && elements.sidebarToggle.getAttribute('aria-expanded') === 'true') setSidebarOpen(false);
});

elements.saveNodeSettings.addEventListener('click', async () => {
  try {
    const values = Object.fromEntries(Object.entries(nodeSettingControls).map(([key, [inputId]]) => {
      return [key, settingValue(key, Number(document.querySelector(`#${inputId}`).value))];
    }));
    values.relayOnly = elements.relayOnly.checked;
    const startsRelaying = values.relayOnly && !nodeSettings.relayOnly;
    if (startsRelaying) {
      const others = (await listAllPosts(database)).filter((post) => post.payload.author !== identity.nodeId).length;
      if (!window.confirm(`Relay only deletes everything this node keeps from other nodes${others ? `, including ${others} ${others === 1 ? 'post' : 'posts'}` : ''}, and keeps nothing from them from now on. Continue?`)) {
        elements.relayOnly.checked = false;
        elements.nodeSettingsStatus.textContent = 'Nothing was changed.';
        return;
      }
    }
    const { length } = startsRelaying ? { length: 0 } : (await planLocalRetention(values)).deleteIds;
    if (length > 0 && !window.confirm(`${length} temporary ${length === 1 ? 'post exceeds' : 'posts exceed'} the storage limit and will be permanently deleted from this device. Continue?`)) {
      elements.nodeSettingsStatus.textContent = 'Nothing was changed.';
      return;
    }
    // A larger limit has room for posts that were deleted before.
    if (values.temporaryStorageLimit > nodeSettings.temporaryStorageLimit) {
      await clearEvictedPostIds(database);
      evictedPostIds = new Set();
      await requestOfferedPosts();
    }
    if (values.relayOnly !== nodeSettings.relayOnly) requestRelay.clear();
    nodeSettings = await saveNodeSettings(database, values);
    if (startsRelaying) {
      await deleteOthersData(database);
      offeredPostIds.clear();
      feedShownIds = null;
      await renderPosts();
    }
    void applyRetention();
    applyNodeSettings(nodeSettings);
    peerConnections?.setMaxConnections(nodeSettings.maxConnections);
    maybeConnectToPeer();
    elements.nodeSettingsStatus.textContent = 'Node settings saved on this device.';
  } catch (error) {
    elements.nodeSettingsStatus.textContent = error.message || 'Could not save node settings.';
  }
});

elements.moderationForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const saved = await changeModeration({
      ...moderationSettings, blockedWords: elements.blockedWords.value.split('\n'),
    });
    elements.moderationStatus.textContent = saved ? 'Blocked words saved on this device.' : 'Nothing was changed.';
  } catch (error) {
    elements.moderationStatus.textContent = error.message || 'Could not save the blocked words.';
  }
});

elements.interestsForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    ownInterests = await saveInterests(database, elements.interests.value.split('\n'));
    renderInterests();
    renderNetworkNodes();
    void announceSelf();
    elements.interestsStatus.textContent = 'Interests saved. Neighbors learn about them within a minute.';
  } catch (error) {
    elements.interestsStatus.textContent = error.message || 'Could not save the interests.';
  }
});

elements.createIdentity.addEventListener('click', async () => {
  elements.createIdentity.disabled = true;
  try {
    identity = await createIdentity();
    await saveLocalIdentity(database, identity);
    showNode();
    await renderPosts();
    networkSettings ??= await getNetworkSettings(database);
    automaticConnectionEnabled = networkSettings.autoConnect;
    report('Identity created and stored in this browser.');
    if (networkSettings.autoConnect && privacyNoticeSeen) startNetwork();
  } catch (error) {
    report(error.message || 'Could not create the local identity.', true);
    elements.createIdentity.disabled = false;
  }
});

elements.cancelReply.addEventListener('click', () => cancelReply({ restoreFocus: true }));

elements.copyNodeId.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(identity.nodeId);
    report('Node ID copied.');
  } catch {
    report('Clipboard access is unavailable in this browser.', true);
  }
});

// Stops typing at the length limit and cuts pasted text to what fits.
elements.text.addEventListener('beforeinput', (event) => {
  if (!event.inputType.startsWith('insert') || event.isComposing) return;
  const inserted = event.inputType === 'insertLineBreak' ? '\n'
    : event.data ?? event.dataTransfer?.getData('text/plain') ?? '';
  const { value, selectionStart, selectionEnd } = elements.text;
  const before = value.slice(0, selectionStart);
  const after = value.slice(selectionEnd);
  if (countPostCodePoints(before + inserted + after) <= 255) return;
  event.preventDefault();
  const fitting = fitPostInsertion(before, inserted, after);
  // Unlike assigning the value, this keeps the browser's undo history.
  if (fitting) document.execCommand('insertText', false, fitting);
});

// Input methods cannot be stopped while composing, so their text is cut after.
elements.text.addEventListener('compositionend', () => {
  const { value, selectionEnd } = elements.text;
  if (countPostCodePoints(value) <= 255) return;
  const before = fitPostInsertion('', value.slice(0, selectionEnd), value.slice(selectionEnd));
  elements.text.value = before + value.slice(selectionEnd);
  elements.text.setSelectionRange(before.length, before.length);
  elements.text.dispatchEvent(new Event('input'));
});

elements.text.addEventListener('input', () => {
  const count = countPostCodePoints(elements.text.value);
  elements.characterCount.textContent = `${count} / 255 code points`;
  elements.characterCount.classList.toggle('over-limit', count > 255);
  elements.publish.disabled = count === 0 || count > 255;
});

// Ctrl+Enter (Command+Enter on macOS) publishes and Shift+Enter starts a line.
// Enter alone publishes a single-line text and starts a line in a longer one.
elements.text.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && replyTargetId && !event.isComposing) {
    event.preventDefault();
    cancelReply({ restoreFocus: true });
    return;
  }
  // Enter also confirms text composed with an input method editor.
  if (event.key !== 'Enter' || event.isComposing) return;
  const forced = event.ctrlKey || event.metaKey;
  if (!forced && (event.shiftKey || event.altKey || elements.text.value.includes('\n'))) return;
  event.preventDefault();
  if (!event.repeat && !elements.publish.disabled) elements.form.requestSubmit();
});

elements.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const normalizedText = normalizePostText(elements.text.value);
  elements.publish.disabled = true;
  try {
    const post = await createPost(identity, normalizedText, { answerTo: replyTargetId });
    await saveOwnPost(database, post, normalizedText);
    const delivered = broadcastPeerMessage('GOSSIP_POST', {
      hop_count: 1,
      post,
      public_key: identity.publicKey,
      text: normalizedText,
    });
    shouldForwardGossip(post.payload.post_id, 0);
    elements.form.reset();
    elements.text.dispatchEvent(new Event('input'));
    // The published reply leaves no draft behind.
    cancelReply();
    await renderPosts();
    report(delivered ? 'Post saved and sent to the connected peer.' : 'Post saved on this device.');
  } catch (error) {
    report(error.message || 'Could not save this post.', true);
    elements.text.dispatchEvent(new Event('input'));
  }
});

elements.exportForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  elements.exportButton.disabled = true;
  try {
    const serialized = await exportLocalBackup(database, elements.exportPassphrase.value);
    const url = URL.createObjectURL(new Blob([serialized], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `vanilla-backup-${new Date().toISOString().replace(/[:.]/gu, '-')}.json`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    report('Encrypted backup downloaded. Keep the passphrase safe.');
  } catch (error) {
    report(error.message || 'Could not create the encrypted backup.', true);
  } finally {
    elements.exportPassphrase.value = '';
    elements.exportButton.disabled = false;
  }
});

// Asks the owner to confirm that a backup replaces the data on this device.
async function confirmRestore(backup) {
  const describe = (nodeId, count) => `node ${shortNodeId(nodeId)}, ${count} ${count === 1 ? 'post' : 'posts'}`;
  const current = await getLocalIdentity(database);
  const lines = [];
  if (current) {
    lines.push(
      backup.interests
        ? 'All data on this device will be replaced by the backup, including interests and blocks. Posts and interactions that are not in the backup will be permanently deleted.'
        : 'All data on this device will be replaced by the backup. Posts and interactions that are not in the backup will be permanently deleted. This older backup has no interests or blocks, so the current ones stay.',
      `On this device: ${describe(current.nodeId, (await listAllPosts(database)).length)}`,
      `In the backup: ${describe(backup.identity.nodeId, backup.posts.length)}`,
    );
    if (current.nodeId !== backup.identity.nodeId) {
      lines.push('WARNING: The backup belongs to a different node. You will permanently lose the identity of this node unless you have a backup of it.');
    }
  }
  return lines.length === 0 || window.confirm([...lines, 'Are you sure you want to continue?'].join('\n\n'));
}

elements.importForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = elements.importFile.files?.[0];
  if (!file) {
    report('Choose a backup file to restore.', true);
    return;
  }
  if (file.size > MAX_BACKUP_FILE_BYTES) {
    report('Backup files may not exceed 32 MiB.', true);
    return;
  }

  elements.importButton.disabled = true;
  let resumeConnection = false;
  try {
    const backup = await readLocalBackup(await file.text(), elements.importPassphrase.value);
    if (!(await confirmRestore(backup))) {
      report('Restore canceled. Nothing was changed.');
      return;
    }
    resumeConnection = Boolean(signaling) || Boolean(networkSettings?.autoConnect);
    stopNetwork({ disableAuto: true });
    await replaceLocalData(database, backup);
    if (relayOnly()) await deleteOthersData(database);
    cancelReply();
    replyDrafts.clear();
    seenGossipHops.clear();
    discardedPostIds.clear();
    identity = await getLocalIdentity(database);
    moderationSettings = await getModerationSettings(database);
    ownInterests = await getInterests(database);
    renderModeration();
    renderInterests();
    await deleteBlockedPosts();
    showNode();
    showNodeRoute();
    feedShownIds = null;
    feedFilling = false;
    await renderPosts();
    scheduleRetention();
    report('Backup restored for this node.');
    if (resumeConnection) {
      automaticConnectionEnabled = true;
      elements.autoConnect.checked = networkSettings.autoConnect;
      startNetwork();
    }
  } catch (error) {
    report(error.message || 'Could not restore this backup.', true);
    if (resumeConnection) {
      automaticConnectionEnabled = true;
      startNetwork();
    }
  } finally {
    elements.importPassphrase.value = '';
    elements.importFile.value = '';
    elements.importButton.disabled = false;
  }
});

elements.signalingForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  elements.signalingConnect.disabled = true;
  try {
    let iceServers = [];
    if (elements.iceServers.value.trim()) {
      iceServers = JSON.parse(elements.iceServers.value);
      if (!Array.isArray(iceServers)) throw new TypeError('STUN/TURN configuration must be a JSON array.');
    }
    networkSettings = await updateNetworkSettings(database, (settings) => ({
      ...settings,
      maxServers: Number(elements.maxServers.value),
      iceServers,
      autoConnect: elements.autoConnect.checked,
    }));
    automaticConnectionEnabled = networkSettings.autoConnect;
    startNetwork();
  } catch (error) {
    elements.signalingConnect.disabled = false;
    elements.signalingStatus.textContent = error.message || 'Could not save connection settings.';
  }
});

elements.serverForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    const server = {
      url: normalizeSignalingEndpoint(elements.serverUrl.value.trim()),
      serverId: elements.serverId.value.trim(),
      source: 'manual',
      lastConnectedAt: null,
      failures: 0,
      announcement: null,
    };
    await changeNetworkSettings((settings) => {
      // Adding a learned server by hand promotes it.
      const discovered = settings.servers.find(({ url, source }) => url === server.url && isLearnedSource(source));
      const others = makeServerRoom(settings.servers.filter((known) => known !== discovered));
      return {
        ...settings,
        servers: [...others, discovered
          ? { ...discovered, source: 'manual', serverId: server.serverId || discovered.serverId } : server],
      };
    });
    elements.serverForm.reset();
  } catch (error) {
    elements.signalingStatus.textContent = error.message || 'Could not add the signaling server.';
  }
});

elements.signalingDisconnect.addEventListener('click', async () => {
  try {
    networkSettings = await updateNetworkSettings(database, (settings) => ({ ...settings, autoConnect: false }));
    elements.autoConnect.checked = false;
    stopNetwork({ disableAuto: true });
    elements.signalingStatus.textContent = 'Disconnected. Automatic connection is paused.';
  } catch (error) {
    report(error.message || 'Could not pause automatic connection.', true);
  }
});

elements.reloadPage.addEventListener('click', () => window.location.reload());

// Got it also confirms the owner's age (MINIMUM_AGE in storage.js), so it
// waits for the box.
elements.confirmAge.addEventListener('change', () => {
  elements.dismissPrivacyNotice.disabled = !elements.confirmAge.checked;
});

elements.dismissPrivacyNotice.addEventListener('click', async () => {
  if (!elements.confirmAge.checked) return;
  elements.privacyNotice.hidden = true;
  const firstRead = !privacyNoticeSeen;
  privacyNoticeSeen = true;
  const connect = connectAfterNotice;
  connectAfterNotice = false;
  // The network starts at once, before anything else can change the
  // network settings, as it would have when the page loaded.
  if (firstRead && (networkSettings?.autoConnect || connect) && !networkWanted) {
    report('Connecting to signaling servers…');
    startNetwork();
  } else if (firstRead && !networkWanted) {
    // The status still asks to read the notice; say what happens instead.
    report('Your local node is ready. Automatic connection is paused.');
    elements.signalingStatus.textContent = 'Automatic connection is paused. Press Connect to resume.';
  }
  try {
    await savePrivacyNoticeSeen(database);
  } catch (error) {
    report(error.message || 'Could not save that the privacy notice was read.', true);
  }
});

// Deletes everything this site's app keeps in the browser, then leaves for
// the privacy page, which keeps no data, so that no new identity is created
// until the owner opens the app again.
elements.deleteLocalData.addEventListener('click', async () => {
  const question = 'Delete all Vanilla data that this site keeps in this browser: your identity, your posts, ' +
    'the posts received from other nodes, and your settings? This cannot be undone. ' +
    'Copies of your posts on other nodes are not deleted.';
  if (!window.confirm(question)) return;
  elements.deleteLocalData.disabled = true;
  elements.deleteLocalDataStatus.textContent = 'Deleting…';
  stopNetwork({ disableAuto: true });
  clearTimeout(retentionTimer);
  database?.close();
  try {
    await deleteLocalDatabase({
      onBlocked: () => {
        elements.deleteLocalDataStatus.textContent = 'Close the other tabs of this site to finish deleting.';
      },
    });
    window.location.replace('/privacy#deleted');
  } catch (error) {
    elements.deleteLocalDataStatus.textContent = `${error.message || 'Could not delete the local data.'} Reload the page and try again.`;
  }
});

initialize();
