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
const peerStates = new Map();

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

function disconnectNetwork() {
  networkGeneration += 1;
  peerConnections?.close();
  peerConnections = null;
  signaling?.disconnect();
  signaling = null;
  peerStates.clear();
  renderNetworkNodes([]);
  renderPeerStates();
  elements.signalingConnect.disabled = false;
  elements.signalingDisconnect.disabled = true;
  elements.signalingStatus.textContent = 'Not connected to a signaling server.';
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
      report('No identity exists in this browser yet.');
      return;
    }

    showNode();
    await renderPosts();
    report('Your local node is ready.');
  } catch (error) {
    report(error.message || 'The local application could not start.', true);
  }
}

elements.createIdentity.addEventListener('click', async () => {
  elements.createIdentity.disabled = true;
  try {
    identity = await createIdentity();
    await saveLocalIdentity(database, identity);
    showNode();
    await renderPosts();
    report('Identity created and stored in this browser.');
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
  try {
    await importLocalBackup(database, await file.text(), elements.importPassphrase.value);
    identity = await getLocalIdentity(database);
    showNode();
    await renderPosts();
    report('Backup restored for this node.');
  } catch (error) {
    report(error.message || 'Could not restore this backup.', true);
  } finally {
    elements.importPassphrase.value = '';
    elements.importFile.value = '';
    elements.importButton.disabled = false;
  }
});

elements.signalingForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  disconnectNetwork();
  const generation = networkGeneration;
  elements.signalingConnect.disabled = true;
  elements.signalingStatus.textContent = 'Connecting and authenticating…';
  try {
    let iceServers = [];
    if (elements.iceServers.value.trim()) {
      iceServers = JSON.parse(elements.iceServers.value);
      if (!Array.isArray(iceServers)) throw new TypeError('STUN/TURN configuration must be a JSON array.');
    }
    signaling = new SignalingClient({
      url: elements.signalingUrl.value,
      serverId: elements.signalingServerId.value,
      identity,
    });
    peerConnections = new PeerConnections({ nodeId: identity.nodeId, signaling, iceServers });
    const activeSignaling = signaling;
    const activePeerConnections = peerConnections;
    signaling.addEventListener('nodes', (event) => {
      if (signaling === activeSignaling) renderNetworkNodes(event.detail);
    });
    signaling.addEventListener('signal', (event) => {
      if (signaling !== activeSignaling) return;
      if (event.detail.kind === 'offer' && !peerStates.has(event.detail.from_node_id)) {
        peerStates.set(event.detail.from_node_id, 'negotiating');
        renderPeerStates();
      }
    });
    signaling.addEventListener('unavailable', () => {
      if (signaling !== activeSignaling) return;
      elements.signalingStatus.textContent = 'The target node is no longer available.';
    });
    signaling.addEventListener('disconnected', () => {
      if (signaling !== activeSignaling) return;
      elements.signalingConnect.disabled = false;
      elements.signalingDisconnect.disabled = true;
      elements.signalingStatus.textContent = 'Signaling server disconnected. Established peer channels may remain open.';
      renderNetworkNodes([]);
    });
    peerConnections.addEventListener('peer-state', (event) => {
      if (peerConnections !== activePeerConnections) return;
      const { nodeId, state } = event.detail;
      if (state === 'closed' || state === 'failed' || state === 'timeout') peerStates.delete(nodeId);
      else peerStates.set(nodeId, state);
      renderPeerStates();
      renderNetworkNodes();
    });
    peerConnections.addEventListener('peer-message', (event) => {
      if (peerConnections !== activePeerConnections) return;
      if (event.detail.type === 'PONG') elements.signalingStatus.textContent = `WebRTC DataChannel is active with ${event.detail.nodeId.slice(0, 20)}…`;
    });
    await signaling.connect();
    if (generation !== networkGeneration) return;
    elements.signalingStatus.textContent = `Authenticated with ${signaling.serverId}. Posts are not sent in this phase.`;
    elements.signalingConnect.disabled = true;
    elements.signalingDisconnect.disabled = false;
  } catch (error) {
    if (generation !== networkGeneration) return;
    disconnectNetwork();
    elements.signalingStatus.textContent = error.message || 'Could not connect to the signaling server.';
  }
});

elements.signalingDisconnect.addEventListener('click', disconnectNetwork);

initialize();
