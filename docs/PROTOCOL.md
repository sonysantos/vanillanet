# Vanilla protocol

This document describes the formats and messages that the current
implementation uses, so that another implementation can interoperate with
it. `PROJECT.md` remains the source of truth for goals and decisions; this
document records what the code does. Fixed examples of every signed record
are in [`protocol-vectors.json`](protocol-vectors.json), and
`test/protocol-vectors.test.js` checks that the implementation reproduces
them.

The protocol is experimental. Versions are incompatible with one another
unless this document says otherwise.

## 1. Common rules

- **JSON.** Messages are UTF-8 JSON objects. A receiver rejects invalid
  UTF-8, invalid Unicode (lone surrogates), duplicate property names,
  trailing data, and missing or unknown properties. Every limit below is
  measured on the UTF-8 encoding.
- **Base64url.** Binary values use unpadded, canonical Base64url (RFC 4648,
  section 5). A value that decodes but does not re-encode to the same text
  is rejected.
- **Timestamps.** ISO 8601 strings in UTC with milliseconds, exactly as
  produced by JavaScript `Date.prototype.toISOString()`, for example
  `2026-12-01T12:00:00.000Z`. Other spellings of the same time are
  rejected in signed records.
- **IDs.** Post, event, and request IDs are lowercase UUIDv4 strings.

## 2. Identity and signed envelopes

A node identity is an Ed25519 key pair. The private key is kept as its
32-byte seed.

- `public_key`: the 32-byte Ed25519 public key in Base64url.
- `node_id`: `sha256:` followed by the lowercase hexadecimal SHA-256 of the
  32 public key bytes.

Signaling servers use the same kind of key; their ID is called `server_id`
and is derived the same way.

Every signed record is an **envelope**:

```json
{ "protocol": "vanilla", "version": 1, "type": "…", "payload": { … }, "signature": "…" }
```

The signature is Ed25519 over the UTF-8 bytes of the JSON Canonicalization
Scheme (JCS, RFC 8785) form of the envelope **without** `signature`. It is
64 bytes in Base64url. The envelope has exactly these five properties, and
`payload` is an object. A receiver must derive the `node_id` from the key it
verifies with and compare it with the author named in the payload; a valid
signature alone does not prove who the author is.

## 3. Posts

A post is an envelope of type `post`:

| Field | Value |
|---|---|
| `post_id` | UUIDv4 chosen by the author |
| `content_id` | ID of the text (below) |
| `author` | the author's `node_id` |
| `created_at` | timestamp claimed by the author; not trusted |
| `answer_to` | `post_id` of the post this one replies to, or `null` |

The text travels beside the signed record, not inside it. It is normalized
by turning CRLF and CR into LF and then applying Unicode NFC. It must be
non-empty and at most 255 code points after normalization, and a receiver
accepts only text that is already normalized. `content_id` is a CIDv1 with
the `raw` codec (0x55) and a SHA-256 multihash of the normalized UTF-8
text, written in lowercase base32 (`b…`). A reply is an ordinary post with
`answer_to` set; there is no separate reply event.

## 4. Interaction events

Events are envelopes about a post. All have `event_id`, `target_post_id`,
`author`, and `created_at`.

| Type | Extra fields | Meaning |
|---|---|---|
| `like_event` | `revision` | the author likes the post |
| `flag_event` | `revision`, `category` | the author flags the post |
| `clear_event` | `revision` | the author withdraws a like or flag |
| `share_event` | — | the author shared a link to the post |
| `delete_event` | — | the author deletes their own post |

`revision` is a positive safe integer. For each author and post, the
like, flag, or clear with the highest `revision` is the current choice;
for equal revisions, the greatest `event_id` wins. Shares are counted
separately. `category` is one of `hate_speech`, `misinformation`, `spam`,
`harassment`, `illegal_content`, or `other`. Counts are local and
approximate: each node counts the events it knows.

A `delete_event` is not counted. It applies only to a post by the same
`author`: the receiver deletes the post, its text, and the events about
it, keeps the deletion, and refuses the post if it arrives again. A
deletion of a post stored with another author is dropped. Replies stay.
Nodes keep their owner's deletions and the 10,000 most recent from others
(`PROJECT.md`, Section 11.6).

## 5. Announcements

Announcements are signed envelopes that say a server or node exists. They
prove who signed them, not that the server or node can be reached.

