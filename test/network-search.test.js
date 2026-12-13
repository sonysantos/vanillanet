import assert from 'node:assert/strict';
import test from 'node:test';

import { MAX_RESULTS_PER_SEARCH, SEARCH_ROUTE_MS, SearchRouter } from '../src/network-search.js';
import { parsePeerMessage, peerEnvelope } from '../src/peer-protocol.js';
import { matchesTerms, parseQuery } from '../src/search.js';

const SEARCH_ID = '00000000-0000-4000-8000-000000000001';
const postId = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const AUTHOR_OF_C = `sha256:${'c'.repeat(64)}`;
const result = (index, text, author = `sha256:${'a'.repeat(64)}`, createdAt = '2026-01-01T00:00:00.000Z') => ({
  post: { payload: { post_id: postId(index), author, created_at: createdAt } }, text, public_key: 'key',
});

// A network of routers joined by the given links. Messages are delivered
// one at a time, through the peer message validation.
function network(links, posts = {}, { now = () => 0 } = {}) {
  const neighbors = new Map();
  for (const [left, right] of links) {
    for (const [from, to] of [[left, right], [right, left]]) {
      if (!neighbors.has(from)) neighbors.set(from, new Set());
      neighbors.get(from).add(to);
    }
  }
  const queue = [];
  const received = {};
  const counts = { requests: {}, results: 0 };
  const routers = new Map();
  for (const name of neighbors.keys()) {
    routers.set(name, new SearchRouter({
      send: (to, type, payload) => queue.push({ from: name, to, message: parsePeerMessage(JSON.stringify(peerEnvelope(type, payload))) }),
      neighbors: () => [...neighbors.get(name)],
      localResults: async ({ query, post_id: postId, author, before }) => {
        if (postId) return (posts[name] ?? []).filter(({ post }) => post.payload.post_id === postId);
        if (author) {
          return (posts[name] ?? []).filter(({ post }) => post.payload.author === author &&
            (!before || post.payload.created_at < before));
        }
        const { terms } = parseQuery(query);
        return (posts[name] ?? []).filter(({ text }) => matchesTerms(text, terms));
      },
      verify: async ({ text }) => text !== 'forged',
      onResults: (searchId, results) => { (received[name] ??= []).push(...results.map(({ text }) => text)); },
      now,
    }));
  }
  async function run() {
    while (queue.length) {
      const { from, to, message } = queue.shift();
      if (message.type === 'SEARCH_REQUEST') {
        counts.requests[to] = (counts.requests[to] ?? 0) + 1;
        await routers.get(to).receiveRequest(from, message.payload);
      } else {
        counts.results += 1;
        await routers.get(to).receiveResult(from, message.payload);
      }
    }
  }
  return { routers, run, received, counts };
}

test('a query travels up to its hop limit and results return along its path', async () => {
  const net = network([['A', 'B'], ['B', 'C'], ['C', 'D']], {
    C: [result(1, 'Coffee at C')], D: [result(2, 'Coffee at D')],
  });
  net.routers.get('A').start(SEARCH_ID, { query: 'coffee' }, 2);
  await net.run();
  assert.deepEqual(net.received.A, ['Coffee at C']);
  assert.equal(net.counts.requests.D, undefined, 'D is three hops away');

  const deeper = network([['A', 'B'], ['B', 'C'], ['C', 'D']], { D: [result(2, 'Coffee at D')] });
  deeper.routers.get('A').start(SEARCH_ID, { query: 'coffee' }, 3);
  await deeper.run();
  assert.deepEqual(deeper.received.A, ['Coffee at D']);
});

test('each node answers a query once, even when it arrives by several paths', async () => {
  // A square: B and D both reach C.
  const net = network([['A', 'B'], ['A', 'D'], ['B', 'C'], ['D', 'C']], { C: [result(1, 'coffee')] });
  net.routers.get('A').start(SEARCH_ID, { query: 'coffee' }, 3);
  await net.run();
  assert.deepEqual(net.received.A, ['coffee']);
  // The query does not come back to A as a new search.
  assert.ok((net.counts.requests.A ?? 0) <= 2);
});

