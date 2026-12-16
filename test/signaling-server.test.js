import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';

import { createIdentity, encodeBase64Url, signEnvelope, verifyEnvelope } from '../src/identity.js';
import { createNodeAnnouncement, verifyServerAnnouncement } from '../src/discovery.js';
import { SignalingClient } from '../src/signaling-client.js';
import { signalingEnvelope } from '../src/signaling-protocol.js';
import { createSignalingServer } from '../server/signaling-server.js';

const servers = [];
const sockets = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function startServer(options = {}) {
  const server = await createSignalingServer({ host: '127.0.0.1', port: 0, ...options });
  servers.push(server);
  return server;
}

function connectSocket(server) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function nextMessage(socket, predicate = () => true) {
  return new Promise((resolve, reject) => {
    const onMessage = (data, isBinary) => {
      if (isBinary) return reject(new Error('Unexpected binary message.'));
      let message;
      try { message = JSON.parse(data.toString('utf8')); } catch (error) { return reject(error); }
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const onClose = (code, reason) => {
      cleanup();
      reject(new Error(`Socket closed (${code}): ${reason.toString()}`));
    };
    const cleanup = () => {
      socket.off('message', onMessage);
      socket.off('close', onClose);
    };
    socket.on('message', onMessage);
    socket.once('close', onClose);
  });
}

function nextClose(socket) {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) return resolve({ code: 1006, reason: '' });
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

function nextEvent(target, name, predicate = () => true) {
  return new Promise((resolve) => {
    const listener = (event) => {
      if (!predicate(event.detail)) return;
      target.removeEventListener(name, listener);
      resolve(event.detail);
    };
    target.addEventListener(name, listener);
  });
}

function randomNonce() {
  return encodeBase64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

// Returns the server-signed challenge payload:
// { server_id, public_key, node_id, client_nonce, nonce }.
async function initiateAuthentication(socket, identity, clientNonce = randomNonce()) {
  socket.send(JSON.stringify(signalingEnvelope('AUTH_INIT', {
    node_id: identity.nodeId,
    public_key: identity.publicKey,
    client_nonce: clientNonce,
  })));
  const challenge = await nextMessage(socket, (message) => message.type === 'CHALLENGE');
  return { ...challenge.payload.envelope.payload, proof: challenge.payload.envelope };
}

async function makeAuthenticationEnvelope(identity, challenge) {
  return signEnvelope(identity, {
    protocol: 'vanilla',
    version: 1,
    type: 'SIGNAL_AUTH',
    payload: {
      server_id: challenge.server_id,
      node_id: challenge.node_id,
      nonce: challenge.nonce,
    },
  });
}

async function authenticate(socket, identity, challenge = undefined) {
  const actualChallenge = challenge ?? await initiateAuthentication(socket, identity);
  const envelope = await makeAuthenticationEnvelope(identity, actualChallenge);
  socket.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope })));
  return nextMessage(socket, (message) => message.type === 'AUTHENTICATED');
}

test('authenticates a node with a valid one-time Ed25519 challenge response', async () => {
  const server = await startServer();
  const identity = await createIdentity();
  const socket = await connectSocket(server);
  const clientNonce = randomNonce();
  const challenge = await initiateAuthentication(socket, identity, clientNonce);
  assert.equal(Buffer.from(challenge.nonce.replaceAll('-', '+').replaceAll('_', '/'), 'base64').length, 32);
  assert.equal(challenge.server_id, server.serverId);
  assert.equal(challenge.public_key, server.publicKey);
  assert.equal(challenge.client_nonce, clientNonce);
  assert.equal(challenge.proof.type, 'SIGNAL_SERVER_AUTH');
  assert.equal(await verifyEnvelope(server.publicKey, challenge.proof), true);

  const authenticated = await authenticate(socket, identity, challenge);
  assert.equal(authenticated.payload.server_id, server.serverId);
  assert.equal(authenticated.payload.node_id, identity.nodeId);
  const announcement = await verifyServerAnnouncement(authenticated.payload.announcement);
  assert.equal(announcement.server_id, server.serverId);
  assert.deepEqual(announcement.endpoints, [`ws://127.0.0.1:${server.port}/`]);
  assert.deepEqual(server.connectedNodeIds, [identity.nodeId]);
});

