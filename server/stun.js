// A minimal STUN server (RFC 5389): it answers Binding requests with the
// address they came from, so that a browser learns its public address and
// can offer it to peers. It does nothing else: no authentication, no TURN
// relay, and no other STUN methods. A site runs it so that its nodes need no
// public STUN provider (PROJECT.md, Section 10).
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';

export const STUN_MAGIC_COOKIE = 0x2112a442;
const HEADER_BYTES = 20;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const XOR_MAPPED_ADDRESS = 0x0020;
// A Binding request needs little more than its header; larger datagrams are
// ignored so that answers are never much bigger than what was sent.
const MAX_REQUEST_BYTES = 512;

export const STUN_LIMITS = Object.freeze({
  // Answers per source IP address in each window.
  requestsPerWindow: 30,
  windowMs: 10_000,
  // Source addresses tracked per window; others wait for the next window.
  maxTrackedAddresses: 50_000,
});

// Returns the transaction ID of a valid Binding request, or null.
export function parseBindingRequest(message) {
  if (message.length < HEADER_BYTES || message.length > MAX_REQUEST_BYTES) return null;
  const type = message.readUInt16BE(0);
  const length = message.readUInt16BE(2);
  if (type !== BINDING_REQUEST) return null;
  if (length !== message.length - HEADER_BYTES || length % 4 !== 0) return null;
  if (message.readUInt32BE(4) !== STUN_MAGIC_COOKIE) return null;
  return message.subarray(8, 20);
}

function addressBytes(address) {
  if (isIPv4(address)) return Buffer.from(address.split('.').map(Number));
  // Expands an IPv6 address, including an embedded IPv4 tail.
  let text = address.split('%')[0];
  const tail = text.match(/(\d+\.\d+\.\d+\.\d+)$/u);
  if (tail) {
    const [a, b, c, d] = tail[1].split('.').map(Number);
    text = text.slice(0, -tail[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest = null] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = rest ? rest.split(':') : [];
  const groups = rest === null ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(parseInt(group, 16), index * 2));
  return bytes;
}

// Builds the Binding success response for a request's transaction ID and the
// address and port it came from. An IPv4-mapped IPv6 address is answered as
// IPv4, the address the peer will actually be reached at.
export function bindingResponse(transactionId, address, port) {
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu)?.[1] ?? address;
  const ipv4 = isIPv4(mapped);
  const raw = addressBytes(mapped);
  const key = Buffer.alloc(16);
  key.writeUInt32BE(STUN_MAGIC_COOKIE, 0);
  transactionId.copy(key, 4);
  const xored = Buffer.from(raw.map((byte, index) => byte ^ key[index]));
  const attribute = Buffer.alloc(4 + 4 + xored.length);
  attribute.writeUInt16BE(XOR_MAPPED_ADDRESS, 0);
  attribute.writeUInt16BE(4 + xored.length, 2);
  attribute.writeUInt8(0, 4);
  attribute.writeUInt8(ipv4 ? 0x01 : 0x02, 5);
  attribute.writeUInt16BE(port ^ (STUN_MAGIC_COOKIE >>> 16), 6);
  xored.copy(attribute, 8);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16BE(BINDING_SUCCESS, 0);
  header.writeUInt16BE(attribute.length, 2);
  header.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  transactionId.copy(header, 8);
  return Buffer.concat([header, attribute]);
}

// Listens for Binding requests on one UDP address. `host` '::' also accepts
// IPv4 where the system allows it.
export function createStunServer({ host = '::', port = 3478, limits = {}, now = Date.now } = {}) {
  const settings = { ...STUN_LIMITS, ...limits };
  const socket = createSocket({ type: host.includes(':') ? 'udp6' : 'udp4', ipv6Only: false });
  let windowStart = now();
  const counts = new Map();

  // Whether one more answer to this address fits in the current window.
  function allowed(address) {
    const time = now();
    if (time - windowStart >= settings.windowMs) {
      windowStart = time;
      counts.clear();
    }
    const count = counts.get(address) ?? 0;
    if (count === 0 && counts.size >= settings.maxTrackedAddresses) return false;
    if (count >= settings.requestsPerWindow) return false;
    counts.set(address, count + 1);
    return true;
  }

  socket.on('message', (message, remote) => {
    const transactionId = parseBindingRequest(message);
    if (!transactionId || !allowed(remote.address)) return;
    socket.send(bindingResponse(transactionId, remote.address, remote.port), remote.port, remote.address);
  });
  // A failed send must not stop the server.
  socket.on('error', () => {});

  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(port, host, () => {
      socket.off('error', reject);
      const bound = socket.address();
      resolve({
        host: bound.address,
        port: bound.port,
        close: () => new Promise((done) => socket.close(done)),
      });
    });
  });
}
