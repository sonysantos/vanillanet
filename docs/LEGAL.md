# Legal compatibility notes

This file records how the current code relates to the laws that were
considered while adapting it, what it leaves to the people who run sites
and nodes, and what is still missing. It was written on 15 December 2026,
and last updated on 16 December 2026, by the developers, not by lawyers: it is **not legal advice**, laws
change, and several points depend on interpretations that no court has
settled. Operators should check their own situation.

## Who answers for what

Vanilla has no central operator. Each role is played by different people:

| Role | What it handles | Who answers for it |
|---|---|---|
| Site (`server/main.js`) | the app's files, signaling, STUN, site federation; IP addresses and connection setup data, never posts; the node IDs its operator refuses | the site's operator |
| Support node, relay only | passes posts, interactions, deletions, searches, and requests for history between nodes; keeps nothing of others, and in memory only the record IDs its connected neighbors hold | its operator |
| Support node, storage | like any node: stores the posts and interactions that reach it and serves them | its operator, as a host |
| Browser node | the person's identity, posts, and the posts and interactions it received, in IndexedDB | the person, for what they publish and keep |

A support node needs no site: one person may run a site, a support node,
both, or neither. Publishing is public by design; the household
exemption of data protection laws generally does not cover publication to
an indefinite number of people, so people who publish about others take
on their own duties.

## What the code provides

- **A privacy notice** at `/privacy` on every site (`privacy.html`,
  `src/privacy.js`): what the site, other nodes, and the browser see and
  keep; the legal basis; that records and IP addresses reach nodes in
  other countries; that published content is public, how authors delete
  a post, and that its copies cannot all be deleted; how to delete local
  data; the right to complain to a data protection authority; that the
  service is only for people 18 or older, with a section for parents and
  guardians on the risks and whom to write to; and the operator's name, contact,
  server location, access log retention, support node mode, and legal
  representatives in the EU and Brazil when set, from the
  `VANILLA_OPERATOR_*` settings (`server/operator.js`), served as JSON at
  `/api/operator`. A malformed setting stops the server instead of
  showing something else.
- **Notice before connection.** A new node shows a short notice and does
  not connect, automatically or by **Connect**, until it is dismissed,
  since peers and servers would learn its IP address. The notice says
  first that Vanilla is only for people 18 or older, and **Got it** works
  only once the owner checks that they are. The node keeps only that the
  age was confirmed (`MINIMUM_AGE` in `src/storage.js`), not the age; a
  notice dismissed before the age was asked is shown again.
- **No tracking.** No analytics, advertising, or third-party requests;
  the server logs no IP addresses (a proxy in front of it may: see
  `docs/DEPLOYMENT.md`).
- **Local data stays local.** Keys and posts are kept in the browser;
  backups leave it only when downloaded, encrypted with a passphrase.
  The browser storage used is strictly necessary for the service the
  person asked for.
- **Deleting local data.** Backup and restore → **Delete all data in this
  browser** deletes the whole local database.
- **Deleting a post** (`delete_event`, `PROJECT.md` Section 11.6). The
  author deletes their own post on every node that receives the deletion;
  nodes keep the newest 10,000 deletions of others so that the post does
  not come back. Replies by others are kept.
- **Local moderation.** Blocked words and authors are discarded and not
  relayed; blocking deletes what was stored. **Remove from this node**
  deletes one post of another node from this node only and refuses it
  from then on, which lets a storage support node act on a request about
  one specific post.
- **Relay only** (`PROJECT.md` Section 8). A support node can run without
  keeping anything of others, which places it as a transmitter rather
  than a host.
- **Search queries** go only to nodes, never to sites; the search terms
  stay in the URL fragment, which browsers do not send.
- **Refusing a node** (`server/denied-nodes.js`). A site's operator can
  list node IDs that the site refuses until a date, by default for 90
  days; the list keeps nothing else, and the log never names a node.

## Brazil

**LGPD (Lei 13.709/2018).** Applies to processing in Brazil or of people
in Brazil. IP addresses and pseudonymous node IDs are personal data.

- Covered: transparency (the privacy notice, with the legal basis, data
  reaching other countries, the right to complain, and the operator's
  details), minimization (the server logs no IPs, no tracking), deletion
  of local data and of one's own posts, the notice before connection.
- Left to the operator: confirming the legal basis stated in the notice
  (providing the service asked for and legitimate interest), access log
  retention, answering requests, security, and reporting incidents to
  the ANPD.

**Marco Civil da Internet (Lei 12.965/2014).** Article 15 requires
application providers that are legal entities acting professionally and
for profit to keep access records for six months. Volunteers running a
site as individuals are not covered; a company running one would have to
keep the access logs of its site.

**ECA Digital (Lei 15.211/2025)**, in force since 17 March 2026. It
applies to IT services directed to children and adolescents in Brazil or
of "acesso provável" by them, wherever the provider is (Art. 1), and
"acesso provável" includes services that allow social interaction and
large-scale sharing between users. There is no exemption for
non-profits, individuals, open source, or decentralized services; Art.
39 only scales the duties by the provider's size, number of users, and
ability to influence content, and Art. 2 §2 excludes open interconnection
protocols. The law does not define "fornecedor": in Vanilla, the site
operator who serves the app is the likeliest one.

