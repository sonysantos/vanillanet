import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import WebSocket from 'ws';

import { createIdentity, encodeBase64Url, signEnvelope } from '../src/identity.js';
import { createServerAnnouncement } from '../src/discovery.js';
import { FEDERATION_PATH, FEDERATION_PROTOCOL, FEDERATION_VERSION, LINK_CLOSE } from '../server/federation.js';
import { SITES_PATH, createSignalingServer } from '../server/signaling-server.js';
import { createSiteRegistry } from '../server/site-registry.js';

const servers = [];
const sockets = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await Promise.all(servers.splice(0).map((server) => server.close().catch(() => {})));
});

async function freePort() {
  const probe = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  const { port } = probe;
  await probe.close();
  return port;
}

// A local Vanilla site with a registry and federation, not yet started.
async function startSite({ maxLinks = 256, port, identity } = {}) {
  port ??= await freePort();
  identity ??= await createIdentity();
  const siteUrl = `http://127.0.0.1:${port}/`;
  const registry = createSiteRegistry({ ownServerId: identity.nodeId, ownSiteUrl: siteUrl, allowLoopback: true });
  const server = await createSignalingServer({
    host: '127.0.0.1', port, identity, siteUrl, siteRegistry: registry, federationOptions: { allowLoopback: true, maxLinks },
  });
  servers.push(server);
  return { server, registry, siteUrl, port, identity, federation: server.federation, id: identity.nodeId };
}

async function register(at, site) {
  const response = await fetch(`http://127.0.0.1:${at.port}${SITES_PATH}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: site.siteUrl }),
  });
  assert.ok(response.ok, `registering ${site.siteUrl}: ${response.status}`);
}

async function waitFor(check, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

const linked = (site, other) => site.federation.linkedServerIds.includes(other.id);

function federationMessage(type, payload) {
  return JSON.stringify({ protocol: FEDERATION_PROTOCOL, version: FEDERATION_VERSION, type, payload });
}

function openLink(site) {
  const socket = new WebSocket(`ws://127.0.0.1:${site.port}${FEDERATION_PATH}`);
  sockets.push(socket);
  const closed = new Promise((resolve) => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
  return { socket, closed, messages, open: new Promise((resolve) => socket.once('open', resolve)) };
}

test('two approved sites link, and the link counts as a check', async () => {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  await waitFor(() => b.registry.has(a.id), 'B to learn A');
  a.federation.start();
  await waitFor(() => linked(a, b) && linked(b, a), 'the link');
  assert.deepEqual(a.federation.linkedServerIds, [b.id]);
  // B did not dial A again: the link is shared.
  b.federation.start();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(b.federation.linkedServerIds, [a.id]);
});

test('linked sites share their links, so a site reaches another through a neighbor', async () => {
  const a = await startSite();
  const b = await startSite();
  const c = await startSite();
  await register(a, b);
  await register(b, c);
  await waitFor(() => b.registry.has(a.id) && c.registry.has(b.id), 'introductions');
  assert.equal(a.registry.has(c.id), false);
  for (const site of [a, b, c]) site.federation.start();
  await waitFor(() => linked(a, b) && linked(b, c), 'links');
  await waitFor(() => a.federation.nextHop(c.id) === b.id, 'A to route to C through B', 3_000);
  assert.equal(a.federation.nextHop(b.id), b.id);
  assert.equal(a.federation.nextHop(`sha256:${'0'.repeat(64)}`), null);
});

test('a site keeps at most its link limit and replaces a lost link', async () => {
  const a = await startSite({ maxLinks: 1 });
  const b = await startSite();
  const c = await startSite();
  await register(a, b);
  await register(a, c);
  a.federation.start({ fillIntervalMs: 50 });
  await waitFor(() => a.federation.linkedServerIds.length === 1, 'one link');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(a.federation.linkedServerIds.length, 1);
  const [first] = a.federation.linkedServerIds;
  const lost = first === b.id ? b : c;
  const other = lost === b ? c : b;
  await lost.server.close();
  servers.splice(servers.indexOf(lost.server), 1);
  await waitFor(() => linked(a, other), 'the replacement link');
  assert.deepEqual(a.federation.linkedServerIds, [other.id]);
});

test('sites that dial each other at the same time keep one link', async () => {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  await waitFor(() => b.registry.has(a.id), 'introduction');
  a.federation.start();
  b.federation.start();
  await waitFor(() => linked(a, b) && linked(b, a), 'the link');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(a.federation.linkedServerIds, [b.id]);
  assert.deepEqual(b.federation.linkedServerIds, [a.id]);
});

test('a site does not link to an address that now has another key', async () => {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  await b.server.close();
  servers.splice(servers.indexOf(b.server), 1);
  // Another key now answers at B's address.
  const impostor = await startSite({ port: b.port });
  a.federation.start({ fillIntervalMs: 50 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  // A never takes the new key for B. The new site may still link, but only
  // after proving the address itself, which replaces B's entry.
  assert.equal(linked(a, b), false);
  if (linked(a, impostor)) {
    assert.equal(a.registry.has(impostor.id, b.siteUrl), true);
    assert.equal(a.registry.has(b.id), false);
  }
});

test('refuses links from sites that are not approved and cannot prove their address', async () => {
  const a = await startSite();
  const stranger = await createIdentity();
  // The announcement names an address where nothing answers.
  const announcement = await createServerAnnouncement(stranger, {
    endpoints: ['ws://127.0.0.1:9/'], signalingVersion: 2, siteUrl: 'http://127.0.0.1:9/',
  });
  const link = openLink(a);
  await link.open;
  link.socket.send(federationMessage('LINK_INIT', { announcement, client_nonce: encodeBase64Url(new Uint8Array(32)) }));
  assert.equal((await link.closed).code, LINK_CLOSE.notApproved);
});

test('refuses a link response signed by another key', async () => {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  const link = openLink(a);
  await link.open;
  link.socket.send(federationMessage('LINK_INIT', {
    announcement: (await (await fetch(`http://127.0.0.1:${b.port}/.well-known/vanilla-server.json`)).json()),
    client_nonce: encodeBase64Url(new Uint8Array(32)),
  }));
  await waitFor(() => link.messages.length === 1, 'the challenge');
  const [challenge] = link.messages;
  assert.equal(challenge.type, 'LINK_CHALLENGE');
  const other = await createIdentity();
  const envelope = await signEnvelope(other, {
    protocol: 'vanilla', version: 1, type: 'LINK_AUTH',
    payload: { server_id: b.id, peer_server_id: a.id, nonce: challenge.payload.envelope.payload.nonce },
  });
  link.socket.send(federationMessage('LINK_RESPONSE', { envelope }));
  assert.equal((await link.closed).code, LINK_CLOSE.invalid);
  assert.equal(linked(a, b), false);
});

test('a server without federation refuses links, and links reject unknown messages', async () => {
  const plain = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  servers.push(plain);
  const refused = openLink({ port: plain.port });
  assert.equal((await refused.closed).code, 1008);

  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  a.federation.start();
  await waitFor(() => linked(a, b), 'the link');
  // B's side of the link sends something unknown; A closes the link.
  const bLinkSocket = [...b.server.webSocketServer.clients].find((socket) => socket.readyState === WebSocket.OPEN);
  bLinkSocket.send(federationMessage('SOMETHING', {}));
  await waitFor(() => !linked(a, b) && !linked(b, a), 'the link to close');
  // A does not link to B again soon.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(linked(a, b), false);
});