test('keeps protocol safety ceilings in force when server settings are changed', async () => {
  await assert.rejects(
    createSignalingServer({
      host: '127.0.0.1',
      port: 0,
      limits: { messageBytes: 65 * 1024 },
    }),
    /safety ceiling/u,
  );
});

test('rejects an invalid Ed25519 signature', async () => {
  const server = await startServer();
  const identity = await createIdentity();
  const attacker = await createIdentity();
  const socket = await connectSocket(server);
  const challenge = await initiateAuthentication(socket, identity);
  const envelope = await makeAuthenticationEnvelope(attacker, challenge);
  const closed = nextClose(socket);
  socket.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope })));
  assert.equal((await closed).code, 1008);
  assert.deepEqual(server.connectedNodeIds, []);
});

test('rejects an expired nonce', async () => {
  let time = 1_000_000;
  const server = await startServer({ now: () => time, limits: { challengeLifetimeMs: 1000 } });
  const identity = await createIdentity();
  const socket = await connectSocket(server);
  const challenge = await initiateAuthentication(socket, identity);
  const envelope = await makeAuthenticationEnvelope(identity, challenge);
  time += 1001;
  const closed = nextClose(socket);
  socket.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope })));
  assert.equal((await closed).code, 1008);
});

test('closes a socket that does not authenticate within the configured timeout', async () => {
  const server = await startServer({ limits: { authenticationTimeoutMs: 25 } });
  const socket = await connectSocket(server);
  assert.equal((await nextClose(socket)).code, 4001);
});

test('rejects replaying an authentication envelope on a new connection', async () => {
  const server = await startServer();
  const identity = await createIdentity();
  const first = await connectSocket(server);
  const firstChallenge = await initiateAuthentication(first, identity);
  const replayedEnvelope = await makeAuthenticationEnvelope(identity, firstChallenge);
  await authenticate(first, identity, firstChallenge);
  first.terminate();

  const second = await connectSocket(server);
  await initiateAuthentication(second, identity);
  const closed = nextClose(second);
  second.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope: replayedEnvelope })));
  assert.equal((await closed).code, 1008);
});

test('binds a challenge to the WebSocket connection that requested it', async () => {
  const server = await startServer();
  const identity = await createIdentity();
  const first = await connectSocket(server);
  const firstChallenge = await initiateAuthentication(first, identity);
  const firstEnvelope = await makeAuthenticationEnvelope(identity, firstChallenge);
  const second = await connectSocket(server);
  await initiateAuthentication(second, identity);
  const closed = nextClose(second);
  second.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope: firstEnvelope })));
  assert.equal((await closed).code, 1008);
  assert.deepEqual(server.connectedNodeIds, []);
});

test('rejects malformed JSON and duplicate JSON property names', async () => {
  const server = await startServer();
  const malformed = await connectSocket(server);
  const malformedClosed = nextClose(malformed);
  malformed.send('{');
  assert.equal((await malformedClosed).code, 1008);

  const duplicate = await connectSocket(server);
  const duplicateClosed = nextClose(duplicate);
  duplicate.send('{"protocol":"vanilla","protocol":"vanilla","version":1,"type":"PING","payload":{}}');
  assert.equal((await duplicateClosed).code, 1008);
});

test('does not allow unauthenticated signaling and rejects oversized SDP and ICE', async () => {
  const server = await startServer();
  const identity = await createIdentity();
  const unauthenticated = await connectSocket(server);
  const unauthClosed = nextClose(unauthenticated);
  unauthenticated.send(JSON.stringify(signalingEnvelope('SIGNAL', {
    target_node_id: identity.nodeId,
    kind: 'offer',
    data: { type: 'offer', sdp: 'v=0', },
  })));
  assert.equal((await unauthClosed).code, 1008);

  for (const kind of ['offer', 'ice']) {
    const sender = await connectSocket(server);
    const senderIdentity = await createIdentity();
    await authenticate(sender, senderIdentity);
    const receiver = await connectSocket(server);
    const receiverIdentity = await createIdentity();
    await authenticate(receiver, receiverIdentity);
    const closed = nextClose(sender);
    const payload = kind === 'offer'
      ? { target_node_id: receiverIdentity.nodeId, kind, data: { type: 'offer', sdp: 'x'.repeat(48 * 1024 + 1) } }
      : { target_node_id: receiverIdentity.nodeId, kind, data: { candidate: 'x'.repeat(4 * 1024 + 1), sdpMid: null, sdpMLineIndex: 0 } };
    sender.send(JSON.stringify(signalingEnvelope('SIGNAL', payload)));
    assert.equal((await closed).code, 1009);
  }
});