**Server announcement** (`bootstrap_announce`): `server_id`, `public_key`,
`endpoints` (1 to 8 unique `wss://` URLs; `ws://` only on loopback hosts),
`signaling_version`, `capabilities` (`["signaling"]`, or
`["signaling", "stun"]` for a site that answers STUN; see below),
`site_url`, `issued_at`, and `expires_at`. It lasts 24 hours by default
and at most 7 days. `site_url` is `null` for a signaling-only server. For
a Vanilla site it is the address people open: an `https://` origin
followed by `/`, with no path, query, fragment, or credentials (`http://`
only on loopback hosts), and every endpoint must have the same host,
including the port, as the site.

Every server serves its current announcement as JSON at
`/.well-known/vanilla-server.json`, with
`Access-Control-Allow-Origin: *`. Fetching it from a site's address and
finding a valid announcement whose `site_url` is that address proves that
the key holder controls the site.

**Site registration (HTTP).** A Vanilla site accepts registrations of
other sites:

- `POST /api/sites` with `Content-Type: application/json` and the body
  `{"url": "https://…/"}` (at most 4 KiB). The site fetches the
  announcement at that address and approves it as described above.
  Answers: `201` (added) or `200` (already known, checked again) with
  `{site_url, server_id, added}`; `422` with `{error}` when the check
  fails; `400`, `413`, or `415` for malformed requests; `429` when the
  client IP sent too many registrations.
- `GET /api/sites` answers `{sites: [...]}`: the site's own announcement
  first, then the announcements of up to 256 random sites it approved, with
  `Access-Control-Allow-Origin: *`. A reader must verify each
  announcement itself.

Sites use these two requests among themselves: a site that approves a new
site registers its own address there, and sites periodically read each
other's lists. A site learned from a list is stored only after its own
address serves a valid announcement naming that address.

**STUN.** A site whose announcement lists `"stun"` answers STUN Binding
requests (RFC 5389) on UDP port 3478 of the host of its `site_url`, with
a success response that holds only `XOR-MAPPED-ADDRESS`. It answers
nothing else: no authentication and no TURN. Requests longer than 512
bytes are ignored, and each source address gets a limited number of
answers per window. A node adds `stun:<host>:3478` for up to two of its
connected sites that announce it. Nodes that do not know the capability
ignore it, so it needs no new version.

**Node announcement** (`node_announce`): `node_id`, `public_key`,
`protocol_version` (the peer protocol, currently 4), `interests` (at most
10 strings of 1 to 64 UTF-16 code units), `server_ids` (1 to 8 servers the
node is connected to), `issued_at`, and `expires_at`. It lasts one hour and
at most two.

A receiver rejects an announcement issued more than five minutes in the
future or already expired. Relayed announcements are at most 4 KiB each.

## 6. Signaling (WebSocket, version 3)

A node connects to a signaling server over WebSocket. Every message, in
both directions, is a text frame of at most 64 KiB:

```json
{ "protocol": "vanilla", "version": 3, "type": "…", "payload": { … } }
```

Version 3 adds `ANNOUNCE` and is incompatible with version 2.

**Authentication.** Both sides prove that they hold their keys:

1. Node → server `AUTH_INIT`: `node_id`, `public_key`, and `client_nonce`
   (32 random bytes in Base64url).
2. Server → node `CHALLENGE`: `envelope`, a `SIGNAL_SERVER_AUTH` envelope
   signed by the server with `server_id`, `public_key`, `node_id`,
   `client_nonce` (echoed), and `nonce` (32 new random bytes). The node
   checks the signature, the echoed nonce, and, when it already knows the
   server, that `server_id` is the expected one.
3. Node → server `AUTH_RESPONSE`: `envelope`, a `SIGNAL_AUTH` envelope signed
   by the node with `server_id`, `node_id`, and `nonce`. The challenge is
   single-use and expires after 60 seconds.
