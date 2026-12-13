import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { PeerConnections, dtlsFingerprint } from '../src/webrtc.js';
import { createIdentity, signEnvelope } from '../src/identity.js';
import { peerEnvelope } from '../src/peer-protocol.js';

const localFingerprint = 'AA:01';
const remoteFingerprint = 'BB:02';
const sdpWith = (fingerprint) => `v=0\r\na=fingerprint:sha-256 ${fingerprint}\r\n`;
const fakeSdp = sdpWith(localFingerprint);

class FakeDataChannel {
  constructor() {
    this.readyState = 'open';
    this.bufferedAmount = 0;
    this.sent = [];
  }

  send(value) {
    this.sent.push(value);
  }

  close() {
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class FakePeerConnection {
  static instances = [];

  constructor(configuration) {
    this.configuration = configuration;
    this.connectionState = 'new';
    this.signalingState = 'stable';
    FakePeerConnection.instances.push(this);
  }

  createDataChannel(label, options) {
    this.channel = new FakeDataChannel();
    this.channel.label = label;
    this.channel.options = options;
    return this.channel;
  }

  async createOffer() {
    return { type: 'offer', sdp: fakeSdp };
  }

  async createAnswer() {
    return { type: 'answer', sdp: fakeSdp };
  }

  async setLocalDescription(description) {
    this.localDescription = { ...description, toJSON: () => ({ ...description }) };
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
  }

  async setRemoteDescription(description) {
    this.remoteDescription = description;
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  async addIceCandidate(candidate) {
    if (candidate?.candidate === 'invalid') throw new Error('Unknown ufrag');
    (this.candidates ??= []).push(candidate);
  }

  // Browsers do not fire connectionstatechange when close() is called locally.
  close() {
    this.connectionState = 'closed';
    this.channel?.close();
  }
}

function installFakePeerConnection() {
  const original = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  return () => {
    if (original === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = original;
  };
}

function fakeSignaling() {
  const signaling = new EventTarget();
  signaling.sent = [];
  signaling.sendSignal = (...args) => signaling.sent.push(args);
  return signaling;
}

function recordStates(peers) {
  const states = [];
  peers.addEventListener('peer-state', (event) => states.push(event.detail.state));
  return states;
}

async function deliverSignal(signaling, fromNodeId, kind, data, via) {
  signaling.dispatchEvent(new CustomEvent('signal', { detail: { from_node_id: fromNodeId, kind, data, via } }));
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function helloFrame(sender, receiver, {
  signer: signingIdentity = sender, fingerprint = remoteFingerprint, peerFingerprint = localFingerprint,
} = {}) {
  const proof = await signEnvelope(signingIdentity, {
    protocol: 'vanilla',
    version: 1,
    type: 'peer_hello',
    payload: {
      node_id: sender.nodeId,
      peer_node_id: receiver.nodeId,
      fingerprint: `sha-256 ${fingerprint}`,
      peer_fingerprint: `sha-256 ${peerFingerprint}`,
    },
  });
  return JSON.stringify(peerEnvelope('HELLO', { node_id: sender.nodeId, public_key: sender.publicKey, proof }));
}

async function openChannel(peers, remote) {
  await peers.connect(remote.nodeId);
  await deliverSignal(peers.signaling, remote.nodeId, 'answer', { type: 'answer', sdp: sdpWith(remoteFingerprint) });
  const channel = FakePeerConnection.instances.at(-1).channel;
  channel.onopen();
  return channel;
}

async function openAuthenticatedChannel(peers, local, remote) {
  const channel = await openChannel(peers, remote);
  await channel.onmessage({ data: await helloFrame(remote, local) });
  return channel;
}

const signer = (identity) => (envelope) => signEnvelope(identity, envelope);

async function orderedIdentities() {
  const first = await createIdentity();
  const second = await createIdentity();
  return first.nodeId < second.nodeId ? [first, second] : [second, first];
}

const lowNodeId = `sha256:${'0'.repeat(64)}`;
const highNodeId = `sha256:${'1'.repeat(64)}`;

test('a node initiates one offer and phase 2 limits the client to one peer', async () => {
  const originalPeerConnection = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const localNodeId = `sha256:${'0'.repeat(64)}`;
  const firstPeerId = `sha256:${'1'.repeat(64)}`;
  const secondPeerId = `sha256:${'2'.repeat(64)}`;
  const sent = [];
  const signaling = new EventTarget();
  signaling.sendSignal = (...args) => sent.push(args);
  const peerConnections = new PeerConnections({ nodeId: localNodeId, signaling });

  try {
    await peerConnections.connect(firstPeerId);
    assert.deepEqual(sent, [[firstPeerId, 'offer', { type: 'offer', sdp: fakeSdp }, undefined]]);
    assert.equal(FakePeerConnection.instances[0].channel.label, 'vanilla-v1');
    await assert.rejects(peerConnections.connect(secondPeerId), /one active peer/u);

    // The higher node ID may initiate too.
    sent.length = 0;
    const higherNode = new PeerConnections({ nodeId: firstPeerId, signaling });
    await higherNode.connect(localNodeId);
    assert.deepEqual(sent, [[localNodeId, 'offer', { type: 'offer', sdp: fakeSdp }, undefined]]);
    higherNode.close();
  } finally {
    peerConnections.close();
    if (originalPeerConnection === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalPeerConnection;
  }
});

test('authenticates the DataChannel HELLO key and sends bounded application messages', async () => {
  const originalPeerConnection = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const first = await createIdentity();
  const second = await createIdentity();
  const local = first.nodeId < second.nodeId ? first : second;
  const remote = first.nodeId < second.nodeId ? second : first;
  const signaling = new EventTarget();
  signaling.sendSignal = () => {};
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling });
  try {
    const channel = await openChannel(peers, remote);
    let verifiedPeer;
    peers.addEventListener('peer-message', (event) => {
      if (event.detail.type === 'HELLO') verifiedPeer = event.detail.nodeId;
    });
    await channel.onmessage({ data: await helloFrame(remote, local) });
    assert.equal(verifiedPeer, remote.nodeId);
    peers.sendMessage(remote.nodeId, 'POST_CATALOG', { ids: [] });
    assert.ok(channel.sent.some((message) => JSON.parse(message).type === 'POST_CATALOG'));
    await channel.onmessage({ data: await helloFrame({ ...local, nodeId: remote.nodeId }, local, { signer: local }) });
    assert.equal(channel.readyState, 'closed');
  } finally {
    peers.close();
    if (originalPeerConnection === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalPeerConnection;
  }
});

test('a closed DataChannel releases the peer slot so the node can reconnect', async () => {
  const restore = installFakePeerConnection();
  const peers = new PeerConnections({ nodeId: lowNodeId, signaling: fakeSignaling() });
  const states = recordStates(peers);
  try {
    await peers.connect(highNodeId);
    const first = FakePeerConnection.instances.at(-1);
    first.channel.close();
    assert.equal(peers.peers.has(highNodeId), false);
    assert.equal(first.connectionState, 'closed');
    assert.deepEqual(states, ['connecting', 'closed']);

    await peers.connect(highNodeId);
    assert.equal(FakePeerConnection.instances.length, 2);
    assert.equal(peers.peers.get(highNodeId).peer, FakePeerConnection.instances[1]);
  } finally {
    peers.close();
    restore();
  }
});

test('late events from a replaced connection do not affect the new connection', async () => {
  const restore = installFakePeerConnection();
  const peers = new PeerConnections({ nodeId: lowNodeId, signaling: fakeSignaling() });
  const states = recordStates(peers);
  try {
    await peers.connect(highNodeId);
    const old = FakePeerConnection.instances.at(-1);
    old.channel.close();
    await peers.connect(highNodeId);
    const current = FakePeerConnection.instances.at(-1);
    states.length = 0;

    old.connectionState = 'failed';
    old.onconnectionstatechange();
    old.channel.onclose();
    old.channel.onerror();

    assert.equal(peers.peers.get(highNodeId).peer, current);
    assert.notEqual(current.connectionState, 'closed');
    assert.deepEqual(states, []);
  } finally {
    peers.close();
    restore();
  }
});

test('a rejected message tears down the connection and frees the slot', async () => {
  const restore = installFakePeerConnection();
  const [local, remote] = await orderedIdentities();
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  const states = recordStates(peers);
  try {
    const channel = await openAuthenticatedChannel(peers, local, remote);
    await channel.onmessage({ data: 'not json' });
    assert.equal(channel.readyState, 'closed');
    assert.equal(peers.peers.has(remote.nodeId), false);
    assert.equal(states.filter((state) => state === 'failed').length, 1);
    assert.equal(states.includes('closed'), false);
  } finally {
    peers.close();
    restore();
  }
});

test('an unusable ICE candidate does not tear down the connection', async () => {
  const restore = installFakePeerConnection();
  const signaling = fakeSignaling();
  const peers = new PeerConnections({ nodeId: highNodeId, signaling });
  const states = recordStates(peers);
  try {
    await deliverSignal(signaling, lowNodeId, 'offer', { type: 'offer', sdp: fakeSdp });
    assert.deepEqual(signaling.sent.map(([, kind]) => kind), ['answer']);
    await deliverSignal(signaling, lowNodeId, 'ice', { candidate: 'invalid', sdpMid: '0' });
    await deliverSignal(signaling, lowNodeId, 'ice', { candidate: 'valid', sdpMid: '0' });

    const connection = peers.peers.get(lowNodeId);
    assert.ok(connection);
    assert.deepEqual(connection.peer.candidates, [{ candidate: 'valid', sdpMid: '0' }]);
    assert.equal(states.includes('failed'), false);
  } finally {
    peers.close();
    restore();
  }
});

test('a fresh offer replaces a stale connection held by the answering node', async () => {
  const restore = installFakePeerConnection();
  const signaling = fakeSignaling();
  const peers = new PeerConnections({ nodeId: highNodeId, signaling, maxConnections: 1 });
  const states = recordStates(peers);
  try {
    await deliverSignal(signaling, lowNodeId, 'offer', { type: 'offer', sdp: fakeSdp });
    const stale = peers.peers.get(lowNodeId).peer;
    await deliverSignal(signaling, lowNodeId, 'offer', { type: 'offer', sdp: fakeSdp });

    const fresh = peers.peers.get(lowNodeId).peer;
    assert.notEqual(fresh, stale);
    assert.equal(stale.connectionState, 'closed');
    assert.deepEqual(signaling.sent.map(([, kind]) => kind), ['answer', 'answer']);
    assert.deepEqual(states, ['connecting', 'closed', 'connecting']);
  } finally {
    peers.close();
    restore();
  }
});

test('queued messages are drained within the 200 messages per second limit', async () => {
  const restore = installFakePeerConnection();
  // Freeze the clock before the handshake so HELLO, PING, and the queued
  // frames share one timestamp and the window boundary is deterministic.
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const [local, remote] = await orderedIdentities();
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  try {
    const channel = await openAuthenticatedChannel(peers, local, remote);
    for (let index = 0; index < 250; index += 1) peers.sendMessage(remote.nodeId, 'POST_CATALOG', { ids: [] });

    // HELLO and PING already used two slots of the one-second window.
    assert.equal(channel.sent.length, 200);
    mock.timers.tick(999);
    assert.equal(channel.sent.length, 200);
    mock.timers.tick(1);
    assert.equal(channel.sent.length, 252);
  } finally {
    mock.timers.reset();
    peers.close();
    restore();
  }
});

async function flushTasks() {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function withInboundPeer(run) {
  const restore = installFakePeerConnection();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const [local, remote] = await orderedIdentities();
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  const states = recordStates(peers);
  const received = [];
  peers.addEventListener('peer-message', (event) => {
    if (event.detail.message) received.push(event.detail.message);
  });
  try {
    const channel = await openAuthenticatedChannel(peers, local, remote);
    await run({ channel, peers, remote, received, states });
  } finally {
    mock.timers.reset();
    peers.close();
    restore();
  }
}

const catalogFrame = JSON.stringify(peerEnvelope('POST_CATALOG', { ids: [] }));

test('an inbound burst is queued and processed at 200 messages per second', async () => {
  await withInboundPeer(async ({ channel, peers, remote, received, states }) => {
    for (let index = 0; index < 250; index += 1) channel.onmessage({ data: catalogFrame });
    await flushTasks();
    // HELLO already used one slot of the one-second window.
    assert.equal(received.length, 199);
    mock.timers.tick(999);
    await flushTasks();
    assert.equal(received.length, 199);
    mock.timers.tick(1);
    await flushTasks();
    assert.equal(received.length, 250);
    assert.ok(peers.peers.has(remote.nodeId));
    assert.equal(states.includes('failed'), false);
  });
});

test('overflowing the inbound queue by message count closes the connection', async () => {
  await withInboundPeer(async ({ channel, peers, remote, states }) => {
    for (let index = 0; index < 199; index += 1) channel.onmessage({ data: catalogFrame });
    await flushTasks();
    for (let index = 0; index < 400; index += 1) channel.onmessage({ data: catalogFrame });
    await flushTasks();
    assert.ok(peers.peers.has(remote.nodeId));
    channel.onmessage({ data: catalogFrame });
    await flushTasks();
    assert.equal(peers.peers.has(remote.nodeId), false);
    assert.equal(channel.readyState, 'closed');
    assert.deepEqual(states.filter((state) => state === 'failed'), ['failed']);
  });
});

test('overflowing the inbound queue by bytes closes the connection', async () => {
  await withInboundPeer(async ({ channel, peers, remote }) => {
    for (let index = 0; index < 199; index += 1) channel.onmessage({ data: catalogFrame });
    await flushTasks();
    const largeFrame = 'x'.repeat(60 * 1024);
    for (let index = 0; index < 8; index += 1) channel.onmessage({ data: largeFrame });
    await flushTasks();
    assert.ok(peers.peers.has(remote.nodeId));
    channel.onmessage({ data: largeFrame });
    await flushTasks();
    assert.equal(peers.peers.has(remote.nodeId), false);
  });
});

test('frames that follow HELLO wait for the HELLO key check', async () => {
  const restore = installFakePeerConnection();
  const [local, remote] = await orderedIdentities();
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  const states = recordStates(peers);
  const received = [];
  peers.addEventListener('peer-message', (event) => received.push(event.detail.type ?? event.detail.message.type));
  try {
    const channel = await openChannel(peers, remote);
    channel.onmessage({ data: await helloFrame(remote, local) });
    await channel.onmessage({ data: catalogFrame });
    assert.deepEqual(received, ['HELLO', 'POST_CATALOG']);
    assert.equal(states.includes('failed'), false);
  } finally {
    peers.close();
    restore();
  }
});

test('signals from another server cannot replace or alter a negotiation', async () => {
  const restore = installFakePeerConnection();
  const signaling = fakeSignaling();
  const peers = new PeerConnections({ nodeId: highNodeId, signaling, maxConnections: 2 });
  const states = recordStates(peers);
  try {
    const offer = { type: 'offer', sdp: fakeSdp };
    await deliverSignal(signaling, lowNodeId, 'offer', offer, 'wss://a.example/');
    const { peer } = peers.peers.get(lowNodeId);
    assert.equal(signaling.sent[0][3], 'wss://a.example/');

    await deliverSignal(signaling, lowNodeId, 'offer', offer, 'wss://b.example/');
    await deliverSignal(signaling, lowNodeId, 'ice', { candidate: 'forged' }, 'wss://b.example/');
    assert.equal(peers.peers.get(lowNodeId).peer, peer);
    assert.equal(peer.candidates, undefined);
    assert.equal(signaling.sent.length, 1);
    assert.deepEqual(states, ['connecting']);
  } finally {
    peers.close();
    restore();
  }
});

test('an outgoing negotiation keeps the server chosen for its offer', async () => {
  const restore = installFakePeerConnection();
  const signaling = fakeSignaling();
  signaling.routeFor = () => 'wss://a.example/';
  const peers = new PeerConnections({ nodeId: lowNodeId, signaling });
  const states = recordStates(peers);
  try {
    await peers.connect(highNodeId);
    signaling.routeFor = () => 'wss://b.example/';
    const { peer } = peers.peers.get(highNodeId);
    peer.onicecandidate({ candidate: { toJSON: () => ({ candidate: 'x' }) } });
    assert.deepEqual(signaling.sent.map(([, kind, , via]) => [kind, via]), [
      ['offer', 'wss://a.example/'], ['ice', 'wss://a.example/'],
    ]);
    signaling.sendSignal = () => { throw new Error('Server lost.'); };
    peer.onicecandidate({ candidate: { toJSON: () => ({ candidate: 'y' }) } });
    assert.deepEqual(states, ['connecting']);
  } finally {
    peers.close();
    restore();
  }
});

test('rejects a HELLO that does not prove the node key on this connection', async () => {
  const [local, remote] = await orderedIdentities();
  const attacker = await createIdentity();
  const frames = {
    'signed by another key': await helloFrame(remote, local, { signer: attacker }),
    'relayed from a connection with another certificate': await helloFrame(remote, local, { fingerprint: 'CC:03' }),
    'made for another local certificate': await helloFrame(remote, local, { peerFingerprint: 'CC:03' }),
    'made for another receiver': await helloFrame(remote, attacker),
    'reflected from the local node': await helloFrame(local, remote),
  };
  for (const [name, data] of Object.entries(frames)) {
    const restore = installFakePeerConnection();
    const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
    let messages = 0;
    peers.addEventListener('peer-message', () => { messages += 1; });
    try {
      const channel = await openChannel(peers, remote);
      await channel.onmessage({ data });
      assert.equal(channel.readyState, 'closed', name);
      assert.equal(messages, 0, name);
    } finally {
      peers.close();
      restore();
    }
  }
});

test('sends its own proof before any other message', async () => {
  const restore = installFakePeerConnection();
  const [local, remote] = await orderedIdentities();
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  try {
    const channel = await openAuthenticatedChannel(peers, local, remote);
    const [hello, ping] = channel.sent.map((frame) => JSON.parse(frame));
    assert.equal(hello.type, 'HELLO');
    assert.equal(ping.type, 'PING');
    assert.deepEqual(hello.payload.proof.payload, {
      node_id: local.nodeId,
      peer_node_id: remote.nodeId,
      fingerprint: `sha-256 ${localFingerprint}`,
      peer_fingerprint: `sha-256 ${remoteFingerprint}`,
    });
    await channel.onmessage({ data: await helloFrame(remote, local) });
    assert.equal(channel.readyState, 'closed', 'a second HELLO is rejected');
  } finally {
    peers.close();
    restore();
  }
});

test('a connected peer that never authenticates loses its slot', async () => {
  const restore = installFakePeerConnection();
  const [local, remote] = await orderedIdentities();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  const states = recordStates(peers);
  try {
    await openChannel(peers, remote);
    const { peer } = peers.peers.get(remote.nodeId);
    peer.connectionState = 'connected';
    peer.onconnectionstatechange();
    mock.timers.tick(45_000);
    assert.equal(peers.peers.size, 0);
    assert.equal(states.at(-1), 'timeout');
  } finally {
    mock.timers.reset();
    peers.close();
    restore();
  }
});

test('reads DTLS fingerprints strictly', () => {
  assert.equal(dtlsFingerprint('v=0\r\na=fingerprint:SHA-256 ab:CD\r\nm=x\r\na=fingerprint:sha-256 AB:CD\r\n'), 'sha-256 AB:CD');
  assert.equal(dtlsFingerprint('a=fingerprint:sha-256 BB:02\na=fingerprint:sha-256 AA:01'), 'sha-256 AA:01,sha-256 BB:02');
  assert.throws(() => dtlsFingerprint('v=0\r\n'), /no fingerprint/u);
  assert.throws(() => dtlsFingerprint('a=fingerprint:sha-256 AA:01\r\n a=fingerprint:sha-256 BB:02'), /invalid fingerprint/u);
});

test('explains why no network path was found', async () => {
  const candidate = (address) => ({ candidate: `candidate:1 1 udp 1 ${address} 5000 typ host`, sdpMid: '0', sdpMLineIndex: 0 });
  for (const [addresses, pattern] of [
    [[], /No network address was received/u],
    [['a.local'], /hides its local address/u],
    [['a.local', '192.0.2.1'], /No network path to this node was found/u],
  ]) {
    const restore = installFakePeerConnection();
    const [local, remote] = await orderedIdentities();
    const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
    const errors = [];
    peers.addEventListener('peer-state', ({ detail }) => { if (detail.state === 'failed') errors.push(detail.error); });
    try {
      await peers.connect(remote.nodeId);
      await deliverSignal(peers.signaling, remote.nodeId, 'answer', { type: 'answer', sdp: sdpWith(remoteFingerprint) });
      for (const address of addresses) await deliverSignal(peers.signaling, remote.nodeId, 'ice', candidate(address));
      const { peer } = peers.peers.get(remote.nodeId);
      peer.connectionState = 'failed';
      peer.onconnectionstatechange();
      assert.equal(errors.length, 1);
      assert.match(errors[0], pattern);
    } finally {
      peers.close();
      restore();
    }
  }
});

test('the answering node reports an attempt and an ignored offer', async () => {
  const restore = installFakePeerConnection();
  const [first, second] = await orderedIdentities();
  const third = await createIdentity();
  const peers = new PeerConnections({ nodeId: second.nodeId, publicKey: second.publicKey, sign: signer(second), signaling: fakeSignaling() });
  const details = [];
  peers.addEventListener('peer-state', ({ detail }) => details.push(detail));
  try {
    const offer = { type: 'offer', sdp: sdpWith(remoteFingerprint) };
    await deliverSignal(peers.signaling, first.nodeId, 'offer', offer);
    assert.equal(details[0].state, 'connecting');
    await deliverSignal(peers.signaling, third.nodeId, 'offer', offer);
    assert.equal(details.at(-1).nodeId, third.nodeId);
    assert.match(details.at(-1).error, /maximum number of connections/u);
    assert.equal(peers.peers.has(first.nodeId), true);
  } finally {
    peers.close();
    restore();
  }
});

test('a connection that stops answering a check is closed as stale', async () => {
  const restore = installFakePeerConnection();
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const [local, remote] = await orderedIdentities();
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, sign: signer(local), signaling: fakeSignaling() });
  const states = recordStates(peers);
  try {
    const channel = await openAuthenticatedChannel(peers, local, remote);
    const pings = () => channel.sent.filter((frame) => JSON.parse(frame).type === 'PING').length;
    const before = pings();
    peers.checkAlive(remote.nodeId);
    assert.equal(pings(), before + 1);
    mock.timers.tick(1_000);
    await channel.onmessage({ data: JSON.stringify(peerEnvelope('PONG', { node_id: remote.nodeId })) });
    mock.timers.tick(2_000);
    assert.equal(peers.peers.has(remote.nodeId), true, 'an answer keeps the connection');

    peers.checkAlive(remote.nodeId);
    mock.timers.tick(3_000);
    assert.equal(peers.peers.has(remote.nodeId), false);
    assert.equal(states.at(-1), 'stale');
  } finally {
    mock.timers.reset();
    peers.close();
    restore();
  }
});

test('when both nodes start a connection, the one started by the lower node ID is kept', async () => {
  const originalPeerConnection = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = FakePeerConnection;
  FakePeerConnection.instances = [];
  const lowSent = [];
  const highSent = [];
  const lowSignaling = new EventTarget();
  lowSignaling.sendSignal = (...args) => lowSent.push(args);
  const highSignaling = new EventTarget();
  highSignaling.sendSignal = (...args) => highSent.push(args);
  const low = new PeerConnections({ nodeId: lowNodeId, signaling: lowSignaling });
  const high = new PeerConnections({ nodeId: highNodeId, signaling: highSignaling });
  const deliver = (signaling, from, [, kind, data]) => {
    signaling.dispatchEvent(new CustomEvent('signal', { detail: { from_node_id: from, kind, data, via: undefined } }));
  };
  try {
    await low.connect(highNodeId);
    await high.connect(lowNodeId);
    const lowConnection = low.peers.get(highNodeId);
    // The lower node ignores the higher node's offer and keeps its own.
    deliver(lowSignaling, highNodeId, highSent[0]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(low.peers.get(highNodeId), lowConnection);
    assert.equal(lowSent.length, 1);
    // The higher node drops its attempt and answers the lower node's offer.
    deliver(highSignaling, lowNodeId, lowSent[0]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(high.peers.get(lowNodeId).initiator, undefined);
    assert.equal(highSent.at(-1)[1], 'answer');
    deliver(lowSignaling, highNodeId, highSent.at(-1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(lowConnection.remoteDescriptionSet, true);
  } finally {
    low.close();
    high.close();
    if (originalPeerConnection === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalPeerConnection;
  }
});

test('an attempt replaced while it creates its offer does not stay pending', async () => {
  // Browsers never settle createOffer() on a connection closed meanwhile.
  class PendingOfferPeerConnection extends FakePeerConnection {
    createOffer() {
      return new Promise((resolve) => {
        this.resolveOffer = resolve;
      });
    }
  }
  const originalPeerConnection = globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection = PendingOfferPeerConnection;
  FakePeerConnection.instances = [];
  const signaling = fakeSignaling();
  const high = new PeerConnections({ nodeId: highNodeId, signaling });
  try {
    let settled = false;
    const attempt = high.connect(lowNodeId).then(() => { settled = true; }, () => { settled = true; });
    await deliverSignal(signaling, lowNodeId, 'offer', { type: 'offer', sdp: sdpWith(remoteFingerprint) });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settled, true, 'the replaced attempt settled');
    assert.equal(high.peers.get(lowNodeId).initiator, undefined);
    await attempt;
  } finally {
    high.close();
    if (originalPeerConnection === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalPeerConnection;
  }
});
