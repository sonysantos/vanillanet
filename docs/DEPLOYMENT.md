# Running a Vanilla site

A Vanilla site serves the app and its signaling service from one HTTPS
address, keeps a list of other sites, and links to them (federation), so
that nodes of every site form one network. A site stores no posts or
identities: those stay in the browsers. This guide sets one up on a Linux
server behind a TLS proxy.

Vanilla is a proof of concept. The first site, `https://vanill.app/`, was
set up with this guide on Ubuntu 24.04 with Caddy, and a second site on
Ubuntu with Apache; other systems, nginx, and coturn have not been tried
(see [TESTING.md](TESTING.md)). Please report what works and what does
not.

## What you need

- A server with a public IP address. The examples use Ubuntu 24.04.
- A domain name, for example `vanilla.example.org`.
- Node.js 24 or later, with npm.
- A TLS proxy, such as Caddy, Apache, or nginx.
- Optionally, a TURN server for nodes that cannot connect directly (see
  the end of this guide).

## 1. Prepare the server

**DNS.** Point the domain at the server: an `A` record with its IPv4
address and, optionally, an `AAAA` record with its IPv6 address. A
provider may give the server a whole IPv6 range, such as
`2a01:db8:1:2::/64`; the record takes one address, usually the first of
the range (`2a01:db8:1:2::1`). Check it with `ip -6 addr show scope
global`. If the DNS provider can also proxy traffic (as Cloudflare does),
turn that off for these records ("DNS only"): such a proxy adds a second
address to `X-Forwarded-For`, so the server would see every client with
one IP address and share its per-IP limits among all of them; it may also
insert scripts into the pages, which the site's content security policy
blocks; and it would see all signaling traffic.

**Firewall.** Allow incoming TCP 22 (SSH), 80, and 443, and **UDP 3478**
(STUN), and optionally UDP 443 (HTTP/3) and ICMP. Port 80 is needed for
the certificate and the redirect to HTTPS. The site answers STUN on UDP
3478 directly, not through the proxy, so that browsers learn their public
addresses and can connect to each other. Do not open 8787: the Vanilla
server must only be reached through the proxy. When the firewall is in the hosting provider's
panel, add the SSH rule before applying it, or the session is cut off.

**Node.js.** Distribution packages are often older than Node.js 24. One
way to install it is the NodeSource repository (read the script before
running it):

```sh
sudo apt update
sudo apt install -y git curl
curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource_setup.sh
sudo bash nodesource_setup.sh
sudo apt install -y nodejs
node --version   # v24 or later
which node       # /usr/bin/node, the path used by the service below
```

## 2. Install and build

Run the site as its own unprivileged user. Its home directory is closed
to other users, so run the commands inside it as that user:

```sh
sudo useradd --system --create-home --home-dir /opt/vanillanet vanilla
sudo -u vanilla git clone https://github.com/sonysantos/vanillanet.git /opt/vanillanet/app
sudo -u vanilla bash -c 'cd /opt/vanillanet/app && npm ci && npm run build'
sudo ls /opt/vanillanet/app/dist   # index.html, register.html, assets
```

npm warns when Node.js is older than the version the project declares.
The build in `dist/` uses the signaling service of the site it is served
from, so it needs no settings.

## 3. Run the server as a service

The server listens on `127.0.0.1:8787` and must only be reached through
the proxy. A systemd unit, `/etc/systemd/system/vanilla.service`:

```ini
[Unit]
Description=Vanilla site
After=network-online.target
Wants=network-online.target

[Service]
User=vanilla
WorkingDirectory=/opt/vanillanet/app
Environment=VANILLA_SITE_URL=https://vanilla.example.org/
Environment=VANILLA_TRUST_PROXY=true
Environment=VANILLA_SERVER_KEY_FILE=/var/lib/vanilla/server-key.json
Environment=VANILLA_SITES_FILE=/var/lib/vanilla/sites.json
Environment=VANILLA_DENIED_NODES_DIR=/var/lib/vanilla/denied-nodes
Environment="VANILLA_OPERATOR_NAME=Your name"
Environment=VANILLA_OPERATOR_CONTACT=privacy@example.org
Environment="VANILLA_OPERATOR_HOSTING=Germany (Hetzner)"
Environment=VANILLA_OPERATOR_LOG_DAYS=0
StateDirectory=vanilla
ExecStart=/usr/bin/node server/main.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now vanilla
sleep 3
sudo journalctl -u vanilla -n 30 --no-pager
curl -s http://127.0.0.1:8787/.well-known/vanilla-server.json
```

