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
