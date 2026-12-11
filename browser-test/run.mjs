// Runs Vanilla in real headless browsers on this machine: it builds the app,
// serves it, starts a private signaling server, and checks scenarios with
// several nodes. Usage: npm run test:browser
//
// Browsers are found in their usual install locations or the PATH, or set
// with VANILLA_CHROMIUM and VANILLA_FIREFOX. Firefox scenarios are skipped
// when Firefox is not found. Every node and server runs on 127.0.0.1, so this
// checks the browsers' WebRTC and the app logic, not real networks.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

import { createSignalingServer } from '../server/signaling-server.js';
import { findBrowser, launchBrowser } from './browsers.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CONTENT_TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
};

// Serves the build, and index.html for app routes such as /posts/{id}.
function serveStatic(directory) {
  const server = createServer(async (request, response) => {
    const path = normalize(join(directory, decodeURIComponent(new URL(request.url, 'http://x').pathname)));
    const inside = path.startsWith(directory + sep);
    let file = inside && extname(path) ? path : join(directory, 'index.html');
    let body;
    try {
      body = await readFile(file);
    } catch {
      file = join(directory, 'index.html');
      body = await readFile(file);
    }
    response.writeHead(200, { 'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream' });
    response.end(body);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function waitFor(check, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    last = await check();
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}.`);
    await sleep(250);
  }
}

// A browser running one Vanilla node.
function node(browser) {
  return {
    ...browser,
    nodeId: () => browser.evaluate("document.querySelector('#node-id').textContent"),
    posts: () => browser.evaluate("[...document.querySelectorAll('.post-body')].map((body) => body.textContent)"),
    connected: () => browser.evaluate("[...document.querySelectorAll('#peer-connections .peer-status')].filter((status) => status.textContent === 'connected').length"),
    publish: (text) => browser.evaluate(`(() => {
      document.querySelector('#post-text').value = ${JSON.stringify(text)};
      document.querySelector('#post-form').requestSubmit();
      return true;
    })()`),
    async waitForPost(text, timeoutMs) {
      await waitFor(async () => (await this.posts()).includes(text), `${browser.name} to receive "${text}"`, timeoutMs);
    },
    async waitForPeers(count, timeoutMs) {
      await waitFor(async () => (await this.connected()) >= count, `${browser.name} to connect to ${count} peers`, timeoutMs);
    },
  };
}

const workspace = await mkdtemp(join(tmpdir(), 'vanilla-browser-test-'));
const chromium = findBrowser('chromium');
const firefox = findBrowser('firefox');
const open = [];
let signaling;
let web;
const results = [];

async function start(family, name, profileName = name) {
  const executable = family === 'firefox' ? firefox : chromium;
  const browser = node(await launchBrowser(family, executable, join(workspace, profileName), name));
  open.push(browser);
  await browser.navigate(`http://127.0.0.1:${web.address().port}/`);
  let lastError;
  await waitFor(() => browser.evaluate("document.querySelector('#node-id')?.textContent.startsWith('sha256:') ?? false")
    .catch((error) => { lastError = error; return false; }), `${name} to create its node`)
    .catch(async (error) => {
      const status = await browser.evaluate("document.querySelector('#app-status')?.textContent ?? ''").catch((e) => e.message);
      throw new Error(`${error.message} Status: ${status}. ${lastError?.message ?? ''}`);
    });
  return browser;
}

async function stop(browser) {
  open.splice(open.indexOf(browser), 1);
  await browser.close();
}

async function scenario(title, run, skip = null) {
  if (skip) {
    results.push({ title, status: 'skipped', detail: skip });
    console.log(`- ${title}: skipped (${skip})`);
    return;
  }
  const started = Date.now();
  try {
    await run();
    results.push({ title, status: 'passed' });
    console.log(`✔ ${title} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  } catch (error) {
    results.push({ title, status: 'failed' });
    console.log(`✖ ${title}: ${error.message}`);
  } finally {
    await Promise.all([...open].map((browser) => stop(browser)));
  }
}

try {
  if (!chromium) throw new Error('No Chromium browser found. Install Chrome, Chromium, or Edge, or set VANILLA_CHROMIUM.');
  signaling = await createSignalingServer({ port: 0 });
  process.env.VITE_VANILLA_SIGNALING_URL = `ws://127.0.0.1:${signaling.port}/`;
  const outDir = join(workspace, 'dist');
  await build({ root, logLevel: 'error', build: { outDir, emptyOutDir: true } });
  web = await serveStatic(outDir);
  console.log(`Chromium: ${chromium}\nFirefox: ${firefox ?? 'not found'}`);

  await scenario('three nodes connect and spread a post to all', async () => {
    const [a, b, c] = await Promise.all(['A', 'B', 'C'].map((name) => start('chromium', name)));
    await Promise.all([a, b, c].map((browser) => browser.waitForPeers(2)));
    await a.publish('Hello from A');
    await Promise.all([b.waitForPost('Hello from A'), c.waitForPost('Hello from A')]);
  });

  await scenario('a node that was away receives what it missed', async () => {
    const a = await start('chromium', 'A2');
    let b = await start('chromium', 'B2');
    await a.waitForPeers(1);
    await stop(b);
    await a.publish('Written while B was away');
    b = await start('chromium', 'B2 again', 'B2');
    await b.waitForPost('Written while B was away');
  });

  await scenario('Firefox and Chromium nodes exchange posts', async () => {
    const [a, b] = await Promise.all([start('chromium', 'Chromium'), start('firefox', 'Firefox')]);
    await Promise.all([a.waitForPeers(1), b.waitForPeers(1)]);
    await a.publish('From Chromium');
    await b.publish('From Firefox');
    await Promise.all([b.waitForPost('From Chromium'), a.waitForPost('From Firefox')]);
  }, firefox ? null : 'Firefox not found');

  // Last, because it stops the only signaling server.
  await scenario('connected nodes keep working when the signaling server stops', async () => {
    const [a, b] = await Promise.all(['A3', 'B3'].map((name) => start('chromium', name)));
    await Promise.all([a.waitForPeers(1), b.waitForPeers(1)]);
    await signaling.close();
    signaling = null;
    await sleep(2_000);
    await a.publish('Sent without a signaling server');
    await b.waitForPost('Sent without a signaling server');
  });
} catch (error) {
  results.push({ title: 'setup', status: 'failed' });
  console.log(`✖ ${error.message}`);
} finally {
  await Promise.all([...open].map((browser) => browser.close().catch(() => {})));
  await signaling?.close();
  web?.close();
  await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
}

const failed = results.filter(({ status }) => status === 'failed').length;
console.log(`\n${results.filter(({ status }) => status === 'passed').length} passed, ${failed} failed, ` +
  `${results.filter(({ status }) => status === 'skipped').length} skipped`);
process.exit(failed > 0 ? 1 : 0);
