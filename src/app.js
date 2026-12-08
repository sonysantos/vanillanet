import { createIdentity } from './identity.js';
import { createPost, countPostCodePoints, normalizePostText } from './posts.js';
import { MAX_BACKUP_FILE_BYTES } from './backup.js';
import { exportLocalBackup, importLocalBackup } from './storage.js';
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

function report(message, isError = false) {
  elements.status.textContent = message;
  elements.status.classList.toggle('is-error', isError);
}

function showNode() {
  elements.setup.hidden = true;
  elements.backupPanel.hidden = false;
  elements.exportForm.hidden = false;
  elements.nodePanel.hidden = false;
  elements.composer.hidden = false;
  elements.postsPanel.hidden = false;
  elements.nodeId.textContent = identity.nodeId;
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

initialize();