test('does not accept post content through the signaling service', async () => {
  const server = await startServer();
  const socket = await connectSocket(server);
  await authenticate(socket, await createIdentity());
  const closed = nextClose(socket);
  socket.send(JSON.stringify(signalingEnvelope('POST_DATA', { post: { text: 'must stay local in phase 2' } })));
  assert.equal((await closed).code, 1008);
});

test('enforces the 64 KiB frame limit, message rate, and unauthenticated IP cap', async () => {
  const server = await startServer({ getClientIp: () => 'shared-test-ip' });
  const oversized = await connectSocket(server);
  const oversizedClosed = nextClose(oversized);
  oversized.send('x'.repeat(64 * 1024 + 1));
  assert.equal((await oversizedClosed).code, 1009);

  const authenticated = await connectSocket(server);
  await authenticate(authenticated, await createIdentity());
  const rateClosed = nextClose(authenticated);
  for (let index = 0; index < 22; index += 1) {
    if (authenticated.readyState !== WebSocket.OPEN) break;
    authenticated.send(JSON.stringify(signalingEnvelope('PING', {})));
  }
  assert.equal((await rateClosed).code, 1008);

  const unauthenticatedSockets = [];
  for (let index = 0; index < 6; index += 1) unauthenticatedSockets.push(await connectSocket(server));
  const capped = await nextClose(unauthenticatedSockets[5]);
  assert.equal(capped.code, 1013);
});

test('forwards signaling only to a connected authenticated target and drops it after disconnect', async () => {
  const server = await startServer();
  const sender = await connectSocket(server);
  const senderIdentity = await createIdentity();
  await authenticate(sender, senderIdentity);
  const target = await connectSocket(server);
  const targetIdentity = await createIdentity();
  await authenticate(target, targetIdentity);

  const forwarded = nextMessage(target, (message) => message.type === 'SIGNAL');
  sender.send(JSON.stringify(signalingEnvelope('SIGNAL', {
    target_node_id: targetIdentity.nodeId,
    kind: 'offer',
    data: { type: 'offer', sdp: 'v=0\r\n' },
  })));
  assert.deepEqual((await forwarded).payload, {
    from_node_id: senderIdentity.nodeId,
    kind: 'offer',
    data: { type: 'offer', sdp: 'v=0\r\n' },
  });

  target.terminate();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const unavailable = nextMessage(sender, (message) => message.type === 'SIGNAL_UNAVAILABLE');
  sender.send(JSON.stringify(signalingEnvelope('SIGNAL', {
    target_node_id: targetIdentity.nodeId,
    kind: 'ice',
    data: { candidate: '', sdpMid: null, sdpMLineIndex: null },
  })));
  assert.equal((await unavailable).payload.target_node_id, targetIdentity.nodeId);
});

