import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import WebSocket from 'ws';

import { createSignalingServer } from '../server/signaling-server.js';
import { createIdentity } from '../src/identity.js';
import { SignalingClient } from '../src/signaling-client.js';
import { CONNECT_TIMEOUT_MS, SignalingPool } from '../src/signaling-pool.js';

const A = 'wss://a.example/';
const B = 'wss://b.example/';
const C = 'wss://c.example/';
const node = (digit) => `sha256:${digit.repeat(64)}`;

class FakeClient extends EventTarget {
  constructor({ url, serverId }) {
    super();
    this.url = url;
    this.serverId = serverId;
    this.nodes = new Set();
    this.sent = [];
    this.disconnected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.reject = reject;
      this.accept = (serverId = `id-${this.url}`) => {
        this.serverId = serverId;
        resolve();
      };
    });
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setNodes(...nodes) {
    this.nodes = new Set(nodes);
    this.emit('nodes', nodes);
  }

  lose(code = 1006) {
    this.nodes.clear();
    this.emit('disconnected', { wasAuthenticated: true, code });
  }

  sendSignal(...args) {
    this.sent.push(args);
  }

  announce(announcement) {
    (this.announced ??= []).push(announcement);
  }

  disconnect() {
    this.disconnected = true;
  }
}

async function flush() {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

function createPool(servers, options = {}) {
  const clients = [];
  const pool = new SignalingPool({
    identity: {},
    servers: servers.map((server) => (typeof server === 'string' ? { url: server, serverId: '' } : server)),
    createClient: (clientOptions) => {
      const client = new FakeClient(clientOptions);
      clients.push(client);
      return client;
    },
    ...options,
  });
  return { pool, clients, urls: () => clients.map(({ url }) => url), status: (url) => pool.statuses.get(url)?.status };
}

async function withTimers(run) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  try {
    await run();
  } finally {
    mock.timers.reset();
  }
}

test('connects up to the limit and replaces a failing server with another', () => withTimers(async () => {
  const { pool, clients, urls, status } = createPool([A, B, C], { maxActive: 2 });
  const failed = [];
  pool.addEventListener('server-failed', (event) => failed.push(event.detail.url));
  pool.start();
  assert.deepEqual(urls(), [A, B]);
  clients[0].reject(new Error('refused'));
  clients[1].accept();
  await flush();
  assert.deepEqual(urls(), [A, B, C]);
  assert.deepEqual(failed, [A]);
  clients[2].accept();
  await flush();
  mock.timers.tick(60_000);
  assert.equal(clients.length, 3, 'a full pool does not retry the failed server');
  assert.equal(status(A), 'waiting');
  pool.stop();
}));

test('explains when the server replaced this connection', () => withTimers(async () => {
  const { pool, clients } = createPool([A]);
  pool.start();
  clients[0].accept();
  await flush();
  clients[0].lose(4002);
  assert.match(pool.statuses.get(A).error, /another tab or device/);
}));

test('keeps working when one server drops and retries it with backoff', () => withTimers(async () => {
  const { pool, clients, status } = createPool([A, B]);
  let nodes;
  pool.addEventListener('nodes', (event) => { nodes = event.detail; });
  pool.start();
  clients.forEach((client) => client.accept());
  await flush();
  clients[0].setNodes(node('1'), node('2'));
  clients[1].setNodes(node('2'), node('3'));
  assert.deepEqual(nodes.sort(), [node('1'), node('2'), node('3')]);

  clients[0].lose();
  assert.deepEqual(nodes.sort(), [node('2'), node('3')]);
  assert.equal(pool.authenticated, true);
  mock.timers.tick(999);
  assert.equal(clients.length, 2);
  mock.timers.tick(1);
  assert.equal(clients.length, 3);
  clients[2].reject(new Error('refused'));
  await flush();
  mock.timers.tick(1_999);
  assert.equal(clients.length, 3);
  mock.timers.tick(1);
  assert.equal(clients[3].url, A);
  assert.equal(status(B), 'connected');
  pool.stop();
}));

test('routes a negotiation through one server and tags incoming signals', async () => {
  const { pool, clients } = createPool([A, B]);
  pool.start();
  clients.forEach((client) => client.accept());
  await flush();
  clients[1].setNodes(node('1'));
  assert.equal(pool.routeFor(node('1')), B);
  clients[0].setNodes(node('1'));
  assert.equal(pool.routeFor(node('1')), A);
  pool.sendSignal(node('1'), 'ice', {}, B);
  assert.equal(clients[0].sent.length, 0);
  assert.deepEqual(clients[1].sent, [[node('1'), 'ice', {}, []]]);

  let signal;
  pool.addEventListener('signal', (event) => { signal = event.detail; });
  clients[1].emit('signal', { from_node_id: node('1'), kind: 'ice', data: {} });
  assert.equal(signal.via, B);
  clients[1].lose();
  assert.throws(() => pool.sendSignal(node('1'), 'ice', {}, B), /not connected/u);
  pool.stop();
});

