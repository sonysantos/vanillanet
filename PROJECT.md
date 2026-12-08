# Vanill.app — Distributed Text Social Network

> Initial vision, requirements, and architecture document for programming agents (such as Codex) and human contributors.
>
> **Status:** Initial specification approved to begin experimental implementation. **Initial project/documentation language:** English. **Core principle:** an open, distributed, fault-tolerant text social network with no central authority over content, identity, or moderation.

## 1. Overview

Build a text social network in which each browser application installation is an **independent node**. Nodes publish, receive, selectively store, and relay posts over P2P WebRTC connections.

The network may use volunteer bootstrap and signaling servers to facilitate discovery and connection negotiation, but it must not depend on any particular server, operator, company, or organization to keep running.

The project must be open source. Anyone may run a compatible bootstrap/signaling server and participate in the network infrastructure.

The first version aims to validate a small network with a few nodes and short posts. Do not initially implement a complete DHT, BitTorrent protocol, or sophisticated consensus mechanisms.

## 2. Core principles

1. **Node-based identity:** identity belongs to the application installation, not the person operating it.
2. **Pseudonymity:** users need not provide a name, email address, phone number, or any civil identity.
3. **Independent nodes:** two tabs, browsers, or devices may represent distinct identities, even when operated by the same person.
4. **Decentralization:** bootstrap/signaling servers help nodes find and connect to one another, but do not own the network.
5. **Fault and partition tolerance:** nodes and servers may temporarily disappear; the network should recover through replicated information.
6. **Selective replication:** each node keeps only some of the content it receives.
7. **Local autonomy:** each node owner configures that node's interests, filters, moderation, storage, and connections.
8. **Eventual consistency:** like, flag, and reply counts are approximate and may temporarily differ between nodes.
9. **Open code and protocol:** documentation and implementation should allow volunteers to run compatible servers and clients.
10. **Security by design:** content, events, and announcements are not trusted merely because they came from another node.

## 3. Functional scope

### 3.1 Content

- Posts contain text only.
- Each post has a unique identifier, author/origin node, creation date, and content.
- Maximum post size must be limited and configurable by protocol version or application parameter.
- Posts may receive replies, likes, and flags.
- Replies are posts related to the original post.
- Links may appear in text, but the client must not automatically open or execute external content.
- The protocol should allow future evolution, but the first version need not support attachments, images, audio, or video.

### 3.2 Interactions

Each post may receive a **Like** (positive endorsement), a **Flag** (marking it as inappropriate, with an optional category), or a **Reply** (which is also a post).

Suggested initial flag categories: hate speech, misinformation, spam, harassment, illegal content, and other.

Categories are classifications made by participants, not automatic system judgments. Each node owner decides which categories to consider in their local policy.

Each node identity may have at most one active like or flag per post. The author may change their choice later. A change must be represented by a new signed event that logically supersedes that author's previous event for that post.

Likes, flags, and replies are individual distributed events, not authoritative counters. Nodes deduplicate events by identifier and calculate approximate counts from the events they know about.

**Limitation:** because identities are pseudonymous and there is no central authority, it is not possible to completely prevent one person from creating multiple identities to manipulate metrics.

## 4. Cryptographic identity

Each node has its own cryptographic key pair; a unique `node_id` derived from the public key (for example, `SHA-256(public_key)`); private material stored locally; and the ability to sign the posts, interactions, and announcements it publishes.

A username is not required. An interface may allow a local nickname, but it must not be required or serve as a global identifier.

The private key must not be sent to servers or other nodes. Export/import must handle private keys carefully and make explicit that anyone who obtains a copy can operate that identity.

The specific cryptographic specification (algorithm, key format, signature, serialization, and rotation) must be chosen before the protocol is stabilized. Use established cryptographic libraries and primitives; do not invent custom algorithms.

## 5. Local storage and retention

The browser uses IndexedDB to store identity, posts, events, indexes, and network state. The application should request persistent storage when supported (`navigator.storage.persist()`), without assuming this prevents the browser or user from deleting data.

### 5.1 Post classes

1. **Own:** created by the local node. Permanent and excluded from automatic garbage collection.
2. **Related:** third-party posts liked by the owner or replied to by the owner. Permanent and excluded from automatic garbage collection.
3. **Temporary received:** other received posts. Subject to the configurable temporary storage limit.

The temporary storage limit must not delete own or related posts. The project must document that these classes may consume space beyond the temporary limit.

### 5.2 Temporary content garbage collection

The owner configures a temporary storage limit (for example, 1 MB).

When the limit is exceeded, the node discards lower-priority temporary posts. Selection considers age (older posts tend to be discarded first), likes (fewer likes tend to be discarded first), replies (fewer replies tend to be discarded first), and flags (more flags tend to be discarded first).

