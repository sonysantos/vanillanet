import { createIdentity } from './identity.js';
import { createPost, countPostCodePoints, normalizePostText } from './posts.js';
import { MAX_BACKUP_FILE_BYTES } from './backup.js';
import { exportLocalBackup, importLocalBackup } from './storage.js';
import { SignalingClient } from './signaling-client.js';
import { PeerConnections } from './webrtc.js';
import {
  getLocalIdentity,
  getPostText,
  listOwnPosts,
  openLocalDatabase,
  saveLocalIdentity,
  saveOwnPost,
  getOrCreateLocalIdentity,
  getNetworkSettings,
  saveNetworkSettings,
  getNodeSettings,
  saveNodeSettings,
} from './storage.js';

const elements = {
  status: document.querySelector('#app-status'),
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
  signalingUrl: document.querySelector('#signaling-url'),
  signalingServerId: document.querySelector('#signaling-server-id'),
  signalingConnect: document.querySelector('#signaling-connect'),
  signalingDisconnect: document.querySelector('#signaling-disconnect'),
  autoConnect: document.querySelector('#auto-connect'),
  sidebarToggle: document.querySelector('#sidebar-toggle'),
  technicalSidebar: document.querySelector('#technical-sidebar'),
  sidebarBackdrop: document.querySelector('#sidebar-backdrop'),
  saveNodeSettings: document.querySelector('#save-node-settings'),
  nodeSettingsStatus: document.querySelector('#node-settings-status'),
  iceServers: document.querySelector('#ice-servers'),
  signalingStatus: document.querySelector('#signaling-status'),
  availableNodes: document.querySelector('#available-nodes'),
  peerConnections: document.querySelector('#peer-connections'),
  copyNodeId: document.querySelector('#copy-node-id'),
  composer: document.querySelector('#composer-panel'),
  form: document.querySelector('#post-form'),
  text: document.querySelector('#post-text'),
  characterCount: document.querySelector('#character-count'),
  publish: document.querySelector('#publish-post'),
  postsPanel: document.querySelector('#posts-panel'),
  postCount: document.querySelector('#post-count'),
  emptyPosts: document.querySelector('#empty-posts'),
  postList: document.querySelector('#post-list'),
};

let database;
let identity;
let signaling;
let peerConnections;
let networkGeneration = 0;
let networkSettings;
let nodeSettings;
let signalingRetryTimer;
let peerRetryTimer;
let signalingRetryAttempt = 0;
let automaticConnectionEnabled = true;
let peerAttemptPending = false;
const peerStates = new Map();
const peerRetryAfter = new Map();

function report(message, isError = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('is-error', isError);
}

function showNode() {
  elements.setup.hidden = true;
  elements.backupPanel.hidden = false;
  elements.exportForm.hidden = false;
  elements.nodePanel.hidden = false;
  elements.networkPanel.hidden = false;
  elements.composer.hidden = false;
  elements.postsPanel.hidden = false;
  elements.nodeId.textContent = identity.nodeId;
}

function renderNetworkNodes(nodeIds = [...(signaling?.nodes ?? [])]) {
  elements.availableNodes.replaceChildren();
  for (const nodeId of nodeIds) {
    const item = document.createElement('li');
    const label = document.createElement('code');
    label.textContent = `${nodeId.slice(0, 20)}…${nodeId.slice(-8)}`;
    label.title = nodeId;
    const button = document.createElement('button');
    button.className = 'button button-quiet button-small';
    button.type = 'button';
    button.textContent = identity.nodeId < nodeId ? 'Connect' : 'Wait for offer';
    const state = peerStates.get(nodeId);
    button.disabled = !peerConnections || identity.nodeId > nodeId || state === 'connected' || state === 'connecting';
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await peerConnections.connect(nodeId);
      } catch (error) {
        elements.signalingStatus.textContent = error.message || 'Could not start the peer connection.';
        button.disabled = false;
      }
    });
    item.append(label, button);
    elements.availableNodes.append(item);
  }
}