test('a query that arrives later by a shorter path travels further, without a second answer', async () => {
  const net = network([['B', 'C'], ['C', 'D'], ['C', 'E']], { C: [result(1, 'coffee at C')], E: [result(2, 'coffee at E')] });
  // B's query reaches C with no hops left, so C answers but goes no further.
  net.routers.get('B').start(SEARCH_ID, { query: 'coffee' }, 1);
  await net.run();
  assert.deepEqual(net.received.B, ['coffee at C']);
  assert.equal(net.counts.requests.E, undefined);
  // The same query then reaches C from D with more hops left.
  await net.routers.get('C').receiveRequest('D', { search_id: SEARCH_ID, query: 'coffee', hop_limit: 3 });
  await net.run();
  assert.equal(net.counts.requests.E, 1, 'the query went on to E');
  assert.deepEqual(net.received.B, ['coffee at C', 'coffee at E'], 'C did not answer again');
});

test('a node passes on at most 50 results per search and rejects forged ones', async () => {
  const many = Array.from({ length: 10 }, (_, index) => result(index, `coffee ${index}`));
  const links = Array.from({ length: 7 }, (_, index) => ['A', `N${index}`]);
  const posts = Object.fromEntries(links.map(([, name], index) => [name, many.map((item, at) => result(index * 10 + at, item.text))]));
  const net = network(links, posts);
  net.routers.get('A').start(SEARCH_ID, { query: 'coffee' }, 1);
  await net.run();
  assert.equal(net.received.A.length, MAX_RESULTS_PER_SEARCH);

  const forged = network([['A', 'B']], { B: [result(1, 'forged')] });
  forged.routers.get('A').start(SEARCH_ID, { query: 'forged' }, 1);
  await assert.rejects(forged.run(), /invalid signature/u);
});

test('results arriving after the route expired are ignored', async () => {
  let time = 0;
  const net = network([['A', 'B']], { B: [result(1, 'coffee')] }, { now: () => time });
  net.routers.get('A').start(SEARCH_ID, { query: 'coffee' }, 1);
  time = SEARCH_ROUTE_MS;
  await net.run();
  assert.equal(net.received.A, undefined);
});

test('a neighbor may send at most 10 queries a minute', async () => {
  let time = 0;
  const net = network([['A', 'B']], { B: [result(1, 'coffee')] }, { now: () => time });
  const b = net.routers.get('B');
  for (let index = 0; index < 12; index += 1) {
    await b.receiveRequest('A', { search_id: postId(100 + index), query: 'coffee', hop_limit: 1 });
  }
  assert.equal(net.counts.results, 0);
  await net.run();
  assert.equal(net.counts.results, 10);
  time = 61_000;
  await b.receiveRequest('A', { search_id: postId(200), query: 'coffee', hop_limit: 1 });
  await net.run();
  assert.equal(net.counts.results, 11);
});

test('a search for a post ID finds that post two hops away', async () => {
  const net = network([['A', 'B'], ['B', 'C']], { B: [result(1, 'other')], C: [result(2, 'wanted')] });
  net.routers.get('A').start(SEARCH_ID, { post_id: postId(2) }, 2);
  await net.run();
  assert.deepEqual(net.received.A, ['wanted']);
});

test('a search for an author finds its posts two hops away', async () => {
  const net = network([['A', 'B'], ['B', 'C']], { B: [result(1, 'other')], C: [result(2, 'by author', AUTHOR_OF_C)] });
  net.routers.get('A').start(SEARCH_ID, { author: AUTHOR_OF_C }, 2);
  await net.run();
  assert.deepEqual(net.received.A, ['by author']);
});

test('a search for older posts of an author passes on its time limit', async () => {
  const net = network([['A', 'B'], ['B', 'C']], {
    C: [result(1, 'new', AUTHOR_OF_C, '2026-03-01T00:00:00.000Z'), result(2, 'old', AUTHOR_OF_C, '2026-01-01T00:00:00.000Z')],
  });
  net.routers.get('A').start(SEARCH_ID, { author: AUTHOR_OF_C, before: '2026-02-01T00:00:00.000Z' }, 2);
  await net.run();
  assert.deepEqual(net.received.A, ['old']);
});