The exact scoring formula and weights are implementation decisions to experiment with. Normalize the factors and document the behavior. Do not allow counts received from a single node to be treated as unquestionable truth.

### 5.3 Export and import

Users can export a local copy and import it later. The format must include posts; like, flag, and reply events; identifiers and signatures; and metadata needed to rebuild indexes.

Import must validate integrity, signatures, versions, and duplicates. The policy for whether to import the identity's private key must be explicit and safe. The format must allow indexes to be rebuilt from records, avoiding reliance on serialized indexes as the sole source of truth.

## 6. Interests and filters

Each node may publish up to 10 keywords or phrases representing the owner's interests. They help find nodes with shared interests, but must not exclude connections with nodes that have different interests.

Each node may also keep a local list of blocked words or phrases. By default, this list is private and need not be disclosed.

The node should first receive metadata/catalogs and decide whether to request full text. Blocked words may be checked in metadata when available and checked again in the text after receipt.

Do not rely exclusively on filters run by the sending node. A malicious node may omit or falsify metadata.

## 7. Topology and neighbors

Each node maintains a limited number of simultaneous WebRTC connections. The suggested initial value is 10, configurable.

Neighbor selection considers shared interests; observed availability and stability; connection quality; and diversity of interests and discovery paths.

Affinity may begin with Jaccard similarity:

`J(A,B) = |I_A ∩ I_B| / |I_A ∪ I_B|`

Affinity must not be the only criterion. Reserve some connections for exploring nodes with little or no affinity to avoid islands and homophily. An initial experimental split may be 70% affinity and 30% exploration, but it must be configurable and evaluated in practice.

Keep a small list of neighbor candidates in addition to active connections. When a connection fails, try known candidates and request new announcements from remaining neighbors.

## 8. Discovery, bootstrap, and signaling

### 8.1 Bootstrap servers

Any volunteer may run a compatible server. A client may know about multiple servers.

A bootstrap server provides an initial list of available nodes; receives and distributes node announcements; may exchange lists with other servers if implemented; and is not an authority over content, identities, or moderation.

Do not require global synchronization between servers. The network must continue operating even if servers do not share a database.

### 8.2 Bootstrap also serving as signaling

The same service may provide bootstrap and signaling functions. These are logically distinct functions, but may share a process, VPS, and implementation.

- **Bootstrap:** helps discover nodes and servers.
- **Signaling:** forwards WebRTC negotiation messages between nodes.
- **STUN/TURN:** facilitates network connectivity and may be run by a specialized service, such as Coturn.

The first version may combine bootstrap and signaling on the same volunteer server. Do not assume STUN/TURN is the same function or that the signaling server knows the final data path.

### 8.3 Node announcements

An announcement should contain only relatively stable information, for example: `node_id`; public key; protocol version; published interests (up to 10); availability indication; reference to the selected signaling server and a mechanism/address for forwarding messages to the node; and update time and expiration.

Announcements must be signed by the node. The forwarding/token mechanism must prevent a third party from impersonating the recipient. Tokens must not be unprotected, reusable permanent credentials.

Announcements are temporary and need renewal. `last_seen` is only an indication; actual availability must be tested.

### 8.4 Bootstrap server announcements

Nodes may replicate, at least partially, announcements for bootstrap servers they know about. This helps the network discover alternatives when some servers disappear.

A server announcement should include the server identity/public key; one or more addresses (domain or IP, port, and protocol); version and capabilities; issue and expiration dates; and a digital signature.

A node must not trust a server merely because another node announced it. It should verify the signature and test availability directly. Avoid duplicates and mass announcements of fake servers.

The initial list may come from: (1) the application distribution; (2) already connected nodes; or (3) manual configuration or import. The built-in list is only a starting point, not a permanent authority.

### 8.5 Offers and ICE are not permanent announcements

Do not include a reusable SDP offer in a node's permanent announcement.

An offer is specific to a WebRTC negotiation, contains parameters and ICE credentials, and may become stale. ICE candidates are particularly sensitive to network changes, NAT, ports, and ICE restarts.

When A wants to connect to B: (1) A obtains B's current announcement. (2) A discovers the signaling server from the announcement. (3) A creates an independent `RTCPeerConnection`. (4) A generates an SDP offer. (5) A sends the offer to the signaling server, addressed to B. (6) The server forwards the message to B. (7) B generates and returns an answer. (8) A and B exchange ICE candidates (Trickle ICE recommended). (9) ICE selects the path; DTLS/SCTP establishes the `RTCDataChannel`.

Each connection between two nodes requires its own negotiation. An offer must not be reused to create multiple independent connections.

