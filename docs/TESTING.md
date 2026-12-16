# Testing Vanilla

This document describes what the automated and manual checks cover, and
what has not been tested because it needs real networks, real sites,
other devices, or long periods of time. Passing tests here do not prove
that Vanilla works across real networks (see `AGENTS.md`, Section 8).

## What is tested

### Unit and integration tests (`npm test`)

`node --test` runs the files in `test/`. They need no network beyond the
local machine:

- **Records and cryptography:** identities, signed envelopes, posts,
  interaction events, conversations, encrypted backups, server keys, and
  the fixed examples in `docs/protocol-vectors.json`.
- **Node logic:** storage, post deletion, new app versions, retention, moderation, interests and affinity,
  conversations, notifications, local search and the routing of searches
  between nodes, the choice of the sites' STUN servers, the peer protocol, and WebRTC negotiation against a fake
  `RTCPeerConnection`, including both nodes starting a connection at once.
- **Signaling:** the signaling server and client over real WebSockets on
  `127.0.0.1`, authentication, limits, the pool of up to several
  servers per node, and nodes a site refuses: the list, its request file
  in a temporary directory, its dates, and the refusal by the server.
- **STUN:** the site's STUN server over real UDP on `127.0.0.1`, its
  answers checked against the sample messages of RFC 5769, malformed and
  unrelated datagrams ignored, and the limit per address.
- **Sites:** static app serving with the content security policy on
  pages, the privacy page and the operator details for it, the site announcement, registration with
  address checks, the registry file, list exchange, re-checks, and
  removal, with the time simulated where days are involved.
- **Federation:** links between two or three sites started in the same
  process, link limits, duplicate links, presence, forwarding through one
  site, candidates by affinity, and sites that break the protocol.

Loopback addresses are normally refused as sites. The tests allow them
with the development option `VANILLA_SITES_ALLOW_LOOPBACK`, so every site
runs on `127.0.0.1` with plain HTTP.

### Browser scenarios (`npm run test:browser`)

`browser-test/run.mjs` builds the app and runs nodes in installed
headless browsers on one machine. The scenarios are:

- three nodes spreading a post;
- an empty feed that fills with 10 posts and then holds the rest behind
  its new posts button, while it shows the reader's own posts at once;
- a like and a reply that become a notification on the feed's link, the
  tab title, and the notifications page, cleared once the page is opened;
- a reply revealed with the new posts button that no longer counts as a
  notification, also after a reload;
- the short privacy notice, shown until dismissed, which **Got it**
  does only once the age is confirmed, with no connection
  before that, not even by pressing Connect, and **Delete all data
  in this browser**, which leads to `/privacy` with the site operator's
  details and leaves a new node on the next visit;
- a reply written below its post that survives a redraw, is canceled with
  Esc, and keeps its draft apart from a new post's;
- a node that was away catching up;
- a deleted post leaving two connected nodes and a third that was away
  when it was deleted, with the reply of another node kept and marked as
  answering a deleted post;
- a post of another node removed with **Remove from this node**: only
  own posts offer Delete and only others' posts offer Remove, the
  confirmation says other nodes keep their copies, the author keeps the
  post, and the post does not come back after a reload;
- a Firefox node and a Chromium node exchanging posts;
- connected nodes that keep working after the signaling server stops;
- a page that notices that its site now serves another build, and says
  that a new version is available;
- the hint to reload, absent for a node alone on its site, shown for a
  node whose signaling server is gone, which keeps its draft until Reload
  is pressed (the test build shows the hint after 3 seconds, not 60);
- a STUN server of `server/stun.js` giving a Chromium page a
  server-reflexive candidate, asked at this machine's network address;
- a search from the field at the top that lists the matching stored
  posts, never sends the query to the static server, and finds a whole
  hashtag from a link in a post;
- a search in a chain of three nodes connected by hand, where only the
  node two hops away holds the post: a 1-hop search finds nothing,
  **Search further** reaches it, and the result returns through the
  middle node, which runs in Firefox when Firefox is installed;
- the same chain, where the first node opens the link of a post that only
  the third holds, or the page of the third node and then its older
  posts;
- a chain whose middle node is relay only: posts each end wrote before
  they connected cross it as history; a new post, a like, and a search
  for a post two hops away cross it; a post and a deletion made while the
  third node was away reach it when it returns; and the relay ends with
  nothing of the other nodes in its database;
- three sites where the first and the third are not linked: a node that
  uses only the first site connects directly to a node with the same
  interests that uses only the third, with signaling forwarded through
  the second site; there, a page served by a site is checked to run under
  its content security policy in Chromium, with styles and WebAssembly
  working.

They check browser WebRTC and app logic, not real networks.

### Manual checks during development

While building Phases 8 and 9, short scripts outside the repository
started local sites and headless Chrome nodes to check:

- two nodes connected through a site that also served the app;
- a site registered through the registration page;
- three sites exchanging their lists after one maintenance round;
- a node on one site and a node on another connecting and passing a post;
- two linked sites relinking after one restarted;
- a browser node's presence reaching a linked site and ending when the
  browser closed;
- two browser nodes, each limited to its own site, meeting through a
  server's suggestion and connecting with signaling forwarded between the
  sites.

All of them ran on one machine over loopback.

### The first site

