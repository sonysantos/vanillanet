// Nodes a site refuses to serve, such as a node that there are good reasons
// to think a child uses (ECA Digital, Art. 24 §4; docs/DEPLOYMENT.md).
//
// The list lives in a directory of its own:
// - list.txt: one "<node_id> <YYYY-MM-DD>" per line, the date (UTC) from
//   which the node is accepted again. Only the server writes it.
// - inbox.txt: requests from the operator, one per line:
//     add <node_id> [YYYY-MM-DD]   refuse it, by default for 90 days
//     remove <node_id>             accept it again
//   The server applies the requests within seconds and deletes the file.
//
// The list says that someone probably is a child, so it keeps nothing but
// the node ID and the date, drops each line once its date comes, and the
// log never names a node.
import { chmod, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DENIAL_DAYS = 90;
export const INBOX_CHECK_MS = 5_000;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const MAX_DENIED_NODES = 10_000;
export const NOT_ACCEPTED_CLOSE_CODE = 4003;
// A request file still being written is left for the next check.
const SETTLE_MS = 1_000;
const MAX_INBOX_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
// Readable and writable by the server's user and group (the operator).
const FILE_MODE = 0o660;

const NODE_ID = /^sha256:[0-9a-f]{64}$/u;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const LIST_HEADER = [
  '# Nodes this site refuses, each with the date (UTC) from which it is accepted again.',
  '# Written by the server: to change it, write requests to inbox.txt (docs/DEPLOYMENT.md).',
];

// The start of a calendar date, in UTC milliseconds, or null.
function parseDate(text) {
  const match = DATE.exec(text);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return time;
}

function formatDate(time) {
  return new Date(time).toISOString().slice(0, 10);
}

function startOfDay(time) {
  return Math.floor(time / DAY_MS) * DAY_MS;
}

function lines(text) {
  return text.split(/\r?\n/u).map((line, index) => ({ number: index + 1, text: line.trim() }))
    .filter(({ text: line }) => line !== '' && !line.startsWith('#'));
}

export function parseDeniedList(text) {
  const entries = new Map();
  for (const { number, text: line } of lines(text)) {
    const [nodeId, date, ...rest] = line.split(/\s+/u);
    const expires = date === undefined ? null : parseDate(date);
    if (!NODE_ID.test(nodeId ?? '') || expires === null || rest.length) {
      throw new SyntaxError(`line ${number} is not "<node_id> <YYYY-MM-DD>".`);
    }
    entries.set(nodeId, expires);
  }
  if (entries.size > MAX_DENIED_NODES) throw new RangeError(`it lists more than ${MAX_DENIED_NODES} nodes.`);
  return entries;
}

export function createDeniedNodes({
  directory,
  now = Date.now,
  setTimer = (callback, ms) => setInterval(callback, ms),
  clearTimer = (timer) => clearInterval(timer),
  log = (message) => process.stdout.write(`${message}\n`),
  // Called with the node ID of each node refused by a request, so that a
  // node connected now is disconnected.
  onDenied = () => {},
} = {}) {
  if (typeof directory !== 'string' || directory === '') throw new TypeError('The denied nodes directory is required.');
  const listPath = join(directory, 'list.txt');
  const inboxPath = join(directory, 'inbox.txt');
  const processingPath = join(directory, 'inbox.processing');
  let entries = new Map();
  let timers = [];
  let busy = null;

  async function writeList() {
    const time = now();
    const body = [...entries].filter(([, expires]) => expires > time)
      .map(([nodeId, expires]) => `${nodeId} ${formatDate(expires)}`);
    const temporary = `${listPath}.tmp`;
    await writeFile(temporary, [...LIST_HEADER, ...body, ''].join('\n'), { mode: FILE_MODE });
    await chmod(temporary, FILE_MODE);
    await rename(temporary, listPath);
  }

  function dropExpired() {
    const time = now();
    let dropped = 0;
    for (const [nodeId, expires] of entries) {
      if (expires <= time) {
        entries.delete(nodeId);
        dropped += 1;
      }
    }
    return dropped;
  }

  // Applies one request line; returns what to log.
  function apply(line, denied) {
    const [command, nodeId, date, ...rest] = line.split(/\s+/u);
    if (!NODE_ID.test(nodeId ?? '') || rest.length) return 'ignored: not "add <node_id> [YYYY-MM-DD]" or "remove <node_id>"';
    if (command === 'remove' && date === undefined) {
      return entries.delete(nodeId) ? 'removed' : 'ignored: that node is not in the list';
    }
    if (command !== 'add') return 'ignored: not "add <node_id> [YYYY-MM-DD]" or "remove <node_id>"';
    const expires = date === undefined ? startOfDay(now()) + DENIAL_DAYS * DAY_MS : parseDate(date);
    if (expires === null) return 'ignored: the date is not YYYY-MM-DD';
    if (expires <= now()) return 'ignored: the date has passed';
    if (!entries.has(nodeId) && entries.size >= MAX_DENIED_NODES) return `ignored: the list is full (${MAX_DENIED_NODES} nodes)`;
    entries.set(nodeId, expires);
    denied.push(nodeId);
    return `added, accepted again from ${formatDate(expires)}`;
  }

  async function processFile(path) {
    const info = await stat(path);
    if (info.size > MAX_INBOX_BYTES) {
      await rename(path, join(directory, 'inbox.rejected'));
      log(`Denied nodes: requests larger than ${MAX_INBOX_BYTES} bytes were not applied; they are in inbox.rejected.`);
      return;
    }
    const denied = [];
    for (const { number, text } of lines(await readFile(path, 'utf8'))) {
      log(`Denied nodes: request line ${number} ${apply(text, denied)}.`);
    }
    dropExpired();
    await writeList();
    await unlink(path);
    for (const nodeId of denied) onDenied(nodeId);
  }

  const exists = (path) => stat(path).then((info) => info, (error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });

  // Applies the requests of inbox.txt, once it has not changed for a moment.
  // A file left by a stop in the middle of this is applied first.
  async function checkInbox() {
    if (await exists(processingPath)) await processFile(processingPath);
    const info = await exists(inboxPath);
    if (!info || info.size === 0 || now() - info.mtimeMs < SETTLE_MS) return;
    // Requests written from now on go to a new inbox.txt.
    await rename(inboxPath, processingPath);
    await processFile(processingPath);
  }

  async function prune() {
    if (dropExpired()) await writeList();
  }

  // One task at a time; a check that fails is logged and tried again later.
  function run(task) {
    if (busy) return busy;
    busy = task().catch((error) => {
      log(`Denied nodes: ${error.message}`);
    }).finally(() => { busy = null; });
    return busy;
  }

  return {
    // Reads list.txt and applies waiting requests. A malformed list throws,
    // so the server does not start with a list other than intended.
    async load() {
      await mkdir(directory, { recursive: true, mode: 0o770 });
      const text = await readFile(listPath, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      try {
        entries = parseDeniedList(text);
      } catch (error) {
        throw new Error(`${listPath}: ${error.message}`);
      }
      // Writing may fail (permissions, a full disk): that is logged, and
      // the server still refuses the listed nodes.
      await run(prune);
      await run(checkInbox);
    },
    start() {
      if (timers.length) return;
      timers = [
        setTimer(() => { void run(checkInbox); }, INBOX_CHECK_MS),
        setTimer(() => { void run(prune); }, PRUNE_INTERVAL_MS),
      ];
      for (const timer of timers) timer?.unref?.();
    },
    async stop() {
      for (const timer of timers) clearTimer(timer);
      timers = [];
      await busy;
    },
    isDenied(nodeId) {
      const expires = entries.get(nodeId);
      return expires !== undefined && expires > now();
    },
    get size() {
      return entries.size;
    },
    checkInbox: () => run(checkInbox),
    prune: () => run(prune),
  };
}
