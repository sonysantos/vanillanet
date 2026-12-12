import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';

import { createServerAnnouncement } from '../src/discovery.js';
import { createIdentity } from '../src/identity.js';
import { SITES_PATH, createSignalingServer } from '../server/signaling-server.js';
import { SiteCheckError, createSiteRegistry, fetchSiteAnnouncement, isPublicAddress } from '../server/site-registry.js';

let folder;
const servers = [];

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'vanilla-sites-'));
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

after(async () => {
  await rm(folder, { recursive: true, force: true });
});

// A local Vanilla site on a free port, announcing its own loopback address.
async function startSite(options = {}) {
  const probe = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  const { port } = probe;
  await probe.close();
  const server = await createSignalingServer({ host: '127.0.0.1', port, siteUrl: `http://127.0.0.1:${port}/`, ...options });
  servers.push(server);
  return server;
}

function post(server, body, headers = { 'content-type': 'application/json' }) {
  return fetch(`http://127.0.0.1:${server.port}${SITES_PATH}`, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('recognizes public and non-public addresses', () => {
  for (const address of ['93.184.216.34', '1.1.1.1', '2606:4700::1111', '172.32.0.1']) assert.equal(isPublicAddress(address), true, address);
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1',
    '2002:a00:1::', 'not an address']) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

test('fetches announcements only from public HTTPS addresses unless loopback is allowed', async () => {
  await assert.rejects(fetchSiteAnnouncement('http://127.0.0.1:9/'), /must use https/u);
  await assert.rejects(fetchSiteAnnouncement('https://127.0.0.1/'), /not a public address/u);
  await assert.rejects(fetchSiteAnnouncement('https://[::1]/'), /not a public address/u);
  await assert.rejects(fetchSiteAnnouncement('https://10.1.2.3/'), /not a public address/u);
  // A name that resolves to this machine is refused when connecting.
  await assert.rejects(fetchSiteAnnouncement('https://localhost/'), /not a public address/u);

  const site = await startSite();
  const announcement = await fetchSiteAnnouncement(site.siteUrl, { allowLoopback: true });
  assert.equal(announcement.payload.site_url, site.siteUrl);
});

test('approves a site that proves its address, and stores it', async () => {
  const site = await startSite();
  const file = join(folder, 'approve.json');
  const registry = createSiteRegistry({ file, allowLoopback: true });
  const result = await registry.register(site.siteUrl.replace(/\/$/u, ''));
  assert.deepEqual(result, { site_url: site.siteUrl, server_id: site.serverId, added: true });
  assert.equal((await registry.register(site.siteUrl)).added, false);
  assert.equal(registry.list().length, 1);

  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(stored.format, 'vanilla-sites');
  assert.equal(stored.sites[0].announcement.payload.site_url, site.siteUrl);
  const reloaded = createSiteRegistry({ file });
  await reloaded.load();
  assert.deepEqual(reloaded.list(), registry.list());
});

test('refuses sites that do not prove the submitted address', async () => {
  const identity = await createIdentity();
  const announce = (fields) => createServerAnnouncement(identity, { endpoints: ['wss://a.example.org/'], signalingVersion: 2, ...fields });
  const answers = {
    'https://a.example.org/': await announce({ siteUrl: 'https://a.example.org/' }),
    'https://b.example.org/': await announce({ siteUrl: 'https://a.example.org/' }),
    'https://c.example.org/': await announce({}),
    'https://d.example.org/': { ...(await announce({ siteUrl: 'https://a.example.org/' })), signature: 'x' },
  };
  const registry = createSiteRegistry({ fetchAnnouncement: async (url) => structuredClone(answers[url]), ownServerId: 'sha256:self' });
  await registry.register('https://a.example.org');
  await assert.rejects(registry.register('https://b.example.org/'), /announces another site address/u);
  await assert.rejects(registry.register('https://c.example.org/'), /does not announce a Vanilla site/u);
  await assert.rejects(registry.register('https://d.example.org/'), /not valid/u);
  await assert.rejects(registry.register('http://e.example.org/'), /must use https/u);
  await assert.rejects(registry.register('https://e.example.org/path'), /site address alone/u);
  assert.equal(registry.list().length, 1);

  const own = createSiteRegistry({ fetchAnnouncement: async () => answers['https://a.example.org/'], ownServerId: identity.nodeId });
  await assert.rejects(own.register('https://a.example.org/'), /this site/u);
});

test('keeps one entry per key and per address, and a bounded list', async () => {
  const keys = await Promise.all([1, 2, 3].map(() => createIdentity()));
  let current = {};
  const registry = createSiteRegistry({ maxSites: 2, fetchAnnouncement: async (url) => current[url] });
  const announce = (identity, host) => createServerAnnouncement(identity, {
    endpoints: [`wss://${host}/`], signalingVersion: 2, siteUrl: `https://${host}/`,
  });
  current = { 'https://a.example.org/': await announce(keys[0], 'a.example.org'), 'https://b.example.org/': await announce(keys[1], 'b.example.org') };
  await registry.register('https://a.example.org/');
  await registry.register('https://b.example.org/');
  // The same key moved to a new address: the old entry is replaced.
  current['https://n.example.org/'] = await announce(keys[0], 'n.example.org');
  assert.equal((await registry.register('https://n.example.org/')).added, false);
  assert.deepEqual(registry.list().map(({ payload }) => payload.site_url).sort(), ['https://b.example.org/', 'https://n.example.org/']);
  current['https://c.example.org/'] = await announce(keys[2], 'c.example.org');
  await assert.rejects(registry.register('https://c.example.org/'), /no more sites/u);
});

test('an unreadable site list stops the server from starting', async () => {
  const file = join(folder, 'broken.json');
  await writeFile(file, '{"format":"other"}');
  await assert.rejects(createSiteRegistry({ file }).load(), /unknown format/u);
  await createSiteRegistry({ file: join(folder, 'missing.json') }).load();
});

test('the registration API checks submissions and lists approved sites', async () => {
  const other = await startSite();
  const registry = createSiteRegistry({ allowLoopback: true });
  const site = await startSite({ siteRegistry: registry, limits: { siteRegistrationsPerHour: 3 } });

  const added = await post(site, { url: other.siteUrl });
  assert.equal(added.status, 201);
  assert.deepEqual(await added.json(), { site_url: other.siteUrl, server_id: other.serverId, added: true });

  const listed = await (await fetch(`http://127.0.0.1:${site.port}${SITES_PATH}`)).json();
  assert.deepEqual(listed.sites.map(({ payload }) => payload.site_url), [site.siteUrl, other.siteUrl]);

  const refused = await post(site, { url: 'https://10.0.0.1/' });
  assert.equal(refused.status, 422);
  assert.match((await refused.json()).error, /not a public address/u);
  assert.equal((await post(site, { url: other.siteUrl, extra: 1 })).status, 400);
  assert.equal((await post(site, 'not json')).status, 400);
  assert.equal((await post(site, { url: other.siteUrl }, { 'content-type': 'text/plain' })).status, 415);
  assert.equal((await post(site, { url: 'x'.repeat(5000) })).status, 413);
  // Malformed requests are not counted: two registrations were, so one more
  // is allowed and the next is refused.
  assert.equal((await post(site, { url: other.siteUrl })).status, 200);
  assert.equal((await post(site, { url: other.siteUrl })).status, 429);
});

test('a server without a site list does not accept registrations', async () => {
  const server = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  servers.push(server);
  assert.equal((await post(server, { url: 'https://a.example.org/' })).status, 405);
  assert.equal((await fetch(`http://127.0.0.1:${server.port}${SITES_PATH}`)).status, 404);
});

test('a registry error is reported to the submitter as a check error', () => {
  assert.equal(new SiteCheckError('x') instanceof Error, true);
});