4. Server → node `AUTHENTICATED`: `server_id`, `node_id`, and
   `announcement` (the server's current announcement), followed by
   `NODE_LIST` with `nodes`, the IDs of the other connected nodes.

**After authentication:**

| Direction | Type | Payload |
|---|---|---|
| server → node | `NODE_AVAILABLE`, `NODE_UNAVAILABLE` | `node_id` |
| node → server | `SIGNAL` | `target_node_id`, `kind` (`offer`, `answer`, or `ice`), `data`, optionally `target_server_ids` (up to 8 server IDs) |
| server → node | `SIGNAL` | `from_node_id`, `kind`, `data` |
| server → node | `SIGNAL_UNAVAILABLE` | `target_node_id` |
| node → server | `ANNOUNCE` | `announcement`: the node's signed node announcement |
| node → server | `CANDIDATES_REQUEST` | `exclude_node_ids`: up to 64 node IDs, such as the node's current peers |
| server → node | `CANDIDATES` | `announcements`: up to 32 signed node announcements |
| node → server | `PING` / `GOODBYE` | `{}` |
| server → node | `PONG` | `{}` |

For `offer` and `answer`, `data` is `{type, sdp}` with an SDP of at most
48 KiB. For `ice`, it is `{candidate, sdpMid, sdpMLineIndex}`, optionally
with `usernameFragment`, and the candidate is at most 4 KiB. The server
fills in `from_node_id` from the authenticated connection, so a node cannot
send signals in another node's name.

`ANNOUNCE` gives the server the node's current announcement (Section 5),
which the server shares with linked sites as presence (Section 7). The
server accepts it only if it is valid, at most 4 KiB, names the
authenticated node, and lists the server in `server_ids`, and closes the
connection otherwise.

`CANDIDATES` suggests neighbors from the nodes that announced themselves
to the server and the nodes present on linked sites, leaving out the
requesting node and the excluded ones: up to 16 with the highest affinity
(Jaccard similarity of interests) to the requesting node's announcement,
and the rest at random, within 56 KiB. The server ignores a request that
comes less than 10 seconds after the previous one from the same node. The
node must verify each announcement; a server cannot vouch for a node, and
the node proves its identity only with `HELLO` (Section 8).

**Limits and closing codes.** The default server allows 10 messages per
second with bursts of 20, 5 unauthenticated connections per IP address,
512 authenticated nodes, 10 seconds to authenticate, and 2 minutes of
inactivity. It closes with 1008 for invalid messages, 1009 for oversized
ones, 4001 when authentication times out, 4002 when the same node
connects again (the newer connection stays), and 4003 when the site
refuses the node (its operator listed it; see `docs/DEPLOYMENT.md`).
The server stores nothing about nodes after they disconnect, except the
IDs of the nodes it refuses, each with its date. Starting connections to
several nodes at once
produces more messages than that, so the browser client queues its
messages and sends at most 8 per second, in bursts of 16.

## 7. Federation between sites (WebSocket, version 1)

Vanilla sites link to one another (`PROJECT.md`, Section 9.8) over a
WebSocket at `/federation` on the site's own address (`wss://` for an
`https://` site). Every message is a text frame of at most 64 KiB:

```json
{ "protocol": "vanilla-federation", "version": 1, "type": "…", "payload": { … } }
```

**Linking.** Both sites prove their keys:

1. Dialing site → `LINK_INIT`: `announcement` (its current signed site
   announcement, which must have a `site_url`) and `client_nonce` (32
   random bytes in Base64url).
2. The accepting site checks the announcement and that the site is in its
   registry with that server ID and address; if not, it tries to approve
   it now by fetching its `.well-known` announcement, and otherwise closes
   with 4003. It answers `LINK_CHALLENGE`: `announcement` (its own) and
   `envelope`, a `LINK_SERVER_AUTH` envelope signed by it with
   `server_id`, `peer_server_id`, `client_nonce` (echoed), and `nonce`
   (32 new random bytes).
3. The dialing site checks that the announcement is the one it expects
   for that address (same server ID and `site_url`) and the signature,
   then answers `LINK_RESPONSE`: `envelope`, a `LINK_AUTH` envelope signed
   by it with `server_id`, `peer_server_id`, and `nonce`.
4. The accepting site checks the signature and answers `LINKED` with an
   empty payload.

Linking must finish within 10 seconds. A site accepts at most 4 pending
links per IP address.

**After linking:**

| Type | Payload | Use |
|---|---|---|
| `LINKS` | `server_ids`: up to 256 server IDs | the sites the sender is linked to, sent when the link opens and after changes |
| `PRESENT` | `announcements`: 1–8 node announcements | nodes present on the sender, sent when the link opens and when a node announces |
| `ABSENT` | `node_ids`: 1–64 node IDs | nodes that left the sender |
| `FORWARD` | `from_server_id`, `from_node_id`, `target_server_id`, `target_node_id`, `kind`, `data`, `hops` | a signal for a node on another site |
| `UNDELIVERABLE` | `origin_server_id`, `origin_node_id`, `target_node_id`, `hops` | a forwarded signal that could not be delivered |