test('search messages are validated, including the hop ceiling and a normalized query', () => {
  const parse = (type, payload) => parsePeerMessage(JSON.stringify(peerEnvelope(type, payload)));
  assert.equal(parse('SEARCH_REQUEST', { search_id: SEARCH_ID, query: 'coffee tea', hop_limit: 6 }).payload.hop_limit, 6);
  for (const payload of [
    { search_id: SEARCH_ID, query: 'coffee', hop_limit: 7 },
    { search_id: SEARCH_ID, query: 'coffee', hop_limit: 0 },
    { search_id: SEARCH_ID, query: 'Coffee', hop_limit: 1 },
    { search_id: SEARCH_ID, query: '', hop_limit: 1 },
    { search_id: SEARCH_ID, query: 'x'.repeat(65), hop_limit: 1 },
    { search_id: 'aaaaaaaa-0000-4000-8000-000000000001'.toUpperCase(), query: 'coffee', hop_limit: 1 },
    { search_id: SEARCH_ID, query: 'coffee', hop_limit: 1, extra: true },
  ]) {
    assert.throws(() => parse('SEARCH_REQUEST', payload), /SEARCH_REQUEST is invalid/u, JSON.stringify(payload));
  }
  assert.equal(parse('SEARCH_REQUEST', { search_id: SEARCH_ID, post_id: postId(1), hop_limit: 3 }).payload.post_id, postId(1));
  assert.equal(parse('SEARCH_REQUEST', { search_id: SEARCH_ID, author: AUTHOR_OF_C, hop_limit: 3 }).payload.author, AUTHOR_OF_C);
  const before = '2026-02-01T00:00:00.000Z';
  assert.equal(parse('SEARCH_REQUEST', { search_id: SEARCH_ID, author: AUTHOR_OF_C, before, hop_limit: 3 }).payload.before, before);
  for (const payload of [
    { search_id: SEARCH_ID, post_id: postId(1), query: 'coffee', hop_limit: 1 },
    { search_id: SEARCH_ID, post_id: 'not-a-uuid', hop_limit: 1 },
    { search_id: SEARCH_ID, post_id: 'aaaaaaaa-0000-4000-8000-000000000001'.toUpperCase(), hop_limit: 1 },
    { search_id: SEARCH_ID, hop_limit: 1 },
    { search_id: SEARCH_ID, author: 'sha256:abc', hop_limit: 1 },
    { search_id: SEARCH_ID, author: AUTHOR_OF_C, before: '2026-02-01', hop_limit: 1 },
    { search_id: SEARCH_ID, author: AUTHOR_OF_C, before: 'yesterday', hop_limit: 1 },
    { search_id: SEARCH_ID, query: 'coffee', before: '2026-02-01T00:00:00.000Z', hop_limit: 1 },
    { search_id: SEARCH_ID, author: AUTHOR_OF_C, post_id: postId(1), hop_limit: 1 },
  ]) {
    assert.throws(() => parse('SEARCH_REQUEST', payload), /SEARCH_REQUEST is invalid/u, JSON.stringify(payload));
  }
  assert.equal(parse('SEARCH_RESULT', { search_id: SEARCH_ID, results: [result(1, 'coffee')] }).payload.results.length, 1);
  assert.throws(() => parse('SEARCH_RESULT', { search_id: SEARCH_ID, results: [] }), /SEARCH_RESULT is invalid/u);
  assert.throws(() => parse('SEARCH_RESULT', { search_id: SEARCH_ID, results: Array.from({ length: 11 }, (_, index) => result(index, 'x')) }), /invalid/u);
  assert.throws(() => parse('SEARCH_RESULT', { search_id: SEARCH_ID, results: [{ ...result(1, 'x'), extra: 1 }] }), /invalid/u);
});
