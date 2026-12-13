// Routes searches between nodes (PROJECT.md, Section 11.5). A query travels
// from neighbor to neighbor up to its hop limit, and results return along
// the path it came by. This module keeps the routing state and limits; the
// app gives it the functions that touch the network and the database.

import { MAX_SEARCH_HOPS, MAX_SEARCH_RESULT_ITEMS } from './peer-protocol.js';

// How long a node remembers where a search came from.
export const SEARCH_ROUTE_MS = 30_000;
// Posts a node passes on, or accepts, for one search.
export const MAX_RESULTS_PER_SEARCH = 50;
// Queries accepted from each neighbor per minute.
export const MAX_QUERIES_PER_MINUTE = 10;
const MAX_ROUTES = 4096;

export class SearchRouter {
  // search ID -> { from, hopLimit, own, passed, expiresAt }
  #routes = new Map();
  // neighbor node ID -> times of its recent queries
  #queries = new Map();

  constructor({
    // Sends a peer message to a neighbor; may throw if it is gone.
    send,
    // The node IDs of the connected neighbors.
    neighbors,
    // Resolves to up to 10 results { post, text, public_key } for a
    // criterion: { query }, { post_id }, or { author }.
    localResults,
    // Resolves to whether a result's signature and content are valid.
    verify,
    // Called with (searchId, results) for searches this node started.
    onResults = () => {},
    now = Date.now,
  }) {
    Object.assign(this, { send, neighbors, localResults, verify, onResults, now });
  }

  // Sends this node's search, for { query }, { post_id }, or { author }, to its neighbors
  // and returns the number asked.
  start(searchId, criterion, hopLimit) {
    if (!Number.isSafeInteger(hopLimit) || hopLimit < 1 || hopLimit > MAX_SEARCH_HOPS) {
      throw new RangeError(`A search may travel 1 to ${MAX_SEARCH_HOPS} hops.`);
    }
    this.#remember(searchId, { from: null, hopLimit, own: true, passed: 0 });
    return this.#forward({ search_id: searchId, ...criterion, hop_limit: hopLimit }, null);
  }

  // A query from a neighbor: answered once, and forwarded while hops remain.
  async receiveRequest(fromNodeId, payload) {
    if (!this.#allowQuery(fromNodeId)) return;
    const { search_id: searchId, hop_limit: hopLimit } = payload;
    const key = ['post_id', 'author'].find((name) => Object.hasOwn(payload, name)) ?? 'query';
    const criterion = { [key]: payload[key] };
    const known = this.#route(searchId);
    if (known && (known.own || known.hopLimit >= hopLimit)) return;
    if (known) {
      // The same query came by a shorter path: it travels further, but this
      // node already answered it.
      known.hopLimit = hopLimit;
    } else {
      this.#remember(searchId, { from: fromNodeId, hopLimit, own: false, passed: 0 });
    }
    if (hopLimit > 1) this.#forward({ search_id: searchId, ...criterion, hop_limit: hopLimit - 1 }, fromNodeId);
    if (known) return;
    const results = (await this.localResults(criterion)).slice(0, MAX_SEARCH_RESULT_ITEMS);
    if (results.length) this.#trySend(fromNodeId, 'SEARCH_RESULT', { search_id: searchId, results });
  }

  // Results from a neighbor: kept if this node searched, or passed back
  // toward the node that did. An invalid result is an error of the sender.
  async receiveResult(fromNodeId, payload) {
    const route = this.#route(payload.search_id);
    if (!route || route.passed >= MAX_RESULTS_PER_SEARCH) return;
    for (const result of payload.results) {
      if (!(await this.verify(result))) throw new TypeError('A search result has an invalid signature or content.');
    }
    const results = payload.results.slice(0, MAX_RESULTS_PER_SEARCH - route.passed);
    route.passed += results.length;
    if (route.own) {
      await this.onResults(payload.search_id, results);
    } else {
      this.#trySend(route.from, 'SEARCH_RESULT', { search_id: payload.search_id, results });
    }
  }

  #forward(payload, exceptNodeId) {
    let sent = 0;
    for (const nodeId of this.neighbors()) {
      if (nodeId !== exceptNodeId && this.#trySend(nodeId, 'SEARCH_REQUEST', payload)) sent += 1;
    }
    return sent;
  }

  #trySend(nodeId, type, payload) {
    try {
      this.send(nodeId, type, payload);
      return true;
    } catch {
      // A neighbor that left or whose queue is full misses this message.
      return false;
    }
  }

  #allowQuery(nodeId) {
    const since = this.now() - 60_000;
    const times = (this.#queries.get(nodeId) ?? []).filter((time) => time > since);
    if (times.length >= MAX_QUERIES_PER_MINUTE) {
      this.#queries.set(nodeId, times);
      return false;
    }
    times.push(this.now());
    this.#queries.set(nodeId, times);
    return true;
  }

  #remember(searchId, route) {
    this.#purge();
    if (this.#routes.size >= MAX_ROUTES) this.#routes.delete(this.#routes.keys().next().value);
    this.#routes.set(searchId, { ...route, expiresAt: this.now() + SEARCH_ROUTE_MS });
  }

  #route(searchId) {
    const route = this.#routes.get(searchId);
    if (route && route.expiresAt > this.now()) return route;
    this.#routes.delete(searchId);
    return null;
  }

  #purge() {
    const time = this.now();
    for (const [searchId, { expiresAt }] of this.#routes) {
      if (expiresAt <= time) this.#routes.delete(searchId);
    }
    for (const [nodeId, times] of this.#queries) {
      if (times.every((queried) => queried <= time - 60_000)) this.#queries.delete(nodeId);
    }
  }
}