A site accepts a node as present on the sender only while the node's own
announcement is valid and lists the sender in `server_ids`; other entries
are ignored. A newer announcement of the same node replaces the older.
Presence learned through a link ends when the link closes, when the node
is reported absent, or when its announcement expires. A site accepts at
most 512 present nodes per link and closes a link that sends more; it
keeps at most 20,000 nodes of other sites and forgets random ones when
full. Messages of a link are processed in order.

**Forwarding.** When a node signals a node that is not connected to its
server, the server forwards the signal to the target's site: first the
site the target last signaled from (remembered for 2 minutes), then the
linked sites where the target is present, then the servers the node gave
in `target_server_ids`, which it reads from the target's signed
announcement. The server sends `FORWARD` straight to a linked target site
with `hops` 0, or to a linked site that is linked to it with `hops` 1;
that relay passes it on with `hops` 0 only if it is linked to the target
site. A site that sends `hops` 1 must be the origin site. The target site
checks the signal like a `SIGNAL` from a node and delivers it with
`from_node_id`. When there is no route, or the target is not connected,
the origin node receives `SIGNAL_UNAVAILABLE`, by `UNDELIVERABLE` when it
must come back from another site. Sites do not verify that `from_node_id`
is the real sender on another site; nodes prove their identities to each
other with `HELLO` (Section 8) once the channel opens.

**Closing codes.** 4003: the site is not approved; 4004: the two sites
are already linked (when both dial each other, the link dialed by the
lower server ID stays); 4005: the link limit is reached; 1008: an invalid
message. A site processes at most 100 messages per second per link, with
bursts of 400.

## 8. Peer protocol (WebRTC DataChannel, version 5)

Nodes connect with WebRTC using the signaling messages above, then open a
reliable, ordered DataChannel labeled `vanilla-v1`. Either node may start a connection; when both start one at the same time,
the connection started by the lower `node_id` is kept: that node ignores
the other offer, and the higher node drops its own attempt and answers.
Each side may hold several connections. Every frame is a text message of at most 64 KiB:

```json
{ "protocol": "vanilla", "version": 5, "type": "…", "payload": { … } }
```

Version 4 added `SEARCH_REQUEST` and `SEARCH_RESULT`. Version 5 lets
`GOSSIP_EVENT` carry a `delete_event`, and is incompatible with version 4.

**HELLO.** Each side first sends `HELLO` with `node_id`, `public_key`, and
`proof`: a `peer_hello` envelope signed by the sender with `node_id`,
`peer_node_id`, `fingerprint`, and `peer_fingerprint`. The fingerprints are
the DTLS certificate fingerprints from the sender's and the receiver's SDP,
each written as the lowercase hash name, a space, and uppercase hex bytes
separated by colons; several fingerprints are sorted and joined with
commas. The receiver checks that the `node_id` matches the node the
signaling server named and the key, and that the fingerprints match the
SDP of this very connection, which binds the identity to the encrypted
channel. Nothing else is accepted before a valid `HELLO`, and a
connection without one after 45 seconds is closed.

**Messages:**

| Type | Payload | Use |
|---|---|---|
| `PING` / `PONG` | `node_id` | activity check |
| `BOOTSTRAP_LIST` | `announcements`: 1–8 server announcements | spreads known servers |
| `NODE_LIST` | `announcements`: 1–8 node announcements | spreads recently active nodes |
| `POST_CATALOG` | `ids`: up to 256 post IDs | posts the sender offers |
| `EVENT_CATALOG` | `ids`: up to 256 event IDs | events the sender offers |
| `POST_REQUEST` | `ids`: 1–16 post IDs, optional `request_id` | asks for posts |
| `EVENT_REQUEST` | `ids`: 1–16 event IDs | asks for events |
| `POST_DATA` | `post`, `text`, `hop_count`, optional `public_key` and `request_id` | answers a request |
| `POST_NOT_FOUND` | `request_id`, `post_id` | answers a request it cannot fulfill |
| `GOSSIP_POST` | `post`, `text`, `public_key`, `hop_count` | spreads a new post |
| `GOSSIP_EVENT` | `event`, `public_key`, `hop_count` | spreads an event or deletion, or answers a request for another author's event or for any deletion |
| `LIKE_EVENT`, `FLAG_EVENT`, `CLEAR_EVENT`, `SHARE_EVENT` | `event` | answers a request for the sender's own event |
| `SEARCH_REQUEST` | `search_id`, `hop_limit` (1–6), and one of `query`, `post_id`, or `author` (optionally with `before`) | asks for posts whose text contains every term, for one post, or for posts by one node |
| `SEARCH_RESULT` | `search_id`, `results`: 1–10 of `{post, text, public_key}` | posts that match a search |

