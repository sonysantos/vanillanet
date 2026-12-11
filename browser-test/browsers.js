// Starts installed browsers and drives them over their own remote protocols:
// the Chrome DevTools Protocol for Chromium browsers and WebDriver BiDi for
// Firefox. Both only need a WebSocket client, so no driver is installed.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import WebSocket from 'ws';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const STARTUP_TIMEOUT_MS = 30_000;
const COMMAND_TIMEOUT_MS = 30_000;

const CANDIDATES = {
  chromium: {
    env: 'VANILLA_CHROMIUM',
    paths: [
      'C:/Program Files/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
      'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
      'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ],
    commands: ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge'],
  },
  firefox: {
    env: 'VANILLA_FIREFOX',
    paths: [
      'C:/Program Files/Mozilla Firefox/firefox.exe',
      'C:/Program Files (x86)/Mozilla Firefox/firefox.exe',
      '/Applications/Firefox.app/Contents/MacOS/firefox',
    ],
    commands: ['firefox'],
  },
};

// The executable of a browser family, from its environment variable, a usual
// install location, or the PATH. Returns null when none is found.
export function findBrowser(family) {
  const { env, paths, commands } = CANDIDATES[family];
  if (process.env[env]) return process.env[env];
  const inPath = commands.flatMap((command) =>
    (process.env.PATH ?? '').split(delimiter).filter(Boolean).map((directory) => join(directory, command)));
  return [...paths, ...inPath].find((path) => existsSync(path)) ?? null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function connectSocket(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

// Sends commands with numeric IDs and matches each response to its command.
function commandChannel(socket, label) {
  let nextId = 0;
  const pending = new Map();
  socket.on('message', (data) => {
    const message = JSON.parse(data);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(`${label}: ${message.error.message ?? message.error}`));
    else entry.resolve(message.result);
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${label}: ${method} did not answer in time.`));
    }, COMMAND_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function retry(action, what) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  for (;;) {
    try {
      return await action();
    } catch (error) {
      if (Date.now() > deadline) throw new Error(`${what}: ${error.message}`);
      await sleep(250);
    }
  }
}

// Expressions return JSON so that both protocols hand back plain strings.
const wrap = (expression) => `(async () => JSON.stringify(await (${expression})))()`;

async function launchChromium(executable, profile, name) {
  const port = await freePort();
  const process_ = spawn(executable, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, 'about:blank',
  ], { stdio: 'ignore' });
  const target = await retry(async () => {
    const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = targets.find(({ type }) => type === 'page');
    if (!page) throw new Error('no page yet');
    return page;
  }, `${name} did not start`);
  const socket = await connectSocket(target.webSocketDebuggerUrl);
  const send = commandChannel(socket, name);
  await send('Page.enable');
  return {
    name,
    async navigate(url) {
      await send('Page.navigate', { url });
    },
    async evaluate(expression) {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: wrap(expression), awaitPromise: true, returnByValue: true,
      });
      if (exceptionDetails) throw new Error(`${name}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
      return result.value === undefined ? undefined : JSON.parse(result.value);
    },
    async close() {
      await send('Browser.close').catch(() => {});
      socket.terminate();
      process_.kill();
    },
  };
}

async function launchFirefox(executable, profile, name) {
  const port = await freePort();
  const process_ = spawn(executable, [
    '-headless', '-no-remote', '-profile', profile, '--remote-debugging-port', String(port), 'about:blank',
  ], { stdio: 'ignore' });
  const socket = await retry(() => connectSocket(`ws://127.0.0.1:${port}/session`), `${name} did not start`);
  const send = commandChannel(socket, name);
  await send('session.new', { capabilities: {} });
  const { contexts: [{ context }] } = await send('browsingContext.getTree', {});
  return {
    name,
    async navigate(url) {
      await send('browsingContext.navigate', { context, url, wait: 'complete' });
    },
    async evaluate(expression) {
      const response = await send('script.evaluate', {
        expression: wrap(expression), target: { context }, awaitPromise: true, resultOwnership: 'none',
      });
      if (response.type === 'exception') throw new Error(`${name}: ${response.exceptionDetails.text}`);
      const { value } = response.result;
      return value === undefined ? undefined : JSON.parse(value);
    },
    async close() {
      await send('session.end').catch(() => {});
      socket.terminate();
      process_.kill();
    },
  };
}

export function launchBrowser(family, executable, profile, name) {
  return family === 'firefox' ? launchFirefox(executable, profile, name) : launchChromium(executable, profile, name);
}
