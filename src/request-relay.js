// What a relay-only node keeps, in memory only, to pass requests for history
// between neighbors that do not connect to each other (PROJECT.md, Section
// 8): the IDs that each connected neighbor offers, and the requests it is
// waiting on. It never keeps the records themselves: the caller checks each
// record that a holder sends, passes it to the nodes that asked for it, and
// forgets it.
//
// Records are of two kinds: 'post' (POST_CATALOG, POST_REQUEST, POST_DATA,
// POST_NOT_FOUND) and 'event' (EVENT_CATALOG, EVENT_REQUEST, and an event or
// deletion in reply). Event requests carry no request ID, so both kinds are
// matched to their requesters by record ID.

export const MAX_RELAYED_OFFERS_PER_PEER = 10_000;
export const MAX_RELAYED_CATALOG = 10_000;
export const MAX_PENDING_RELAYED_REQUESTS = 2_000;
export const RELAYED_REQUEST_TIMEOUT_MS = 8_000;
// Holders asked for one record before the requester is told it is missing.
export const MAX_RELAYED_REQUEST_TRIES = 3;
const MAX_REQUEST_ITEMS = 16;
const KINDS = new Set(['post', 'event']);

function checkKind(kind) {
  if (!KINDS.has(kind)) throw new TypeError(`Unknown record kind: ${kind}.`);
}

export class RequestRelay {
  // send(nodeId, type, payload) sends a peer message; it may throw when the
  // peer is gone. notFound(nodeId, requestId, postId) tells a requester that a
  // post is missing. newRequestId() makes a UUIDv4.
  constructor({
    // Browsers refuse setTimeout called as a method of another object.
    send, notFound, newRequestId = () => crypto.randomUUID(),
    setTimer = (callback, ms) => setTimeout(callback, ms), clearTimer = (timer) => clearTimeout(timer),
    timeoutMs = RELAYED_REQUEST_TIMEOUT_MS,
  }) {
    Object.assign(this, { send, notFound, newRequestId, setTimer, clearTimer, timeoutMs });
    // nodeId -> { post: Set, event: Set }, in the order offered.
    this.offers = new Map();
    // `${kind}:${id}` -> { kind, id, requesters: Map(nodeId -> requestId|null), tried: Set, holder, timer }
    this.pending = new Map();
    // Request IDs sent to holders -> post IDs still waited on in them.
    this.forwardedRequests = new Map();
  }

  // Remembers records a neighbor offers, from its catalog or its gossip.
  // Returns those no other connected neighbor offered before, which the
  // caller may announce to the other neighbors.
  offer(nodeId, kind, ids) {
    checkKind(kind);
    const fresh = ids.filter((id) => !this.holders(kind, id).length);
    const offered = this.offers.get(nodeId) ?? { post: new Set(), event: new Set() };
    for (const id of ids) {
      if (offered[kind].size >= MAX_RELAYED_OFFERS_PER_PEER) break;
      offered[kind].add(id);
    }
    this.offers.set(nodeId, offered);
    return fresh.filter((id) => offered[kind].has(id));
  }

  holders(kind, id, except = new Set()) {
    const holders = [];
    for (const [nodeId, offered] of this.offers) if (!except.has(nodeId) && offered[kind].has(id)) holders.push(nodeId);
    return holders;
  }

  // The IDs this node can obtain for a neighbor: those offered by its other
  // neighbors, newest offers last, at most MAX_RELAYED_CATALOG.
  catalogFor(nodeId, kind) {
    checkKind(kind);
    const ids = new Set();
    for (const [holder, offered] of this.offers) {
      if (holder === nodeId) continue;
      for (const id of offered[kind]) ids.add(id);
    }
    for (const id of this.offers.get(nodeId)?.[kind] ?? []) ids.delete(id);
    return [...ids].slice(-MAX_RELAYED_CATALOG);
  }

  // A neighbor asks for records this node does not keep. Each is asked of a
  // holder other than the requester; a post that no holder offers is
  // reported missing at once.
  request(fromNodeId, kind, ids, requestId = null) {
    checkKind(kind);
    const byHolder = new Map();
    for (const id of ids) {
      const key = `${kind}:${id}`;
      const existing = this.pending.get(key);
      if (existing) {
        // Already asked for: this requester waits for the same answer.
        if (!existing.requesters.has(fromNodeId)) existing.requesters.set(fromNodeId, requestId);
        continue;
      }
      const holder = this.holders(kind, id, new Set([fromNodeId]))[0];
      if (!holder || this.pending.size >= MAX_PENDING_RELAYED_REQUESTS) {
        if (kind === 'post' && requestId) this.notFound(fromNodeId, requestId, id);
        continue;
      }
      const entry = {
        kind, id, requesters: new Map([[fromNodeId, requestId]]), tried: new Set(), holder: null, timer: null, requestId: null,
      };
      this.pending.set(key, entry);
      this.assign(entry, holder, byHolder);
    }
    this.flush(byHolder);
  }

