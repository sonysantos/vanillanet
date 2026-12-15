import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { verifyServerAnnouncement } from '../src/discovery.js';
import { ANNOUNCEMENT_PATH, OPERATOR_PATH, createSignalingServer } from '../server/signaling-server.js';

let folder;
let site;

before(async () => {
  folder = await mkdtemp(join(tmpdir(), 'vanilla-site-'));
  await mkdir(join(folder, 'dist', 'assets'), { recursive: true });
  await writeFile(join(folder, 'dist', 'index.html'), '<!doctype html><title>Vanilla</title>');
  await writeFile(join(folder, 'dist', 'assets', 'app-1234.js'), 'export {};');
  await writeFile(join(folder, 'dist', 'register.html'), '<!doctype html><title>Register</title>');
  await writeFile(join(folder, 'dist', 'privacy.html'), '<!doctype html><title>Privacy</title>');
  await writeFile(join(folder, 'secret.txt'), 'outside the site');
  site = await createSignalingServer({ host: '127.0.0.1', port: 0, siteDirectory: join(folder, 'dist') });
});

after(async () => {
  await site?.close();
  await rm(folder, { recursive: true, force: true });
});

// Sends the path exactly as given, without the URL normalization of fetch.
function get(server, path, method = 'GET') {
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: '127.0.0.1', port: server.port, path, method }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

test('publishes the current signed announcement at a well-known address', async () => {
  const response = await get(site, ANNOUNCEMENT_PATH);
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], '*');
  assert.match(response.headers['content-type'], /^application\/json/u);
  const payload = await verifyServerAnnouncement(JSON.parse(response.body));
  assert.equal(payload.server_id, site.serverId);
  assert.equal(payload.site_url, null);
});

test('a site that answers STUN lists it among its capabilities', async () => {
  const stunSite = await createSignalingServer({
    host: '127.0.0.1', port: 0, siteUrl: 'http://127.0.0.1:8799/', siteDirectory: join(folder, 'dist'), stun: true, federationOptions: null,
  });
  try {
    const payload = await verifyServerAnnouncement(JSON.parse((await get(stunSite, ANNOUNCEMENT_PATH)).body));
    assert.deepEqual(payload.capabilities, ['signaling', 'stun']);
    assert.equal(payload.site_url, 'http://127.0.0.1:8799/');
  } finally {
    await stunSite.close();
  }
  const plain = await verifyServerAnnouncement(JSON.parse((await get(site, ANNOUNCEMENT_PATH)).body));
  assert.deepEqual(plain.capabilities, ['signaling']);
});

test('serves the app files, and the app page for app routes', async () => {
  const index = await get(site, '/');
  assert.equal(index.status, 200);
  assert.match(index.body, /<title>Vanilla/u);
  assert.equal(index.headers['cache-control'], 'no-cache');
  assert.equal(index.headers['x-content-type-options'], 'nosniff');

  const asset = await get(site, '/assets/app-1234.js');
  assert.equal(asset.body, 'export {};');
  assert.match(asset.headers['content-type'], /^text\/javascript/u);
  assert.match(asset.headers['cache-control'], /immutable/u);

  assert.match((await get(site, '/register')).body, /<title>Register/u);
  for (const route of ['/posts/0f8fad5b-d9cb-469f-a165-70867728950e', '/nodes/sha256:00', '/register/']) {
    assert.match((await get(site, route)).body, /<title>Vanilla/u, route);
  }
  assert.equal((await get(site, '/assets/missing.js')).status, 404);
  assert.equal((await get(site, '/', 'HEAD')).body, '');
  assert.equal((await get(site, '/', 'POST')).status, 405);
});

test('serves the privacy notice and the operator details for it', async () => {
  assert.match((await get(site, '/privacy')).body, /<title>Privacy/u);
  const none = await get(site, OPERATOR_PATH);
  assert.equal(none.status, 200);
  assert.match(none.headers['content-type'], /^application\/json/u);
  assert.deepEqual(JSON.parse(none.body), { operator: null });

  const operator = { name: 'Ana Example', contact: 'mailto:privacy@example.org', access_log_days: 7 };
  const run = await createSignalingServer({ host: '127.0.0.1', port: 0, siteDirectory: join(folder, 'dist'), operator });
  try {
    assert.deepEqual(JSON.parse((await get(run, OPERATOR_PATH)).body), { operator });
  } finally {
    await run.close();
  }
});

test('a signaling-only server has no operator page', async () => {
  const plain = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  try {
    assert.equal((await get(plain, OPERATOR_PATH)).status, 404);
  } finally {
    await plain.close();
  }
});

test('never serves files outside the site directory', async () => {
  for (const path of ['/../secret.txt', '/..%2fsecret.txt', '/assets/..%2f..%2fsecret.txt', '/..%5csecret.txt', '/%00', '/%E0%A4%A']) {
    const response = await get(site, path);
    assert.notEqual(response.status, 200, path);
    assert.doesNotMatch(response.body, /outside the site/u, path);
  }
});

test('a site announces its address and signaling at that address', async () => {
  const server = await createSignalingServer({ host: '127.0.0.1', port: 0, siteUrl: 'https://vanilla.example.org' });
  try {
    assert.equal(server.siteUrl, 'https://vanilla.example.org/');
    assert.deepEqual(server.endpoints, ['wss://vanilla.example.org/']);
    const payload = await verifyServerAnnouncement(JSON.parse((await get(server, ANNOUNCEMENT_PATH)).body));
    assert.equal(payload.site_url, 'https://vanilla.example.org/');
    // Without a site directory, the server serves no app files.
    assert.equal((await get(server, '/')).status, 404);
  } finally {
    await server.close();
  }
  await assert.rejects(
    createSignalingServer({ host: '127.0.0.1', port: 0, siteUrl: 'https://vanilla.example.org', publicUrls: ['wss://other.example.org'] }),
    /must use the site address/u,
  );
  await assert.rejects(createSignalingServer({ host: '127.0.0.1', port: 0, siteUrl: 'http://vanilla.example.org' }), /must use https/u);
});