test('does not keep two connections to the same server through different URLs', () => withTimers(async () => {
  const { pool, clients } = createPool([A, B]);
  pool.start();
  clients[0].accept('same');
  await flush();
  clients[1].accept('same');
  await flush();
  clients[0].lose(); // The server evicts the older session of this node.
  mock.timers.tick(60_000);
  assert.equal(clients.length, 2);
  clients[1].lose();
  assert.equal(clients[2].url, A, 'the other URL serves as a fallback');
  pool.stop();
}));

test('applies server list changes without reconnecting servers that stay', async () => {
  const { pool, clients, urls } = createPool([A, B]);
  pool.start();
  clients.forEach((client) => client.accept());
  await flush();
  let nodes;
  clients[0].setNodes(node('1'));
  pool.addEventListener('nodes', (event) => { nodes = event.detail; });
  pool.setServers([{ url: B, serverId: '' }, { url: C, serverId: '' }]);
  assert.equal(clients[0].disconnected, true);
  assert.equal(clients[1].disconnected, false);
  assert.deepEqual(urls(), [A, B, C]);
  assert.deepEqual(nodes, []);
  let signals = 0;
  pool.addEventListener('signal', () => { signals += 1; });
  clients[0].emit('signal', { from_node_id: node('1'), kind: 'ice', data: {} });
  assert.equal(signals, 0, 'a removed server can no longer deliver signals');
  pool.stop();
});

test('forgetting a pinned key retries the server at once', () => withTimers(async () => {
  const { pool, clients } = createPool([{ url: A, serverId: 'old' }]);
  pool.start();
  clients[0].reject(new Error('mismatch'));
  await flush();
  pool.setServers([{ url: A, serverId: '' }]);
  assert.equal(clients.length, 2);
  assert.equal(clients[1].serverId, '');
  pool.stop();
}));

test('gives up on an unresponsive server and stops cleanly', () => withTimers(async () => {
  const { pool, clients, status } = createPool([A]);
  pool.start();
  mock.timers.tick(CONNECT_TIMEOUT_MS);
  assert.equal(clients[0].disconnected, true);
  assert.equal(status(A), 'waiting');
  clients[0].accept();
  await flush();
  assert.equal(pool.authenticated, false, 'a late success from a dropped client is ignored');
  pool.stop();
  mock.timers.tick(120_000);
  assert.equal(clients.length, 1);
}));

test('tries each server once when automatic reconnection is off', () => withTimers(async () => {
  const { pool, clients, urls } = createPool([A, B], { maxActive: 1, autoReconnect: false });
  pool.start();
  clients[0].reject(new Error('refused'));
  await flush();
  clients[1].reject(new Error('refused'));
  await flush();
  mock.timers.tick(120_000);
  assert.deepEqual(urls(), [A, B]);
  pool.stop();
}));

test('reaches nodes on different real servers and survives losing one', async () => {
  const first = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  const second = await createSignalingServer({ host: '127.0.0.1', port: 0 });
  const entry = (server) => ({ url: `ws://127.0.0.1:${server.port}/`, serverId: '' });
  const createClient = (options) => new SignalingClient({ ...options, WebSocketClass: WebSocket });
  const makePool = async (...servers) => {
    const identity = await createIdentity();
    return new SignalingPool({ identity, servers: servers.map(entry), createClient });
  };
  const hub = await makePool(first, second);
  const onFirst = await makePool(first);
  const onSecond = await makePool(second);
  const nodesMatch = (predicate) => new Promise((resolve) => {
    hub.addEventListener('nodes', () => { if (predicate(hub.nodes)) resolve(); });
  });
  try {
    const both = nodesMatch((nodes) => nodes.size === 2);
    for (const pool of [hub, onFirst, onSecond]) pool.start();
    await both;
    const { nodeId } = onSecond.identity;
    assert.equal(hub.routeFor(nodeId), entry(second).url);

    const received = new Promise((resolve) => onSecond.addEventListener('signal', (event) => resolve(event.detail), { once: true }));
    hub.sendSignal(nodeId, 'offer', { type: 'offer', sdp: 'v=0\r\n' }, hub.routeFor(nodeId));
    assert.equal((await received).from_node_id, hub.identity.nodeId);

    const lost = nodesMatch((nodes) => nodes.size === 1);
    await first.close();
    await lost;
    assert.deepEqual([...hub.nodes], [nodeId]);
  } finally {
    for (const pool of [hub, onFirst, onSecond]) pool.stop();
    await first.close().catch(() => {});
    await second.close();
  }
});

const owned = (url) => ({ url, serverId: '', source: 'manual' });
const discovered = (url) => ({ url, serverId: '', source: 'discovered' });

