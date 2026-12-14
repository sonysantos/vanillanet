import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import WebSocket from 'ws';

import { createIdentity, encodeBase64Url, signEnvelope } from '../src/identity.js';
import { createNodeAnnouncement, createServerAnnouncement } from '../src/discovery.js';
import { SignalingClient } from '../src/signaling-client.js';
import { FEDERATION_PATH, FEDERATION_PROTOCOL, FEDERATION_VERSION, LINK_CLOSE } from '../server/federation.js';
import { SITES_PATH, createSignalingServer } from '../server/signaling-server.js';
import { createSiteRegistry } from '../server/site-registry.js';

const servers = [];
const sockets = [];
const clients = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.disconnect();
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
async function startSite({ maxLinks = 256, port, identity, federation = {}, limits = {} } = {}) {
  port ??= await freePort();
  identity ??= await createIdentity();
  const siteUrl = `http://127.0.0.1:${port}/`;
  const registry = createSiteRegistry({ ownServerId: identity.nodeId, ownSiteUrl: siteUrl, allowLoopback: true });
  const server = await createSignalingServer({
    host: '127.0.0.1', port, identity, siteUrl, siteRegistry: registry, federationOptions: { allowLoopback: true, maxLinks, ...federation }, limits,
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

test("a link survives the heartbeat of the signaling service that accepted it", async () => {
  // The signaling service checks its node sockets often here; a link to
  // another site is not a node socket and must not be closed by that check.
  const limits = { heartbeatIntervalMs: 50 };
  const a = await startSite({ limits });
  const b = await startSite({ limits });
  await register(a, b);
  await waitFor(() => b.registry.has(a.id), 'B to learn A');
  a.federation.start();
  await waitFor(() => linked(a, b) && linked(b, a), 'the link');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(linked(a, b) && linked(b, a), 'the link was closed');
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

// A node connected to a site, which announces itself as present there.
async function connectNode(site, { serverIds = [site.id], interests = [] } = {}) {
  const identity = await createIdentity();
  const client = new SignalingClient({ url: `ws://127.0.0.1:${site.port}`, serverId: site.id, identity, WebSocketClass: WebSocket });
  clients.push(client);
  await client.connect();
  const announcement = await createNodeAnnouncement(identity, { serverIds, protocolVersion: 3, interests });
  return { identity, client, announcement, id: identity.nodeId };
}

async function linkedPair() {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  a.federation.start();
  await waitFor(() => linked(a, b) && linked(b, a), 'the link');
  return { a, b };
}

test('a node present on one site becomes known to linked sites, and its absence too', async () => {
  const { a, b } = await linkedPair();
  const node = await connectNode(a, { interests: ['music'] });
  node.client.announce(node.announcement);
  await waitFor(() => b.federation.presentOn(node.id).length === 1, 'presence on B');
  assert.deepEqual(b.federation.presentOn(node.id), [a.id]);
  assert.deepEqual(b.federation.directory().map(({ payload }) => payload.interests), [['music']]);
  // A site does not list its own nodes as present elsewhere.
  assert.deepEqual(a.federation.presentOn(node.id), []);

  node.client.disconnect();
  await waitFor(() => b.federation.presentOn(node.id).length === 0, 'absence on B');
  assert.equal(b.federation.directorySize, 0);
});

test('a site that links later learns the nodes already present', async () => {
  const a = await startSite();
  const b = await startSite();
  const node = await connectNode(a);
  node.client.announce(node.announcement);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await register(a, b);
  a.federation.start();
  await waitFor(() => b.federation.presentOn(node.id).length === 1, 'presence after linking');
  // When the link closes, the presence learned through it ends.
  await a.server.close();
  servers.splice(servers.indexOf(a.server), 1);
  await waitFor(() => b.federation.presentOn(node.id).length === 0, 'presence to end with the link');
});

test('a server accepts only announcements of the node itself that name the server', async () => {
  const { a, b } = await linkedPair();
  const node = await connectNode(a);
  // An announcement that does not name A makes A close the connection.
  const elsewhere = await createNodeAnnouncement(node.identity, { serverIds: [b.id], protocolVersion: 3 });
  const closed = new Promise((resolve) => node.client.addEventListener('disconnected', (event) => resolve(event.detail), { once: true }));
  node.client.announce(elsewhere);
  assert.equal((await closed).code, 1008);
  // Another node's announcement is refused too.
  const other = await connectNode(a);
  const otherClosed = new Promise((resolve) => other.client.addEventListener('disconnected', resolve, { once: true }));
  other.client.announce(node.announcement);
  await otherClosed;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(b.federation.directorySize, 0);
});

test('a linked site cannot claim nodes that do not name it, nor too many nodes', async () => {
  const a = await startSite();
  const b = await startSite({ federation: { maxPresentPerLink: 8 } });
  await register(a, b);
  const link = openLink(b);
  await link.open;
  // The test speaks to B with A's key, to send what a dishonest site would.
  link.socket.send(federationMessage('LINK_INIT', {
    announcement: (await (await fetch(`http://127.0.0.1:${a.port}/.well-known/vanilla-server.json`)).json()),
    client_nonce: encodeBase64Url(new Uint8Array(32)),
  }));
  await waitFor(() => link.messages.length === 1, 'the challenge');
  const response = await signEnvelope(a.identity, {
    protocol: 'vanilla', version: 1, type: 'LINK_AUTH',
    payload: { server_id: a.id, peer_server_id: b.id, nonce: link.messages[0].payload.envelope.payload.nonce },
  });
  link.socket.send(federationMessage('LINK_RESPONSE', { envelope: response }));
  await waitFor(() => linked(b, a), 'the hand-made link');

  const honest = await createIdentity();
  const elsewhere = await createIdentity();
  const named = await createNodeAnnouncement(honest, { serverIds: [a.id], protocolVersion: 3 });
  const unnamed = await createNodeAnnouncement(elsewhere, { serverIds: [b.id], protocolVersion: 3 });
  link.socket.send(federationMessage('PRESENT', { announcements: [named, unnamed] }));
  await waitFor(() => b.federation.presentOn(honest.nodeId).length === 1, 'the honest presence');
  assert.deepEqual(b.federation.presentOn(elsewhere.nodeId), []);
  link.socket.send(federationMessage('ABSENT', { node_ids: [honest.nodeId] }));
  await waitFor(() => b.federation.presentOn(honest.nodeId).length === 0, 'the absence');

  // More nodes than B accepts from one site closes the link.
  const many = [];
  for (let index = 0; index < 9; index += 1) {
    many.push(await createNodeAnnouncement(await createIdentity(), { serverIds: [a.id], protocolVersion: 3 }));
  }
  link.socket.send(federationMessage('PRESENT', { announcements: many.slice(0, 8) }));
  await waitFor(() => b.federation.directorySize === 8, 'eight nodes');
  link.socket.send(federationMessage('PRESENT', { announcements: many.slice(8) }));
  assert.equal((await link.closed).code, LINK_CLOSE.invalid);
  await waitFor(() => !linked(b, a), 'the link to close');
  assert.equal(b.federation.directorySize, 0);
});

test('a full directory forgets random nodes to make room', async () => {
  const a = await startSite();
  const b = await startSite({ federation: { maxDirectoryNodes: 3 } });
  await register(a, b);
  a.federation.start();
  await waitFor(() => linked(a, b) && linked(b, a), 'the link');
  const nodes = [];
  for (let index = 0; index < 5; index += 1) {
    const node = await connectNode(a);
    node.client.announce(node.announcement);
    nodes.push(node);
  }
  await waitFor(() => nodes.filter(({ id }) => b.federation.presentOn(id).length).length === 3 &&
    nodes.at(-1) && b.federation.presentOn(nodes.at(-1).id).length === 1, 'a full directory with the newest node');
  assert.equal(b.federation.directorySize, 3);
});

test('presence ends when the node announcement expires', async () => {
  let time = Date.now();
  const a = await startSite();
  const b = await startSite({ federation: { now: () => time } });
  await register(a, b);
  a.federation.start();
  await waitFor(() => linked(a, b) && linked(b, a), 'the link');
  const node = await connectNode(a);
  node.client.announce(node.announcement);
  await waitFor(() => b.federation.presentOn(node.id).length === 1, 'presence');
  time = Date.parse(node.announcement.payload.expires_at);
  assert.deepEqual(b.federation.presentOn(node.id), []);
  assert.deepEqual(b.federation.directory(), []);
});

function nextSignal(client) {
  return new Promise((resolve) => client.addEventListener('signal', (event) => resolve(event.detail), { once: true }));
}

const offer = { type: 'offer', sdp: 'v=0 test offer' };
const answer = { type: 'answer', sdp: 'v=0 test answer' };

test('a signal reaches a node on a linked site, and the answer returns', async () => {
  const { a, b } = await linkedPair();
  const x = await connectNode(a);
  const y = await connectNode(b);
  y.client.announce(y.announcement);
  await waitFor(() => a.federation.presentOn(y.id).length === 1, 'presence of Y');
  const received = nextSignal(y.client);
  x.client.sendSignal(y.id, 'offer', offer);
  assert.deepEqual(await received, { from_node_id: x.id, kind: 'offer', data: offer });
  // B remembers where X signaled from, although X never announced itself.
  const replied = nextSignal(x.client);
  y.client.sendSignal(x.id, 'answer', answer);
  assert.deepEqual(await replied, { from_node_id: y.id, kind: 'answer', data: answer });
});

test('a signal reaches a site two links away through a site linked to it', async () => {
  const a = await startSite();
  const b = await startSite();
  const c = await startSite();
  await register(a, b);
  await register(b, c);
  for (const site of [a, b, c]) site.federation.start();
  await waitFor(() => linked(a, b) && linked(b, c) && a.federation.nextHop(c.id) === b.id, 'links and routes');
  assert.equal(linked(a, c), false);
  const x = await connectNode(a);
  const y = await connectNode(c);
  // A does not know Y; X names Y's server, as found in Y's announcement.
  const received = nextSignal(y.client);
  x.client.sendSignal(y.id, 'offer', offer, [c.id]);
  assert.deepEqual(await received, { from_node_id: x.id, kind: 'offer', data: offer });
  const replied = nextSignal(x.client);
  y.client.sendSignal(x.id, 'answer', answer);
  assert.deepEqual(await replied, { from_node_id: y.id, kind: 'answer', data: answer });
});

test('a node learns when its signal cannot be delivered on another site', async () => {
  const { a, b } = await linkedPair();
  const x = await connectNode(a);
  const absent = `sha256:${'5'.repeat(64)}`;
  const unavailable = new Promise((resolve) => x.client.addEventListener('unavailable', (event) => resolve(event.detail), { once: true }));
  x.client.sendSignal(absent, 'offer', offer, [b.id]);
  assert.equal(await unavailable, absent);
  // Without any route, the node's own server answers at once.
  const nowhere = new Promise((resolve) => x.client.addEventListener('unavailable', (event) => resolve(event.detail), { once: true }));
  x.client.sendSignal(absent, 'offer', offer, [`sha256:${'6'.repeat(64)}`]);
  assert.equal(await nowhere, absent);
});

test('a linked site cannot forward signals in the name of another site, nor invalid ones', async () => {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  const link = openLink(b);
  await link.open;
  link.socket.send(federationMessage('LINK_INIT', {
    announcement: (await (await fetch(`http://127.0.0.1:${a.port}/.well-known/vanilla-server.json`)).json()),
    client_nonce: encodeBase64Url(new Uint8Array(32)),
  }));
  await waitFor(() => link.messages.length === 1, 'the challenge');
  link.socket.send(federationMessage('LINK_RESPONSE', {
    envelope: await signEnvelope(a.identity, {
      protocol: 'vanilla', version: 1, type: 'LINK_AUTH',
      payload: { server_id: a.id, peer_server_id: b.id, nonce: link.messages[0].payload.envelope.payload.nonce },
    }),
  }));
  await waitFor(() => linked(b, a), 'the hand-made link');
  const y = await connectNode(b);
  const forward = (fields) => federationMessage('FORWARD', {
    from_server_id: a.id, from_node_id: `sha256:${'1'.repeat(64)}`, target_server_id: b.id, target_node_id: y.id,
    kind: 'offer', data: offer, hops: 0, ...fields,
  });
  const received = nextSignal(y.client);
  link.socket.send(forward({}));
  assert.equal((await received).from_node_id, `sha256:${'1'.repeat(64)}`);
  // As the first link of a route, the sender must be the origin site.
  link.socket.send(forward({ from_server_id: `sha256:${'7'.repeat(64)}`, hops: 1 }));
  assert.equal((await link.closed).code, LINK_CLOSE.invalid);
});

test('a forwarded signal must be a valid signal', async () => {
  const a = await startSite();
  const b = await startSite();
  await register(a, b);
  const link = openLink(b);
  await link.open;
  link.socket.send(federationMessage('LINK_INIT', {
    announcement: (await (await fetch(`http://127.0.0.1:${a.port}/.well-known/vanilla-server.json`)).json()),
    client_nonce: encodeBase64Url(new Uint8Array(32)),
  }));
  await waitFor(() => link.messages.length === 1, 'the challenge');
  link.socket.send(federationMessage('LINK_RESPONSE', {
    envelope: await signEnvelope(a.identity, {
      protocol: 'vanilla', version: 1, type: 'LINK_AUTH',
      payload: { server_id: a.id, peer_server_id: b.id, nonce: link.messages[0].payload.envelope.payload.nonce },
    }),
  }));
  await waitFor(() => linked(b, a), 'the hand-made link');
  link.socket.send(federationMessage('FORWARD', {
    from_server_id: a.id, from_node_id: `sha256:${'1'.repeat(64)}`, target_server_id: b.id, target_node_id: `sha256:${'2'.repeat(64)}`,
    kind: 'offer', data: { type: 'answer', sdp: 'mismatched' }, hops: 0,
  }));
  assert.equal((await link.closed).code, LINK_CLOSE.invalid);
});

function nextCandidates(client) {
  return new Promise((resolve) => client.addEventListener('candidates', (event) => resolve(event.detail), { once: true }));
}

test('a server suggests nodes of linked sites by affinity, excluding the requester and its peers', async () => {
  const { a, b } = await linkedPair();
  const x = await connectNode(a, { interests: ['music'] });
  x.client.announce(x.announcement);
  const near = await connectNode(b, { interests: ['music'] });
  near.client.announce(near.announcement);
  const far = await connectNode(b, { interests: ['chess'] });
  far.client.announce(far.announcement);
  const peer = await connectNode(a);
  peer.client.announce(peer.announcement);
  await waitFor(() => a.federation.directory().length === 2, 'presence of B nodes');
  await new Promise((resolve) => setTimeout(resolve, 50));

  const received = nextCandidates(x.client);
  x.client.requestCandidates([peer.id]);
  const ids = (await received).map(({ payload }) => payload.node_id);
  assert.equal(ids[0], near.id);
  assert.deepEqual(new Set(ids), new Set([near.id, far.id]));

  // A request soon after the previous one is ignored.
  let again = false;
  x.client.addEventListener('candidates', () => { again = true; }, { once: true });
  x.client.requestCandidates([]);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(again, false);
});
