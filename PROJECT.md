# Vanill.app --- Distributed Text Social Network

> Initial vision, requirements, and architecture document for
> programming agents (such as Codex) and human contributors.
>
> **Status:** Initial specification approved to begin experimental
> implementation. **Initial project/documentation language:** English.
> **Core principle:** an open, distributed, fault-tolerant text social
> network with no central authority over content, identity, or
> moderation.

## 1. Overview

Build a text social network in which each browser application
installation is an **independent node**. Nodes publish, receive,
selectively store, and relay posts over P2P WebRTC connections.

The network may use volunteer bootstrap and signaling servers to
facilitate discovery and connection negotiation, but it must not depend
on any particular server, operator, company, or organization to keep
running.

The project must be open source. Anyone may run a compatible
bootstrap/signaling server and participate in the network
infrastructure.

The first version aims to validate a small network with a few nodes and
short posts. Do not initially implement a complete DHT, BitTorrent
protocol, or sophisticated consensus mechanisms.

## 2. Core principles

1.  **Node-based identity:** identity belongs to the application
    installation, not the person operating it.
2.  **Pseudonymity:** users need not provide a name, email address,
    phone number, or any civil identity.
3.  **Independent nodes:** two tabs, browsers, or devices may represent
    distinct identities, even when operated by the same person.
4.  **Decentralization:** bootstrap/signaling servers help nodes find
    and connect to one another, but do not own the network.
5.  **Fault and partition tolerance:** nodes and servers may temporarily
    disappear; the network should recover through replicated
    information.
6.  **Selective replication:** each node keeps only some of the content
    it receives.
7.  **Local autonomy:** each node owner configures that node's
    interests, filters, moderation, storage, and connections.
8.  **Eventual consistency:** like, flag, and reply counts are
    approximate and may temporarily differ between nodes.
9.  **Open code and protocol:** documentation and implementation should
    allow volunteers to run compatible servers and clients.
10. **Security by design:** content, events, and announcements are not
    trusted merely because they came from another node.

## 3. Functional scope

### 3.1 Content

-   Posts contain text only.
-   Each publication has its own unique `post_id`, author/origin node,
    creation date, signature, and reference to its text content.
-   The initial maximum post length is 255 Unicode code points in UTF-8
    text. Count Unicode code points correctly; JavaScript UTF-16
    `String.length` is not a correct general-purpose count. The
    normalization and counting rules are fixed in Section 19.1.
-   Text content has an identity (`content_id`) separate from each
    publication's identity (`post_id`). Identical text may be published
    more than once.
-   Posts may receive replies, likes, shares, and flags.
-   A reply is a first-class post with its own `post_id`, content,
    author, signature, likes, shares, flags, and possible replies. Its
    `answer_to` field references the `post_id` it answers; null means an
    original post.
-   Links may appear in text, but the client must not automatically open
    or execute external content.
-   The protocol should allow future evolution, but the first version
    need not support attachments, images, audio, or video.

### 3.2 Interactions

Each post may receive a **Like** (positive endorsement), a **Share**
(copying the post link), or a **Flag** (marking it as inappropriate,
with an optional category). A **Reply** is an independent first-class
post whose `answer_to` field references another post.

Suggested initial flag categories: hate speech, misinformation, spam,
harassment, illegal content, and other.

Categories are classifications made by participants, not automatic
system judgments. Each node owner decides which categories to consider
in their local policy.

Each node identity may have at most one active like or flag per post.
Clicking the active Like or Flag again removes it. Changing the choice or
removing it creates a new signed event that logically supersedes the
author's previous event for that post.

Likes, shares, and flags are signed, immutable distributed events, not
authoritative counters. Each node identity may have one active like or
flag choice per post; later choices supersede earlier ones by revision.
Every successful Share action creates a separate event, so repeated
shares count separately. The Share button copies the post permalink;
its count records link-copy actions and does not verify publication to
another service. Replies are independent signed posts. Nodes deduplicate
records by identifier and calculate approximate counts from the events
they know about. A share contributes one-for-one with a like to the
positive interaction value used by the retention formula.

**Limitation:** because identities are pseudonymous and there is no
central authority, it is not possible to completely prevent one person
from creating multiple identities to manipulate metrics.

## 4. Cryptographic identity

### 4.1 Initial cryptographic choices

The initial protocol uses:

-   **Signature algorithm:** Ed25519.
-   **Implementation library:** `libsodium-wrappers-sumo` (libsodium.js).
    The sumo build is required for Argon2id password derivation used by
    encrypted local backups; use it consistently for Ed25519 as well.
-   **Public key:** 32 raw bytes.
-   **Private key seed:** 32 random bytes. Derive the Ed25519 key pair
    using libsodium's `crypto_sign_seed_keypair()`. The expanded 64-byte
    libsodium secret-key representation is an implementation detail; the
    portable identity backup format stores the 32-byte seed.
-   **Signature:** detached Ed25519 signature, 64 raw bytes.
-   **Text encoding for binary values in JSON:** Base64url without
    padding.
-   **Node identifier:** `sha256:` followed by the lowercase hexadecimal
    SHA-256 digest of the 32 raw public-key bytes.

