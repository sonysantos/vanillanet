# Running a Vanilla site

A Vanilla site serves the app and its signaling service from one HTTPS
address, keeps a list of other sites, and links to them (federation), so
that nodes of every site form one network. A site stores no posts or
identities: those stay in the browsers. This guide sets one up on a Linux
server behind a TLS proxy.

Vanilla is a proof of concept. Real deployments have not been tested yet
(see [TESTING.md](TESTING.md)); please report what works and what does not.

## What you need

- A server with a public IP address, reachable on ports 80 and 443.
- A domain name pointing to it, for example `vanilla.example.org`.
- Node.js (the project is tested with Node.js 24) and npm.
- A TLS proxy, such as Caddy or nginx.
- Optionally, a TURN server for nodes that cannot connect directly (see
  the end of this guide).

## 1. Install and build

Run the site as its own unprivileged user:

```sh
sudo useradd --system --create-home --home-dir /opt/vanillanet vanilla
sudo -u vanilla git clone https://github.com/sonysantos/vanillanet.git /opt/vanillanet/app
cd /opt/vanillanet/app
sudo -u vanilla npm ci
sudo -u vanilla npm run build
```

The build in `dist/` uses the signaling service of the site it is served
from, so it needs no settings.

## 2. Run the server as a service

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
StateDirectory=vanilla
ExecStart=/usr/bin/node server/main.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now vanilla
journalctl -u vanilla -f
```

On first start the server creates its key and prints its server ID.
**Keep the key file private and back it up.** The server ID is derived
from it: with a new key, nodes that know the old one refuse the server
until their owners press **Forget key**, and other sites treat it as a
new site.

## 3. Put a TLS proxy in front

The proxy must forward all paths, including WebSocket upgrades on `/`
(nodes) and `/federation` (other sites). Because the server limits
registrations and connections per client IP, the proxy must **replace**
`X-Forwarded-For` with the client address, never append to it; the
server accepts only a single address there, and only with
`VANILLA_TRUST_PROXY=true`.

**Caddy** obtains certificates by itself and forwards WebSockets:

```caddyfile
vanilla.example.org {
	reverse_proxy 127.0.0.1:8787
}
```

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

## 4. Check the site

```sh
curl https://vanilla.example.org/.well-known/vanilla-server.json
```

The answer is the site's signed announcement: its `site_url` must be
`https://vanilla.example.org/` and its endpoint `wss://vanilla.example.org/`.
Then open the site in a browser: the node is created and the Network panel
shows the site's signaling server as connected.

The server sends its pages with a `Content-Security-Policy` header that
lets them run only the site's own scripts and styles. Do not let the proxy
replace it, and do not add inline scripts or styles to the built pages,
since the policy blocks them:

```sh
curl -sI https://vanilla.example.org/ | grep -i content-security-policy
```

## 5. Join the network

A new site knows no other sites. Open `/register` on a site that is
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
| `VANILLA_TRUST_PROXY` | `false` | Read the client IP from `X-Forwarded-For`; only behind a proxy that replaces it |
| `VANILLA_SERVER_HOST` | `127.0.0.1` | Listening address; keep the default behind a proxy on the same machine |
| `VANILLA_SERVER_PORT` | `8787` | Listening port |
| `VANILLA_FEDERATION_MAX_LINKS` | `256` | Links to other sites, from 0 to 256 |
| `VANILLA_SITE_REGISTRATIONS_PER_HOUR` | `5` | Site registrations per client IP per hour |
| `VANILLA_SIGNAL_*` | see `PROJECT.md` | Lower limits for nodes: timeouts, message sizes and rates, connections per IP, and node count |
| `VANILLA_SITES_ALLOW_LOOPBACK` | `false` | Development only: accept sites on this machine. **Never set it on a public site** |

`VANILLA_SERVER_PUBLIC_URLS` is for signaling-only servers; a site
announces `wss://` at its own address.

## Updating

```sh
cd /opt/vanillanet/app
sudo -u vanilla git pull
sudo -u vanilla npm ci
sudo -u vanilla npm run build
sudo systemctl restart vanilla
```

The key and the site list are kept. When the signaling or federation
version changes, older nodes and sites cannot talk to the new one until
they update as well; nodes update when their pages reload.

## What a site operator sees

- **IP addresses.** The site sees the IP address of every node that
  connects to it, and the offers and ICE candidates it carries or
  forwards, which can include the IP addresses of the nodes negotiating.
- **Public node data.** Node announcements, with their interests and
  servers, which are public anyway.
- **Not** posts, interactions, or private keys: those travel directly
  between browsers over encrypted connections.

The server logs only its own start, its server ID, and links to other
sites. If the proxy keeps access logs, they contain client IP addresses;
keep them only as long as you need them.

Nodes trust the site to serve an honest copy of the app: a modified app
could read its users' keys. Serve the build from this repository, and say
so where people can read it.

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