On first start the server creates its key and prints its server ID, the
announced endpoints, the site address, and the STUN port. Starting takes
a few seconds, and the STUN line comes last: without the `sleep`, the log
may not show it yet. The key file holds only the
private seed: whoever has it can act as the site.
**Keep the key file private and back it up.** The server ID is derived
from it: with a new key, nodes that know the old one refuse the server
until their owners press **Forget key**, and other sites treat it as a
new site.

## 4. Put a TLS proxy in front

The proxy must forward all paths, including WebSocket upgrades on `/`
(nodes) and `/federation` (other sites). Because the server limits
registrations and connections per client IP, the proxy must **replace**
`X-Forwarded-For` with the client address, never append to it; the
server accepts only a single address there, and only with
`VANILLA_TRUST_PROXY=true`.

**Caddy** obtains certificates by itself and forwards WebSockets. Install
it from its official repository:

```sh
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo chmod o+r /usr/share/keyrings/caddy-stable-archive-keyring.gpg /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy
```

Replace the whole content of `/etc/caddy/Caddyfile` with:

```caddyfile
vanilla.example.org {
	reverse_proxy 127.0.0.1:8787
}
```

Then apply it and wait for the certificate, usually a few seconds:

```sh
sudo caddy fmt --overwrite /etc/caddy/Caddyfile
sudo systemctl reload caddy
sudo journalctl -u caddy --since "5 minutes ago" --no-pager | grep -iE "certificate obtained|error|fail"
```

The line `certificate obtained successfully` confirms it. On the first
run, lines saying that an account is being created, with a "no such file
or directory" error, are normal. If the certificate fails, check the DNS
records and that ports 80 and 443 are open.

With the DNS record set to "DNS only", clients reach Caddy directly, and
Caddy sets `X-Forwarded-For` from the client address and ignores the
value a client sent unless `trusted_proxies` is configured; check this in
the documentation of your Caddy version.

**nginx**, with a certificate from a tool such as Certbot:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name vanilla.example.org;
    ssl_certificate     /etc/letsencrypt/live/vanilla.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/vanilla.example.org/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_read_timeout 120s;
    }
}
```

**Apache** 2.4.47 or later, with a certificate from Certbot. Enable the
modules:

```sh
sudo a2enmod ssl proxy proxy_http proxy_wstunnel headers
```

Create `/etc/apache2/sites-available/000-vanilla.example.org.conf`:

```apache
<VirtualHost *:80>
    ServerName vanilla.example.org
    Redirect permanent / https://vanilla.example.org/
</VirtualHost>

<VirtualHost *:443>
    ServerName vanilla.example.org
    ProxyPreserveHost On
    # The Vanilla server accepts a single address here; mod_proxy then adds the client's.
    RequestHeader unset X-Forwarded-For early
    ProxyPass / http://127.0.0.1:8787/ upgrade=websocket
    ProxyPassReverse / http://127.0.0.1:8787/
    ProxyTimeout 120
    SSLEngine on
    SSLCertificateFile /etc/letsencrypt/live/vanilla.example.org/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/vanilla.example.org/privkey.pem
    Include /etc/letsencrypt/options-ssl-apache.conf
</VirtualHost>
```

Get the certificate first with `certonly`, which changes no site, then
enable the site:

```sh
sudo certbot certonly --apache -d vanilla.example.org
sudo a2ensite 000-vanilla.example.org
sudo apache2ctl configtest && sudo systemctl reload apache2
sudo apache2ctl -S 2>/dev/null | grep -i vanilla
```

The last command must list `vanilla.example.org` on ports 80 and 443 in
the `000-` file. Apache uses the first site whose name matches, so a
site that already answers for `*.example.org` takes the address unless
the Vanilla site is loaded before it; the `000-` prefix does that. Do not
let `certbot --apache` install the certificate: on a server with such a
wildcard site it may install it into that other site and break its
certificate.

## 5. Check the site

```sh
curl https://vanilla.example.org/.well-known/vanilla-server.json
```

The answer is the site's signed announcement: its `site_url` must be
`https://vanilla.example.org/` and its endpoint `wss://vanilla.example.org/`.
Then open the site in a browser: the node is created and the Network panel
shows the site's signaling server as connected. A second browser profile,
or a private window, is a second node; the two should connect and
exchange posts. For a test across real networks, use a device on another
network, such as a phone on mobile data.