### 8.6 Failures and recovery

If a node or server stops responding, mark its availability uncertain/expired; try other known candidates or servers; request updated lists from neighbors; continue using established connections when possible; renew announcements; and discover new participants.

Already connected nodes may continue exchanging content even if the bootstrap/signaling server disappears. New connections will require finding another signaling path.

## 9. WebRTC and transport

The primary P2P transport is WebRTC DataChannel, carrying textual or serialized application messages.

The first implementation must support a connection between two browsers; use `RTCPeerConnection` and `RTCDataChannel`; use signaling over WebSocket on HTTPS/WSS; implement offer, answer, and ICE candidate exchange; configure STUN servers; and allow TURN as a configurable fallback.

Direct connections will not always be possible. TURN relays traffic and consumes resources; do not promise direct connectivity on every network.

Browsers may suspend tabs, close processes, or remove local data. The network must not depend on any node always being online.

## 10. Application message protocol

The protocol must have an explicit version and messages with unique identifiers. Suggested initial types:

- `HELLO`: introduction and capability negotiation.
- `NODE_LIST`: list of known node announcements.
- `BOOTSTRAP_LIST`: list of known bootstrap servers.
- `BOOTSTRAP_ANNOUNCE`: bootstrap server announcement.
- `POST_CATALOG`: metadata for available posts.
- `POST_REQUEST`: request for one or more posts.
- `POST_DATA`: post content and metadata.
- `POST_ANNOUNCE`: announcement of a new post.
- `LIKE_EVENT`: like event.
- `FLAG_EVENT`: event marking content as inappropriate.
- `REPLY_EVENT`: relationship/reply to another post.
- `INTERESTS`: interests published by the node.
- `PING` / `PONG`: activity check.
- `GOODBYE`: voluntary connection shutdown.

Gossip may propagate announcements and events, with deduplication by ID, hop limits, size limits, and rate control. Do not implement unlimited propagation.

Catalogs must be exchanged before full content so each node can select what it wants to request.

## 11. Propagation and local moderation

Moderation is configurable by each node owner. There is no mandatory global policy.

Initial configurable parameters: `minimumFlags`: 100; `reduceRatio`: 1.1; `suppressRatio`: 2.0.

Let `F` be the approximate number of known flags, `L` the approximate number of known likes, and `M` the configured minimum number of flags.

Rules: (1) If `F < M`, propagate normally, with no flag penalty. (2) If `F >= M` and `F <= 1.1 * L`, propagate normally. (3) If `F >= M` and `F > 1.1 * L`, reduce propagation. (4) If `F >= M` and `F > 2.0 * L`, do not recommend to new nodes.

The fourth condition takes precedence over the third. When `L = 0` and `F >= M`, the post is not recommended.

These rules are initial values, not immutable protocol constants. Each node may configure them independently. Counts are local/approximate because of eventual consistency.

“Do not recommend” means do not offer the post as a normal candidate to new nodes; it does not mean deleting content already stored or preventing a node from choosing to obtain it for another reason.

Flags also affect temporary retention: more flags tend to lower storage priority. Do not automatically delete own or related content.

Metrics do not prove that a post is false, illegal, or offensive. They may be manipulated by coordinated groups and multiple identities. Do not present counts as an objective assessment of truth or content quality.

## 12. Security and abuse

Even a text-only network may face spam and flooding; misinformation, harassment, and hate speech; impersonation; phishing and scam links; coordinated manipulation of likes and flags; multiple identities; fake node/server announcements; malformed, excessive, or repeated messages; and attempts to exhaust storage, CPU, memory, or bandwidth.

Minimum measures: digital signatures for posts, events, and announcements; deduplication by identifier; strict schema, size, and version validation; rate, size, connection, and hop limits; timeouts and resource limits; do not execute received HTML, scripts, or content; escape text in the interface; handle external links cautiously; do not trust counters or metadata sent by third parties; verify server identity and availability; and allow local blocking of words and authors.

Pseudonymity does not prevent Sybil attacks (one person creating many identities). Do not assume a signature represents one unique person.

## 13. Privacy

- Do not require civil identity or personal contact details.
- Do not unnecessarily publish observed IP addresses in catalogs.
- Inform users that WebRTC/STUN may reveal connectivity information to participants and/or involved servers, depending on browser and network configuration.
- Published interests are public on the network; personal filters may remain private.
- Do not send private keys to servers.
- Avoid reusable signaling tokens or tokens exposed in public announcements.
- Clearly document what each type of announcement reveals.

## 14. Minimal interface

