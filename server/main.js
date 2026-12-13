import { fileURLToPath } from 'node:url';

import { loadOrCreateServerIdentity } from './server-key.js';
import { createSignalingServer } from './signaling-server.js';
import { createSiteRegistry } from './site-registry.js';
import { normalizeSiteUrl } from '../src/discovery.js';

const environmentLimits = {
  challengeLifetimeMs: 'VANILLA_SIGNAL_CHALLENGE_LIFETIME_MS',
  authenticationTimeoutMs: 'VANILLA_SIGNAL_AUTH_TIMEOUT_MS',
  messageBytes: 'VANILLA_SIGNAL_MESSAGE_BYTES',
  sdpBytes: 'VANILLA_SIGNAL_SDP_BYTES',
  iceCandidateBytes: 'VANILLA_SIGNAL_ICE_BYTES',
  messagesPerSecond: 'VANILLA_SIGNAL_MESSAGES_PER_SECOND',
  messageBurst: 'VANILLA_SIGNAL_MESSAGE_BURST',
  unauthenticatedConnectionsPerIp: 'VANILLA_SIGNAL_UNAUTH_PER_IP',
  inactivityTimeoutMs: 'VANILLA_SIGNAL_INACTIVITY_TIMEOUT_MS',
  heartbeatIntervalMs: 'VANILLA_SIGNAL_HEARTBEAT_INTERVAL_MS',
  maxAuthenticatedNodes: 'VANILLA_SIGNAL_MAX_NODES',
  maxBufferedBytes: 'VANILLA_SIGNAL_MAX_BUFFERED_BYTES',
  siteRegistrationsPerHour: 'VANILLA_SITE_REGISTRATIONS_PER_HOUR',
};
const limits = {};
for (const [name, environmentName] of Object.entries(environmentLimits)) {
  const value = process.env[environmentName];
  if (value !== undefined) limits[name] = Number(value);
}

if (process.env.VANILLA_SERVER_ID !== undefined) {
  throw new Error('VANILLA_SERVER_ID is no longer supported: the server ID is derived from the server key file.');
}
const keyFile = process.env.VANILLA_SERVER_KEY_FILE ?? fileURLToPath(new URL('./.data/server-key.json', import.meta.url));
const { identity, created } = await loadOrCreateServerIdentity(keyFile);
const publicUrls = process.env.VANILLA_SERVER_PUBLIC_URLS
  ?.split(',').map((value) => value.trim()).filter(Boolean);

// A site serves the built app (npm run build) and its signaling service from
// one address. Without VANILLA_SITE_URL the server only does signaling.
const siteUrl = process.env.VANILLA_SITE_URL?.trim() || undefined;
const siteDirectory = siteUrl === undefined ? undefined
  : process.env.VANILLA_SITE_DIR ?? fileURLToPath(new URL('../dist/', import.meta.url));

// A site keeps the list of sites it approved. VANILLA_SITES_ALLOW_LOOPBACK
// lets it approve sites on this machine, for development only.
let siteRegistry;
if (siteUrl !== undefined) {
  siteRegistry = createSiteRegistry({
    file: process.env.VANILLA_SITES_FILE ?? fileURLToPath(new URL('./.data/sites.json', import.meta.url)),
    ownServerId: identity.nodeId,
    ownSiteUrl: normalizeSiteUrl(siteUrl),
    allowLoopback: process.env.VANILLA_SITES_ALLOW_LOOPBACK === 'true',
  });
  await siteRegistry.load();
  siteRegistry.start();
}

// A site links to other sites of its registry (federation), at most 256.
const maxLinks = process.env.VANILLA_FEDERATION_MAX_LINKS === undefined ? undefined : Number(process.env.VANILLA_FEDERATION_MAX_LINKS);
if (maxLinks !== undefined && !(Number.isSafeInteger(maxLinks) && maxLinks >= 0 && maxLinks <= 256)) {
  throw new RangeError('VANILLA_FEDERATION_MAX_LINKS must be an integer from 0 to 256.');
}
const federationOptions = {
  allowLoopback: process.env.VANILLA_SITES_ALLOW_LOOPBACK === 'true',
  ...(maxLinks === undefined ? {} : { maxLinks }),
};

const server = await createSignalingServer({
  identity, publicUrls: publicUrls?.length ? publicUrls : undefined, siteUrl, siteDirectory, siteRegistry, federationOptions, limits,
});
if (created) process.stdout.write(`Created a new server key at ${keyFile}. Keep it private and back it up.\n`);
process.stdout.write(`Vanilla signaling server listening on ws://${server.host}:${server.port}\n`);
process.stdout.write(`Server ID: ${server.serverId}\n`);
process.stdout.write(`Announced endpoints: ${server.endpoints.join(', ')}\n`);
if (server.siteUrl) process.stdout.write(`Site: ${server.siteUrl} (app files from ${siteDirectory})\n`);
server.federation?.onChange(({ type, serverId }) => {
  process.stdout.write(`${type === 'linked' ? 'Linked to' : 'Unlinked from'} site ${serverId}\n`);
});
server.federation?.start();

async function shutdown() {
  await siteRegistry?.stop();
  await server.close();
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