`text` is at most 2 KiB. `public_key` is the key of the record's author;
the receiver derives the author's `node_id` from it and verifies the
signature before storing anything. Without `public_key`, a `POST_DATA`
must be the sender's own post.

**Flow.** After `HELLO`, each side sends its known announcements and its
catalogs; the other requests what it lacks. New posts and events spread as
gossip: the author sends `hop_count` 1, and each node that receives a
record for the first time, or by a shorter path, forwards it with `hop_count + 1` to its other neighbors, up to 5. A
node answers a request for another author's record at `hop_count` 5 so that
it is not forwarded again. Each node decides by its own policy what to
store, offer, and forward (`PROJECT.md`, sections 6 and 12), so two nodes
may hold different sets of records.

A catalog lists records the sender can provide, not only those it stores:
a relay-only node (`PROJECT.md`, Section 8) also lists records its other
neighbors offer, asks one of them when a neighbor requests such a record,
and sends the verified answer on with the same messages, `request_id`
included. A request may therefore be answered after a few seconds, or
with `POST_NOT_FOUND` when no holder answers.

**Search.** `search_id` is a lowercase UUIDv4, new for each ring of a
search. A request has exactly one of `query`, `post_id`, a lowercase
UUIDv4, or `author`, a node ID. A node that holds the post answers with it
and up to 9 of its newest stored replies, whatever its catalog would offer,
as it answers `POST_REQUEST`. For an author, a node answers with up to 10
of that author's newest posts that it would offer; with `before`, a time
in the format of `created_at`, only those created earlier. The searching node
drops results that do not fit its search. `query` must already be normalized: at most 64 UTF-16 code units
and 8 terms separated by single spaces, after NFKC normalization, lower
case, removal of the combining marks of Latin-script letters (NFD, drop
the marks that follow a Latin letter, then NFC), `ø`, `ł`, and `đ` read
as `o`, `l`, and `d`, removal of format characters (Unicode category
Cf), and collapsed spacing, as for blocked words; a message whose query changes under that
normalization is invalid. A post matches when its text contains every
term. A node handles a `search_id` once: it answers the sender with up to
10 of its newest matching posts that it would offer in its catalog, and
forwards the query to its other neighbors with `hop_limit - 1` while
`hop_limit` is above 1. When a known `search_id` arrives with a higher
`hop_limit`, the node forwards it again but does not answer again. Each
node remembers for 30 seconds which neighbor a `search_id` came from and
sends results for it to that neighbor only, at most 50 posts per
`search_id`; later results are dropped. Every node verifies the
signatures of the results it receives. A node accepts at most 10 queries
per minute from each neighbor and ignores the others.

The searching node asks with `hop_limit` 1, then 2, and so on up to its
search distance (3 by default), waiting at least 5 seconds per ring and
starting the next only while it has fewer than 20 matching posts; it
keeps at most 50 found posts per search, after its own moderation.
Queries reveal their terms to every node they reach.

**Limits.** A receiver processes at most 200 frames per second per
connection, queues at most 400 frames or 512 KiB, and closes the
connection when a frame is invalid or too large. The sender keeps its
buffer under 256 KiB.

## 9. Encrypted backups

A backup file is JSON with exactly these properties:

| Property | Value |
|---|---|
| `format` | `vanilla-backup` |
| `version` | `1` |
| `kdf` | `argon2id13`, with `opslimit` 2 and `memlimit` 67108864 |
| `cipher` | `xsalsa20-poly1305` |
| `salt` | 16 random bytes |
| `nonce` | 24 random bytes |
| `ciphertext` | the encrypted data with its 16-byte tag |

The key is Argon2id over the UTF-8 passphrase (at most 4096 bytes). The
data is libsodium `crypto_secretbox` (XSalsa20-Poly1305) over the UTF-8
JSON of the backup data. Files are at most 32 MiB and data at most 16 MiB.
An importer accepts only these parameters.

The backup data has `format` `vanilla-local-data` and `version` 3, with
`identity` (`nodeId`, `publicKey`, `privateSeed`), `posts`, `contents`
(`content_id`, `text`), `events`, `peer_identities` (`node_id`,
`public_key`), `interests`, and `moderation` (`blocked_words`,
`blocked_authors`). Versions 1 and 2 lack the later fields. An importer
validates every record and signature before changing anything.