The server sends its pages with a `Content-Security-Policy` header that
lets them run only the site's own scripts and styles. Do not let the proxy
replace it, and do not add inline scripts or styles to the built pages,
since the policy blocks them:

```sh
curl -sI https://vanilla.example.org/ | grep -i content-security-policy
```

## 6. Join the network

A new site knows no other sites. If yours is the first site, there is
nothing to join: other sites register on yours instead. Open `/register` on a site that is
already part of the network and submit your site address. That site
fetches your announcement, approves your site when the signature is
valid and names the same address, and registers itself on your site in
return. From then on your site:

- links to up to 256 sites of its list, and logs `Linked to site …`;
- every hour, checks its sites again, drops those unreachable for a week,
  and learns new sites from the lists of others;
- shares which nodes are present on it with linked sites and forwards
  connection setup between nodes of different sites.

Anyone can register a site on yours through its own `/register` page, up
to 5 registrations per client IP per hour.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `VANILLA_SITE_URL` | none | The site address, `https://` and a host; turns the server into a site |
| `VANILLA_SITE_DIR` | `dist/` | The built app to serve |
| `VANILLA_SERVER_KEY_FILE` | `server/.data/server-key.json` | The server's private key |
| `VANILLA_SITES_FILE` | `server/.data/sites.json` | The list of approved sites |
| `VANILLA_DENIED_NODES_DIR` | `server/.data/denied-nodes/` | The nodes the site refuses, and the requests that change them (see "Refusing a node") |
| `VANILLA_TRUST_PROXY` | `false` | Read the client IP from `X-Forwarded-For`; only behind a proxy that replaces it |
| `VANILLA_SERVER_HOST` | `127.0.0.1` | Listening address; keep the default behind a proxy on the same machine |
| `VANILLA_SERVER_PORT` | `8787` | Listening port |
| `VANILLA_FEDERATION_MAX_LINKS` | `256` | Links to other sites, from 0 to 256 |
| `VANILLA_SITE_REGISTRATIONS_PER_HOUR` | `5` | Site registrations per client IP per hour |
| `VANILLA_SIGNAL_*` | see `PROJECT.md` | Lower limits for nodes: timeouts, message sizes and rates, connections per IP, and node count. Browsers send up to 8 messages per second in bursts of 16, so a lower message rate disconnects them |
| `VANILLA_STUN_PORT` | `3478` | UDP port of the site's STUN server; `0` turns it off. Nodes look for STUN on 3478 only |
| `VANILLA_STUN_HOST` | `::` | Address the STUN server listens on; `::` also takes IPv4 where the system allows it. Use `0.0.0.0` where IPv6 is off |
| `VANILLA_SITES_ALLOW_LOOPBACK` | `false` | Development only: accept sites on this machine. **Never set it on a public site** |
| `VANILLA_OPERATOR_NAME` | none | Who runs the site, shown on its privacy notice (`/privacy`); up to 200 characters |
| `VANILLA_OPERATOR_CONTACT` | none | An email address or an `https://` address where people can reach the operator |
| `VANILLA_OPERATOR_HOSTING` | none | Where the server is, such as `Germany (Hetzner)` |
| `VANILLA_OPERATOR_LOG_DAYS` | none | How many days the proxy keeps access logs; `0` if it keeps none |
| `VANILLA_OPERATOR_SUPPORT_NODE` | none | `relay` or `storage` if you also run a support node (see "Optional: a support node"), `none` if you do not |
| `VANILLA_OPERATOR_REPRESENTATIVE_EU` | none | If you are outside the European Union and serve people there: your representative in the EU, name and contact as text |
| `VANILLA_OPERATOR_REPRESENTATIVE_BR` | none | If you are outside Brazil and serve people there: your legal representative in Brazil, name and contact as text |

