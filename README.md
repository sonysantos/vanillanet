# Vanilla

**A decentralized, text-only social network built around independent
browser nodes and peer-to-peer communication.**

Vanilla is an open-source project exploring a simple idea: people should
be able to publish and exchange short text posts without depending on a
single platform, company, or central authority.

Each installation of Vanilla is an independent node. Nodes discover one
another, establish peer-to-peer connections, and selectively exchange
posts and interaction events. Volunteer-operated bootstrap and signaling
servers help nodes find each other, but they do not own the network or
control its content.

See it running at [https://vanill.app/](https://vanill.app/), the first
Vanilla site.

> **Project status:** Early-stage / experimental. The browser app creates
> a node identity, stores signed posts in IndexedDB, and exchanges posts,
> replies, and signed like/share/flag events directly with other browsers
> over WebRTC. Multi-peer connections, catalog-based replication, bounded
> gossip, interest-based neighbor selection, local moderation, cleanup of
> temporary posts, encrypted backups, notifications, and search across
> nodes are implemented. Vanilla sites serve the app, keep a list of one
> another, and federate so that nodes of every site form one network.
> The first site runs at https://vanill.app/. Nodes on different networks
> have connected directly, and two real sites have federated, but only in
> a few manual tests; see [docs/TESTING.md](docs/TESTING.md).

## Vanilla is a proof of concept

Vanilla shows that a useful application can run directly between
browsers over WebRTC. Its main objective is to inspire people to build
other decentralized applications the same way, such as monetized content
networks, video streaming, e-commerce, and marketplaces. These need no
Big Tech company behind them, no server acting as a single point of
failure, and no organization that could be threatened or coerced, or
that might use biased algorithms to shape what people see.

## Run locally

Requirements: Node.js and npm.

```sh
npm install
npm run signaling
npm run dev
```

For two local nodes, use separate browser profiles (each profile has its
own IndexedDB). Run the signaling server and Vite in separate terminals,
then open the Vite URL in both profiles. Each profile creates and stores
its identity on first launch, connects to `ws://localhost:8787`, checks
that the server proves possession of its key, remembers that server ID,
discovers the other node, and starts the
DataChannel connection automatically, up to its configured connection
limit. Both profiles must run a client
that supports peer protocol version 5; older clients cannot connect
to them; after a minute without connections, the page suggests a
reload, which loads the newer app. A page also notices when its site
serves a new version of the app, and says so, without reloading by itself. Connected nodes share the signaling servers they know. The
Network panel lists Vanilla sites as "site" and uses them after your own
servers; it lists signaling-only servers as discovered and uses them
only when every other server is unreachable or the node has had no
neighbors for 30 seconds.
Nodes also announce to the network which signaling servers they use. Nodes exchange catalogs and relay new posts and events up to
five hops. A node with **Relay only** checked in Node settings passes
them on without keeping anything from other nodes, as a support node
may (`docs/DEPLOYMENT.md`). Both should show each other's posts and interaction counts
after connection and history sync complete. Replies, likes, shares, and flags
are signed and sent peer to peer. Click an active Like or Flag again to
remove it. Share copies the post link and records that action in the
share count. The connection settings are saved per
browser; use the Network panel to pause automatic connection or
configure another signaling server.

The signaling process binds to `127.0.0.1` by default. For remote use,
deploy behind a TLS-terminating proxy that provides WSS, list the public
`wss://` URLs in `VANILLA_SERVER_PUBLIC_URLS` (comma-separated), and
expose the service only through that proxy.

On first start the server creates its Ed25519 key in
`server/.data/server-key.json` (or the path in `VANILLA_SERVER_KEY_FILE`)
and prints its server ID. Keep that file private and back it up: the
server ID is derived from the key, and a new key forces clients that
pinned the old ID to press **Forget key** for that server in the Network
panel before reconnecting.
`VANILLA_SERVER_ID` is no longer supported. Signaling version 3 is
incompatible with version 2, so restart the server and reload every
client together after upgrading. If the proxy forwards client IPs, it must overwrite
`X-Forwarded-For` and the server must be started with
`VANILLA_TRUST_PROXY=true`. Do not expose the plain `ws://` service to
remote browsers.

The listener can be configured with `VANILLA_SERVER_HOST` and
`VANILLA_SERVER_PORT`. `VANILLA_SIGNAL_*` environment settings can lower
the initial nonce/auth timeouts, frame/SDP/ICE sizes, message rate and
burst, unauthenticated per-IP count, inactivity timeout, heartbeat,
active-node count, and outbound buffer ceiling. The protocol safety
ceilings documented in `PROJECT.md` cannot be raised.

Each Vanilla site also answers STUN on UDP port 3478, and nodes use the
STUN servers of the sites they are connected to, so that browsers on
different networks learn their public addresses and can connect directly.
The peers a node connects to then see its public IP address. The app uses
no public STUN provider and no TURN by default. You can add your own, or
a public one, as a JSON array of `RTCIceServer` entries in the Network
panel, for example `[{"urls":"stun:stun.example.net:3478"}]`; this
setting stays in your browser and is not part of backups. The provider of
a STUN server sees the IP address of every node that asks it. TURN is a
relay fallback and may expose traffic metadata to its operator.

The identity and posts remain in each browser's IndexedDB. Signed posts
and interaction events are sent directly to connected peers; the
signaling server sees SDP and ICE connection metadata, not post content.

Each site serves a privacy notice at `/privacy`, which says what the
site, other nodes, and the browser see and keep, and names the site's
operator when the operator has set the `VANILLA_OPERATOR_*` settings
([docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#privacy-and-data-protection-law)).
[docs/LEGAL.md](docs/LEGAL.md) notes how the code relates to the data
protection and platform laws considered so far, and what is still
missing. A site's operator can also refuse specific nodes on that site
([docs/DEPLOYMENT.md](docs/DEPLOYMENT.md#privacy-and-data-protection-law)).
Vanilla is only for people 18 or older. A new node sees a short version
of the notice on the feed, and connects to the network only after its
owner confirms their age and dismisses it.
**Delete all data in this browser**, under Backup and restore, removes
the identity, posts, and settings that the site keeps in the browser;
copies of posts on other nodes stay there.
Use **Backup and restore** to download an encrypted copy or restore one.
Backups also contain your interests and blocks, but not the settings of
this browser. Restoring replaces the identity, all posts, interests, and
blocks in this browser, after a confirmation, so back up the current
data first if you want to keep it.
Clearing the browser's site data can permanently remove the identity,
so keep the backup file and its passphrase safe.

Run the automated checks with `npm test`; create a production build with
`npm run build`. `npm run test:browser` runs nodes in installed headless
browsers (Chrome, Chromium, or Edge, and Firefox when found; set
`VANILLA_CHROMIUM` or `VANILLA_FIREFOX` to choose them). These run on one
machine, so they do not prove that nodes connect across real networks.
[docs/TESTING.md](docs/TESTING.md) lists what is tested and what has not
been tested yet.

The formats and messages are documented in
[docs/PROTOCOL.md](docs/PROTOCOL.md), with fixed examples for other
implementations in `docs/protocol-vectors.json`.

A production build connects to the signaling service of the site it is
served from. A build can name another built-in signaling server with
`VITE_VANILLA_SIGNALING_URL`, for example
`VITE_VANILLA_SIGNALING_URL=wss://signal.example.org/ npm run build`.

### Run a Vanilla site

A Vanilla site serves the app and its signaling service from one HTTPS
address. Build the app, then start the server with the site address:

```sh
npm run build
VANILLA_SITE_URL=https://vanilla.example.org/ npm run signaling
```

The server then serves the files in `dist/` (or `VANILLA_SITE_DIR`),
accepts signaling at `wss://vanilla.example.org/`, and publishes its
signed announcement at `/.well-known/vanilla-server.json`. Put it behind
a TLS-terminating proxy that forwards both HTTPS and WebSocket traffic.
To try it locally, use `VANILLA_SITE_URL=http://127.0.0.1:8787/` and open
that address. [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) describes a full
deployment: the service, a TLS proxy, joining the network, settings, and
an optional TURN server. Each site keeps its own browser data, so a node on one site
is a different node from one on another site.

The footer and the **About Vanilla** section of the sidebar link to
`/register`, where anyone can register another site.
The server fetches that site's announcement and approves it when its
signature is valid and it names that same address; it then keeps the
site in `server/.data/sites.json` (or `VANILLA_SITES_FILE`). It contacts
only public addresses; set `VANILLA_SITES_ALLOW_LOOPBACK=true` to
register sites on this machine while developing, never on a public
server. `VANILLA_SITE_REGISTRATIONS_PER_HOUR` can lower the limit of 5
registrations per client IP per hour.

Sites share what they know: a site that approves another registers
itself there in return, and every hour each site checks its sites again,
drops those unreachable for a week, and reads the lists of a few others,
verifying each new site at its own address.

Sites also link to one another (federation): each keeps WebSocket links
at `/federation` with up to 256 random sites of its list
(`VANILLA_FEDERATION_MAX_LINKS` can lower this), proves its key to them,
and tells them which sites it is linked to. Each node gives its signed
announcement to its servers, and each site tells its linked sites which
nodes are present on it. A node can reach a node of another site through
its own server, which forwards the signaling to that site directly or
through one linked site. Each node also asks its servers for neighbor
candidates: up to 32 nodes of the server and of linked sites, about half
chosen by shared interests and the rest at random. The node verifies them
and chooses with its own settings, so two nodes on different sites can
meet without sharing a server. Nodes also try nodes they learned about
from their neighbors, so nodes of sites that are not linked can meet
through a linked site in between.

A node reads the list of its own site and learns other sites from its
neighbors; the **Vanilla sites** panel lists them. It connects to the
signaling service of its own site and of other sites, up to the
"Simultaneous servers" setting, so that nodes of different sites meet
and their posts reach one another. Each of these servers sees the node's
IP address. Signaling-only servers learned from other nodes stay a
reserve, as before.

## Why Vanilla?

Most social networks depend on centralized services to store content,
manage identities, decide what is visible, and control participation.

Vanilla explores a different model:

-   **Independent nodes:** Each browser installation has its own
    identity, settings, interests, and local data.
-   **Pseudonymous by design:** A node does not need to identify the
    person operating it. One person can operate multiple independent
    nodes.
-   **Peer-to-peer exchange:** Nodes communicate using WebRTC
    DataChannels.
-   **Selective replication:** Each node stores only a portion of the
    network's content.
-   **Resilient discovery:** Multiple independent bootstrap and
    signaling servers can help nodes find peers. Nodes can also share
    discovery information with one another.
-   **Local moderation:** Each node owner decides what to accept,
    retain, and forward.
-   **Open infrastructure:** Anyone should be able to run compatible
    infrastructure and contribute to the project.

## How it is intended to work

1.  A browser creates or loads a local node identity.
2.  The node contacts one or more known bootstrap servers to discover
    other nodes.
3.  Nodes exchange signed availability announcements and connection
    information.
4.  When two nodes want to connect, they negotiate a WebRTC connection
    through a signaling service.
5.  Once connected, they exchange post catalogs, request selected posts,
    and propagate new content and interaction events.
6.  Each node independently decides what to store and what to forward.

Bootstrap and signaling may be provided by the same server, but they are
separate logical responsibilities. A signaling server helps deliver
WebRTC negotiation messages; it does not carry the peer-to-peer data
once a direct WebRTC connection has been established. TURN relays may
still be needed when direct connectivity is not possible.

The network is designed to tolerate nodes and servers going offline.
Existing peer connections can continue working if a bootstrap or
signaling server disappears. Nodes can use discovery information
received from peers to find alternative nodes and servers.

## Nodes, identity, and privacy

A Vanilla node represents an independent presence in the network, not
necessarily a real-world person.

Each node has:

-   A unique identifier derived from its public key.
-   Its own cryptographic identity and signing keys.
-   Its own posts and interaction history.
-   Up to ten publicly shared interest keywords or phrases.
-   Local filters, moderation settings, and storage limits.

No real name, email address, phone number, or other civil identity is
required.

For example, one person could run a programming-focused node in Firefox
and a music-focused node in Chrome. Those would be two distinct network
identities.

## Posts and interactions

The initial scope is deliberately text-only.

Posts can receive:

-   **Likes:** positive reactions.
-   **Shares:** copies of the post's link.
-   **Flags:** reports that a post is considered inappropriate.
-   **Replies:** responses that are themselves posts.

Likes, shares, flags, and replies are represented as individual events rather
than authoritative global counters. Nodes exchange and deduplicate these
events, then calculate approximate counts locally. Counts may differ
temporarily because the network uses eventual consistency.

An author can delete their own post. The deletion is a signed event that
spreads like the others, also to nodes that connect later; nodes that
receive it delete their copy and refuse the post if it comes back.
Replies from other nodes stay. A node that is modified, or that never
connects again, may keep a copy, so deleting is not a guarantee. Any
node may also remove another node's post from itself only, with
**Remove from this node**: nothing is sent, and that node refuses the
post from then on.

Events and posts are cryptographically signed so that nodes can verify
their origin and integrity. Signatures do not prove
that an identity represents one unique person: users may create multiple
pseudonymous identities.

## Local storage and replication

Each node stores its data in the browser, using IndexedDB.

The retention model distinguishes three kinds of posts:

1.  **Own posts:** created by the local node and kept persistently.
2.  **Related posts:** posts the local node has liked or replied to;
    also kept persistently.
3.  **Other received posts:** temporary content subject to a
    configurable storage limit and automatic cleanup.

Temporary content is prioritized by age, likes and shares, replies, and
flags, with weights that each owner sets in Node settings (see
`PROJECT.md`, Section 6.2).

Users can export and import an encrypted copy of their data.
Browser storage can still be cleared by the user or browser, so exports
and backups remain important.

## Interests

In the Interests panel, a node owner can publish up to 10 words or
phrases. They are public: they travel in the node's announcements. Most
new connections go to nodes with shared interests, and the rest, set by
the exploration share in Node settings, to other nodes, so that nodes
with different interests stay connected.

## Local moderation

Vanilla does not impose one global moderation policy. Each node owner
configures how their node filters, stores, and forwards content.

In the Moderation panel, a node owner can block words or phrases and
other nodes. Matching posts from other nodes are permanently deleted from
this device and not passed on. Flag thresholds in Node settings control
which flagged posts this node offers to others.

The initial moderation proposal uses local, approximate counts of flags
and likes:

| Condition | Default behavior |
|---|---|
| Fewer than 100 known flags | No flag-based propagation penalty |
| At least 100 flags, and flags are no more than 1.1 × likes | Normal propagation |
| At least 100 flags, and flags exceed 1.1 × likes | Reduced propagation |
| At least 100 flags, and flags exceed 2 × likes | Do not recommend to new peers |

These are proposed defaults, not immutable network-wide rules. Each node
can configure its own thresholds.

A post that is not recommended is not automatically deleted. A node may
retain content it has already stored, especially if it created, liked,
or replied to that content.

Flags are signals of user reactions, not proof that a post is false or
harmful. Coordinated groups and multiple identities can manipulate
reactions, so moderation metrics must not be treated as objective
measures of truth or quality.

## Discovery and volunteer infrastructure

Vanilla is intended to support multiple independent bootstrap and
signaling servers.

A bootstrap server helps a node discover peers and other known servers.
A signaling service forwards WebRTC offers, answers, and ICE candidates
so that two nodes can establish a connection. One service may provide
both functions.

Nodes can replicate signed announcements of other nodes and bootstrap
servers, allowing the network to discover alternatives over time.
Announcements have expiration and availability must be checked; a signed
announcement proves control of an identity, not that the server is
currently online or trustworthy.

WebRTC offers and ICE candidates are temporary negotiation data. They
are not permanent node announcements and should be generated and
exchanged when a connection is requested.

No single bootstrap server is intended to be mandatory or authoritative.

### How Vanilla differs from Mastodon and other federated networks

Vanilla sites federate: they link to one another, share which nodes are
present on them, and pass connection setup between them, so that nodes
of every site form one network. Federated networks such as Mastodon,
which uses ActivityPub, also connect independent servers, but those
servers play a much larger role:

| | Mastodon and similar networks | Vanilla |
|---|---|---|
| Where posts are stored | On the servers (instances) of their authors and of their readers | In the browsers of the nodes that keep them; sites store no posts |
| What an account or identity is | An account on one instance, named after its domain (`@name@instance`) | A key pair created in the browser; no site holds it or names it |
| What servers exchange | Posts, replies, likes, follows, and profiles | Only which nodes are present and the setup data of direct connections |
| Who moderates | Instance administrators decide what their instance shows and which instances it federates with; people can also mute and block | Each node decides what it accepts, keeps, and passes on; a site cannot remove or hide a post |
| When a server shuts down | Its accounts and the posts it held are lost, unless people moved elsewhere first; moving keeps followers but not posts | Posts remain on the nodes that hold them; a node keeps working with other sites; the identity is moved with an encrypted backup |
| When your device is off | Your instance keeps your posts available and collects what others send you | Your posts are available only from other nodes that kept a copy, and you receive what you missed when you reconnect |

Vanilla gives up some conveniences of servers that hold content: there
is no server-side history, search, or delivery while a node is offline,
and older posts survive only as long as some nodes keep them. In return,
no site becomes the owner of people's identities or posts.

One thing Vanilla sites share with Mastodon instances: the site serves
the app that runs in the browser, so people must trust that site to serve
an honest copy of it (see the list of Vanilla sites in the app).

## Technology direction

The current architectural direction includes:

-   Browser-based application.
-   JavaScript.
-   IndexedDB for local persistence.
-   WebRTC DataChannels for peer-to-peer communication.
-   WebSocket over HTTPS/WSS for signaling.
-   STUN for connectivity discovery and TURN as a relay fallback when
    needed.
-   Cryptographic signatures for posts, events, and announcements.

The libraries, cryptographic algorithms, and wire formats chosen so far
are recorded in `PROJECT.md` (Section 19.1) and
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Pages

The main feed does not change while you read it: posts from other nodes
wait behind a **Show new posts** button at the top of the screen, while
your own posts appear at once. An empty feed first fills with up to 10
posts. `/notifications`, linked from the feed, lists your posts that other
nodes liked, shared, flagged, or answered, latest interaction first; the
link and the tab title show how many have news since you last looked.
Replies that you reveal with **Show new posts** count as seen.
Replies are written right below the post they answer; Esc cancels one
and keeps its draft for later.

`/posts/{post_id}` shows one post; when it is not stored in this browser,
the page searches other nodes for it, hop by hop, like a search.
`/nodes/{node_id}` lists the posts from one node that are stored in this
browser, and searches other nodes for more unless that node is connected,
with **Older posts** for earlier pages;
a post's author links to it. The search field at the top of every page opens `/search#q=<words>`,
which lists the stored posts that contain every word, newest first,
ignoring letter case, spacing, and the accents of Latin letters, so
`cafe` finds `Café`; blocked words and interests are compared the same
way. A hashtag such as `#art` finds that
whole tag, not `#artificial`, and hashtags in posts link to a search for
them. The words follow `#`, which browsers do
not send to the site, so the site that serves the app does not see what
is searched. The page then asks connected nodes, which ask theirs: first
1 hop away, then 2, up to the search distance in Node settings (3 by
default, 6 at most), stopping early once there are 20 results; **Search
further** goes one hop further. Results return the way the search came
and are checked and moderated before they are kept. Searching other nodes
sends the search words, the post ID, or the node ID to every node it
reaches.

## Development roadmap

The initial implementation is expected to proceed incrementally:

1.  Local application, node identity, and persistent storage.
2.  A minimal bootstrap/signaling service.
3.  A WebRTC connection between two browser nodes.
4.  Post exchange and signed interaction events.
5.  Multiple peers, catalogs, selective requests, and bounded
    replication.
6.  Multiple bootstrap servers and replicated discovery announcements.
7.  Interests, peer selection, local moderation, and temporary storage
    cleanup.
8.  Resilience, security hardening, interoperability tests, and
    documentation.
9.  Vanilla sites and their federation, so that nodes of every site form
    one network.
10. Search of post texts on the node and, hop by hop, on other nodes.

All ten steps have a first implementation. The first milestone is a
small working network, not a production-scale social platform, and what
has not been tested yet is listed in [docs/TESTING.md](docs/TESTING.md).

## Contributing

Vanilla is intended to be an open project that can be maintained,
extended, and forked by volunteers.

Contributions may include:

-   Client and server implementation.
-   Protocol design and documentation.
-   Security and privacy reviews.
-   Browser compatibility testing.
-   Usability improvements.
-   Independent bootstrap/signaling server operation.

See [CONTRIBUTING.md](CONTRIBUTING.md) and
[PHILOSOPHY.md](PHILOSOPHY.md).

Please read [`PROJECT.md`](PROJECT.md) for the current requirements and
architectural specification, and [`AGENTS.md`](AGENTS.md) for
repository-specific instructions for coding agents.

Before making a substantial architectural change, discuss the proposal
and its trade-offs in an issue or design discussion. Keep
implementations incremental, testable, and interoperable.

## Project principles

-   No mandatory central authority.
-   No required real-world identity.
-   Independent node identities and local policies.
-   Open protocols and independently operated infrastructure.
-   Replication and discovery that tolerate partial failures.
-   Explicit limits and validation for untrusted network messages.
-   Small, understandable steps over premature complexity.

## License

Vanilla is intended to be released under the [MIT License](LICENSE).

------------------------------------------------------------------------

**Vanilla is an experiment in building a social network that can outlive
any one server, operator, or organization.**
