import assert from 'node:assert/strict';
import { test } from 'node:test';

import { PeerConnections } from '../src/webrtc.js';
import { createIdentity } from '../src/identity.js';
import { peerEnvelope } from '../src/peer-protocol.js';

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
    return { type: 'offer', sdp: 'v=0\r\n' };
  }

  async setLocalDescription(description) {
    this.localDescription = { ...description, toJSON: () => ({ ...description }) };
    this.signalingState = 'have-local-offer';
  }

  close() {
    this.connectionState = 'closed';
    this.onconnectionstatechange?.();
  }
}

test('the lower node ID initiates one offer and phase 2 limits the client to one peer', async () => {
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
    assert.deepEqual(sent, [[firstPeerId, 'offer', { type: 'offer', sdp: 'v=0\r\n' }]]);
    assert.equal(FakePeerConnection.instances[0].channel.label, 'vanilla-v1');
    await assert.rejects(peerConnections.connect(secondPeerId), /one active peer/u);

    const higherNode = new PeerConnections({ nodeId: firstPeerId, signaling });
    await assert.rejects(higherNode.connect(localNodeId), /lower node ID/u);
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
  const peers = new PeerConnections({ nodeId: local.nodeId, publicKey: local.publicKey, signaling });
  try {
    await peers.connect(remote.nodeId);
    const channel = FakePeerConnection.instances.at(-1).channel;
    channel.onopen();
    let verifiedPeer;
    peers.addEventListener('peer-message', (event) => {
      if (event.detail.type === 'HELLO') verifiedPeer = event.detail.nodeId;
    });
    await channel.onmessage({ data: JSON.stringify(peerEnvelope('HELLO', {
      node_id: remote.nodeId,
      public_key: remote.publicKey,
    })) });
    assert.equal(verifiedPeer, remote.nodeId);
    peers.sendMessage(remote.nodeId, 'POST_CATALOG', { ids: [] });
    assert.ok(channel.sent.some((message) => JSON.parse(message).type === 'POST_CATALOG'));
    await channel.onmessage({ data: JSON.stringify(peerEnvelope('HELLO', {
      node_id: remote.nodeId,
      public_key: local.publicKey,
    })) });
    assert.equal(channel.readyState, 'closed');
  } finally {
    peers.close();
    if (originalPeerConnection === undefined) delete globalThis.RTCPeerConnection;
    else globalThis.RTCPeerConnection = originalPeerConnection;
  }
});
