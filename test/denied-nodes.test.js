import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import {
  DENIAL_DAYS,
  INBOX_CHECK_MS,
  MAX_DENIED_NODES,
  PRUNE_INTERVAL_MS,
  createDeniedNodes,
  parseDeniedList,
} from '../server/denied-nodes.js';

const A = `sha256:${'a'.repeat(64)}`;
const B = `sha256:${'b'.repeat(64)}`;
const DAY = 24 * 60 * 60 * 1000;
const directories = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup({ list, inbox, time = Date.parse('2026-12-16T15:00:00Z') } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'vanilla-denied-'));
  directories.push(directory);
  const clock = { time };
  const timers = [];
  const logs = [];
  const denied = [];
  if (list !== undefined) await writeFile(join(directory, 'list.txt'), list);
  if (inbox !== undefined) await writeInbox(directory, inbox, clock.time - 5_000);
  const nodes = createDeniedNodes({
    directory,
    now: () => clock.time,
    setTimer: (callback, ms) => { const timer = { callback, ms }; timers.push(timer); return timer; },
    clearTimer: (timer) => { timer.cleared = true; },
    log: (message) => logs.push(message),
    onDenied: (nodeId) => denied.push(nodeId),
  });
  return { directory, clock, timers, logs, denied, nodes };
}

// Requests written a while ago, so that the server takes them as complete.
async function writeInbox(directory, text, modified) {
  const path = join(directory, 'inbox.txt');
  await writeFile(path, text);
  await utimes(path, modified / 1000, modified / 1000);
}

const exists = (path) => stat(path).then(() => true, () => false);

test('reads the list and accepts a node again from its date on', async () => {
  const { nodes, clock } = await setup({ list: `# comment\n\n${A} 2026-12-20\n${B}   2027-03-01\r\n` });
  await nodes.load();
  assert.equal(nodes.isDenied(A), true);
  assert.equal(nodes.isDenied(B), true);
  assert.equal(nodes.isDenied(`sha256:${'c'.repeat(64)}`), false);
  clock.time = Date.parse('2026-12-19T23:59:59Z');
  assert.equal(nodes.isDenied(A), true);
  clock.time = Date.parse('2026-12-20T00:00:00Z');
  assert.equal(nodes.isDenied(A), false);
});

test('refuses to start with a malformed list', async () => {
  for (const list of [`${A}\n`, `${A} 2026-02-30\n`, `sha256:ABC 2027-01-01\n`, `${A} 2027-01-01 extra\n`]) {
    const { nodes } = await setup({ list });
    await assert.rejects(() => nodes.load(), /list\.txt: line 1/u);
  }
  const many = Array.from({ length: MAX_DENIED_NODES + 1 }, (_, index) =>
    `sha256:${index.toString(16).padStart(64, '0')} 2027-01-01`).join('\n');
  assert.throws(() => parseDeniedList(many), /more than/u);
});

test('applies requests from the inbox, deletes it, and logs no node IDs', async () => {
  const { nodes, directory, logs, denied } = await setup({
    list: `${B} 2027-01-10\n`,
    inbox: `# requests\nadd ${A}\nremove ${B}\nadd sha256:bad\nremove ${A} 2027-01-01\nadd ${B} 2026-12-01\nadd ${B} 2026-13-01\nlist ${A}\n`,
  });
  await nodes.load();
  assert.equal(nodes.isDenied(A), true);
  assert.equal(nodes.isDenied(B), false);
  assert.deepEqual(denied, [A]);
  assert.equal(await exists(join(directory, 'inbox.txt')), false);
  assert.equal(await exists(join(directory, 'inbox.processing')), false);
  const list = await readFile(join(directory, 'list.txt'), 'utf8');
  const expires = new Date(Date.parse('2026-12-16T00:00:00Z') + DENIAL_DAYS * DAY).toISOString().slice(0, 10);
  assert.equal(expires, '2027-03-16');
  assert.match(list, new RegExp(`^${A} ${expires}$`, 'mu'));
  assert.doesNotMatch(list, new RegExp(B, 'u'));
  assert.equal(logs.length, 7);
  assert.match(logs[0], /line 2 added, accepted again from 2027-03-16/u);
  assert.match(logs[1], /line 3 removed/u);
  assert.match(logs[2], /line 4 ignored/u);
  assert.match(logs[3], /line 5 ignored/u);
  assert.match(logs[4], /line 6 ignored: the date has passed/u);
  assert.match(logs[5], /line 7 ignored: the date is not/u);
  assert.match(logs[6], /line 8 ignored/u);
  assert.equal(logs.some((line) => line.includes('sha256:')), false);
});

test('checks the inbox every few seconds, but leaves a file still being written', async () => {
  const { nodes, directory, clock, timers } = await setup();
  await nodes.load();
  nodes.start();
  assert.deepEqual(timers.map(({ ms }) => ms), [INBOX_CHECK_MS, PRUNE_INTERVAL_MS]);
  await writeInbox(directory, `add ${A} 2027-06-01\n`, clock.time - 200);
  await nodes.checkInbox();
  assert.equal(nodes.isDenied(A), false);
  assert.equal(await exists(join(directory, 'inbox.txt')), true);
  clock.time += 2_000;
  timers[0].callback();
  await nodes.checkInbox();
  assert.equal(nodes.isDenied(A), true);
  assert.equal(await exists(join(directory, 'inbox.txt')), false);
  await nodes.stop();
  assert.equal(timers.every(({ cleared }) => cleared), true);
});

test('applies requests left by a stop in the middle of processing them', async () => {
  const { nodes, directory } = await setup();
  await writeFile(join(directory, 'inbox.processing'), `add ${A} 2027-06-01\n`);
  await nodes.load();
  assert.equal(nodes.isDenied(A), true);
  assert.equal(await exists(join(directory, 'inbox.processing')), false);
});

test('drops expired lines from the file when loading and every hour', async () => {
  const { nodes, directory, clock } = await setup({ list: `${A} 2026-12-10\n${B} 2026-12-20\n` });
  await nodes.load();
  assert.doesNotMatch(await readFile(join(directory, 'list.txt'), 'utf8'), new RegExp(A, 'u'));
  clock.time = Date.parse('2026-12-20T00:00:00Z');
  await nodes.prune();
  assert.doesNotMatch(await readFile(join(directory, 'list.txt'), 'utf8'), new RegExp(B, 'u'));
  assert.equal(nodes.size, 0);
});

test('a list without expired lines is not rewritten', async () => {
  const list = `${A} 2027-01-10\n`;
  const { nodes, directory } = await setup({ list });
  await nodes.load();
  await nodes.prune();
  assert.equal(await readFile(join(directory, 'list.txt'), 'utf8'), list);
});
