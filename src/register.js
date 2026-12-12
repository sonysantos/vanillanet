// The site registration page. The server of this site checks the submitted
// address; this page only sends it and shows the result.
import { normalizeSiteUrl, verifyServerAnnouncement } from './discovery.js';

const SITES_PATH = '/api/sites';
const form = document.querySelector('#register-form');
const input = document.querySelector('#site-url');
const submit = document.querySelector('#register-submit');
const status = document.querySelector('#register-status');
const list = document.querySelector('#site-list');
const sitesStatus = document.querySelector('#sites-status');

function show(element, message, isError = false) {
  element.textContent = message;
  element.classList.toggle('is-error', isError);
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function loadSites() {
  let response;
  try {
    response = await fetch(SITES_PATH, { headers: { accept: 'application/json' } });
  } catch {
    return show(sitesStatus, 'This server could not be reached.', true);
  }
  const body = await readJson(response);
  if (!response.ok || !Array.isArray(body?.sites)) {
    return show(sitesStatus, 'This page is not served by a Vanilla site server, so it cannot list or register sites.', true);
  }
  // The list comes from this server, but only signed site announcements are shown.
  const sites = [];
  for (const announcement of body.sites.slice(0, 256)) {
    try {
      const payload = await verifyServerAnnouncement(announcement);
      if (payload.site_url) sites.push(payload);
    } catch {
      // Expired or invalid entries are left out.
    }
  }
  list.replaceChildren(...sites.map(({ site_url: siteUrl, server_id: serverId }) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = siteUrl;
    link.rel = 'noopener noreferrer';
    link.textContent = siteUrl;
    const id = document.createElement('code');
    id.textContent = serverId;
    id.title = serverId;
    item.append(link, id);
    return item;
  }));
  show(sitesStatus, sites.length ? '' : 'No sites yet.');
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  let url;
  try {
    url = normalizeSiteUrl(input.value.trim());
  } catch (error) {
    return show(status, error.message, true);
  }
  submit.disabled = true;
  show(status, `Checking ${url}…`);
  try {
    const response = await fetch(SITES_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ url }),
    });
    const body = await readJson(response);
    if (response.ok) {
      show(status, body?.added ? `${url} was approved and added.` : `${url} was checked again and is still approved.`);
      input.value = '';
      await loadSites();
    } else {
      show(status, typeof body?.error === 'string' ? body.error.slice(0, 500) : `The server answered with HTTP status ${response.status}.`, true);
    }
  } catch {
    show(status, 'This server could not be reached.', true);
  } finally {
    submit.disabled = false;
  }
});

loadSites();