The server refuses to start when one of the `VANILLA_OPERATOR_*`
settings is malformed, so the privacy notice never shows something else
than you meant. Values with spaces go in quotes in the systemd unit, as
in step 3.

`VANILLA_SERVER_PUBLIC_URLS` is for signaling-only servers; a site
announces `wss://` at its own address.

## Updating

```sh
sudo -u vanilla bash -c 'cd /opt/vanillanet/app && git pull && npm ci && npm run build'
sudo systemctl restart vanilla
```

The key, the site list, and the list of refused nodes are kept. When the signaling or federation
version changes, older nodes and sites cannot talk to the new one until
they update as well; nodes update when their pages reload.

Container images for a site and a support node are a possible later
addition; `PROJECT.md` (Section 19.3) lists what an evaluation found.

## What a site operator sees

- **IP addresses.** The site sees the IP address of every node that
  connects to it, and the offers and ICE candidates it carries or
  forwards, which can include the IP addresses of the nodes negotiating.
- **Public node data.** Node announcements, with their interests and
  servers, which are public anyway.
- **Not** posts, interactions, or private keys: those travel directly
  between browsers over encrypted connections. A support node, if you run
  one, is the exception: it sees what passes through it, and in storage
  mode it keeps copies of posts like any other node.

The server logs only its own start, its server ID, links to other
sites, and the outcome of requests to refuse nodes, without naming them.
It keeps on disk only its key, its list of sites, and the node IDs you
refuse (see "Refusing a node"). If the proxy keeps access logs, they contain client IP addresses;
keep them only as long as you need them.

## Privacy and data protection law

Running a site makes you responsible for the personal data that reaches
your server, under the law of the country where you live and, often, of
the countries of the people you serve: for example Brazil's LGPD or the
European Union's GDPR. IP addresses are personal data under both. This
section is not legal advice; it lists what the software does and what is
left to you. `docs/LEGAL.md` sums up the laws considered so far and the
known gaps.

**The privacy notice.** Every site serves `/privacy`, linked from the
footer of the app and from a short notice that each new node sees on the
feed; a new node connects only after it is dismissed. The text is the same on every site; set the
`VANILLA_OPERATOR_*` settings so that it names you, says how to reach you,
where the server is, how long the proxy keeps access logs, whether you
run a support node, and, if you serve people in the EU or Brazil from
outside it, your representative there. Without a contact, the page tells people to ask
whoever gave them the address. After editing the unit, apply it and check
what the page will show:

```sh
sudo systemctl daemon-reload && sudo systemctl restart vanilla
curl -s https://vanilla.example.org/api/operator
```

**Access logs.** Keep the proxy's logs as briefly as you can, and set
`VANILLA_OPERATOR_LOG_DAYS` to match:

- **Caddy** keeps no access logs unless the site block has a `log`
  directive; the Caddyfile of step 4 has none. Its own log, read with
  `journalctl -u caddy`, may still name clients on some errors.
- **Apache** logs every request with the client address, by default in
  `/var/log/apache2/other_vhosts_access.log`, rotated daily and kept 14
  days by `/etc/logrotate.d/apache2` on Ubuntu. To log requests without addresses,
  put these lines inside the `<VirtualHost *:443>` and
  `<VirtualHost *:80>` blocks of the Vanilla site, which then use this
  log instead:

  ```apache
  LogFormat "%t \"%r\" %>s %b" vanilla_noip
  CustomLog ${APACHE_LOG_DIR}/vanilla-access.log vanilla_noip
  ```

  Then `sudo apache2ctl configtest && sudo systemctl reload apache2`. The
  error log still names clients on errors; it is rotated with the rest.
- **nginx** logs client addresses by default; `access_log off;` in the
  `server` block turns that off.

**The systemd journal** keeps the server's log lines, which have no
client addresses, until it reaches its size limit.

**Requests from people.** Someone may ask what you keep about them, or
to delete it:

- Access logs: you usually cannot tell whose address is whose. Say what
  you keep and for how long, and delete the logs if asked to.
- Posts on your support node: a relay-only support node keeps none. In
  storage mode, remove it from the support node's own page with
  **Remove from this node** (see "Configure it" below, which does it from
  the console): the node deletes it and refuses it from then on. To refuse everything a node
  writes, block that node instead. Copies on other nodes are out of your
  reach; say so.
