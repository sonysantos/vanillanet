import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { test } from 'node:test';

import { STUN_MAGIC_COOKIE, bindingResponse, createStunServer, parseBindingRequest } from '../server/stun.js';

// The transaction ID and XOR-MAPPED-ADDRESS attributes of the sample
// responses in RFC 5769, sections 2.2 (IPv4) and 2.3 (IPv6).
const RFC_TRANSACTION_ID = Buffer.from('b7e7a701bc34d686fa87dfae', 'hex');
const RFC_IPV4_ATTRIBUTE = Buffer.from('00200008' + '0001a147' + 'e112a643', 'hex');
const RFC_IPV6_ATTRIBUTE = Buffer.from('00200014' + '0002a147' + '0113a9faa5d3f179bc25f4b5bed2b9d9', 'hex');

function bindingRequest(transactionId = RFC_TRANSACTION_ID, { type = 0x0001, cookie = STUN_MAGIC_COOKIE, body = Buffer.alloc(0) } = {}) {
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(body.length, 2);
  header.writeUInt32BE(cookie, 4);
  transactionId.copy(header, 8);
  return Buffer.concat([header, body]);
}

test('answers with the XOR-MAPPED-ADDRESS of the RFC 5769 test vectors', () => {
  const ipv4 = bindingResponse(RFC_TRANSACTION_ID, '192.0.2.1', 32853);
  assert.equal(ipv4.readUInt16BE(0), 0x0101);
  assert.equal(ipv4.readUInt16BE(2), RFC_IPV4_ATTRIBUTE.length);
  assert.equal(ipv4.readUInt32BE(4), STUN_MAGIC_COOKIE);
  assert.deepEqual(ipv4.subarray(8, 20), RFC_TRANSACTION_ID);
  assert.deepEqual(ipv4.subarray(20), RFC_IPV4_ATTRIBUTE);

  const ipv6 = bindingResponse(RFC_TRANSACTION_ID, '2001:db8:1234:5678:11:2233:4455:6677', 32853);
  assert.equal(ipv6.readUInt16BE(2), RFC_IPV6_ATTRIBUTE.length);
  assert.deepEqual(ipv6.subarray(20), RFC_IPV6_ATTRIBUTE);
});

test('answers an IPv4-mapped IPv6 address as IPv4', () => {
  const response = bindingResponse(RFC_TRANSACTION_ID, '::ffff:192.0.2.1', 32853);
  assert.deepEqual(response.subarray(20), RFC_IPV4_ATTRIBUTE);
});

test('accepts only well-formed Binding requests', () => {
  assert.deepEqual(parseBindingRequest(bindingRequest()), RFC_TRANSACTION_ID);
  assert.deepEqual(parseBindingRequest(bindingRequest(RFC_TRANSACTION_ID, { body: Buffer.from('8022000474657374', 'hex') })), RFC_TRANSACTION_ID);
  assert.equal(parseBindingRequest(bindingRequest(RFC_TRANSACTION_ID, { type: 0x0101 })), null, 'a response');
  assert.equal(parseBindingRequest(bindingRequest(RFC_TRANSACTION_ID, { type: 0x0003 })), null, 'an allocation (TURN)');
  assert.equal(parseBindingRequest(bindingRequest(RFC_TRANSACTION_ID, { cookie: 0 })), null, 'no magic cookie');
  assert.equal(parseBindingRequest(bindingRequest().subarray(0, 19)), null, 'too short');
  const badLength = bindingRequest();
  badLength.writeUInt16BE(4, 2);
  assert.equal(parseBindingRequest(badLength), null, 'length does not match');
  assert.equal(parseBindingRequest(bindingRequest(RFC_TRANSACTION_ID, { body: Buffer.alloc(2) })), null, 'length not a multiple of 4');
  assert.equal(parseBindingRequest(bindingRequest(RFC_TRANSACTION_ID, { body: Buffer.alloc(512) })), null, 'too long');
});

// Sends datagrams from one client socket and collects the answers for a while.
async function exchange(server, datagrams, waitMs = 300) {
  const client = createSocket('udp4');
  const answers = [];
  client.on('message', (message) => answers.push(message));
  await new Promise((resolve) => client.bind(0, '127.0.0.1', resolve));
  for (const datagram of datagrams) client.send(datagram, server.port, '127.0.0.1');
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  const { port } = client.address();
  client.close();
  return { answers, port };
}

test('a STUN server tells a client the address and port it came from', async () => {
  const server = await createStunServer({ host: '127.0.0.1', port: 0 });
  try {
    const transactionId = Buffer.from('000102030405060708090a0b', 'hex');
    const { answers, port } = await exchange(server, [bindingRequest(transactionId), Buffer.from('not stun')]);
    assert.equal(answers.length, 1);
    assert.deepEqual(answers[0], bindingResponse(transactionId, '127.0.0.1', port));
  } finally {
    await server.close();
  }
});

test('a STUN server answers each address at most a set number of times per window', async () => {
  let time = 0;
  const server = await createStunServer({ host: '127.0.0.1', port: 0, limits: { requestsPerWindow: 2, windowMs: 1000 }, now: () => time });
  try {
    const first = await exchange(server, [bindingRequest(), bindingRequest(), bindingRequest()]);
    assert.equal(first.answers.length, 2);
    time = 1000;
    const later = await exchange(server, [bindingRequest()]);
    assert.equal(later.answers.length, 1);
  } finally {
    await server.close();
  }
});