test('a site refuses a denied node, and neither suggests it nor passes signals to it', async () => {
  const denied = new Set();
  const server = await startServer({ deniedNodes: { isDenied: (nodeId) => denied.has(nodeId) } });
  const [a, b, c] = [await createIdentity(), await createIdentity(), await createIdentity()];
  const peers = {};
  for (const [name, identity] of Object.entries({ a, b, c })) {
    peers[name] = await connectSocket(server);
    await authenticate(peers[name], identity);
    if (name !== 'a') {
      const announcement = await createNodeAnnouncement(identity, { serverIds: [server.serverId], protocolVersion: 3 });
      peers[name].send(JSON.stringify(signalingEnvelope('ANNOUNCE', { announcement })));
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  denied.add(b.nodeId);

  const candidates = nextMessage(peers.a, (message) => message.type === 'CANDIDATES');
  peers.a.send(JSON.stringify(signalingEnvelope('CANDIDATES_REQUEST', { exclude_node_ids: [] })));
  assert.deepEqual((await candidates).payload.announcements.map(({ payload }) => payload.node_id), [c.nodeId]);

  const unavailable = nextMessage(peers.a, (message) => message.type === 'SIGNAL_UNAVAILABLE');
  peers.a.send(JSON.stringify(signalingEnvelope('SIGNAL', {
    target_node_id: b.nodeId, kind: 'offer', data: { type: 'offer', sdp: 'v=0\r\n' },
  })));
  assert.equal((await unavailable).payload.target_node_id, b.nodeId);

  // A node refused while connected is disconnected, and cannot come back.
  const closed = nextClose(peers.b);
  server.refuse(b.nodeId);
  assert.equal((await closed).code, 4003);
  const again = await connectSocket(server);
  const refused = nextClose(again);
  const challenge = await initiateAuthentication(again, b);
  again.send(JSON.stringify(signalingEnvelope('AUTH_RESPONSE', { envelope: await makeAuthenticationEnvelope(b, challenge) })));
  assert.deepEqual(await refused, { code: 4003, reason: 'This node is not accepted by this site' });
  assert.deepEqual(server.connectedNodeIds.sort(), [a.nodeId, c.nodeId].sort());
});

test('closes a slow target when outbound signaling exceeds the backpressure ceiling', async () => {
  // The ceiling must still fit the signed CHALLENGE and AUTHENTICATED messages.
  const server = await startServer({ limits: { maxBufferedBytes: 2000 } });
  const sender = await connectSocket(server);
  await authenticate(sender, await createIdentity());
  const target = await connectSocket(server);
  const targetIdentity = await createIdentity();
  await authenticate(target, targetIdentity);
  const closed = nextClose(target);
  sender.send(JSON.stringify(signalingEnvelope('SIGNAL', {
    target_node_id: targetIdentity.nodeId,
    kind: 'offer',
    data: { type: 'offer', sdp: `v=0\r\n${'a'.repeat(4000)}` },
  })));
  assert.equal((await closed).code, 1013);
});

test('browser signaling clients authenticate and receive only live node presence', async () => {
  const server = await startServer();
  const firstIdentity = await createIdentity();
  const first = new SignalingClient({
    url: `ws://127.0.0.1:${server.port}`,
    serverId: server.serverId,
    identity: firstIdentity,
    WebSocketClass: WebSocket,
  });
  const firstPresenceAfterAuth = nextEvent(first, 'nodes', (nodes) => nodes.length === 0);
  await first.connect();
  await firstPresenceAfterAuth;
  const secondIdentity = await createIdentity();
  const appeared = nextEvent(first, 'nodes', (nodes) => nodes.includes(secondIdentity.nodeId));
  const second = new SignalingClient({
    url: `ws://127.0.0.1:${server.port}`,
    serverId: server.serverId,
    identity: secondIdentity,
    WebSocketClass: WebSocket,
  });
  await second.connect();
  await appeared;
  first.disconnect();
  second.disconnect();
});

function signalingClient(server, identity, serverId = server.serverId) {
  return new SignalingClient({
    url: `ws://127.0.0.1:${server.port}`,
    serverId,
    identity,
    WebSocketClass: WebSocket,
  });
}

test('a client paces a burst of signals below the server rate limit', async () => {
  // Starting connections to several nodes at once sends many offers and ICE
  // candidates; the server closes a connection that sends them all at once.
  const server = await startServer();
  const sender = signalingClient(server, await createIdentity());
  const receiver = signalingClient(server, await createIdentity());
  await receiver.connect();
  await sender.connect();
  const count = 40;
  const received = [];
  const all = new Promise((resolve) => receiver.addEventListener('signal', ({ detail }) => {
    received.push(detail.data.candidate);
    if (received.length === count) resolve();
  }));
  const closed = new Promise((resolve) => sender.addEventListener('disconnected', () => resolve('closed')));
  for (let index = 0; index < count; index += 1) {
    sender.sendSignal(receiver.identity.nodeId, 'ice', { candidate: `candidate:${index}`, sdpMid: '0', sdpMLineIndex: 0 });
  }
  assert.equal(await Promise.race([all.then(() => 'delivered'), closed]), 'delivered', 'the server closed the sender');
  assert.deepEqual(received, Array.from({ length: count }, (_, index) => `candidate:${index}`));
  sender.disconnect();
  receiver.disconnect();
});

test('a client without a configured server ID learns the proven server ID', async () => {
  const server = await startServer();
  const client = signalingClient(server, await createIdentity(), '');
  await client.connect();
  assert.equal(client.serverId, server.serverId);
  assert.equal(client.serverPublicKey, server.publicKey);
  assert.equal(client.serverAnnouncement.payload.server_id, server.serverId);
  client.disconnect();
});

test('a client rejects a server whose key does not match the configured server ID', async () => {
  const server = await startServer();
  const other = await createIdentity();
  const client = signalingClient(server, await createIdentity(), other.nodeId);
  await assert.rejects(client.connect(), /does not match the configured server ID/u);
  assert.deepEqual(server.connectedNodeIds, []);
});

// A server that answers AUTH_INIT with a forged proof, to test the client.
async function startImpostor(makeProof) {
  const webSocketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => webSocketServer.once('listening', resolve));
  webSocketServer.on('connection', (socket) => {
    socket.on('message', async (data) => {
      const message = JSON.parse(data.toString('utf8'));
      if (message.type !== 'AUTH_INIT') return;
      const envelope = await makeProof(message.payload);
      socket.send(JSON.stringify(signalingEnvelope('CHALLENGE', { envelope })));
    });
  });
  return {
    port: webSocketServer.address().port,
    close: () => new Promise((resolve) => {
      for (const socket of webSocketServer.clients) socket.terminate();
      webSocketServer.close(() => resolve());
    }),
  };
}

function serverProof(signer, claimed, payload, clientNonce = payload.client_nonce) {
  return signEnvelope(signer, {
    protocol: 'vanilla',
    version: 1,
    type: 'SIGNAL_SERVER_AUTH',
    payload: {
      server_id: claimed.nodeId,
      public_key: claimed.publicKey,
      node_id: payload.node_id,
      client_nonce: clientNonce,
      nonce: randomNonce(),
    },
  });
}

test('a client rejects a server proof signed without the claimed server key', async () => {
  const genuine = await createIdentity();
  const attacker = await createIdentity();
  const impostor = await startImpostor((payload) => serverProof(attacker, genuine, payload));
  try {
    const client = new SignalingClient({
      url: `ws://127.0.0.1:${impostor.port}`,
      serverId: genuine.nodeId,
      identity: await createIdentity(),
      WebSocketClass: WebSocket,
    });
    await assert.rejects(client.connect(), /proof is invalid/u);
  } finally {
    await impostor.close();
  }
});

test('a client rejects a replayed server proof made for another client nonce', async () => {
  const serverIdentity = await createIdentity();
  const impostor = await startImpostor((payload) => serverProof(serverIdentity, serverIdentity, payload, randomNonce()));
  try {
    const client = new SignalingClient({
      url: `ws://127.0.0.1:${impostor.port}`,
      serverId: '',
      identity: await createIdentity(),
      WebSocketClass: WebSocket,
    });
    await assert.rejects(client.connect(), /not bound to this connection/u);
  } finally {
    await impostor.close();
  }
});

test('announces configured public URLs and requires them off loopback', async () => {
  const server = await startServer({ publicUrls: ['wss://signal.example.net'] });
  assert.deepEqual(server.endpoints, ['wss://signal.example.net/']);
  await assert.rejects(
    createSignalingServer({ host: '0.0.0.0', port: 0 }),
    /public wss:\/\/ URLs/u,
  );
  await assert.rejects(
    createSignalingServer({ host: '127.0.0.1', port: 0, publicUrls: ['ws://signal.example.net'] }),
    /must use wss/u,
  );
});