test('uses discovered servers only while every owner server is down', () => withTimers(async () => {
  const { pool, clients, urls, status } = createPool([owned(A), discovered(B)]);
  pool.start();
  assert.deepEqual(urls(), [A]);
  clients[0].accept();
  await flush();
  clients[0].lose();
  assert.deepEqual(urls(), [A], 'a brief interruption does not use the reserve');
  mock.timers.tick(1_000);
  clients[1].reject(new Error('refused'));
  await flush();
  assert.deepEqual(urls(), [A, A, B]);
  clients[2].accept();
  await flush();
  assert.equal(status(B), 'connected');

  mock.timers.tick(2_000);
  assert.equal(clients[3].url, A, 'the owner server is still retried');
  clients[3].accept();
  await flush();
  assert.equal(status(A), 'connected');
  assert.equal(status(B), 'idle');
  assert.equal(clients[2].disconnected, true);
  pool.stop();
}));

test('uses Vanilla sites after the owner servers and before the reserve', () => withTimers(async () => {
  const D = 'wss://d.example/';
  const { pool, urls, clients } = createPool([
    { url: D, serverId: '', source: 'discovered' },
    { url: B, serverId: '', source: 'site' },
    { url: C, serverId: '', source: 'site' },
    { url: A, serverId: '', source: 'builtin' },
  ], { maxActive: 2 });
  pool.start();
  // The owner's server first, then one site; no reserve is needed.
  assert.equal(urls()[0], A);
  assert.equal(urls().length, 2);
  assert.ok([B, C].includes(urls()[1]));
  // When the site fails, the other site takes its place, not the reserve.
  clients[1].reject(new Error('down'));
  await flush();
  assert.deepEqual(urls().slice(2), [[B, C].find((url) => url !== urls()[1])]);
  pool.stop();
}));

test('gives the node announcement to the connected servers it lists, also later', () => withTimers(async () => {
  const { pool, clients } = createPool([A, B, C], { maxActive: 3 });
  pool.start();
  clients[0].accept('id-a');
  clients[1].accept('id-b');
  await flush();
  const announcement = { payload: { server_ids: ['id-a', 'id-c'] } };
  pool.announce(announcement);
  assert.deepEqual(clients[0].announced, [announcement]);
  assert.equal(clients[1].announced, undefined);
  // C connects after the announcement and receives it.
  clients[2].accept('id-c');
  await flush();
  assert.deepEqual(clients[2].announced, [announcement]);
  pool.stop();
}));

test('reaches a node on no connected server through federation, with server hints', async () => {
  const hints = { [node('9')]: ['id-b', 'id-x'] };
  const { pool, clients } = createPool([A, B], { serverHintsFor: (nodeId) => hints[nodeId] ?? [] });
  pool.start();
  clients[0].accept('id-a');
  clients[1].accept('id-b');
  await flush();
  // A server named in the node's announcement comes first.
  assert.equal(pool.routeFor(node('9')), B);
  pool.sendSignal(node('9'), 'offer', {}, B);
  assert.deepEqual(clients[1].sent, [[node('9'), 'offer', {}, ['id-x']]]);
  // Without hints, any connected server forwards it.
  assert.ok([A, B].includes(pool.routeFor(node('8'))));
  pool.stop();
  assert.throws(() => pool.routeFor(node('8')), /No signaling server/u);
});

test('asks connected servers for candidates and reports them with their server', async () => {
  const { pool, clients } = createPool([A, B]);
  pool.start();
  clients[0].accept('id-a');
  await flush();
  const requests = [];
  clients[0].requestCandidates = (exclude) => requests.push(exclude);
  clients[1].requestCandidates = () => assert.fail('B is not connected');
  pool.requestCandidates([node('1')]);
  assert.deepEqual(requests, [[node('1')]]);
  let received;
  pool.addEventListener('candidates', (event) => { received = event.detail; });
  clients[0].emit('candidates', [{ payload: {} }]);
  assert.deepEqual(received, { announcements: [{ payload: {} }], via: A });
  pool.stop();
});

test('promoting a discovered server makes it a regular one', async () => {
  const { pool, clients, urls } = createPool([owned(A), discovered(B)]);
  pool.start();
  clients[0].accept();
  await flush();
  pool.setServers([owned(A), owned(B)]);
  assert.deepEqual(urls(), [A, B]);
  pool.stop();
});

test('alternates between servers that list the same node', async () => {
  const { pool, clients } = createPool([A, B]);
  pool.start();
  for (const client of clients) client.accept();
  await flush();
  for (const client of clients) client.setNodes(node('1'));
  assert.deepEqual([1, 2, 3].map(() => pool.routeFor(node('1'))), [A, B, A]);
  pool.stop();
});

test('an isolated node uses reserve servers, preferring those with known nodes', async () => {
  const { pool, clients, urls, status } = createPool([
    owned(A), { ...discovered(B), serverId: 'b' }, { ...discovered(C), serverId: 'c' },
  ], { maxActive: 1 });
  pool.start();
  clients[0].accept();
  await flush();
  pool.setIsolation(true, new Set(['c']));
  assert.deepEqual(urls(), [A, C]);
  clients[1].accept('c');
  await flush();
  assert.deepEqual([status(A), status(C)], ['connected', 'connected']);
  assert.deepEqual(pool.connectedServerIds, [`id-${A}`, 'c']);
  pool.setIsolation(false);
  assert.deepEqual([status(A), status(C)], ['connected', 'idle']);
  pool.stop();
});