function renderPeerStates() {
  elements.peerConnections.replaceChildren();
  for (const [nodeId, state] of peerStates) {
    const item = document.createElement('li');
    const label = document.createElement('code');
    label.textContent = `${nodeId.slice(0, 20)}…${nodeId.slice(-8)}`;
    label.title = nodeId;
    const status = document.createElement('span');
    status.textContent = state;
    item.append(label, status);
    elements.peerConnections.append(item);
  }
}

function stopNetwork({ disableAuto = false } = {}) {
  networkGeneration += 1;
  clearTimeout(signalingRetryTimer);
  clearTimeout(peerRetryTimer);
  signalingRetryTimer = null;
  peerRetryTimer = null;
  if (disableAuto) automaticConnectionEnabled = false;
  const oldPeers = peerConnections;
  peerConnections = null;
  oldPeers?.close();
  const oldSignaling = signaling;
  signaling = null;
  peerStates.clear();
  peerRetryAfter.clear();
  peerAttemptPending = false;
  oldSignaling?.disconnect();
  renderNetworkNodes([]);
  renderPeerStates();
  elements.signalingConnect.disabled = false;
  elements.signalingDisconnect.disabled = true;
  elements.signalingStatus.textContent = 'Not connected to a signaling server.';
}

function scheduleSignalingReconnect() {
  if (!automaticConnectionEnabled || !networkSettings?.autoConnect || signalingRetryTimer) return;
  const delay = Math.min(30_000, 1_000 * (2 ** Math.min(signalingRetryAttempt, 5)));
  signalingRetryAttempt += 1;
  elements.signalingConnect.disabled = false;
  elements.signalingDisconnect.disabled = true;
  elements.signalingStatus.textContent = `Signaling server unavailable. Retrying in ${Math.ceil(delay / 1000)} seconds.`;
  signalingRetryTimer = setTimeout(() => {
    signalingRetryTimer = null;
    void connectToSignaling({ automatic: true });
  }, delay);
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
    !peerConnections || peerAttemptPending || peerConnections.peers.size > 0) return;
  const now = Date.now();
  const candidates = [...signaling.nodes]
    .filter((nodeId) => identity.nodeId < nodeId)
    .sort();
  const candidate = candidates.find((nodeId) => (peerRetryAfter.get(nodeId) ?? 0) <= now);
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

function attachSignalingHandlers(activeSignaling) {
  activeSignaling.addEventListener('nodes', (event) => {
    if (signaling !== activeSignaling) return;
    renderNetworkNodes(event.detail);
    maybeConnectToPeer();
  });
  activeSignaling.addEventListener('signal', (event) => {
    if (signaling !== activeSignaling) return;
    if (event.detail.kind === 'offer' && !peerStates.has(event.detail.from_node_id)) {
      peerStates.set(event.detail.from_node_id, 'negotiating');
      renderPeerStates();
    }
  });
  activeSignaling.addEventListener('unavailable', () => {
    if (signaling !== activeSignaling) return;
    elements.signalingStatus.textContent = 'The target node is no longer available.';
  });
  activeSignaling.addEventListener('disconnected', () => {
    if (signaling !== activeSignaling) return;
    elements.signalingConnect.disabled = false;
    elements.signalingDisconnect.disabled = true;
    elements.signalingStatus.textContent = 'Signaling server disconnected. Established peer channels may remain open.';
    renderNetworkNodes([]);
    scheduleSignalingReconnect();
  });
}

function attachPeerHandlers(activePeerConnections) {
  activePeerConnections.addEventListener('peer-state', (event) => {
    if (peerConnections !== activePeerConnections) return;
    const { nodeId, state } = event.detail;
    if (state === 'failed' || state === 'timeout' || state === 'closed') {
      peerStates.set(nodeId, 'retrying');
      peerRetryAfter.set(nodeId, Date.now() + 5_000);
      schedulePeerRetry();
    } else {
      peerStates.set(nodeId, state);
    }
    renderPeerStates();
    renderNetworkNodes();
  });
  activePeerConnections.addEventListener('peer-message', (event) => {
    if (peerConnections !== activePeerConnections) return;
    if (event.detail.type === 'PONG') {
      elements.signalingStatus.textContent = `WebRTC DataChannel is active with ${event.detail.nodeId.slice(0, 20)}…`;
    }
  });
}