The same algorithm and byte formats must be used by browser clients and
any compatible server-side tools. Do not substitute browser-native
Ed25519 implementations in the initial version; using libsodium
consistently avoids depending on uneven Web Crypto Ed25519 support
across browsers. The library provides browser and Node.js builds.
[libsodium.js](https://github.com/jedisct1/libsodium.js/)

### 4.2 Key creation and loss

Generate the 32-byte seed with a cryptographically secure random
generator through libsodium. Derive the public and secret keys from that
seed. The private seed must never be sent to servers or other nodes.

**Approved identity-loss rule:** losing the private key means losing
that identity permanently. There is no account recovery or central
authority that can restore it. Users who want to preserve an identity
are responsible for making a secure backup of its private key.

The application must clearly warn users that anyone obtaining the seed
can control the identity. Exported identity backups must be encrypted
with a user-supplied passphrase before being written as files. Use the
versioned container defined in Section 19.1, with libsodium Argon2id and
XSalsa20-Poly1305; do not invent cryptographic constructions.

### 4.3 Node identity

`node_id` is derived from the public key, not chosen independently:

`node_id = "sha256:" + lowercase_hex(SHA-256(public_key_bytes))`

The browser implementation uses Web Crypto `crypto.subtle.digest("SHA-256", ...)` for this digest. Ed25519 key derivation and signatures use `libsodium-wrappers-sumo` as specified above; do not replace them with browser-native Ed25519 implementations in v1.

A node must verify this relationship whenever it receives a public key
and `node_id`. A local nickname is optional and is not a global
identifier.

### 4.4 Signatures

Posts, like/share/flag events, node announcements, and bootstrap-server
announcements must be signed by their author/operator identity. Verify
signatures before accepting records into persistent storage or
forwarding them as authenticated records.

Use detached signatures over the canonical payload defined in Section
11. The signature field itself is excluded from the bytes being signed.
Include the protocol name, protocol version, and record type in the
signed data to prevent a valid signature from being reused in a
different protocol context.

Key rotation and revocation are not part of the initial implementation.
The initial identity key is stable; losing it is unrecoverable. A later
protocol version may define an explicit, signed identity-migration
mechanism.

## 5. Content identity and publication identity

The identity of text content must be distinct from the identity of a
publication:

-   `content_id` identifies the normalized text itself. Identical text
    can share a `content_id`, even when published by different nodes or
    at different times.
-   `post_id` identifies one particular publication and is associated
    with its author, signature, publication metadata, and optional
    `answer_to` reference.
-   `node_id` identifies the publishing node.

A content hash proves that retrieved bytes match the identifier; it does
not prove who published the text or when. Authorship and publication
integrity must be established through the signed post record.

`content_id` is an IPFS-style CIDv1 using the `raw` codec and SHA-256
multihash, computed over the normalized UTF-8 text bytes (Section 19.1).
A raw-block CID must not be described as interchangeable with every
UnixFS file CID.

Local storage should avoid storing identical text payloads more than
once when practical, while retaining separate publication records for
each `post_id`.

## 6. Local storage and retention

The browser uses IndexedDB to store identity, posts, events, indexes,
and network state. The application should request persistent storage
when supported (`navigator.storage.persist()`), without assuming this
prevents the browser or user from deleting data. The node does not wait
for the answer, because a browser may ask the owner and the answer may
never come.

The Phase 3 client stores received posts and interaction events locally
and deduplicates them by their signed IDs. Received posts and events are
limited to 10,000 records each per browser profile. When the event
store is full, the node deletes the 1,000 oldest events of other nodes
before saving a new one; the owner's own events are never deleted.
Received text is kept separately from the local node's own content.

On first launch, a browser without an identity creates one locally
without a setup click. The generated key stays in that browser's
IndexedDB; opening the same profile reuses it. The app uses the saved
signaling server list to authenticate and search for nodes
automatically. The lower `node_id` initiated the single Phase 2 peer
connection when an eligible node appeared; since Phase 9 either node may
start it (Section 9.8). Signaling reconnects use a
bounded backoff, and failed peer attempts are retried after a cooldown.
Owners can pause automatic connection or disconnect. Server list, ICE
server, and auto-connect preferences are local operational settings;
they are not included in encrypted backups. ICE credentials are stored
in the browser's local database.

### 6.1 Post classes

1.  **Own:** created by the local node. Permanent and excluded from
    automatic garbage collection.
2.  **Related:** third-party posts liked by the owner or replied to by
    the owner. Permanent and excluded from automatic garbage collection.
3.  **Temporary received:** other received posts. Subject to the
    configurable temporary storage limit.

The temporary storage limit must not delete own or related posts. The
project must document that these classes may consume space beyond the
temporary limit. Posts on screen are also kept while they are shown: the
main feed, the post and replies of a post page, and results of the
current search.

**The main feed does not move under the reader.** Posts from other nodes
that arrive after the feed was shown are not inserted; a button held at
the top of the screen counts them ("Show 3 new posts") and shows them
when pressed, back at the top of the feed. Screen readers are told once,
politely, when the button appears, not at every new post. Own posts and replies,
updated counts, and posts removed by moderation show at once. An empty
feed fills with the first 10 posts that arrive, newest first, and only
then holds the rest. Other pages, such as search results and a
node's posts, update as posts arrive.

### 6.2 Temporary content garbage collection

The owner configures a temporary storage limit (for example, 1 MB).

When the limit is exceeded, the node discards lower-priority temporary
posts. Selection considers age (older posts tend to be discarded first),
likes and shares (fewer combined likes and shares tend to be discarded
first), replies (fewer replies tend to be discarded first), and flags
(more flags tend to be discarded first).

The exact scoring formula and weights are experimental, configurable by
each node owner, and must be documented. One possible starting point is
`R = 0.40A + 0.25L + 0.20P - 0.15F`, where A is recency, L is the
combined like and share count, P is replies, and F is flags, each
normalized to 0--1. These weights are
only an initial suggestion, not a protocol constant or an approved final
formula. Evaluate normalization, including logarithmic normalization for
counts. Do not allow counts received from a single node to be treated as
unquestionable truth.

The initial implementation uses that formula with the owner's weights.
`A` halves every seven days and is 0 for a post dated over five minutes
in the future. `L`, `P`, and `F` are `ln(1 + n) / ln(101)`, at most 1,
and ignore events from blocked authors. The size of a post is the UTF-8
size of its signed record and text. When temporary posts exceed the
limit, or 9,000 posts, the lowest scores are deleted until at most 90%
is used. The post open at `/posts/{id}`, its replies, and a post being
answered are kept meanwhile. The node remembers the last 10,000 deleted
IDs and does not download them again, unless the owner opens the post's
link; raising the limit clears that list and requests again the
posts that connected peers offered. The interface asks for
confirmation when new settings would delete posts. Deleting a received
post, by this cleanup or by a block, also deletes other nodes' events
about it and the public keys of authors with nothing left stored; the
owner's own events are kept.

### 6.3 Export and import

Users can export a local copy and import it later. The format must
include posts; like, flag, and reply events; identifiers and signatures;
and metadata needed to rebuild indexes.

Import must validate integrity, signatures, versions, and duplicates.
The policy for whether to import the identity's private key must be
explicit and safe. The format must allow indexes to be rebuilt from
records, avoiding reliance on serialized indexes as the sole source of
truth.

Encrypted backup version 3 includes the local identity, owned and
received posts and text, signed interaction events, peer public keys
needed to verify those records, the published interests, and the blocked
words and nodes. These last two describe the node's owner, unlike node,
network, and storage settings, which belong to each browser profile and
stay out of backups. The importer continues to accept versions 1 and 2,
which keep the current interests and blocks. Import replaces the local
identity, posts, text, events, peer public keys, and, from version 3,
interests and blocks with those in the backup, even when the backup belongs
to a different node. All records are first decrypted and validated. The
interface then warns the owner that current data will be replaced, warns
again if the node identity would change, and asks for confirmation. The
replacement is atomic: if it fails, local data is unchanged. Local
settings are kept, and blocks apply to the restored posts.

## 7. Interests and filters

Each node may publish up to 10 keywords or phrases representing the
owner's interests. They help find nodes with shared interests, but must
not exclude connections with nodes that have different interests.

The initial implementation normalizes interests like blocked words
(compatibility forms, letter case, invisible characters, spacing, and
the accents of Latin letters are ignored) and stores at most 10 of 64 UTF-16 code units. They are
sent in the node's announcements, which are renewed within a minute of
a change. Interests received from other nodes are compared after the
same normalization.

Each node may also keep a local list of blocked words or phrases. By
default, this list is private and need not be disclosed; it is included
only in the owner's encrypted backups. Blocked words are compared after
the normalization described for interests: a blocked `idiota` also
blocks `idíota` and `IDIOTA`.

The node should first receive metadata/catalogs and decide whether to
request full text. Blocked words may be checked in metadata when
available and checked again in the text after receipt.

Do not rely exclusively on filters run by the sending node. A malicious
node may omit or falsify metadata.

A node discards every received post that contains a blocked word or comes
from a blocked author: it does not store, show, or relay the post. A new
block also deletes matching posts already stored, including related
posts, after the owner confirms. The node's own posts are exempt.
Unblocking does not restore posts; another node may send them again on a
later connection.

The owner may also **remove one post of another node from this node
only**, with a button on the post and a confirmation that says other
nodes keep their copies and only the author can delete it from the
network. Nothing is sent: the post, its text, and other nodes' events
about it are deleted here, and the node does not store, show, relay, or
request it again, including in search results and as a relay. Replies
stay. The node remembers the newest 10,000 removed post IDs in its local
settings; the list is not part of backups, whose format has no place for
it, and a restore keeps it and deletes removed posts that the backup
holds. A support node in storage mode answers a request to remove one
post this way. Words match whole words after the normalization
described above. A node blocks up to 100 words or
phrases of 64 characters and 500 authors. Post catalogs carry only IDs,
so blocks are checked after the text arrives. Signed events from blocked
authors still spread but do not count in the local totals.

Each receiving node also stores and relays at most 30 new posts per
author per hour, counted by the signed author, not by the neighbor that
relayed them, and only after the signature is verified. Excess posts are
skipped without being remembered, so another node may offer them later.
The node's own posts and a post opened by its link are exempt. The
interface shows how many posts were skipped. Blocks are
kept in the owner's encrypted backups (Section 6.3).

## 8. Topology and neighbors

Each node maintains a limited number of simultaneous WebRTC connections.
The suggested initial value is 10, configurable.

Neighbor selection considers shared interests; observed availability and
stability; connection quality; and diversity of interests and discovery
paths.

Affinity may begin with Jaccard similarity:

`J(A,B) = |I_A ∩ I_B| / |I_A ∪ I_B|`

Affinity must not be the only criterion. Reserve some connections for
exploring nodes with little or no affinity to avoid islands and
homophily. An initial experimental split may be 70% affinity and 30%
exploration, but it must be configurable and evaluated in practice.

The initial implementation computes `J` from the interests in the
announcements this node knows. When it opens a connection, it fills
`round(maxConnections × affinityShare)` connections with the candidates
of highest `J > 0` and the rest with random candidates without shared
interests; neither part leaves a connection unused while the other has
candidates. Every connected peer with `J > 0` counts toward the affinity
part. A node without known interests is an exploration candidate. Since
federation (Section 9.8, Phase 9), either node may start a connection and
candidates come from the whole network; in Phase 2 only the lower
`node_id` started one (Section 17). Incoming connections are accepted
while there is room, so affinity steers only the connections this node
starts. Existing connections are not
replaced by better candidates. Availability, stability, and connection
quality are not yet considered.

Keep a small list of neighbor candidates in addition to active
connections. When a connection fails, try known candidates and request
new announcements from remaining neighbors.

**Support nodes.** While the network has few nodes, most posts live only
in browsers that close. Anyone may keep a node open around the clock on a
server so that posts stay available, nodes that are not connected to each
other still meet, and searches find posts whose authors are offline. A
support node is the ordinary app running in a headless browser
(`docs/DEPLOYMENT.md`): it has its own identity, publishes nothing, has no
interests, and uses the same limits and policies as any node. Its
announcements do not mark it, and other nodes give it no privilege. Its
operator keeps copies of other people's posts on a server and is
responsible for them, through the node's own moderation. Early on, many
nodes connect through the same support node, so it should never be the
only path between them.

**Relay only.** Any node may turn on **Relay only** in Node settings,
which suits support nodes. It then checks what it receives as any node
does (signatures, blocked words and authors, the rate of new posts per
author, deletions it knows) and passes new posts, interactions,
deletions, and searches on to its other neighbors, but keeps nothing from
other nodes: it stores no history, answers searches only with its own
posts, and does not keep or show the results of its own searches.
Turning it on deletes, after a confirmation, every post, text, event,
deletion, public key, and notification arrival of other nodes that the
node keeps; a backup restored while it is on keeps none of them either.

History crosses it by forwarding requests. In memory only, it remembers
the post and event IDs (deletions included) that each connected neighbor
offers, from its catalogs and gossip, and forgets them when the neighbor
disconnects. Its catalogs offer, besides its own records, up to 10,000
IDs of each kind that its other neighbors offer, and when a neighbor
offers IDs that no other neighbor offered, it sends them to the others
as catalogs. When a neighbor asks for a record it does not keep, it asks
a neighbor that offers it, never the requester, with a new `request_id`
for posts; when that neighbor answers, the relay verifies the record,
applies its own moderation, sends it to every neighbor waiting for it,
and forgets it. Posts go on as `POST_DATA` and events and deletions as
`GOSSIP_EVENT` with the author's key, at the maximum hop count; a
neighbor's own event, which arrives as a direct interaction message, is
sent on the same way. If the holder says the post is missing, does not
answer within 8 seconds, or leaves, the relay asks the next holder, up
to 3; then it answers `POST_NOT_FOUND`, and an event request simply
lapses. At most 2,000 records are awaited at once. The messages are
those of version 5: other nodes need not know that a neighbor relays.

Only these IDs and pending requests, and the bounded in-memory sets of
recently seen IDs and of search paths that every node keeps, remain. The
node keeps its connectivity role: nodes that reach each other only
through it exchange new records, history, interactions, deletions, and
searches. A record reaches a node only while some node that keeps it is
online and connected to the relay: posts stay available while their
authors are offline only if other nodes keep copies. The relay learns,
while its neighbors are connected, which records they hold and request,
and keeps none of it. Its operator holds no copies of other people's
posts, which removes most of a host's legal duties
(`docs/DEPLOYMENT.md`); it still processes what passes through it.

## 9. Discovery, bootstrap, and signaling

### 9.1 Bootstrap servers

Any volunteer may run a compatible server. A client may know about
multiple servers.

A bootstrap server provides an initial list of available nodes; receives
and distributes node announcements; may exchange lists with other
servers if implemented; and is not an authority over content,
identities, or moderation.

Do not require global synchronization between servers. The network must
continue operating even if servers do not share a database.

### 9.2 Bootstrap also serving as signaling

The same service may provide bootstrap and signaling functions. These
are logically distinct functions, but may share a process, VPS, and
implementation.

-   **Bootstrap:** helps discover nodes and servers.
-   **Signaling:** forwards WebRTC negotiation messages between nodes.
-   **STUN/TURN:** facilitates network connectivity and may be run by a
    specialized service, such as Coturn.

The first version may combine bootstrap and signaling on the same
volunteer server. Do not assume STUN/TURN is the same function or that
the signaling server knows the final data path.

#### 9.2.1 Initial signaling service

The first signaling service is a small, independent Node.js process. It
keeps only active WebSocket presence in memory and forwards negotiation
messages. It does not persist announcements, SDP, ICE candidates, or post
content. A server keeps one connection per node and closes an older
one with code 4002 when the same node connects again. A site may refuse
nodes its operator lists, each until a date (by default 90 days, for
nodes with signs that a child uses them; `server/denied-nodes.js`): it
closes their connection with code 4003, and neither suggests them as
candidates nor passes signals to or from them. The list keeps only node
IDs and dates. Browser tabs of
one profile share the node identity, so only the tab that holds a Web
Lock runs the network; other tabs wait and take over when it closes. A deployment may place it behind a TLS-terminating reverse
proxy; remote browser clients must use WSS. The development server binds
to loopback by default. If a reverse proxy is trusted for client IPs, it
must replace (not append to) `X-Forwarded-For`, and the service must be
explicitly configured to trust that header.

All WebSocket messages use a strict JSON envelope:
`{protocol: "vanilla", version: 3, type, payload}`. Signaling version 2
added server key proof and version 3 adds node presence for federation
(Section 9.8); each is incompatible with the one before, so servers and
clients must be upgraded together. Reject duplicate
property names, binary frames, unknown message types, unsupported
versions, and fields outside each message schema. The maximum frame is
64 KiB. Availability is an ephemeral presence view of authenticated,
currently connected node IDs; it is not a signed or durable node
announcement. A disconnected target's negotiation message is discarded
and the sender receives an unavailable response.

Authentication proceeds as follows:

1. The client sends `AUTH_INIT` with its claimed `node_id`, Base64url
   public key, and a fresh random 32-byte `client_nonce`.
2. The server generates a cryptographically random 32-byte nonce and
   sends a `CHALLENGE` whose payload is a signed `SIGNAL_SERVER_AUTH`
   envelope containing exactly `server_id`, the server `public_key`,
   `node_id`, `client_nonce`, and `nonce`. The challenge is bound to that
   WebSocket, expires after 60 seconds, and can be used once.
   Each server has its own Ed25519 identity, stored by the operator in a
   key file outside version control. `server_id` is `sha256:` plus the
   lowercase hexadecimal SHA-256 of the server public key, the same format
   as a `node_id`. The client verifies that `server_id` matches the key,
   that the signature is valid, and that `client_nonce` is the one it
   sent; this proves the endpoint holds the server key. If the client has
   a configured `server_id`, the proven ID must match it. Otherwise the
   client accepts the proven server and pins its ID for later connections
   (trust on first use). For remote deployments, WSS/TLS still
   authenticates the endpoint's domain.
3. The client signs the JCS/Ed25519 envelope of type `SIGNAL_AUTH`; its
   payload contains exactly `server_id`, `node_id`, and `nonce`. The
   signature uses the identity and envelope rules in Section 11. The
   client returns it in `AUTH_RESPONSE`.
4. The server verifies the signature against the public key from
   `AUTH_INIT`, verifies `node_id` is SHA-256 of that public key, and
   binds the authenticated socket to the identity. `AUTHENTICATED`
   carries the server's signed announcement (Section 9.4). The authentication
   must complete within 10 seconds of opening the socket. A challenge
   from one socket is never valid on another socket.

The initial wire schemas are `AUTH_INIT`, `CHALLENGE`, `AUTH_RESPONSE`,
`AUTHENTICATED`, `NODE_LIST`, `NODE_AVAILABLE`, `NODE_UNAVAILABLE`,
`SIGNAL`, `SIGNAL_UNAVAILABLE`, `PING`, `PONG`, and `GOODBYE`. SDP
signals contain an `offer` or `answer` description; ICE signals contain
one candidate. Early ICE candidates that arrive before an offer are held
in client memory only, for at most 10 seconds, up to 16 candidates per
sender and 8 pending senders. No connection data is written to local or
server storage.

Unauthenticated sockets cannot send signaling. The initial service
settings are: at most 5 unauthenticated sockets per source IP; a token
bucket of 10 messages per second with a burst of 20 per socket; a
120-second inactivity timeout checked with WebSocket heartbeats; a
64-KiB frame limit; SDP descriptions up to 48 KiB; ICE candidates up to
4 KiB; at most 512 simultaneously authenticated nodes per server; and a
256-KiB outbound buffered-data ceiling per socket. These are initial
server settings, not protocol constants. Operators may choose stricter
values; deployments must retain hard bounds and validation.

Only `offer`, `answer`, and `ice` signals are forwarded, addressed by
target `node_id`. The server derives the sender ID from the authenticated
socket rather than trusting a sender field. Messages to offline nodes
are not queued. SDP and ICE are visible to the signaling server, so
clients must disclose this privacy implication. The server may share a
process with bootstrap in a later step, but this phase does not make it a
mandatory content server.

### 9.3 Node announcements

An announcement should contain only relatively stable information, for
example: `node_id`; public key; protocol version; published interests
(up to 10); availability indication; reference to the selected signaling
server and a mechanism/address for forwarding messages to the node; and
update time and expiration.

Announcements must be signed by the node. The forwarding/token mechanism
must prevent a third party from impersonating the recipient. Tokens must
not be unprotected, reusable permanent credentials.

Announcements are temporary and need renewal. `last_seen` is only an
indication; actual availability must be tested.

The initial `node_announce` record is a signed envelope whose payload
contains exactly `node_id`, `public_key`, `protocol_version` (of the peer
protocol), `interests` (the owner's normalized interests), `server_ids` (the 1 to 8
signaling servers the node is connected to), `issued_at`, and
`expires_at`. An unexpired announcement is the availability indication.
It lasts one hour and is renewed halfway through or when the servers
change, at most once per minute; receivers reject lifetimes over two
hours. Nodes keep up to 256 unexpired announcements in memory, ignoring
new nodes when full. Any node in the network can learn from an
announcement that its author is online and which servers it uses.

### 9.4 Bootstrap server announcements

Nodes may replicate, at least partially, announcements for bootstrap
servers they know about. This helps the network discover alternatives
when some servers disappear.

A server announcement should include the server identity/public key; one
or more addresses (domain or IP, port, and protocol); version and
capabilities; issue and expiration dates; and a digital signature.

The initial `bootstrap_announce` record is a signed envelope whose
payload contains exactly `server_id`, `public_key`, `endpoints` (1 to 8
unique `wss://` URLs, or `ws://` on loopback only), `signaling_version`,
`capabilities` (`["signaling"]`, plus `"stun"` for a site that answers
STUN; Section 10), `site_url` (the address of
the server's Vanilla site, or `null` for a signaling-only server; Section
9.7), `issued_at`, and `expires_at`. The server issues a 24-hour announcement and renews it
halfway through; receivers reject lifetimes over 7 days, records issued
more than 5 minutes in the future, and expired records. Operators set
public endpoints with `VANILLA_SERVER_PUBLIC_URLS`; a server listening on
a non-loopback address must set them.

A node must not trust a server merely because another node announced it.
It should verify the signature and test availability directly. Avoid
duplicates and mass announcements of fake servers.

The client saves up to 32 servers locally with their URL, pinned server
ID, source, last successful connection, and consecutive failures. It
keeps up to `maxServers` connected at once, tries the remaining servers
when one fails, and retries failures with backoff of up to 30 seconds. A
second URL for a server already in use is kept only as a fallback. All
signals of a WebRTC negotiation use the server that carried its offer,
and signals about that peer from another server are ignored, because a
signaling server vouches for the sender of each signal it forwards.

Signaling-only servers learned from other nodes are kept as a reserve,
pinned to the announced server ID, and contacted only while every other
server is down or the node has had no neighbors for 30 seconds; this
limits which servers learn the node's IP address. Vanilla sites (Section
9.7) are different: they are used like the owner's servers, after them
and in an order drawn once per page, up to `maxServers` in all. An isolated node tries
first the servers named in node announcements (Section 9.3). An
announcement proves who issued it, not that the server is reachable.
Endpoints on loopback or private networks are ignored unless the node is
itself connected to a local server that its owner chose. A removed server
is not rediscovered. When the list is full, a new server replaces only a
discovered server that failed at least five times. Expired announcements
are not relayed, but their servers remain candidates of last resort.