On 13 December 2026 the first site, `https://vanill.app/`, was set up
with `docs/DEPLOYMENT.md` on an Ubuntu 24.04 server with Node.js 24 and
Caddy, behind a Let's Encrypt certificate obtained by Caddy, with DNS
records that point directly to the server. Two browser nodes on one
computer opened the site, connected to its signaling service, and
exchanged posts.

### A support node

A relay-only support node has not run on a real server yet; the browser
suite checks relay only on one machine.

A headless Chrome started with a persistent profile and the site's
address, as `docs/DEPLOYMENT.md` describes, was checked on one Windows
machine against a local site: an author published and left, and a node
that arrived afterwards received the post from the support node alone;
after a restart the support node kept its identity and posts; a WebRTC
UDP port range set in the profile's preferences was used; and the flag
that disables `.local` addresses made it announce its real addresses.

On 14 December 2026 a support node ran on the first site's server, with
Chrome 159, the policy file, and the systemd unit of the guide. Its UDP
sockets stayed in the policy's port range, a restart opened a single page
without restoring the previous session, and a browser node on a home
network behind NAT connected to it over the internet through the
hosting provider's firewall. This was the first WebRTC connection of
Vanilla across real networks.

### Two sites and direct connections

On 14 December 2026, after the first site began answering STUN, a phone
on mobile data connected directly to a browser node on a home network,
with the support node stopped: the first direct connection between two
browser nodes on different networks.

The same day a second site, with its own domain at another hosting
provider, ran on Ubuntu behind Apache with the configuration of
`docs/DEPLOYMENT.md`. It was registered through the first site's
`/register` page, and the two sites linked. A node on each site, each
using only its own site's signaling server ("Simultaneous servers" set to
1), connected directly to the other and received its posts, in both
directions.

This test found two bugs that the local tests had missed, both fixed with
a test: the signaling heartbeat closed every accepted federation link at
its next tick, which local links never lasted long enough to reach; and a
node with one signaling server sent offers and ICE candidates faster than
the server's rate limit when it started several connections at once, so
the server disconnected it.

## What has not been tested

Each item gives the reason, and how it could be tested later.

### Networks

- **Real networks and NAT.** Connections across real networks were made
  only between one home network, one mobile network, and two hosting
  providers (see above). Other NAT types, corporate firewalls, and
  networks where only a TURN relay works were never tried. *Later:*
  nodes on more networks, with and without a TURN server.
- **Latency, loss, and unstable connections.** Loopback has none.
  *Later:* real networks, or a network emulator that adds delay and loss.

### Sites

- **Other systems and proxies.** Sites ran on Ubuntu with Caddy and with
  Apache (see above). The nginx and coturn examples in
  `docs/DEPLOYMENT.md`, and other systems, were never tried. *Later:*
  more sites, following that guide.
- **More than two real sites.** Forwarding through a third site, when
  two sites are not linked to each other, was tested only on one
  machine. *Later:* a third real site.
- **Registration of public sites.** The address checks that refuse
  private and local addresses were tested with fixed IP addresses, and
  registration itself only with loopback allowed.
  Verifying a public site, and the protection against server-side request
  forgery when real DNS answers change, were not tested. *Later:* test
  sites on public addresses, and a DNS name that switches between a
  public and a private address.
- **Maintenance over days.** Re-checks, removal after 7 days, and list
  exchange were tested with simulated time and single rounds, never by
  running sites for days. *Later:* a few test sites left running.

### Federation at scale

- **Many sites and links.** Tests used at most three sites. Hundreds of
  simultaneous links, registries of thousands of sites, and the claim
  that two hops reach almost every site were only simulated (random meshes
  with 256 links per site). *Later:* many site processes on several
  machines, or a load test of one site with many links.
- **Real limits.** The limits of 512 present nodes per link and 20,000
  nodes per site were tested with small values set for the tests.
  *Later:* load tests with generated nodes.
- **Many nodes asking for candidates.** Choosing among many suggestions,
  and how the network forms when many nodes join at once, were not
  tested. *Later:* a simulation of node behavior, and tests with many
  browser nodes.
- **Search at scale.** Search was tested in a chain of three browser
  nodes and in simulated networks of up to eight routers. The traffic of
  many simultaneous searches, rings of 4 to 6 hops in large networks,
  and nodes that flood queries or withhold results were not measured.
  *Later:* a simulation of search traffic, and tests with many browser
  nodes.
- **Malicious sites in practice.** Dishonest messages were sent by hand in
  tests. A site that behaves badly over time, or several cooperating
  sites, were not studied.

### Browsers and devices

- **Firefox with search.** Firefox opened the real sites in the manual
  tests above, under the content security policy. In search it was tested
  only in the browser scenarios, where it relayed and never searched
  itself.
- **Safari and mobile browsers.** One phone browser connected in the
  manual test above; mobile browsers were not checked one by one, and no
  test runner drives them yet.
- **Background tabs and sleeping devices.** Browsers slow down or suspend
  pages in the background, which affects timers, heartbeats, and
  announcements. *Later:* manual tests on phones and laptops.

### Time and long use

- **Clocks out of sync.** Announcements and records carry times; nodes
  and servers with very different clocks were tested only in specific
  checks with simulated time. *Later:* machines with clocks set apart.
- **Long use.** Storage growth, retention over weeks, and the node
  directory over long sessions were not observed in real use.

## Reporting test conditions

When a change touches networking, describe how it was tested: browsers,
machines, networks, and anything that was not tested (see
`CONTRIBUTING.md`). When an item above gets tested, move it to the first
part of this document with the conditions used.