async function connectToSignaling({ automatic = false } = {}) {
  if (!automatic) stopNetwork();
  const generation = ++networkGeneration;
  clearTimeout(signalingRetryTimer);
  signalingRetryTimer = null;
  elements.signalingConnect.disabled = true;
  elements.signalingStatus.textContent = 'Connecting and authenticating…';

  const activeSignaling = new SignalingClient({
    url: networkSettings.signalingUrl,
    serverId: networkSettings.serverId,
    identity,
  });
  signaling = activeSignaling;
  if (peerConnections) {
    peerConnections.setSignaling(activeSignaling);
  } else {
    peerConnections = new PeerConnections({
      nodeId: identity.nodeId,
      signaling: activeSignaling,
      iceServers: networkSettings.iceServers,
    });
    attachPeerHandlers(peerConnections);
  }
  attachSignalingHandlers(activeSignaling);

  try {
    await activeSignaling.connect();
    if (generation !== networkGeneration) return;
    signalingRetryAttempt = 0;
    elements.signalingStatus.textContent = `Authenticated with ${activeSignaling.serverId}. Searching for nodes…`;
    elements.signalingConnect.disabled = true;
    elements.signalingDisconnect.disabled = false;
    maybeConnectToPeer();
  } catch (error) {
    if (generation !== networkGeneration) return;
    if (signaling === activeSignaling) signaling = null;
    activeSignaling.disconnect();
    elements.signalingStatus.textContent = error.message || 'Could not connect to the signaling server.';
    scheduleSignalingReconnect();
  }
}

async function renderPosts() {
  const posts = await listOwnPosts(database);
  elements.postList.replaceChildren();
  elements.postCount.textContent = String(posts.length);
  elements.emptyPosts.hidden = posts.length > 0;

  for (const post of posts) {
    const item = document.createElement('li');
    item.className = 'post-card';

    const meta = document.createElement('div');
    meta.className = 'post-meta';
    const timestamp = document.createElement('time');
    timestamp.dateTime = post.payload.created_at;
    timestamp.textContent = new Date(post.payload.created_at).toLocaleString();
    const signed = document.createElement('span');
    signed.className = 'signed-label';
    signed.textContent = 'Signed by this node';
    meta.append(timestamp, signed);

    const body = document.createElement('p');
    body.className = 'post-body';
    body.textContent = await getPostText(database, post.payload.content_id) ?? '[Post text is unavailable]';

    const footer = document.createElement('div');
    footer.className = 'post-footer';
    const postId = document.createElement('code');
    postId.textContent = post.payload.post_id;
    const copy = document.createElement('button');
    copy.className = 'button button-quiet button-small';
    copy.type = 'button';
    copy.textContent = 'Copy ID';
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(post.payload.post_id);
        report('Post ID copied.');
      } catch {
        report('Clipboard access is unavailable in this browser.', true);
      }
    });
    footer.append(postId, copy);

    item.append(meta, body, footer);
    elements.postList.append(item);
  }
}