- Covered: Vanilla is only for people 18 or older, said first on the
  notice and on `/privacy`, and confirmed by each owner before the node
  connects (Art. 24 §1 I). No profiling, advertising, monetization,
  boosting, or loot boxes (Arts. 20, 22, 23, 26). Information on risks
  for parents and guardians on `/privacy` (Art. 16). Removal on notice
  without a court order, and reports of sexual exploitation and grooming
  to the authorities, are described for operators in
  `docs/DEPLOYMENT.md` (Arts. 27, 29).
- The age check is a self-declaration. Art. 9 §1 forbids that only for
  content improper for minors, such as pornography (Art. 9 §2), which a
  text network is not; but Art. 24 §1 III asks social networks to keep
  improving age checks, and the ANPD may find a declaration too weak.
- Not covered, and hard to cover without accounts or a central operator:
  linking accounts of minors to a guardian (Art. 24), parental
  supervision tools (Arts. 17, 18), and telling an author why a post was
  removed (Art. 30).
- Keeping data on reported abuse (Art. 27 §2): a site and a relay-only
  support node never hold posts, so they have none to keep; a storage
  support node holds a post until its operator removes it. For a report,
  `docs/DEPLOYMENT.md` has the operator note the post's link, author,
  text, and time from their own browser.
- Suspending a node with signs that a child uses it (Art. 24 §4): a
  site can refuse a node (`server/denied-nodes.js`, by default for 90
  days, with an appeal by writing to the operator), but only on that
  site, and a new identity is a new node, so it is a gesture of
  diligence, not an effective block.
- A legal representative in Brazil (Art. 40) concerns operators abroad
  who serve people in Brazil: `VANILLA_OPERATOR_REPRESENTATIVE_BR` shows
  one on `/privacy`.
- Transparency reports (Art. 31) apply only above 1 million registered
  users under 18; not applicable.

## European Union

**GDPR.** Applies to operators in the EU, and to operators elsewhere that
offer the service to people in the EU.

- Covered as for the LGPD.
- Left to the operator: the legal basis; telling people when data leaves
  the country (`VANILLA_OPERATOR_HOSTING`); for operators outside the EU
  that serve people there, possibly naming a representative in the EU
  (Article 27; `VANILLA_OPERATOR_REPRESENTATIVE_EU` shows one on
  `/privacy`); answering requests; reporting breaches within 72 hours.
- Peer-to-peer connections send IP addresses and published records to
  nodes in any country, and linked sites exchange node announcements.
  This is inherent to the design; the notice says that data reaches
  other countries whose law may protect it less. Whether that suffices
  for the rules on international transfers is not settled.

**ePrivacy Directive.** The browser storage used is strictly necessary
for the service asked for, so no consent banner is needed; the notice is
informative.

**Digital Services Act.** Whether it reaches volunteers who provide a
service without any remuneration is uncertain. If it does:

- a site is at most a transmitter of connection data;
- a relay-only support node is a "mere conduit" (Article 4): no duty to
  act on notices;
- a storage support node is a host (Article 6), with a point of contact
  (Articles 11–12, covered by `VANILLA_OPERATOR_CONTACT` when the site and
  node share an operator), a legal representative in the EU for operators
  outside it (Article 13, `VANILLA_OPERATOR_REPRESENTATIVE_EU`), and a
  notice-and-action mechanism (Articles 16–17): **Remove from this node** removes one specific post; explaining
  each decision to the person who sent the notice is left to the
  operator.

**Terrorist content regulation (2021/784).** Hosts must remove content
within one hour of an order. Relevant to storage support nodes only:
**Remove from this node** removes the post, and the operator must be
reachable to act within the hour.

## United States

- **No general federal privacy law.** State laws such as the CCPA apply to
  for-profit businesses above revenue or volume thresholds, not to
  volunteers.
- **COPPA** applies to commercial services directed to children under 13,
  or that knowingly collect their data. Vanilla is not directed to
  children, and the notice says it is only for people 18 or older.
- **State laws on minors and social media** (Utah, Texas, Florida, and
  others) assume accounts and size thresholds, and several are suspended
  in court. Not applicable now; to be watched.
- **Section 230** protects operators from liability for what others
  publish.
- **DMCA §512.** A relay-only support node is a transitory communication
  (§512(a)), which needs no designated agent. A storage support node is
  storage at the direction of users (§512(c)): its protection requires a
  designated agent registered with the Copyright Office and a policy on
  repeat infringers. `docs/DEPLOYMENT.md` mentions the agent.
- **18 U.S.C. §2258A.** Providers that learn of child sexual abuse
  material must report it to the NCMEC. Text only lowers the risk; the
  duty stays, and `docs/DEPLOYMENT.md` says so.
- **FTC Act §5** forbids deceptive privacy statements. The claims of the
  notice were checked against the code: the server logs no IPs, peer
  connections are encrypted (DTLS), and there is no tracking.

## Known gaps

To do in the code or documentation: none known now.

Accepted limits of the design:

- Copies of a post on other nodes cannot all be deleted; deletion reaches
  the nodes that receive it, and a node that never does keeps its copy.
- Forged deletions for posts a node does not hold take room among the
  10,000 deletions kept, so a flood could push out real ones.
- Every node that a search reaches sees its terms; every connected peer
  learns a node's IP address.
- A site's refusal of a node holds on that site only, and a new identity
  escapes it.