The first interface must allow users to create or import a node identity; view `node_id`; publish text; view received posts; reply, like, and flag; configure up to 10 interests; configure blocked words; configure moderation parameters; configure the temporary storage limit; view neighbors and connection status; configure/manage bootstrap servers; and export/import data.

Human profiles, real names, and central registration are not required.

## 15. Suggested software architecture

Separate modules to ease maintenance:

- `identity`: key/identity creation, storage, and use.
- `storage`: IndexedDB, migrations, indexes, and retention.
- `posts`: post creation, validation, and reading.
- `events`: likes, flags, and replies; deduplication and metric calculation.
- `moderation`: filters and local propagation policy.
- `discovery`: node and bootstrap announcements, candidates, and expiration.
- `signaling-client`: WebSocket and offer/answer/ICE routing.
- `webrtc`: PeerConnection, DataChannel, and lifecycle.
- `protocol`: schemas, serialization, versioning, and validation.
- `replication`: catalogs, requests, gossip, and synchronization.
- `ui`: interface and settings.

The implementation must keep persistent node state, temporary connection state, distributed announcements, WebRTC negotiation, interaction events, and local policies clearly separate.

## 16. Incremental implementation plan

Do not implement everything at once. Progress through verifiable stages.

### Phase 1 — Local application

- Project structure and local/HTTPS execution.
- Local cryptographic identity.
- IndexedDB storage.
- Create, list, and persist own posts.
- Initial export/import.

### Phase 2 — Two WebRTC nodes

- Minimal WebSocket bootstrap/signaling server.
- Availability announcements.
- Connection between two browsers.
- Offer/answer and ICE.
- Exchange messages over DataChannel.

### Phase 3 — Content and events

- Versioned protocol.
- Post, request, and receive text.
- Signed likes, flags, and replies.
- Deduplication and approximate local counts.

### Phase 4 — Multiple neighbors

- Connection limit.
- Post catalog.
- Selective requests.
- Bounded replication and gossip.
- Reserve neighbor candidates.

### Phase 5 — Resilient discovery

- Multiple bootstrap servers.
- Signed bootstrap announcements.
- Partial replication of announcements between nodes.
- Expiration and availability checks.
- Recovery after failures and partitions.

### Phase 6 — Interests, moderation, and retention

- Interests and affinity-based selection.
- Exploration/diversity.
- Blocked words.
- Configurable flag policy.
- Temporary content garbage collection.

### Phase 7 — Robustness

- Tests with unstable networks and offline nodes.
- Limits against flooding and malformed messages.
- Export/import tests.
- Protocol documentation.
- Compatibility tests between implementations.

## 17. Initial version success criteria

The initial version is functional when: (1) two browsers can create independent identities; (2) one node can discover another through bootstrap; (3) nodes negotiate WebRTC through WebSocket signaling; (4) nodes exchange posts over DataChannel; (5) a post remains available on more than one node after replication; (6) likes, flags, and replies propagate as deduplicable events; (7) each node applies its own propagation and retention policy; (8) a bootstrap/signaling server can become unavailable without breaking established P2P connections; (9) a node can discover another server or node through received announcements; and (10) local data can be exported and imported.

## 18. Open decisions

Do not invent answers for these items without recording the decision: exact cryptographic algorithm and format; final serialization format (JSON may work for the prototype; assess size and validation); maximum post length in characters/bytes; retention scoring formula and weights; recipient authentication/authorization protocol on the signaling server; key rotation and revocation policy; Sybil attack mitigation strategy, recognizing that civil identity will not be required; synchronization and concurrent event resolution details; hop limits, gossip rate, and payload limits; project license and governance; bootstrap/signaling server implementation and operation; TURN strategy and relay costs.

## 19. Instructions for programming agents

When working in this repository:

1. Read this document in full before proposing or changing architecture.
2. Treat approved principles and requirements as project constraints.
3. Do not introduce a central server dependency for identity, content, or moderation.
4. Do not confuse availability announcements with SDP offers/answers.
5. Do not reuse an SDP offer for multiple connections.
6. Do not treat like/flag/reply counts as authoritative.
7. Do not implement a complete DHT or BitTorrent without demonstrated need.
8. Prefer small, testable, incremental implementations.
9. Use established cryptographic primitives and libraries.
10. Validate every message received from other nodes and servers.
11. Include automated tests for each stage, especially failures, duplicates, and invalid messages.
12. Update this document when an architectural decision is approved or a requirement changes.
13. Do not turn open decisions into facts without first stating the proposal and its consequences.

------------------------------------------------------------------------

## One-sentence summary

A social network of independent pseudonymous nodes, with selective storage, P2P replication over WebRTC, resilient discovery through multiple volunteer bootstrap/signaling servers, signed events, and locally configurable moderation.