async function initialize() {
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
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
    elements.signalingUrl.value = networkSettings.signalingUrl;
    elements.signalingServerId.value = networkSettings.serverId;
    elements.iceServers.value = JSON.stringify(networkSettings.iceServers);
    elements.autoConnect.checked = networkSettings.autoConnect;
    automaticConnectionEnabled = networkSettings.autoConnect;
    showNode();
    await renderPosts();
    if (networkSettings.autoConnect) {
      report('Your local node is ready. Connecting to its signaling server…');
      void connectToSignaling({ automatic: true });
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

const nodeSettingControls = {
  maxConnections: ['max-connections', 'max-connections-value', (value) => String(value)],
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

function applyNodeSettings(settings) {
  for (const [key, [inputId, outputId, format]] of Object.entries(nodeSettingControls)) {
    const input = document.querySelector(`#${inputId}`);
    input.value = String(key === 'affinityShare' ? Math.round(settings[key] * 100) : settings[key]);
    document.querySelector(`#${outputId}`).value = format(settings[key]);
    input.oninput = () => {
      const value = Number(input.value);
      document.querySelector(`#${outputId}`).value = format(key === 'affinityShare' ? value / 100 : value);
      if (key === 'affinityShare') document.querySelector('#exploration-share-value').value = `${100 - value}%`;
    };
  }
  document.querySelector('#exploration-share-value').value = `${Math.round((1 - settings.affinityShare) * 100)}%`;
}

function setSidebarOpen(open) {
  elements.technicalSidebar.classList.toggle('is-open', open);
  elements.technicalSidebar.setAttribute('aria-hidden', String(!open));
  elements.technicalSidebar.inert = !open;
  elements.sidebarBackdrop.hidden = !open;
  elements.sidebarToggle.setAttribute('aria-expanded', String(open));
  elements.sidebarToggle.setAttribute('aria-label', open ? 'Close node menu' : 'Open node menu');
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
      const raw = Number(document.querySelector(`#${inputId}`).value);
      return [key, key === 'affinityShare' ? raw / 100 : raw];
    }));
    nodeSettings = await saveNodeSettings(database, values);
    applyNodeSettings(nodeSettings);
    elements.nodeSettingsStatus.textContent = 'Node settings saved on this device.';
  } catch (error) {
    elements.nodeSettingsStatus.textContent = error.message || 'Could not save node settings.';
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
    if (networkSettings.autoConnect) void connectToSignaling({ automatic: true });
  } catch (error) {
    report(error.message || 'Could not create the local identity.', true);
    elements.createIdentity.disabled = false;
  }
});

elements.copyNodeId.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(identity.nodeId);
    report('Node ID copied.');
  } catch {
    report('Clipboard access is unavailable in this browser.', true);
  }
});

elements.text.addEventListener('input', () => {
  const count = countPostCodePoints(elements.text.value);
  elements.characterCount.textContent = `${count} / 255 code points`;
  elements.characterCount.classList.toggle('over-limit', count > 255);
  elements.publish.disabled = count === 0 || count > 255;
});

elements.form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const normalizedText = normalizePostText(elements.text.value);
  elements.publish.disabled = true;
  try {
    const post = await createPost(identity, normalizedText);
    await saveOwnPost(database, post, normalizedText);
    elements.form.reset();
    elements.text.dispatchEvent(new Event('input'));
    await renderPosts();
    report('Post saved in this browser. Nothing was transmitted.');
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
  const resumeConnection = Boolean(signaling) || Boolean(networkSettings?.autoConnect);
  stopNetwork({ disableAuto: true });
  try {
    await importLocalBackup(database, await file.text(), elements.importPassphrase.value);
    identity = await getLocalIdentity(database);
    showNode();
    await renderPosts();
    report('Backup restored for this node.');
    if (resumeConnection) {
      automaticConnectionEnabled = true;
      elements.autoConnect.checked = networkSettings.autoConnect;
      void connectToSignaling({ automatic: true });
    }
  } catch (error) {
    report(error.message || 'Could not restore this backup.', true);
    if (resumeConnection) {
      automaticConnectionEnabled = true;
      void connectToSignaling({ automatic: true });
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
    networkSettings = await saveNetworkSettings(database, {
      signalingUrl: elements.signalingUrl.value.trim(),
      serverId: elements.signalingServerId.value,
      iceServers,
      autoConnect: elements.autoConnect.checked,
    });
    automaticConnectionEnabled = networkSettings.autoConnect;
    signalingRetryAttempt = 0;
    await connectToSignaling();
  } catch (error) {
    elements.signalingConnect.disabled = false;
    elements.signalingStatus.textContent = error.message || 'Could not save connection settings.';
  }
});

elements.signalingDisconnect.addEventListener('click', async () => {
  try {
    networkSettings = await saveNetworkSettings(database, {
      ...networkSettings,
      autoConnect: false,
    });
    elements.autoConnect.checked = false;
    stopNetwork({ disableAuto: true });
    elements.signalingStatus.textContent = 'Disconnected. Automatic connection is paused.';
  } catch (error) {
    report(error.message || 'Could not pause automatic connection.', true);
  }
});

initialize();
