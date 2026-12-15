import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePeerMessage, serializePeerMessage } from '../src/peer-protocol.js';

const id = 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108';

test('accepts bounded catalog and data messages', () => {
  const catalog = serializePeerMessage('POST_CATALOG', { ids: [id] });
  assert.deepEqual(parsePeerMessage(catalog).payload.ids, [id]);
  const data = serializePeerMessage('POST_DATA', { hop_count: 0, post: { payload: {} }, text: 'hello' });
  assert.equal(parsePeerMessage(data).payload.text, 'hello');
  const share = serializePeerMessage('SHARE_EVENT', { event: { type: 'share_event', payload: {} } });
  assert.equal(parsePeerMessage(share).payload.event.type, 'share_event');
  const clear = serializePeerMessage('CLEAR_EVENT', { event: { type: 'clear_event', payload: {} } });
  assert.equal(parsePeerMessage(clear).payload.event.type, 'clear_event');
});

test('rejects duplicate JSON fields, malformed catalogs, unsupported messages, and oversized frames', () => {
  assert.throws(() => parsePeerMessage('{"protocol":"vanilla","protocol":"vanilla"}'), /duplicate/u);
  assert.throws(() => parsePeerMessage(serializePeerMessage('POST_REQUEST', { ids: [] })), /invalid/u);
  assert.throws(() => parsePeerMessage(serializePeerMessage('GOODBYE', {})), /not supported/u);
  assert.throws(() => parsePeerMessage(' '.repeat(64 * 1024 + 1)), /byte limit/u);
});

test('validates HELLO proofs and bounded server lists', () => {
  const hello = { node_id: `sha256:${'a'.repeat(64)}`, public_key: 'key', proof: { type: 'peer_hello' } };
  assert.equal(parsePeerMessage(serializePeerMessage('HELLO', hello)).type, 'HELLO');
  const { proof: _proof, ...withoutProof } = hello;
  assert.throws(() => parsePeerMessage(serializePeerMessage('HELLO', withoutProof)), /HELLO is invalid/u);

  const list = (announcements) => parsePeerMessage(serializePeerMessage('BOOTSTRAP_LIST', { announcements }));
  assert.equal(list([{ type: 'bootstrap_announce' }]).payload.announcements.length, 1);
  for (const announcements of [[], Array(9).fill({}), ['x'], [{ text: 'x'.repeat(4096) }]]) {
    assert.throws(() => list(announcements), /BOOTSTRAP_LIST is invalid/u);
    assert.throws(() => parsePeerMessage(serializePeerMessage('NODE_LIST', { announcements })), /NODE_LIST is invalid/u);
  }
});

test('version 5 carries deletions in GOSSIP_EVENT, and older versions are refused', () => {
  const event = { type: 'delete_event', payload: { event_id: id } };
  const gossip = serializePeerMessage('GOSSIP_EVENT', { event, hop_count: 1, public_key: 'key' });
  assert.equal(JSON.parse(gossip).version, 5);
  assert.equal(parsePeerMessage(gossip).payload.event.type, 'delete_event');
  assert.throws(() => parsePeerMessage(gossip.replace('"version":5', '"version":4')));
  const unknown = serializePeerMessage('GOSSIP_EVENT', { event: { ...event, type: 'erase_event' }, hop_count: 1, public_key: 'key' });
  assert.throws(() => parsePeerMessage(unknown), /GOSSIP_EVENT is invalid/u);
});