The initial list may come from: (1) the application distribution; (2)
already connected nodes; or (3) manual configuration or import. The
built-in list is only a starting point, not a permanent authority.

### 9.5 Offers and ICE are not permanent announcements

Do not include a reusable SDP offer in a node's permanent announcement.

An offer is specific to a WebRTC negotiation, contains parameters and
ICE credentials, and may become stale. ICE candidates are particularly
sensitive to network changes, NAT, ports, and ICE restarts.

When A wants to connect to B: (1) A obtains B's current announcement.
(2) A discovers the signaling server from the announcement. (3) A
creates an independent `RTCPeerConnection`. (4) A generates an SDP
offer. (5) A sends the offer to the signaling server, addressed to B.
(6) The server forwards the message to B. (7) B generates and returns an
answer. (8) A and B exchange ICE candidates (Trickle ICE recommended).
(9) ICE selects the path; DTLS/SCTP establishes the `RTCDataChannel`.

Each connection between two nodes requires its own negotiation. An offer
must not be reused to create multiple independent connections.

### 9.6 Failures and recovery

If a node or server stops responding, mark its availability
uncertain/expired; try other known candidates or servers; request
updated lists from neighbors; continue using established connections
when possible; renew announcements; and discover new participants.

Already connected nodes may continue exchanging content even if the
bootstrap/signaling server disappears. New connections will require
finding another signaling path.

### 9.7 Vanilla sites

A **Vanilla site** is a server that people open in a browser: an HTTPS
address, such as `https://vanilla.example.org/`, that serves the web app
and runs the signaling service at that same address. Volunteers may run
any number of sites, and the network keeps a list of them so that people
can reach Vanilla through another site when one disappears. Sites are
the servers this list is made of; the Network panel's signaling servers
come from them, and adding a signaling server by hand remains possible
for testing and advanced use.

A site's announcement is its server announcement (Section 9.4) with
`site_url` set to the site address: an `https://` origin with no path,
query, or credentials, or `http://` on loopback for development. Every
signaling endpoint of a site must use the site's host, so the proof that
an operator controls the site also covers its endpoints. Every server
publishes its current announcement at
`/.well-known/vanilla-server.json`, readable from any origin.

