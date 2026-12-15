import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_RELAYED_REQUEST_TRIES, RequestRelay } from '../src/request-relay.js';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function setup() {
  const sent = [];
  const missing = [];
  const timers = new Map();
  let nextTimer = 0;
  let nextRequest = 100;
  const relay = new RequestRelay({
    send: (nodeId, type, payload) => {
      if (nodeId === 'gone') throw new Error('closed');
      sent.push([nodeId, type, payload]);
    },
    notFound: (nodeId, requestId, postId) => missing.push([nodeId, requestId, postId]),
    newRequestId: () => id(nextRequest++),
    setTimer: (callback) => { nextTimer += 1; timers.set(nextTimer, callback); return nextTimer; },
    clearTimer: (timer) => timers.delete(timer),
  });
  const fireTimers = () => { for (const [timer, callback] of [...timers]) { timers.delete(timer); callback(); } };
  return { relay, sent, missing, timers, fireTimers };
}

test('offers new to the relay are reported once, and a catalog leaves out what the neighbor offers', () => {
  const { relay } = setup();
  assert.deepEqual(relay.offer('A', 'post', [id(1), id(2)]), [id(1), id(2)]);
  assert.deepEqual(relay.offer('C', 'post', [id(2), id(3)]), [id(3)]);
  assert.deepEqual(relay.offer('A', 'event', [id(9)]), [id(9)]);
  assert.deepEqual(relay.catalogFor('B', 'post'), [id(1), id(2), id(3)]);
  assert.deepEqual(relay.catalogFor('A', 'post'), [id(3)]);
  assert.deepEqual(relay.catalogFor('B', 'event'), [id(9)]);
  relay.forget('A');
  assert.deepEqual(relay.catalogFor('B', 'post'), [id(2), id(3)]);
  assert.throws(() => relay.offer('A', 'other', []), /kind/u);
});

test('a request is asked of a holder, and its answer goes back to every requester', () => {
  const { relay, sent, missing } = setup();
  relay.offer('A', 'post', [id(1)]);
  relay.request('B', 'post', [id(1), id(2)], id(50));
  relay.request('C', 'post', [id(1)], id(51));
  // id(2) has no holder; id(1) is asked of A once, for both requesters.
  assert.deepEqual(missing, [['B', id(50), id(2)]]);
  assert.deepEqual(sent, [['A', 'POST_REQUEST', { ids: [id(1)], request_id: id(100) }]]);
  assert.deepEqual(relay.receive('B', 'post', id(1)), [], 'only an asked holder answers');
  assert.deepEqual(relay.receive('A', 'post', id(1)), [['B', id(50)], ['C', id(51)]]);
  assert.deepEqual(relay.receive('A', 'post', id(1)), [], 'an answer is passed on once');
  assert.equal(relay.forwardedRequests.size, 0);
});

test('a requester is never asked for its own record', () => {
  const { relay, sent, missing } = setup();
  relay.offer('B', 'post', [id(1)]);
  relay.request('B', 'post', [id(1)], id(50));
  assert.deepEqual(sent, []);
  assert.deepEqual(missing, [['B', id(50), id(1)]]);
});

test('a missing post or a timeout asks the next holder, and then gives up', () => {
  const { relay, sent, missing, fireTimers } = setup();
  for (const holder of ['A', 'C', 'D', 'E']) relay.offer(holder, 'post', [id(1)]);
  relay.request('B', 'post', [id(1)], id(50));
  assert.equal(sent.at(-1)[0], 'A');
  relay.missing('C', id(100), id(1));
  assert.equal(sent.length, 1, 'only the holder asked can say it lacks the post');
  relay.missing('A', id(100), id(1));
  assert.equal(sent.at(-1)[0], 'C');
  fireTimers();
  assert.equal(sent.at(-1)[0], 'D');
  assert.equal(sent.length, MAX_RELAYED_REQUEST_TRIES);
  fireTimers();
  assert.deepEqual(missing, [['B', id(50), id(1)]]);
  assert.equal(relay.pending.size, 0);
  assert.equal(relay.forwardedRequests.size, 0);
});

test('events are asked without a request ID and simply expire', () => {
  const { relay, sent, missing, fireTimers } = setup();
  relay.offer('A', 'event', [id(7)]);
  relay.request('B', 'event', [id(7), id(8)]);
  assert.deepEqual(sent, [['A', 'EVENT_REQUEST', { ids: [id(7)] }]]);
  fireTimers();
  assert.deepEqual(missing, []);
  assert.equal(relay.pending.size, 0);
});

test('a holder that leaves is replaced, and a requester that leaves stops the wait', () => {
  const { relay, sent, timers } = setup();
  relay.offer('A', 'post', [id(1), id(2)]);
  relay.offer('C', 'post', [id(1)]);
  relay.request('B', 'post', [id(1)], id(50));
  relay.forget('A');
  assert.equal(sent.at(-1)[0], 'C');
  relay.request('D', 'post', [id(1)], id(51));
  relay.forget('B');
  assert.deepEqual(relay.receive('C', 'post', id(1)), [['D', id(51)]]);
  relay.request('B', 'post', [id(1)], id(52));
  relay.forget('B');
  assert.equal(relay.pending.size, 0);
  assert.equal(timers.size, 0);
});

test('a holder that cannot be reached is skipped', () => {
  const { relay, sent } = setup();
  relay.offer('gone', 'post', [id(1)]);
  relay.offer('C', 'post', [id(1)]);
  relay.request('B', 'post', [id(1)], id(50));
  assert.deepEqual(sent.map(([nodeId]) => nodeId), ['C']);
});

test('requests to one holder go in batches of 16', () => {
  const { relay, sent } = setup();
  const ids = Array.from({ length: 20 }, (_, index) => id(index + 1));
  relay.offer('A', 'post', ids);
  relay.request('B', 'post', ids.slice(0, 16), id(50));
  relay.request('B', 'post', ids.slice(16), id(51));
  assert.deepEqual(sent.map(([, , payload]) => payload.ids.length), [16, 4]);
});