  assign(entry, holder, byHolder) {
    entry.holder = holder;
    entry.tried.add(holder);
    const group = byHolder.get(holder) ?? { post: [], event: [] };
    group[entry.kind].push(entry);
    byHolder.set(holder, group);
  }

  flush(byHolder) {
    for (const [holder, group] of byHolder) {
      for (const kind of ['post', 'event']) {
        for (let index = 0; index < group[kind].length; index += MAX_REQUEST_ITEMS) {
          const entries = group[kind].slice(index, index + MAX_REQUEST_ITEMS);
          const ids = entries.map((entry) => entry.id);
          const payload = { ids };
          if (kind === 'post') {
            payload.request_id = this.newRequestId();
            this.forwardedRequests.set(payload.request_id, new Set(ids));
          }
          for (const entry of entries) {
            entry.requestId = payload.request_id ?? null;
            entry.timer = this.setTimer(() => this.retry(entry), this.timeoutMs);
          }
          try {
            this.send(holder, kind === 'post' ? 'POST_REQUEST' : 'EVENT_REQUEST', payload);
          } catch {
            for (const entry of entries) this.retry(entry);
          }
        }
      }
    }
  }

  // Stops waiting on the holder last asked for this entry.
  settle(entry) {
    this.clearTimer(entry.timer);
    const ids = entry.requestId && this.forwardedRequests.get(entry.requestId);
    if (ids) {
      ids.delete(entry.id);
      if (!ids.size) this.forwardedRequests.delete(entry.requestId);
    }
    entry.requestId = null;
  }

  // Asks the next holder, or gives up after MAX_RELAYED_REQUEST_TRIES.
  retry(entry) {
    const key = `${entry.kind}:${entry.id}`;
    if (this.pending.get(key) !== entry) return;
    this.settle(entry);
    const except = new Set([...entry.tried, ...entry.requesters.keys()]);
    const holder = entry.tried.size < MAX_RELAYED_REQUEST_TRIES ? this.holders(entry.kind, entry.id, except)[0] : undefined;
    if (holder) {
      const byHolder = new Map();
      this.assign(entry, holder, byHolder);
      this.flush(byHolder);
      return;
    }
    this.pending.delete(key);
    if (entry.kind !== 'post') return;
    for (const [nodeId, requestId] of entry.requesters) {
      if (requestId) this.notFound(nodeId, requestId, entry.id);
    }
  }

  // A record arrived from a neighbor. Returns the requesters waiting for it,
  // as [nodeId, requestId] pairs, and stops waiting; the caller checks the
  // record before it passes it on. A record nobody waits for returns [].
  receive(fromNodeId, kind, id) {
    checkKind(kind);
    const key = `${kind}:${id}`;
    const entry = this.pending.get(key);
    if (!entry || !entry.tried.has(fromNodeId)) return [];
    this.settle(entry);
    this.pending.delete(key);
    return [...entry.requesters].filter(([nodeId]) => nodeId !== fromNodeId);
  }

  // A holder answered that it lacks a post this node asked it for.
  missing(fromNodeId, requestId, postId) {
    if (!this.forwardedRequests.get(requestId)?.has(postId)) return;
    const entry = this.pending.get(`post:${postId}`);
    if (entry?.holder === fromNodeId && entry.requestId === requestId) this.retry(entry);
  }

  // A neighbor disconnected: its offers go, it stops waiting, and what was
  // asked of it is asked of another holder.
  forget(nodeId) {
    this.offers.delete(nodeId);
    for (const entry of [...this.pending.values()]) {
      entry.requesters.delete(nodeId);
      if (!entry.requesters.size) {
        this.settle(entry);
        this.pending.delete(`${entry.kind}:${entry.id}`);
      } else if (entry.holder === nodeId) {
        this.retry(entry);
      }
    }
  }

  clear() {
    for (const entry of this.pending.values()) this.clearTimer(entry.timer);
    this.offers.clear();
    this.pending.clear();
    this.forwardedRequests.clear();
  }
}