- Refused nodes: the list holds only node IDs and dates, and a node
  leaves it on its date or when you remove it.
- Data in people's browsers is theirs: the app's **Delete all data in
  this browser** removes it.

**Where the server is.** If it is in another country than the people
you serve, say so in `VANILLA_OPERATOR_HOSTING`; laws such as the LGPD
and the GDPR ask you to tell people when their data leaves the country.

**Incidents.** If the server or its logs are breached, the law may require
you to tell the data protection authority and the people affected. Keep
the server updated, and its key and logs readable only by their services.

**Illegal content.** A site carries no posts, but a support node does.
In the European Union, the Digital Services Act may apply even to a
volunteer: a relay-only node is a "mere conduit", with no duty to act on
notices, while a storage node is a host, which needs a point of contact
(`VANILLA_OPERATOR_CONTACT`), a legal representative in the EU if you
are outside it (`VANILLA_OPERATOR_REPRESENTATIVE_EU`), a way to receive notices of illegal content and to
explain each decision, and, for terrorist content, removal within one
hour of an order. In the United States, a provider that learns of child
sexual abuse material on its service must report it to the NCMEC
(CyberTipline), whatever the mode; share the material with no one
but the authorities.
`docs/LEGAL.md` sums up these laws and the known gaps.

**Children and adolescents.** Vanilla is only for people 18 or older;
the app asks each node's owner to confirm it, and `/privacy` tells
parents and guardians to write to you. In Brazil, the ECA Digital (Lei
15.211/2025) applies to services that children and adolescents are
likely to use, wherever the operator is. When someone writes to you:

- **A post that harms a child or adolescent**, reported by the person,
  their guardian, the Ministério Público, or a child protection body,
  with the post identified: on a storage support node, remove it with
  **Remove from this node** and block its author if needed, without
  waiting for a court order; on a relay-only node, block its author so
  the node stops passing their posts. Answer the person who wrote, and
  say that copies on other nodes are out of your reach.
- **Sexual exploitation or abuse of a child, or grooming**: do the same,
  and report it to the authorities: in Brazil, the Polícia Federal or
  SaferNet Brasil (`denuncia.org.br`); in the United States, the NCMEC.
  For the report, open the post in your own browser, an ordinary node,
  at its link (`/posts/POST-ID`), and note its link, its author's node
  ID, its text, and the time; give these to the authorities only, and
  do not forward the post to anyone else. A relay-only support node and
  the site keep nothing of the post, so they have no data of it to
  preserve; a storage support node holds it until you remove it.
