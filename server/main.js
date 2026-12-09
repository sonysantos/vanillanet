import { createSignalingServer } from './signaling-server.js';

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
};
const limits = {};
for (const [name, environmentName] of Object.entries(environmentLimits)) {
  const value = process.env[environmentName];
  if (value !== undefined) limits[name] = Number(value);
}

const server = await createSignalingServer({ limits });
process.stdout.write(`Vanilla signaling server ${server.serverId} listening on ws://${server.host}:${server.port}\n`);

async function shutdown() {
  await server.close();
  process.exit(0);
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