**Registration.** The main page links to a registration page ("Register
your server here") where anyone may submit the address of a new site.
The server that receives it fetches the announcement from that address
and approves the site automatically when the signature is valid, the
announcement has not expired, and its `site_url` is the submitted
address. This proves control of both the key and the domain. No person
or project key approves sites, and no server is an authority over the
list. Because a server fetches addresses supplied by strangers, it
accepts only `https` addresses whose host is a public domain or address,
limits the time and size of each fetch and the frequency of
registrations, and bounds the number of sites it keeps.

The registration page is `/register`, a separate page that does not start
a node. It submits `POST /api/sites` with `{"url": …}` to the site it is
served from; `GET /api/sites` lists the site's own announcement followed
by the sites it approved. The initial settings are: only public unicast
addresses, checked when connecting so that DNS cannot redirect the fetch
afterwards; no redirects; a 10-second timeout and an 8-KiB response limit;
at most 4 checks at a time; 5 registrations per client IP per hour; and
at most 10,000 sites (256 before federation), one entry per server key
and per address, kept in a file next to the server key. `GET /api/sites`
lists the site's own announcement and up to 256 random approved sites. A site may approve sites on loopback only
when its operator enables that for development.

When a site approves a new site, it introduces itself by registering its
own address there, so that both learn each other. Once an hour (first a
minute after starting), each site runs a maintenance round: it checks
again, by fetching their own announcements, up to 16 sites not checked
for 12 hours or whose last check failed; it drops a site without a
successful check for 7 days; and it reads the lists (`GET /api/sites`) of
up to 4 random working sites. A listed site that is not known yet is
only a hint: up to 16 of them per round must each prove their own
address before they are stored, and each newly stored site is introduced
to as well. A full list makes room only by dropping a site that failed at
least 3 checks in a row, so invented sites cannot push out working ones.

**Propagation.** Each server stores the sites it approved, exchanges its
list with other sites, and checks each site's own announcement before
accepting it, so it never relies on another server's word. It checks
known sites again periodically and drops those that stay unreachable.
A node reads the list of the site its page is served from
(`GET /api/sites`) when a server first connects and then every hour,
and nodes relay site announcements to one another as they relay other
server announcements. A node verifies each signature and, as in Section
9.4, tests a site by connecting to it. It connects to its own site and
to other sites, up to `maxServers` (3 by default) servers in all: nodes
of different sites meet on the sites they share, so the sites form one
network instead of islands. The cost is that each node reveals its IP
address to two or three sites instead of one.

**Limits of the proof.** Browsers keep each site's data apart, so the
same person on two sites runs two different nodes, each with its own
identity; moving an identity between sites uses an encrypted backup.
The signature proves who controls a site, not that the site serves an
honest copy of the app: a site could serve code that reads its users'
keys. The list of sites must say so.

### 9.8 Federation of sites

The network belongs to the nodes. Sites exist for redundancy: they must
not split the nodes into islands, and the site a person opened must not
decide whom their node meets. Sites therefore **federate**: they link to
one another, tell each other which nodes are present, and forward
signaling between them, so that every node can reach every other node
whichever site each one uses. Nodes choose neighbors mainly by affinity
(Section 8) among nodes of the whole network. Federation carries only
presence and connection setup data; sites still store no posts, events,
or identities. This section is implemented in Phase 9.

**Links.** Each site keeps authenticated WebSocket links with other
sites from its registry (Section 9.7), at most 256 at a time, inbound
and outbound together. It dials random sites while it has fewer, accepts
links from approved sites while it has room, and replaces a lost link
with another random site. Both sides prove their server keys with signed
challenges, as nodes and servers do (Section 9.2.1). Because a site's
signaling endpoint is on the site's own host, a successful link also
proves control of the site and counts as a successful check. A site may
keep thousands of approved sites in its registry (initially 10,000);
those without a link are checked by HTTP as before, up to 64 per round,
and a site without a successful check or link for 7 days is dropped.

Links use a WebSocket at `/federation` on the site's address. Linking
must finish within 10 seconds; a site accepts at most 4 pending links per
IP address and dials at most 8 sites at a time, every 30 seconds while it
has room. A site that cannot be linked is tried again after 10 minutes,
doubling up to 6 hours; a lost link is replaced by another site, and the
same site is dialed again only after 30 seconds. When two sites dial each
other at the same time, both keep the link dialed by the lower server
ID. A link may also refresh the stored announcement of the linked site.
`VANILLA_FEDERATION_MAX_LINKS` can lower the limit of 256 links.

**Link lists.** Each site tells its linked sites which sites it is
linked to (at most 256 IDs) and updates them when links change. A site
can then reach any site it is linked to directly, and any site linked to
one of its neighbors through that neighbor: at most two hops. With 256
random links per site, two hops reach nearly every site of a network of
tens of thousands of sites.

**Presence.** A node gives each of its servers its signed node
announcement (Section 9.3) with the signaling message `ANNOUNCE`, and
renews it when it changes or before it expires; a server that connects
later receives the current one. A server accepts it only from the authenticated node it names
and only if it lists that server in `server_ids`. Each site tells its
linked sites which nodes are present on it, with their announcements, and
when they leave. A site accepts a node as present on a linked site only
while the node's own signed announcement lists that site, so no site can
claim to host a real node that does not use it. Presence learned through
a link ends when the link closes, when the node leaves, or when its
announcement expires. Each site accepts at most 512 present nodes per
linked site and keeps a bounded directory of other sites' nodes
(initially 20,000), dropping random entries when full. Presence travels
one hop only; nodes and sites never store it.

**Forwarding.** A node sends an offer, answer, or ICE candidate to a node
on another site through its own server, as it does for a node on the same
server, and may add the target's servers from the target's signed
announcement. The server delivers it to the target's site directly, or
through one linked site that is linked to it; the answer returns the same
way, because the target's site remembers for a short time which site the
origin node signaled from. Each forwarded message names the origin site and node and carries a
hop count, and messages are never forwarded more than two hops. Nodes
still authenticate each other end to end with `HELLO` (Section 11), bound
to the encrypted channel, so a site that alters or invents signals can
prevent a connection but cannot impersonate a node. All signals of one
negotiation still pass through the node's server that carried the offer.

**Candidates.** A node asks its server for neighbor candidates. The
server answers with up to 32 signed node announcements from its own nodes
and its directory, excluding nodes the request names as already
connected: about half with the highest affinity to the requesting node's
announced interests and the rest chosen at random, for exploration. The
node verifies each announcement and chooses with its own policy
(Section 8). The server only suggests; it cannot connect two nodes that
do not choose each other. A node also chooses among the nodes whose
announcements it learned from its neighbors (Section 9.3), which may be on
sites its servers reach only through a linked site; this is how nodes of
sites that are not linked meet. A node of another site that cannot be
reached is not tried again for 10 minutes, unless a server suggests it.

**Who starts a connection.** Either node may start a connection to a
candidate it chose. When two nodes start connections to each other at the
same time, the one started by the lower `node_id` is kept and the other
is closed.

**What sites learn.** Linked sites learn which nodes are present on each
other and their announcements, which are already public. They do not
exchange IP addresses, but a site that forwards an offer or ICE candidate
sees it, as the node's own server does, and that can include the node's
IP addresses. A node's IP address is therefore visible to its own servers
and to the sites that forward its negotiations.

**Limits.** Each link has a message rate and size limit like a node's
socket. A site that floods its links, announces more than 512 nodes, or
forwards invalid messages loses the link. Registration stays open, so a
malicious site can still announce invented nodes up to these limits;
nodes test every candidate by connecting to it.

Federation adds signaling version 3 (presence, candidates, and
forwarding) and a site-to-site protocol, both documented in
`docs/PROTOCOL.md`. Version 3 is incompatible with version 2: sites and
clients must be upgraded together.

## 10. WebRTC and transport

The primary P2P transport is WebRTC DataChannel, carrying textual or
serialized application messages.

The first implementation must support a connection between two browsers;
use `RTCPeerConnection` and `RTCDataChannel`; use signaling over
WebSocket on HTTPS/WSS; implement offer, answer, and ICE candidate
exchange; configure STUN servers; and allow TURN as a configurable
fallback.

Direct connections will not always be possible. TURN relays traffic and
consumes resources; do not promise direct connectivity on every network.

**STUN on every site.** Browsers hide their local addresses behind
`.local` names, so without STUN two nodes on different networks offer no
address the other can reach. The Phase 2 client nevertheless shipped
with no STUN server, to avoid a public provider, and this went unnoticed
because every test ran on one machine; the first real site showed it
(December 2026). The approved decision: each site answers STUN Binding
requests (RFC 5389) on UDP port 3478 of its own host and announces the
`stun` capability; a node uses the STUN servers of up to two connected
sites that announce it, then any STUN/TURN entries its owner adds. No
public STUN provider is built in, though an owner may add one, knowing
that it sees the node's IP address; and the project runs no TURN for now:
TURN relays all the traffic of a connection, and its credentials, which a
browser app cannot keep secret, invite abuse. Support nodes (Section 8),
which have public addresses, are the fallback for nodes that cannot
connect directly. A site's STUN server sees only the IP addresses that
the site already sees through signaling. With STUN, a node offers its
public IP address to the peers it negotiates with, as any direct
connection requires.

Browsers may suspend tabs, close processes, or remove local data. The
network must not depend on any node always being online.

## 11. Application message protocol

### 11.1 Serialization

**Initial decision:** application records and protocol messages use
JSON, encoded as UTF-8. Data that is signed or hashed uses the JSON
Canonicalization Scheme (**JCS**, RFC 8785).

JCS is used to ensure that different implementations produce identical
bytes for the same JSON data. Follow RFC 8785 exactly; do not implement
an ad-hoc key sorter or assume ordinary `JSON.stringify()` is
sufficient. JCS does not perform Unicode normalization, so text
normalization must happen before content identifiers are computed. [RFC
8785](https://www.rfc-editor.org/rfc/rfc8785.html)

Protocol rules:

-   Reject duplicate object property names, invalid Unicode, unknown
    mandatory fields, and values outside the defined schema.
-   Do not use `undefined`, `NaN`, or infinities.
-   Represent identifiers, public keys, signatures, hashes, and binary
    data as strings.
-   Represent integers that may exceed the exact IEEE-754 safe-integer
    range as decimal strings.
-   Use UTC RFC 3339 strings for human-readable timestamps. Timestamps
    are informational and must not be treated as trusted ordering
    authority.
-   Include `protocol`, `version`, and `type` fields in every signed
    payload.
-   For a signed record, construct the unsigned object containing
    `protocol`, `version`, `type`, and `payload`; canonicalize it with
    JCS; encode the canonical JSON as UTF-8; then create a detached
    Ed25519 signature over those bytes. Store the signature separately
    in the outer record. The signature field is not included in the
    signed bytes.
-   Encode Ed25519 public keys, private seeds, and signatures as
    Base64url without padding. `node_id` uses the format defined in
    Section 4. `content_id` uses the CID format defined in Section 5.

Example logical envelope (illustrative; exact schemas are defined in
code and protocol documentation):

``` json
{
  "protocol": "vanilla",
  "version": 1,
  "type": "post",
  "payload": {
    "post_id": "UUID",
    "content_id": "bafy...",
    "author": "sha256:...",
    "answer_to": null
  },
  "signature": "BASE64URL_SIGNATURE"
}
```

The signature is calculated over the JCS UTF-8 representation of the
object without the `signature` property. Do not sign a JSON string that
includes the signature itself.

### 11.2 Initial message types

Suggested initial types:

-   `HELLO`: introduction and capability negotiation.
-   `NODE_LIST`: list of known node announcements.
-   `BOOTSTRAP_LIST`: list of known bootstrap servers.
-   `BOOTSTRAP_ANNOUNCE`: bootstrap server announcement.
-   `POST_CATALOG`: metadata for available posts.
-   `POST_REQUEST`: request for one or more posts.
-   `POST_DATA`: post content and metadata, including first-class
    replies.
-   `POST_NOT_FOUND`: a correlated response that the requested post is
    not available from this node.
-   `POST_ANNOUNCE`: announcement of a new post.
-   `LIKE_EVENT`: like event.
-   `CLEAR_EVENT`: clears the author's current like/flag choice.
-   `SHARE_EVENT`: share event.
-   `FLAG_EVENT`: flag event.
-   `INTERESTS`: interests published by the node. The initial
    implementation sends them in node announcements instead.
-   `PING` / `PONG`: activity check. When a connected node leaves every
    signaling server known to this node and comes back, this node sends
    `PING` and closes the connection if nothing arrives within three
    seconds, then reconnects at once. A browser that closed abruptly
    leaves no DataChannel close, and ICE would take about 15 seconds to
    notice.
-   `GOODBYE`: voluntary connection shutdown.
-   `SEARCH_REQUEST` / `SEARCH_RESULT`: a search of post texts with a hop
    limit, and its results (Section 11.5).

A reply is a `POST_DATA` record with a non-null `answer_to` field; it is
not a separate `REPLY_EVENT`.

Peer messages use a strict version-5 JSON envelope over the WebRTC
DataChannel. Version 4 adds search (Section 11.5), and version 5 post
deletion (Section 11.6). Each version is
incompatible with earlier ones: an older
client rejects the envelope and closes the DataChannel. `HELLO` contains
`node_id`, `public_key`, and `proof`; the
receiver derives the ID from the key and requires it to match the node
named by the signaling server. `proof` is a signed `peer_hello` envelope
whose payload contains exactly `node_id`, `peer_node_id`, `fingerprint`,
and `peer_fingerprint`: the sender and receiver IDs and the DTLS
certificate fingerprints in the sender's and receiver's SDP. Each
fingerprint is a lowercase hash name, a space, and uppercase hexadecimal
bytes separated by colons; several are sorted and joined by commas. The
proof binds the node key to this connection, so a signaling server cannot
impersonate a node or relay its proof. A peer that has not authenticated
within 45 seconds is disconnected.
`NODE_LIST` carries 1 to 8 signed `node_announce` records of up to 4 KiB
each. Nodes send those they know after `HELLO` and forward one when it
is at least one minute newer than the one they hold.
`BOOTSTRAP_LIST` carries 1 to 8 signed `bootstrap_announce` records of up
to 4 KiB each. Nodes send the unexpired announcements they know after
`HELLO`, and forward one to other neighbors when it is new to them or at
least one hour newer than the one they hold. After that check, peers exchange batches
of up to 256 post IDs with `POST_CATALOG` and event IDs with
`EVENT_CATALOG`. Each requests missing IDs in `POST_REQUEST` or
`EVENT_REQUEST` batches of up to 16. The client automatically requests
all missing history in this phase. `POST_DATA` carries a signed post and
its text. When relaying a received post, it also carries the original
author's public key; receivers derive the author node ID from that key
before verifying the post signature. `POST_REQUEST` includes a random
UUIDv4 `request_id`; `POST_DATA` echoes it and includes a `hop_count`,
while `POST_NOT_FOUND`
includes it together with the missing `post_id`. A requester ignores
responses for unknown request IDs. A post page whose post is not stored
searches other nodes for it in rings instead (Section 11.5).
`LIKE_EVENT`, `FLAG_EVENT`, `CLEAR_EVENT`, and `SHARE_EVENT` carry an event signed by
the sender. A node answers `EVENT_REQUEST` for another author's event with
`GOSSIP_EVENT`, which includes the author's public key, at the maximum hop
count so that it is not forwarded. Posts,
text, and events travel directly over the DataChannel and never through
the signaling server. Duplicate IDs with identical records are ignored;
conflicting records are rejected. WebRTC messages are limited to 64
KiB, outbound buffering to 256 KiB, and inbound and outbound messages
to 200 per second per connection. The outbound rate applies when frames
leave the send queue. Inbound frames are processed in order at up to 200
per second; because an ordered DataChannel can deliver a backlog at once
after packet loss, frames above that rate wait in a bounded inbound queue
of at most 400 messages and 512 KiB per connection. Overflowing either
bound closes the DataChannel. History synchronization is paced; the
client offers up to 10,000 records of each kind.

Phase 4 permits up to the local `maxConnections` setting (default 10,
range 1--50). The client keeps currently available signaling nodes as
candidate neighbors, tries additional candidates when capacity is
available, and cools a failed candidate down for five seconds before
retrying it. A node that reaches its local connection limit ignores new
incoming offers. Catalogs are exchanged separately with every connected
neighbor and missing records are requested in bounded batches.

`GOSSIP_POST` and `GOSSIP_EVENT` forward newly published or received
records to connected neighbors other than the sender. The origin starts
with `hop_count: 1`; each relay increments it, and a record is not
forwarded beyond five hops. Each browser keeps a bounded, in-memory set
of 20,000 recently seen record IDs to stop loops. Gossip frames carry the
original author's public key and are verified before storage or relay.
History responses use the maximum hop count and are not gossiped again;
catalog exchange remains the recovery path for requested history.
All older peer clients must be upgraded before they can connect to
version-5 clients. Signaling messages and signed post/event envelopes
remain at their separately defined protocol versions.

### 11.3 Initial signaling recipient authentication

The initial signaling server authenticates a connected node by proof of
possession of its Ed25519 private key:

1.  The client opens a WSS connection and sends its `node_id` and public
    key.
2.  The server sends a fresh random challenge.
3.  The client signs a challenge containing the server-provided nonce
    and protocol context.
4.  The server verifies the signature and verifies that `node_id` is the
    SHA-256 identifier derived from the supplied public key.
5.  The server binds the authenticated WebSocket connection to that
    `node_id`.
6.  Signaling messages are addressed to a target `node_id`; the server
    forwards them only to the active authenticated connection for that
    identity.

The challenge must be single-use and expire quickly. Rate-limit
connection attempts and failed challenges. Signaling servers route
negotiation messages; they do not become authorities over application
identity or content. SDP and ICE information is visible to the signaling
server, so document this privacy implication. The server must not accept
a client-supplied `node_id` as proof of identity without challenge
verification.

### 11.4 Initial event conflict rule

For the first implementation, each author has one like/flag
interaction-state stream per target post. Each `like_event`,
`flag_event`, or `clear_event` carries a monotonically increasing
`revision` within that stream and a unique event ID. The active update
is the event with the greatest revision; if two valid
events have the same revision, choose the lexicographically greatest
event ID as a deterministic tie-breaker. Keep the signed event history;
do not delete superseded events. Wall-clock timestamps are not used to
resolve conflicts.

This is a deliberately simple eventual-consistency rule. It does not
prevent a node identity copied to multiple devices from producing
competing updates, but all nodes can converge on the same selected event
once they have received the same event set. Revisit if real-world
testing exposes problems.

Like and flag records are signed envelopes named `like_event` and
`flag_event`; a withdrawal is a `clear_event`. Their payloads contain `event_id` (UUIDv4),
`target_post_id`, `author`, positive safe-integer `revision`, and
`created_at` (UTC RFC 3339). A flag also contains a `category` from the
initial set `hate_speech`, `misinformation`, `spam`, `harassment`,
`illegal_content`, or `other`. Each author has one stream per target
post across like, flag, and clear events. Clicking the active Like or
Flag creates a higher-revision `clear_event`; switching choice creates
a higher-revision Like or Flag event. A selected clear event contributes
no like or flag to the counts. Counts include only the selected latest
event for each author and target.
Share records are signed `share_event` envelopes with an event ID,
target post ID, author, and UTC creation time. Each successful copy of a
post link creates a separate share event; copies do not supersede one
another or change the author's like/flag choice. Counts include each
distinct share event. Retention treats the sum of likes and shares as
its positive interaction count.

### 11.5 Search

A node searches the text of posts: first those it stores, then those of
other nodes, by asking its neighbors, which ask theirs, up to a hop
limit. There is no search index and no server in the search: servers and
sites never receive queries or results. This section is implemented in
Phase 10.

**Interface.** Every page has a search field. A search opens
`/search#q=<terms>`; the terms are after `#`, which browsers never send
to the site, so the site that serves the app does not learn what is
searched. The results page shows the field with the terms, then the
matching posts, newest first, as they arrive. Local results appear at
once.

**A post by its ID.** A post page, `/posts/{post_id}`, whose post is not
stored on the node searches other nodes for that ID in the same rings,
and stops growing them once the post is found. A node that holds the post
answers with it and up to 9 of its newest stored replies. When the post is
not found, the not-found page offers **Search further**. Before a peer is
connected, the page waits up to 15 seconds for one, or does not wait when
automatic connection is off.

**A node's posts.** A node page, `/nodes/{node_id}`, shows the posts of that
author stored on the node at once. When the author is a connected
neighbor, its posts arrive with the exchange of catalogs, and nothing is
searched. Otherwise the page searches other nodes for posts by that author
in the same rings, stopping at 20 stored posts by the author, and offers
**Search further**. The author, when it is reached, answers like any other
node: with up to 10 of its newest posts. The node never connects to the
author directly for this, which would reveal both addresses. When the
search ends, **Older posts** searches again for posts by the author
created before the oldest one stored, with `before` set to that post's
`created_at`; this page is enough with 10 of them. The button stays while
each page finds any. Posts from earlier pages stay protected from cleanup
while the page is open. `created_at` is the author's own clock, so pages
follow the author's order; a post with exactly the same time as the
oldest one stored may be skipped.

**Results are checked.** The searching node keeps only results that fit its
search: the terms, the post or a reply to it, or the author. Another node's
answer is not trusted to fit.

**Matching.** A query has at most 64 UTF-16 code units and 8 terms
separated by spaces. Queries and post texts are compared after the
normalization used for blocked words (Section 7): compatibility forms,
letter case, invisible characters, and spacing are ignored, and so are
the accents of Latin letters, with `ø`, `ł`, and `đ` read as `o`, `l`,
and `d`: `cafe`, `Café`, and `CAFÉ` match each other. Marks of other
scripts are kept, since in Devanagari or Thai they are vowels and
Cyrillic `й` is not `и`. Vietnamese words that differ only by tone then
match each other, a known limitation. A post matches when its text
contains every term.

**Hashtags.** A hashtag is `#` followed by letters, marks, digits, or `_`,
not preceded by one of those. A term that is a hashtag matches only that
whole tag, so `#art` does not match `#artificial`; `art` matches both.
Hashtags in a post's text link to a search for them,
`/search#q=%23<tag>`. The link is built with DOM elements and text nodes,
so a post's text is never read as markup. Like other terms, `#cafe`
matches `#café`.

**Hop limit.** The owner sets the search distance in Node settings: 1 to
6 hops, 3 by default. The protocol ceiling is 6: a node rejects a query
with a higher limit, whatever the sender's setting. A search grows in
rings: the node asks its neighbors with a limit of 1, then 2, and so on
up to its setting. Each ring waits for answers for a few seconds; the
next ring starts only if the search has fewer than 20 results by then.
There is no message to stop a ring already under way: it ends by its hop
limit. The searching node shows every matching post it stores, and keeps
at most 50 posts found on other nodes per search, ignoring the rest.
Results are counted once per post ID, after the node's own moderation. At the end of the
results, **Search further** runs one more ring, up to the ceiling. Most
searches end close and cheap; only rare terms travel far. With 10
neighbors per node, 4 or 5 hops can already reach tens of thousands of
nodes, which is why the default is low.

**Queries.** `SEARCH_REQUEST` carries a random UUIDv4 `search_id`, the
query, and `hop_limit`. Each ring uses a new `search_id`. A node handles
each `search_id` once: it answers from the posts it stores and, when
`hop_limit` is above 1, forwards the query with `hop_limit - 1` to its
other neighbors. A query that arrives again by a shorter path, with a
higher limit, is forwarded again but not answered again. A node accepts
at most 10 queries per minute from each neighbor and ignores the rest,
and its owner's own searches start at least 5 seconds apart.

**Results.** Results return along the path of the query: each node
remembers for 30 seconds the neighbor a `search_id` came from.
`SEARCH_RESULT` carries the `search_id` and 1 to 10 posts, each with its
signed record, text, and the author's public key. A node answers with at
most 10 posts, the newest that match, and forwards at most 50 posts per
`search_id`. Relays and the searching node verify every signature, so a
node on the path cannot alter or invent posts, though it can withhold
them. The searching node applies its own moderation (blocked words and
authors, Section 12) before showing a result, and keeps accepted posts as
temporary received posts (Section 6.1). A post the node deleted before is
accepted again, because its owner searched for it.

**Privacy.** A query reveals its terms to every node it reaches, and its
results to the nodes on the path back. A neighbor that receives a query
with the highest limit can guess that the sender started it. Search
offers no anonymity, and the interface must say so. Hiding the origin
(for example, by lowering the limit at random) is left for later.

**Compatibility.** A `SEARCH_REQUEST` carries exactly one of `query`,
`post_id`, or `author`, and `before` only with `author`. The new messages raise the peer protocol to version 4,
incompatible with version 3, as before: nodes must update together.

### 11.6 Deleting a post

An author may delete their own post. Deletion is best effort: it reaches
the nodes that connect, now or later, but a node that is modified, or that
never connects again, keeps its copy. The interface asks for confirmation
and says so.

**Record.** A `delete_event` is a signed envelope whose payload contains
exactly `event_id` (UUIDv4), `target_post_id`, `author`, and `created_at`.
It is not an interaction: it has no revision and is never counted. It
applies only to a post whose `author` is the event's author, so no node
can delete another node's post.

**Effect.** A node that receives a valid deletion deletes the post, its
text, and every interaction event about it. Replies are other nodes'
posts and stay; a reply whose post was deleted says so instead of linking
to it. A deletion that names a post stored here by another author is
dropped and not passed on. A deletion of a post that is not stored is
kept, so that the post is refused if it arrives later, by gossip, history
requests, or search; it is refused only when its author matches.

**Spreading.** A deletion travels in `GOSSIP_EVENT` like the other events,
and its ID is listed in `EVENT_CATALOG`, so that nodes that were away
receive it when they reconnect; `EVENT_REQUEST` answers it with
`GOSSIP_EVENT` at the maximum hop count, with the author's key.

**Storage.** Deletions are kept apart from events, with the author's key
and the time they arrived. A node keeps all of its owner's deletions and
the 10,000 most recently received from other nodes; when an older one is
dropped, its post could be stored again. A restored backup leaves out
posts deleted since, and keeps the deletions.

**Compatibility.** Peer protocol version 5 adds `delete_event` to the
types that `GOSSIP_EVENT` may carry, and is incompatible with version 4:
nodes must update together.

## 12. Propagation and local moderation

### 12.1 Configuration principle

Operational and policy parameters are configured independently by each
node. The values below are defaults for the initial implementation, not
global network rules. A node may choose stricter limits or different
preferences. Hard protocol safety limits (such as maximum accepted frame
size and schema constraints) must still be enforced by every
implementation and must not be disabled through local settings.

The local application exposes node preferences in a collapsible sidebar
beside the post feed. Its bounded controls use these initial UI ranges:
maximum connections 1--50; affinity share 0--100 percent, with
exploration as the complementary share; temporary storage 0--100 MB;
minimum flags 0--1000; moderation ratios 0--5; retention weights
0--100 percent per factor; and search distance 1--6 hops. These bounds are local interface limits, not
protocol constraints. Settings are stored in IndexedDB and are not
included in encrypted backups. Phase 4 enforces the configured
connection limit, and Phase 6 uses the affinity share to choose
neighbors (Section 8). Moderation
settings are enforced (Section 12), as are retention settings
(Section 6.2).

### 12.2 Local moderation

Moderation is configurable by each node owner. There is no mandatory
global policy.

Suggested initial configurable parameters (experimental defaults, not
protocol constants): `minimumFlags`: 100; `reduceRatio`: 1.1;
`suppressRatio`: 2.0.

Let `F` be the approximate number of known flags, `L` the approximate
number of known likes, and `M` the configured minimum number of flags.

Rules: (1) If `F < M`, propagate normally, with no flag penalty. (2) If
`F >= M` and `F <= 1.1 * L`, propagate normally. (3) If `F >= M` and
`F > 1.1 * L`, reduce propagation. (4) If `F >= M` and `F > 2.0 * L`, do
not recommend to new nodes.

The fourth condition takes precedence over the third. When `L = 0` and
`F >= M`, the post is not recommended.

In the initial implementation, a post with reduced propagation is offered
to each neighbor with a 50% chance, and a post that is not recommended is
omitted from catalogs and gossip but still sent on request. A post with
no flags always propagates normally, and a node always offers its own
posts.

These rules are initial values, not immutable protocol constants. Each
node may configure them independently. Counts are local/approximate
because of eventual consistency.

"Do not recommend" means do not offer the post as a normal candidate to
new nodes; it does not mean deleting content already stored or
preventing a node from choosing to obtain it for another reason.

Flags also affect temporary retention: more flags tend to lower storage
priority. Do not automatically delete own or related content.

Metrics do not prove that a post is false, illegal, or offensive. They
may be manipulated by coordinated groups and multiple identities. Do not
present counts as an objective assessment of truth or content quality.

## 13. Security and abuse

Even a text-only network may face spam and flooding; misinformation,
harassment, and hate speech; impersonation; phishing and scam links;
coordinated manipulation of likes and flags; multiple identities; fake
node/server announcements; malformed, excessive, or repeated messages;
and attempts to exhaust storage, CPU, memory, or bandwidth.

Minimum measures: digital signatures for posts, events, and
announcements; deduplication by identifier; strict schema, size, and
version validation; rate, size, connection, and hop limits; timeouts and
resource limits; do not execute received HTML, scripts, or content;
escape text in the interface; handle external links cautiously; do not
trust counters or metadata sent by third parties; verify server identity
and availability; and allow local blocking of words and authors.

A site sends its pages with a Content-Security-Policy that allows only
the site's own scripts and styles, WebAssembly for the cryptographic
library, and WebSocket connections to any host, since the owner may add
signaling servers; it forbids inline scripts and styles, `eval`, framing
by other pages, plugins, and form posts elsewhere. The policy is a second
line of defense: received text is still inserted as text, never as
markup. The development server does not send it.

Pseudonymity does not prevent Sybil attacks (one person creating many
identities). Do not assume a signature represents one unique person.

## 14. Privacy

-   Do not require civil identity or personal contact details.
-   Do not unnecessarily publish observed IP addresses in catalogs.
-   Inform users that WebRTC/STUN may reveal connectivity information to
    participants and/or involved servers, depending on browser and
    network configuration. With the sites' STUN servers, the peers a node
    negotiates with learn its public IP address (Section 10).
-   Published interests are public on the network; personal filters may
    remain private.
-   Do not send private keys to servers.
-   Avoid reusable signaling tokens or tokens exposed in public
    announcements.
-   Clearly document what each type of announcement reveals.
-   Search queries are visible to the nodes they reach (Section 11.5);
    they never go to servers or sites.
-   Each site serves a privacy notice at `/privacy`: what the site, other
    nodes, and the browser see and keep, that published content is public
    and its copies on other nodes cannot all be deleted, and how to delete
    local data. Each site is run by a different operator, who answers for
    the data reaching its server under their own law (such as the LGPD or
    the GDPR), so the notice shows the operator's details from the site's
    settings (`VANILLA_OPERATOR_*`, served as JSON at `/api/operator`);
    they are shown as given, not verified. The feed shows a short version
    to each node until the owner dismisses it, and a node does not
    connect to signaling servers or other nodes before that, neither
    automatically nor by Connect, because they would learn its IP
    address; a Connect pressed before connects once it is dismissed.
    Vanilla is only for people 18 or older: the short notice says so
    first, and it is dismissed only once the owner confirms their age.
    The node keeps that the age was confirmed, never the age itself.
-   The owner can delete everything the app keeps in the browser for the
    site (the whole local database) from Backup and restore. It does not
    reach copies held by other nodes.
-   `docs/LEGAL.md` records how the code relates to the laws considered
    (LGPD, the ECA Digital, GDPR, the Digital Services Act, and United
    States law), what
    is left to operators, and the known gaps.

## 15. Minimal interface

The first interface must allow users to create or import a node
identity; view `node_id`; publish text; view received posts; reply,
like, and flag; configure up to 10 interests; configure blocked words;
configure moderation parameters; configure the temporary storage limit;
search post texts on this node and on the network (Section 11.5);
view neighbors and connection status; configure/manage bootstrap
servers; view notifications; delete own posts; export/import data; delete all
local data; and read the site's privacy notice.

**Reload hint.** When the node has had no connected node for a minute,
and either no signaling server is reachable or other nodes are known but
none connects, a short note below the connection count suggests reloading
the page, with a Reload button. A reload also loads a newer app, which is
what an older node needs after a protocol change. The page never reloads
by itself, since the owner may be reading or writing. A node alone on its
servers sees no note: a reload would not help.

The page also notices a new version of the app on its own site: a
production build names its scripts by a hash of their content, so the
page fetches the site's `/` without cache and compares its module scripts
with the ones it runs. It checks every 30 minutes, when the tab comes back
into view (at most every 5 minutes), and within a minute when a node or
server announces a higher peer or signaling protocol version than the app
speaks. Only the site's own page decides, since an announcement may come
from any node, and a reload helps only once the site serves the new app.
The note then says that a new version is available, at once, and still
waits for the owner to reload.

**Notifications.** `/notifications` lists the owner's posts that other
nodes liked, shared, flagged, or answered, with the number of each kind
and, latest first, the time of the most recent interaction. Only counts
are shown, not who liked, shared, or flagged. The node records when each
interaction reached it and orders by that time, because the times inside
events and posts come from other nodes' clocks, which may be wrong or
forged; interactions stored before notifications existed take their own
time, never later than the moment they are first seen, and count as
already seen. Interactions of the owner, of blocked nodes, and likes or
flags later withdrawn do not count. The main feed links to the page and,
with the browser tab's title, shows the number of posts with interactions
that arrived since the page was last opened, in a count beside the
link; opening the page clears it. Replies to the owner's posts that the
owner reveals with the feed's new posts button are seen and no longer
count; replies already on the feed when the page loads still do, since
the owner may not have scrolled to them. Interactions spread from node to node, so
some may never reach the owner's node. Arrival times are kept in
IndexedDB, not in backups, and start over after a restore. There is no
option to follow an author (Section 19.1).

**About Vanilla.** The last section of the sidebar says what Vanilla is
and links to the source code and the MIT License on GitHub, and invites
people to run a site, with links to the deployment guide and to
`/register`. External links open in a new tab without sending the page's
address.

**Replies.** A reply is written right below the post it answers, so the
original stays in view and the page does not jump; Esc or Cancel ends it
and returns focus to that post's Reply button. Each reply's draft is
kept in memory for its post until it is published or the page closes,
and the draft of a new post waits meanwhile, so a reply never turns into
a new post by mistake.

Human profiles, real names, and central registration are not required.

## 16. Suggested software architecture

Separate modules to ease maintenance:

-   `identity`: key/identity creation, storage, and use.
-   `storage`: IndexedDB, migrations, indexes, and retention.
-   `posts`: post creation, validation, and reading.
-   `events`: likes, shares, flags, and replies; deduplication and metric
    calculation.
-   `moderation`: filters and local propagation policy.
-   `discovery`: node and bootstrap announcements, candidates, and
    expiration.
-   `signaling-client`: WebSocket and offer/answer/ICE routing.
-   `webrtc`: PeerConnection, DataChannel, and lifecycle.
-   `protocol`: schemas, serialization, versioning, and validation.
-   `replication`: catalogs, requests, gossip, and synchronization.
-   `ui`: interface and settings.

The implementation must keep persistent node state, temporary connection
state, distributed announcements, WebRTC negotiation, interaction
events, and local policies clearly separate.

## 17. Incremental implementation plan

Do not implement everything at once. Progress through verifiable stages.

### Phase 1 --- Local application

-   Project structure and local/HTTPS execution.
-   Local cryptographic identity.
-   IndexedDB storage.
-   Create, list, and persist own posts.
-   Initial export/import.

### Phase 2 --- Two WebRTC nodes

-   Minimal WebSocket bootstrap/signaling server.
-   Availability announcements.
-   Connection between two browsers.
-   Offer/answer and ICE.
-   Exchange messages over DataChannel.

Phase 2 exchanges only `HELLO`, `PING`, and `PONG` over the DataChannel
to verify the connection. These JSON frames are limited to 4 KiB and
validated before use. Post content and signed interaction events remain
in Phase 3. For the initial browser prototype, the node with the
lexicographically lower `node_id` initiated the DataChannel offer; this
avoided competing initial offers while keeping either node able to
receive the connection. Phase 9 lets either node start a connection and
keeps the one started by the lower `node_id` when both do (Section 9.8). Phase 2 permits one active peer connection at a
time; multiple-neighbor management belongs to Phase 4.

### Phase 3 --- Content and events

-   Versioned protocol.
-   Exchange post/event ID catalogs, request missing history, and
    receive text directly over WebRTC.
-   Signed likes, shares, flags, and first-class reply posts.
-   Deduplication and approximate local counts; event revisions resolve
    concurrent updates as described in Section 11.4.

### Phase 4 --- Multiple neighbors

-   Connection limit.
-   Selective requests from catalogs across multiple neighbors.
-   Bounded replication and gossip.
-   Reserve neighbor candidates.

### Phase 5 --- Resilient discovery

-   Multiple bootstrap servers.
-   Signed bootstrap announcements.
-   Partial replication of announcements between nodes.
-   Expiration and availability checks.
-   Recovery after failures and partitions.

### Phase 6 --- Interests, moderation, and retention

-   Interests and affinity-based selection.
-   Exploration/diversity.
-   Blocked words.
-   Configurable flag policy.
-   Temporary content garbage collection.

### Phase 7 --- Robustness

`npm run test:browser` runs scenarios in installed headless browsers:
Chromium through the Chrome DevTools Protocol and Firefox through
WebDriver BiDi, with no extra dependency. It builds the app with its own
built-in signaling server (`VITE_VANILLA_SIGNALING_URL`, also usable by
deployments) so that it never reaches a server already running on the
machine. Every node runs on one machine, so it checks browser WebRTC and
app logic, not real networks. `docs/TESTING.md` lists what is tested and
what has not been tested yet, with the reasons.

`docs/PROTOCOL.md` documents the formats and messages as implemented, and
`docs/protocol-vectors.json` holds fixed examples of every signed record
and of an encrypted backup, which `test/protocol-vectors.test.js` checks.

-   Tests with unstable networks and offline nodes.
-   Limits against flooding and malformed messages.
-   Export/import tests.
-   Protocol documentation.
-   Compatibility tests between implementations.

### Phase 8 --- Vanilla sites

Implement Section 9.7 in steps:

1.  Site address in server announcements; the server publishes its
    announcement at `/.well-known/vanilla-server.json` and can serve the
    built app (`VANILLA_SITE_URL`, `VANILLA_SITE_DIR`); a production
    build uses the signaling service of the site it is served from.
2.  Registration page and server-side verification and storage.
3.  Exchange of site lists between servers and periodic re-checks.
4.  List of sites in the app, relay of sites between nodes, and
    signaling servers taken from the sites.
5.  Deployment guide: TLS proxy, settings, and an optional TURN server.

All five steps are implemented; the guide is `docs/DEPLOYMENT.md`.

### Phase 9 --- Federation of sites

Implement Section 9.8 in steps:

1.  Record the design (this section and Section 9.8).
2.  Links between sites: mutual key proof, at most 256 links, random
    replacement of lost links, link lists, a registry of thousands of
    sites, and links counting as site checks.
3.  Presence: nodes give their announcements to their servers, and sites
    share the nodes present on them with linked sites.
4.  Forwarding of signals between sites, directly or through one site.
5.  Candidates by affinity from the server, and connections started by
    either node.
6.  A test with three local sites where the first and third are not
    linked and their nodes meet by affinity.
7.  The deployment guide of Phase 8.

All seven steps are implemented. The test of step 6 is a scenario of
`npm run test:browser`, and the guide of step 7 is `docs/DEPLOYMENT.md`. A simulation of random meshes with
256 links per site reached every pair of sites within two hops up to
10,000 sites, and 89% of the pairs with 30,000 sites.

### Phase 10 --- Search

Implement Section 11.5 in steps:

1.  Record the design (Section 11.5).
2.  Local search: the search field on every page and the results page
    `/search#q=…`.
3.  Search on the network: `SEARCH_REQUEST` and `SEARCH_RESULT`, peer
    protocol version 4, rings up to the search distance, **Search
    further**, and the search distance in Node settings.
4.  Tests, including a browser scenario with nodes in a chain, and the
    documentation.
5.  Post pages search other nodes for a missing post by its ID, in rings.
6.  Node pages search other nodes for the posts of that node, in rings,
    and **Older posts** asks for earlier pages.

All six steps are implemented. The browser scenarios also cover **Search
further**, a relaying node in Firefox, when Firefox is installed, a post
link that finds a post two hops away, and a node page that finds the posts
of a node two hops away.

## 18. Initial version success criteria

The initial version is functional when: (1) two browsers can create
independent identities; (2) one node can discover another through
bootstrap; (3) nodes negotiate WebRTC through WebSocket signaling; (4)
nodes exchange posts over DataChannel; (5) a post remains available on
more than one node after replication; (6) likes, shares, flags, and replies
propagate as deduplicable events; (7) each node applies its own
propagation and retention policy; (8) a bootstrap/signaling server can
become unavailable without breaking established P2P connections; (9) a
node can discover another server or node through received announcements;
and (10) local data can be exported and imported.

## 19. Decisions, experimental defaults, and remaining questions

This section records the initial choices approved for implementation.
They are practical version-1 decisions, not claims that the design can
never evolve. Any incompatible change must be documented and introduced
through protocol versioning.

### 19.1 Approved initial technical decisions

-   **License:** MIT.
-   **Identity signature algorithm:** Ed25519, implemented consistently
    with `libsodium-wrappers-sumo`.
-   **Key formats:** 32-byte private seed; 32-byte raw public key;
    64-byte detached signature.
-   **Node identifier:** `sha256:` plus lowercase hexadecimal SHA-256 of
    the raw public key.
-   **Binary values in JSON:** Base64url without padding.
-   **Serialization:** UTF-8 JSON; JCS (RFC 8785) canonicalization for
    signed payloads.
-   **Signature input:** canonical UTF-8 JCS bytes of the unsigned
    envelope fields `protocol`, `version`, `type`, and `payload`; the
    signature field is excluded.
-   **Text normalization:** Unicode NFC; CRLF and CR line endings become
    LF; do not trim whitespace or change case.
-   **Post length:** 255 Unicode code points after normalization.
-   **Content identifier:** CIDv1, `raw` codec, SHA-256 multihash,
    Base32 lowercase representation, computed over normalized UTF-8 text
    bytes.
-   **Publication identifier:** random UUIDv4 `post_id`, distinct from
    `content_id` and `node_id`.
-   **Replies:** first-class posts with an `answer_to` reference.
-   **Identity loss:** loss of the private seed means permanent loss of
    that identity; the user is responsible for secure backups.
-   **Encrypted local backup:** JSON container `vanilla-backup`,
    version 1; Argon2id13 with opslimit 2 and memlimit 67,108,864 bytes;
    XSalsa20-Poly1305 via libsodium `crypto_secretbox_easy`; a fresh
    16-byte salt and 24-byte nonce per export; Base64url without padding
    for binary fields. The complete backup payload (identity, posts, and
    text contents) is encrypted. Maximum plaintext payload is 16 MiB and
    maximum container file size is 32 MiB. The importer accepts only
    these fixed parameters, authenticates/decrypts before parsing, checks
    signatures and content IDs, and, once the owner confirms, replaces
    all local identity and content data atomically (Section 6.3). Export
    version 3 includes owned and
    received posts, their text, signed interaction history, peer
    public keys needed to verify received records, interests, and
    blocks. Versions 1 and 2 remain importable.
-   **Concurrent like/flag updates:** use a per-author/per-target
    revision number; highest revision wins, with lexicographically
    greatest event ID as deterministic tie-breaker. Keep superseded
    signed events.
-   **Signaling authentication:** challenge-response proof of possession
    of the Ed25519 private key; the server binds the authenticated
    WebSocket to the derived `node_id` and routes signaling messages by
    target `node_id`. `SIGNAL_AUTH` signs the JCS envelope payload
    `{server_id, node_id, nonce}`. Signaling version 2 adds a server
    Ed25519 identity: `server_id` is derived from the server public key,
    and the server proves possession by signing `SIGNAL_SERVER_AUTH`
    over the client's fresh nonce. Clients pin the server ID on first
    use when none is configured. Initial service limits and message
    schemas are defined in Section 9.2.1.
-   **Peer protocol:** JSON envelope version 4, incompatible with
    earlier versions; `HELLO` proves the node key over the connection's
    DTLS fingerprints; 64 KiB frames; up to 200 incoming and outgoing
    messages per second per peer, with incoming bursts held in a bounded
    queue of 400 messages and 512 KiB; outbound buffer cap of 256 KiB;
    gossip hop limit of 5; in-memory deduplication window of 20,000
    record IDs.
-   **STUN and TURN:** every site answers STUN on UDP 3478 and announces
    the `stun` capability; nodes use the STUN servers of up to two
    connected sites, then the owner's own entries. No public STUN
    provider and no TURN (Section 10).
-   **No following of authors:** there is no option to follow an
    author, at least for now. Following would also call for
    notifications about the followed authors' posts and would complicate
    the interface and the notifications without a clear need. The feed
    shows the posts that reach the node, a node's page lists that
    author's posts (and searches other nodes for them), and
    notifications cover only interactions with the owner's own posts
    (Section 15).

### 19.2 Node-configurable experimental defaults

Each node owner can change local policy and resource preferences. The
initial defaults are:

-   `maxConnections`: 10 simultaneous WebRTC neighbors.
-   `maxServers`: 3 simultaneous signaling servers (range 1--8).
-   `affinityShare`: 0.70.
-   `explorationShare`: 0.30.
-   `temporaryStorageLimit`: 1 MB.
-   Retention score weights: age 0.40, likes and shares 0.25, replies
    0.20, flags 0.15 (flags reduce priority).
-   `minimumFlags`: 100.
-   `reduceRatio`: 1.1.
-   `suppressRatio`: 2.0.
-   `searchHops`: 3 (range 1--6; the protocol ceiling is 6).
-   Local gossip and request rates, subject to hard protocol safety
    limits.

These are local settings, not global network rules. The 255-code-point
post limit, serialization rules, cryptographic formats, schema
validation, and hard message-size safety limits are protocol constraints
and cannot be relaxed by an individual node.

### 19.3 Remaining questions for later versions or testing

-   Whether the initial revision/tie-break rule for concurrent
    interaction events is sufficient under real-world multi-device and
    partition scenarios.
-   Key rotation, identity migration, and revocation after a key is
    compromised. The initial version uses a stable key and has no
    recovery mechanism.
-   Tune the documented hard limits for frames, batches, hop counts,
    message rates, timeouts, and backpressure through controlled and
    real-network testing. Node settings may impose stricter limits but
    cannot disable protocol safety limits.
-   Bootstrap/signaling server deployment, discovery, abuse handling,
    and operational guidance. A first guide is `docs/DEPLOYMENT.md`; it
    set up the first site, `https://vanill.app/`, and a second site
    behind Apache, which federated with it.
-   TURN availability, volunteer operation, and relay costs. The client
    must support optional TURN configuration but must not depend on one
    central provider.
-   Sybil mitigation. Civil identity will not be required, so complete
    prevention is not realistic.
-   How federation (Section 9.8) behaves with thousands of real sites:
    link churn, directory size, and the share of sites reached in two
    hops.
-   Interoperability and compatibility policy for future protocol
    versions.
-   Age assurance beyond the owner's own confirmation, if the authority
    that enforces Brazil's ECA Digital finds it too weak
    (`docs/LEGAL.md`), without accounts and without sending age data to
    sites or other nodes.
-   Container images, a suggestion for later: one for a site and one for
    a support node, with a Compose file, as an alternative to the
    systemd units of `docs/DEPLOYMENT.md`. An evaluation found it
    feasible, with these points to settle first:
    -   The site image is a two-stage Node 24 build that keeps only
        production dependencies, `server/`, `src/` (which the server
        imports), and the built app, with the server key, the site list,
        and the list of refused nodes on a volume. Moving an existing site must keep its key file, or
        the site gets a new server ID.
    -   Both containers should use the host's network. The STUN server
        must see each client's real address, which Docker's published
        ports may replace for IPv6, and the support node's WebRTC must
        announce the server's addresses and keep its UDP port range;
        bridged networking would announce the container's internal
        address and may change ports.
    -   The support node needs a decision on Chrome's sandbox inside a
        container: a seccomp profile that allows it (preferred),
        `--no-sandbox`, or a broad capability; a larger shared memory;
        and a replacement for the daily restart of its systemd unit.
    -   Debian's Chromium runs on x86_64 and ARM but may not open the
        current Chrome profile; a relay-only support node loses little
        with a new identity. Google Chrome keeps the profile but is
        x86_64 only.
    -   Configuration stays in the console of `chrome://inspect`, and
        the debugging port must stay on `127.0.0.1`.

Do not delay the first prototype for questions that can be answered
through controlled implementation experiments. Record any change to
these initial decisions and its compatibility impact here.

## 20. License and project governance

The project uses the **MIT License**.

The initial governance model is intentionally lightweight:

-   The project maintainer coordinates the main repository and decides
    whether proposed changes are merged.
-   Contributions may be submitted through pull requests.
-   Anyone may fork the project and develop a compatible or
    independently named variant without requiring permission from the
    maintainer, subject to the MIT License.
-   The protocol and documentation should remain open so independent
    clients and volunteer infrastructure can interoperate.
-   No formal foundation, membership, or governance organization is
    required at this experimental stage.

If the project grows, governance may be revisited. The maintainer has no
authority over independent forks or the network as a whole.

## 21. Instructions for programming agents

The initial implementation decisions below are approved defaults.
Implement them consistently; do not replace them with browser-specific
alternatives without proposing a documented change:

-   Ed25519 via `libsodium-wrappers-sumo`; 32-byte private seed, 32-byte
    public key, 64-byte detached signature.
-   `node_id` is `sha256:` plus lowercase hex SHA-256 of the raw public
    key.
-   JSON over UTF-8; JCS (RFC 8785) for all signed payloads.
-   Base64url without padding for binary key and signature fields in
    JSON.
-   CIDv1/raw/sha2-256/base32 for `content_id`, computed over
    NFC-normalized UTF-8 text with CRLF/CR converted to LF.
-   255 Unicode code points after normalization; do not use JavaScript
    `String.length` as the count.
-   `post_id` is a random UUIDv4; `content_id` identifies text bytes and
    is not a publication ID.
-   Replies are posts with `answer_to`; likes, shares, and flags are signed
    events.
-   Node-local operational and moderation parameters use the
    experimental defaults documented in this file and remain
    configurable.

When working in this repository:

1.  Read this document in full before proposing or changing
    architecture.
2.  Treat approved principles and requirements as project constraints.
3.  Do not introduce a central server dependency for identity, content,
    or moderation.
4.  Do not confuse availability announcements with SDP offers/answers.
5.  Do not reuse an SDP offer for multiple connections.
6.  Do not treat like/share/flag/reply counts as authoritative.
7.  Do not implement a complete DHT or BitTorrent without demonstrated
    need.
8.  Prefer small, testable, incremental implementations.
9.  Use established cryptographic primitives and libraries.
10. Validate every message received from other nodes and servers.
11. Include automated tests for each stage, especially failures,
    duplicates, and invalid messages.
12. Update this document when an architectural decision is approved or a
    requirement changes.
13. Do not turn open decisions into facts without first stating the
    proposal and its consequences.

------------------------------------------------------------------------

## One-sentence summary

A social network of independent pseudonymous nodes, with first-class
reply posts, separate content and publication identifiers, selective
storage, P2P replication over WebRTC, resilient discovery through
multiple volunteer bootstrap/signaling servers, signed events, and
locally configurable moderation.