- **A node used by a child**: refuse it on your site (see "Refusing a
  node" below) and block it on your support node. The person may appeal
  by writing to you, proving their age: then remove it.

Keep a short record of each report: when it came, what was reported,
and what you did.

**Refusing a node.** A site can refuse nodes: a refused node cannot
connect to its signaling service, and the site neither suggests it to
other nodes nor passes connection requests to or from it. A node
connected when it is refused is disconnected. This keeps it off your
site only: other sites still serve it, nodes already connected to it
stay connected, and a new identity, made by deleting the browser's
data, is a new node.

The list is in `VANILLA_DENIED_NODES_DIR`. To change it without `sudo`,
give your account the `vanilla` group and the directory to that group,
once (log in again afterwards):

```sh
sudo usermod -aG vanilla $USER
sudo install -d -o vanilla -g vanilla -m 2770 /var/lib/vanilla/denied-nodes
```

Then write requests, one per line, to `inbox.txt` in that directory,
with `echo` or an editor:

```sh
echo "add sha256:3f9a…" >> /var/lib/vanilla/denied-nodes/inbox.txt
echo "add sha256:81c0… 2027-01-31" >> /var/lib/vanilla/denied-nodes/inbox.txt
echo "remove sha256:3f9a…" >> /var/lib/vanilla/denied-nodes/inbox.txt
```

`add` refuses a node until the date given (UTC), by default for 90 days;
`remove` accepts it again, as when an appeal succeeds. Within about six
seconds the server applies the requests, deletes `inbox.txt`, and writes
the result to `list.txt`, which shows each refused node and the date it
is accepted again. Lines starting with `#` are ignored. The server logs
the outcome of each line by its number, never the node:

```sh
journalctl -u vanilla | grep 'Denied nodes'
```

Do not edit `list.txt`: the server rewrites it, and drops each line
when its date comes (checked every hour; the node is accepted again
from that date in any case). A malformed `list.txt` stops the server
from starting. The list says that someone probably is a child: keep in
it nothing but what the server writes, and remove a node as soon as
there is no reason to refuse it.

**An honest app.** Nodes trust the site to serve an honest copy of the app: a modified app
could read its users' keys. Serve the build from this repository, and say
so where people can read it.

## Optional: a support node

While the network has few nodes, most posts live only in browsers that
close. A **support node** is an ordinary Vanilla node kept open around
the clock, on a server that most browsers can reach. It is the app
itself, running in a headless Chrome, with its own identity; it
publishes nothing and has no special role in the protocol. It does not
need a site on the same server. It runs in one of two modes:

- **Relay only** (recommended): it connects nodes that do not reach each
  other and passes new posts, interactions, deletions, and searches
  between them, but keeps nothing from them. A node that arrives later
  gets through it what it missed only from nodes that are online and keep
  it, and searches through it find only posts of nodes that are online.
  In memory, it knows which records its connected neighbors hold, to
  pass their requests on.
- **Storage**: it also keeps the posts and interactions that reach it,
  passes them to nodes that arrive later, and answers searches with
  them, so posts stay available while their authors are offline.

The mode matters for the law. A relay-only node transmits without
storing: under the European Union's Digital Services Act it is a "mere
conduit", and under the United States' DMCA a "transitory
communication", which carry no duty to take down content on notice. In
storage mode you host other people's posts on your server: you are
responsible for them as a host, which can mean acting on notices about
illegal content, data protection requests about stored posts and, for
the protection of the DMCA, registering a designated agent with the US
Copyright Office. Its Moderation panel applies as on any node. Either
way the node processes the IP addresses and the data that pass through
it. This is not legal advice.

A support node uses about 300–500 MB of memory. On a small server, add
swap first:

```sh
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

**Install Chrome** (x86_64 only; the Chromium package of Ubuntu is a
snap, which does not suit a system service). The package also adds
Google's repository, so `apt upgrade` updates Chrome:

```sh
cd /tmp
wget https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
sudo apt install -y ./google-chrome-stable_current_amd64.deb
rm google-chrome-stable_current_amd64.deb
google-chrome-stable --version
```

The download goes to `/tmp` because apt installs a local package as its
own unprivileged user, which cannot read your home directory; from there
it would warn that it read the file as root instead.

**Fix the WebRTC ports.** Browsers start connections to the support node
on a random UDP port, which the firewall would block. A Chrome policy
limits WebRTC to a range, `/etc/opt/chrome/policies/managed/vanilla-node.json`:

```json
{ "WebRtcUdpPortRange": "50000-50099" }
```

Then allow incoming **UDP 50000–50099** in the firewall, besides the
ports of step 1.

**Run it as a service** with its own user, `/etc/systemd/system/vanilla-node.service`:

```ini
[Unit]
Description=Vanilla support node
After=network-online.target vanilla.service
Wants=network-online.target

[Service]
User=vanilla-node
StateDirectory=vanilla-node
Environment=HOME=/var/lib/vanilla-node
ExecStart=/usr/bin/google-chrome-stable --headless=new --no-first-run --no-default-browser-check --disable-gpu --user-data-dir=/var/lib/vanilla-node/profile --remote-debugging-port=9222 --disable-features=WebRtcHideLocalIpsWithMdns https://vanilla.example.org/
Restart=always
RestartSec=10
RuntimeMaxSec=1d

[Install]
WantedBy=multi-user.target
```

```sh
sudo useradd --system --no-create-home --home-dir /var/lib/vanilla-node vanilla-node
sudo systemctl daemon-reload
sudo systemctl enable --now vanilla-node
sudo journalctl -u vanilla-node -n 30 --no-pager
```

- Errors about `dbus` in the log are harmless: a server has no desktop
  message bus, and headless Chrome does not need it.
- The profile in `/var/lib/vanilla-node/profile` holds the node's
  identity, posts, and settings, and survives restarts. Back it up with
  the app's encrypted backup, like any node.
- `--disable-features=WebRtcHideLocalIpsWithMdns` lets the node announce
  its server's real addresses instead of `.local` names, which only
  resolve on a local network. Browsers then reach it directly. Use it
  only on a server, whose address is public anyway.
- `RuntimeMaxSec=1d` restarts Chrome once a day, in case its memory grows.
  An update of Chrome also takes effect then.
- The debugging port listens only on `127.0.0.1`. Do not open 9222 in the
  firewall: whoever reaches it controls the node.

**Configure it** through that port, from your own computer. Open a tunnel:

```sh
ssh -L 9222:127.0.0.1:9222 you@vanilla.example.org
```

Then open `chrome://inspect` in Chrome on your computer, choose
**Configure…**, add `localhost:9222`, and press **inspect** under the
support node's page: the page appears and can be used. Recent Chrome lists
the page twice, once as the page and once as its tab; use the entry that
offers **pause**. A warning that the remote browser is newer than yours
can be ignored.

The page is shown small and cannot always be scrolled, and its
confirmation dialogs may not appear, so configure it from the
**Console** tab of that window. A new support node, like any new node,
connects only after its privacy notice is dismissed, with the box that
confirms the owner is 18 or older checked; the profile remembers it.
You confirm it as the node's owner:

```js
document.querySelector('#confirm-age').click();
document.querySelector('#dismiss-privacy-notice').click();
```

A node whose notice was dismissed before the age was asked shows it
again after an update, and stops connecting until it is dismissed: run
these lines on an existing support node after updating it.

Then raise the maximum connections (up to 50) and choose the mode. For a
relay-only node:

```js
window.confirm = () => true;
document.querySelector('#max-connections').value = '50';
document.querySelector('#relay-only').checked = true;
document.querySelector('#save-node-settings').click();
```

For storage, replace the third line with
`document.querySelector('#temporary-storage-limit').value = '100';` (MB).
`window.confirm = () => true` answers OK to the confirmations until the
page reloads; turning on Relay only asks to delete what the node had
kept from other nodes. Leave the interests empty. Check the result:

```js
document.querySelector('#node-settings-status').textContent
```

It should say `Node settings saved on this device.` The settings are kept
in the profile: after a reload (F5 in that window),
`document.querySelector('#relay-only').checked` should still say `true`
for a relay-only node. To copy the node ID, type
`copy(document.querySelector('#node-id').textContent)`. If your site runs
on the same server, set `VANILLA_OPERATOR_SUPPORT_NODE` to the mode.
Close the tunnel when done.

To remove one post from a storage node, open its page in the console
with `location.assign('/posts/POST-ID')`, where `POST-ID` is the last
part of the post's link, wait for it to load, and run:

```js
window.confirm = () => true;
document.querySelector('#post-list button[title="Remove from this node"]').click();
```

Check that the ports are in the range while nodes are connected:

```sh
sudo ss -uanp | grep chrome
```

## Optional: a TURN server with coturn

Most nodes connect directly, but some networks block direct connections.
A TURN server relays the traffic of those connections. Vanilla does not
send TURN settings to nodes: each person enters them in the Network panel
of their own browser, under "Optional STUN/TURN configuration".

A TURN server relays traffic for anyone who has its credentials, and
costs bandwidth. Long-lived credentials can be copied and misused, so give
them only to people you trust, or offer only STUN, which tells a node its
public address and relays nothing.

A minimal `/etc/turnserver.conf` for `turn.example.org`:

```ini
listening-port=3478
tls-listening-port=5349
realm=turn.example.org
fingerprint
lt-cred-mech
user=vanilla:<a long random password>
cert=/etc/letsencrypt/live/turn.example.org/fullchain.pem
pkey=/etc/letsencrypt/live/turn.example.org/privkey.pem
min-port=49152
max-port=65535
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
```

The `denied-peer-ip` lines stop the relay from reaching private networks,
including the server's own. Open UDP and TCP 3478, TCP 5349, and UDP
49152–65535 in the firewall. A node then uses:

```json
[
  { "urls": "stun:turn.example.org:3478" },
  {
    "urls": ["turn:turn.example.org:3478?transport=udp", "turns:turn.example.org:5349?transport=tcp"],
    "username": "vanilla",
    "credential": "<the password>"
  }
]
```

For STUN only, give just the first entry.
