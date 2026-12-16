// Runs Vanilla in real headless browsers on this machine: it builds the app,
// serves it, starts a private signaling server, and checks scenarios with
// several nodes. Usage: npm run test:browser
//
// Browsers are found in their usual install locations or the PATH, or set
// with VANILLA_CHROMIUM and VANILLA_FIREFOX. Firefox scenarios are skipped
// when Firefox is not found. Every node and server runs on 127.0.0.1, so this
// checks the browsers' WebRTC and the app logic, not real networks.
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

import { createSignalingServer } from '../server/signaling-server.js';
import { SITES_PATH, createSiteRegistry } from '../server/site-registry.js';
import { createStunServer } from '../server/stun.js';
import { createIdentity } from '../src/identity.js';
import { findBrowser, launchBrowser } from './browsers.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CONTENT_TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png', '.ico': 'image/x-icon',
};

// Every address the static server was asked for.
const requestedUrls = [];

// Serves the build, and index.html for app routes such as /posts/{id}.
function serveStatic(directory) {
  const server = createServer(async (request, response) => {
    requestedUrls.push(request.url);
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
    connectedTo: (nodeId) => browser.evaluate(`[...document.querySelectorAll('#peer-connections li')].some((item) =>
      item.querySelector('code')?.title === ${JSON.stringify(nodeId)} && item.querySelector('.peer-status')?.textContent === 'connected')`),
    // Saves interests and limits the node to one server, its own site.
    configure: (interests) => browser.evaluate(`(async () => {
      document.querySelector('#interests').value = ${JSON.stringify(interests.join('\n'))};
      document.querySelector('#interests-form').requestSubmit();
      await new Promise((resolve) => setTimeout(resolve, 500));
      document.querySelector('#max-servers').value = '1';
      document.querySelector('#signaling-form').requestSubmit();
      await new Promise((resolve) => setTimeout(resolve, 500));
      return true;
    })()`),
    connected: () => browser.evaluate("[...document.querySelectorAll('#peer-connections .peer-status')].filter((status) => status.textContent === 'connected').length"),
    publish: (text) => browser.evaluate(`(() => {
      document.querySelector('#post-text').value = ${JSON.stringify(text)};
      document.querySelector('#post-form').requestSubmit();
      return true;
    })()`),
    // An empty feed shows the first 10 posts that arrive; with 10 of its own,
    // the feed holds posts from others.
    async fillFeed() {
      for (let index = 1; index <= 10; index += 1) {
        await this.publish(`${browser.name} note ${index}`);
        await this.waitForPost(`${browser.name} note ${index}`);
      }
    },
    // How many posts wait behind the feed's new posts button.
    waitingPosts: () => browser.evaluate(`(() => {
      const button = document.querySelector('#new-posts');
      return button.hidden ? 0 : Number(button.textContent.match(/\\d+/u)[0]);
    })()`),
    // Posts that arrive on a feed already showing others wait behind the new
    // posts button, which a reader would press.
    async waitForPost(text, timeoutMs) {
      await waitFor(async () => {
        if ((await this.posts()).includes(text)) return true;
        await this.evaluate("(() => { document.querySelector('#new-posts:not([hidden])')?.click(); return true; })()");
        return false;
      }, `${browser.name} to receive "${text}"`, timeoutMs);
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
let sitesDir;
const sites = [];
const results = [];

// A new node connects only once its owner has read the privacy notice, which
// start presses unless told not to.
async function start(family, name, profileName = name, url = `http://127.0.0.1:${web.address().port}/`, { acceptPrivacy = true } = {}) {
  const executable = family === 'firefox' ? firefox : chromium;
  const browser = node(await launchBrowser(family, executable, join(workspace, profileName), name));
  open.push(browser);
  await browser.navigate(url);
  let lastError;
  await waitFor(() => browser.evaluate("document.querySelector('#node-id')?.textContent.startsWith('sha256:') ?? false")
    .catch((error) => { lastError = error; return false; }), `${name} to create its node`)
    .catch(async (error) => {
      const status = await browser.evaluate("document.querySelector('#app-status')?.textContent ?? ''").catch((e) => e.message);
      throw new Error(`${error.message} Status: ${status}. ${lastError?.message ?? ''}`);
    });
  if (acceptPrivacy) {
    await waitFor(() => browser.evaluate(`(() => {
      if (document.querySelector('#privacy-notice').hidden === false) {
        document.querySelector('#confirm-age').click(); document.querySelector('#dismiss-privacy-notice').click();
        return true;
      }
      return /ready|connect/iu.test(document.querySelector('#app-status').textContent);
    })()`).catch(() => false), `${name} to start its network`);
  }
  return browser;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createNetServer().once('error', reject).listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// A Vanilla site on 127.0.0.1: the app, signaling, a site list, and federation.
async function startSite(options = {}) {
  const port = await freePort();
  const identity = await createIdentity();
  const siteUrl = `http://127.0.0.1:${port}/`;
  const server = await createSignalingServer({
    host: '127.0.0.1', port, identity, siteUrl, siteDirectory: sitesDir,
    siteRegistry: createSiteRegistry({ ownServerId: identity.nodeId, ownSiteUrl: siteUrl, allowLoopback: true }),
    federationOptions: { allowLoopback: true }, ...options,
  });
  const site = { server, siteUrl, id: identity.nodeId };
  sites.push(site);
  return site;
}

async function register(at, site) {
  const response = await fetch(new URL(SITES_PATH, at.siteUrl), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: site.siteUrl }),
  });
  if (!response.ok) throw new Error(`Could not register ${site.siteUrl}: ${response.status}.`);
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
  // Sites serve a build that uses the signaling of the site it came from.
  sitesDir = join(workspace, 'site-dist');
  delete process.env.VITE_VANILLA_SIGNALING_URL;
  // The hint to reload appears after 3 seconds without connections, not 60.
  process.env.VITE_VANILLA_RELOAD_HINT_MS = '3000';
  await build({ root, logLevel: 'error', build: { outDir: sitesDir, emptyOutDir: true } });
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

  await scenario('the feed holds posts from other nodes until the reader asks for them', async () => {
    const [a, b] = [await start('chromium', 'A7'), await start('chromium', 'B7')];
    await a.waitForPeers(1);
    for (let index = 1; index <= 12; index += 1) {
      await b.publish(`B post ${index}`);
      await b.waitForPost(`B post ${index}`);
    }
    // An empty feed shows the first 10 posts that arrive; the rest wait.
    await waitFor(async () => (await a.waitingPosts()) === 2, 'two posts waiting behind the button');
    if ((await a.posts()).length !== 10) throw new Error(`The feed shows ${(await a.posts()).length} posts, not 10.`);
    const announcement = () => a.evaluate("document.querySelector('#new-posts-announcement').textContent");
    if (!(await announcement())) throw new Error('Screen readers were not told about the new posts.');
    // A post of one's own still shows at once.
    await a.publish('Written by A');
    await waitFor(async () => (await a.posts()).includes('Written by A'), 'A to see its own post');
    if ((await a.posts()).length !== 11 || (await a.waitingPosts()) !== 2) throw new Error('Publishing changed the waiting posts.');
    await a.evaluate("(() => { document.querySelector('#new-posts').click(); return true; })()");
    await waitFor(async () => (await a.posts()).length === 13, 'every post after the button');
    if ((await a.waitingPosts()) !== 0) throw new Error('The new posts button stayed.');
    if (await announcement()) throw new Error('The announcement of new posts stayed.');
  });

  await scenario('likes and replies to own posts become notifications', async () => {
    const [a, b] = [await start('chromium', 'A8'), await start('chromium', 'B8')];
    await a.waitForPeers(1);
    await a.publish('A asks a question');
    await b.waitForPost('A asks a question');
    // B likes the post and answers it.
    await b.evaluate(`(() => {
      const card = [...document.querySelectorAll('#post-list .post-card')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A asks a question');
      card.querySelector('button[title="Like"]').click();
      card.querySelector('button[title="Reply"]').click();
      document.querySelector('#post-text').value = 'B answers';
      document.querySelector('#post-form').requestSubmit();
      return true;
    })()`);
    const feed = () => a.evaluate(`(() => {
      const count = document.querySelector('#notifications-count');
      return { link: count.hidden ? 'none' : count.textContent, title: document.title };
    })()`);
    await waitFor(async () => {
      const { link, title } = await feed();
      return link === '1' && title.startsWith('(1) ');
    }, 'one post with new interactions on the feed');
    await a.evaluate("(() => { location.assign('/notifications'); return true; })()");
    await waitFor(() => a.evaluate(`(() => {
      const item = document.querySelector('#notification-list .post-card');
      return item?.querySelector('.post-body')?.textContent === 'A asks a question' &&
        item.querySelector('.notification-counts')?.textContent === '1 like · 1 reply' &&
        item.querySelector('.notification-new') !== null;
    })()`), 'the post on the notifications page');
    // Opening the page marks the notifications as seen.
    await a.evaluate("(() => { location.assign('/'); return true; })()");
    await waitFor(async () => {
      const { link, title } = await feed().catch(() => ({}));
      return link === 'none' && title === 'Vanilla — a peer-to-peer social network';
    }, 'no new notifications after the page was opened');
  });

  await scenario('replies shown with the new posts button no longer count as notifications', async () => {
    const [a, b] = [await start('chromium', 'A9'), await start('chromium', 'B9')];
    await a.waitForPeers(1);
    await a.fillFeed();
    await a.publish('A asks again');
    await b.waitForPost('A asks again');
    await b.evaluate(`(() => {
      const card = [...document.querySelectorAll('#post-list .post-card')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A asks again');
      card.querySelector('button[title="Reply"]').click();
      document.querySelector('#post-text').value = 'B replies only';
      document.querySelector('#post-form').requestSubmit();
      return true;
    })()`);
    const count = () => a.evaluate(`(() => {
      const pill = document.querySelector('#notifications-count');
      return pill.hidden ? 'none' : pill.textContent;
    })()`).catch(() => null);
    await waitFor(async () => await count() === '1' && await a.waitingPosts() === 1, 'the reply waiting behind the button');
    await a.evaluate("(() => { document.querySelector('#new-posts').click(); return true; })()");
    await waitFor(async () => await count() === 'none', 'the shown reply no longer counted');
    // It stays seen after the page reloads.
    await a.evaluate("(() => { location.reload(); return true; })()");
    await waitFor(async () => await a.evaluate(`[...document.querySelectorAll('#post-list .post-body')]
      .some((body) => body.textContent === 'B replies only')`).catch(() => false), 'the feed after reloading');
    await waitFor(async () => await count() === 'none', 'no notification after reloading');
  });

  await scenario('the privacy notice is shown once, and deleting the data starts a new node', async () => {
    const site = await startSite({ operator: { name: 'Test operator', contact: 'mailto:privacy@example.org', access_log_days: 0, support_node: 'relay', representative_eu: 'Test EU representative' } });
    const a = await start('chromium', 'Privacy', 'Privacy', site.siteUrl, { acceptPrivacy: false });
    const ask = (expression) => () => a.evaluate(expression).catch(() => false);
    const noticeShown = "document.querySelector('#privacy-notice')?.hidden === false";
    const waiting = "document.querySelector('#signaling-status').textContent.startsWith('Waiting for the privacy notice')";
    await waitFor(ask(noticeShown), 'the privacy notice');
    await sleep(1000);
    if (!(await a.evaluate(waiting))) throw new Error('The node connected before the privacy notice was read.');
    // Connect by hand waits for the notice too.
    await a.evaluate("(() => { document.querySelector('#signaling-form').requestSubmit(); return true; })()");
    await sleep(1000);
    const early = await a.evaluate(`({ waiting: ${waiting}, signaling: document.querySelector('#server-list')?.textContent ?? '' })`);
    if (!early.waiting || /(^|· )connected/u.test(early.signaling)) throw new Error('Connect connected the node before the privacy notice was read.');
    // Got it waits for the age to be confirmed.
    const gate = await a.evaluate(`(() => {
      const button = document.querySelector('#dismiss-privacy-notice');
      const disabled = button.disabled;
      button.disabled = false;
      button.click();
      return { disabled, shown: ${noticeShown} };
    })()`);
    if (!gate.disabled || !gate.shown) throw new Error('Got it dismissed the privacy notice without the age confirmed.');
    await sleep(500);
    if (!(await a.evaluate(waiting))) throw new Error('The node connected without the age confirmed.');
    await a.evaluate("(() => { document.querySelector('#confirm-age').click(); document.querySelector('#dismiss-privacy-notice').click(); return true; })()");
    await waitFor(ask(`!(${waiting})`), 'the node to connect after the notice was read');
    await sleep(300);
    const first = await a.nodeId();
    await a.navigate(site.siteUrl);
    await waitFor(ask(`document.querySelector('#node-id')?.textContent === ${JSON.stringify(first)}`), 'the same node after a reload');
    if (await a.evaluate(noticeShown)) throw new Error('The dismissed privacy notice came back.');

    await a.evaluate("(() => { window.confirm = () => true; document.querySelector('#delete-local-data').click(); return true; })()");
    await waitFor(ask("location.pathname === '/privacy' && document.querySelector('#deleted-notice').hidden === false"),
      'the privacy page after the deletion');
    await waitFor(ask("document.querySelector('#operator-details').textContent.includes('privacy@example.org')"), "the operator's details");
    const page = await a.evaluate("document.querySelector('main').textContent");
    if (!page.includes('Test operator') || !page.includes('keeps no access logs')
      || !page.includes('Representative in the EU') || !page.includes('Test EU representative') || page.includes('Legal representative in Brazil')) throw new Error("The privacy page does not show the operator's settings.");
    const supportNotes = await a.evaluate("[document.querySelector('#support-node-relay-note').hidden, document.querySelector('#support-node-storage-note').hidden]");
    if (supportNotes[0] !== false || supportNotes[1] !== true) throw new Error(`The privacy page shows the wrong support node note: ${JSON.stringify(supportNotes)}`);

    await a.navigate(site.siteUrl);
    await waitFor(ask(`/^sha256:/u.test(document.querySelector('#node-id')?.textContent ?? '') &&
      document.querySelector('#node-id').textContent !== ${JSON.stringify(first)}`), 'a new node');
    await waitFor(ask(noticeShown), 'the privacy notice for the new node');
    await waitFor(ask(waiting), 'the new node to wait for the notice');
  });

  await scenario('a reply is written below its post, Esc cancels it, and drafts are kept', async () => {
    const a = await start('chromium', 'Replier');
    await a.publish('Original question');
    await a.waitForPost('Original question');
    const state = () => a.evaluate(`(() => {
      const composer = document.querySelector('#composer-panel');
      const text = document.querySelector('#post-text');
      return {
        below: composer.previousElementSibling?.querySelector('.post-body')?.textContent ?? null,
        value: text.value,
        focus: document.activeElement === text ? 'text' : document.activeElement?.title ?? null,
      };
    })()`);
    const reply = () => a.evaluate(`(() => {
      const item = [...document.querySelectorAll('#post-list article')].find((entry) => entry.querySelector('.post-body')?.textContent === 'Original question');
      item.querySelector('button[title="Reply"]').click();
      return true;
    })()`);
    const type = (text) => a.evaluate(`(() => {
      const box = document.querySelector('#post-text');
      box.value = ${JSON.stringify(text)};
      box.dispatchEvent(new Event('input'));
      return true;
    })()`);
    const escape = () => a.evaluate(`(() => {
      document.querySelector('#post-text').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    })()`);
    await type('A new post, not sent yet');
    await reply();
    let now = await state();
    if (now.below !== 'Original question' || now.value !== '' || now.focus !== 'text') throw new Error(`Reply did not open below the post: ${JSON.stringify(now)}`);
    await type('A reply draft');
    // A like redraws the feed while the reply is being typed.
    await a.evaluate(`(() => {
      document.querySelector('#post-text').focus();
      const item = [...document.querySelectorAll('#post-list article')].find((entry) => entry.querySelector('.post-body')?.textContent === 'Original question');
      item.querySelector('button[title="Like"]').click();
      return true;
    })()`);
    await waitFor(() => a.evaluate("document.querySelector('#post-list button[title=\"Like\"][aria-pressed=\"true\"]') !== null"), 'the like to redraw the feed');
    now = await state();
    if (now.below !== 'Original question' || now.value !== 'A reply draft' || now.focus !== 'text') {
      throw new Error(`A redraw disturbed the reply: ${JSON.stringify(now)}`);
    }
    await escape();
    now = await state();
    if (now.below !== null || now.value !== 'A new post, not sent yet' || now.focus !== 'Reply') {
      throw new Error(`Esc did not cancel the reply: ${JSON.stringify(now)}`);
    }
    await reply();
    now = await state();
    if (now.value !== 'A reply draft') throw new Error(`The reply draft was lost: ${JSON.stringify(now)}`);
    await a.evaluate("(() => { document.querySelector('#post-form').requestSubmit(); return true; })()");
    await waitFor(async () => (await a.posts()).includes('A reply draft'), 'the reply to be published');
    now = await state();
    if (now.below !== null || now.value !== 'A new post, not sent yet') throw new Error(`Publishing left the composer wrong: ${JSON.stringify(now)}`);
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

  await scenario('a deleted post disappears from connected nodes and from a node that was away', async () => {
    const [a, b] = [await start('chromium', 'Deleter A'), await start('chromium', 'Deleter B')];
    let c = await start('chromium', 'Deleter C');
    await Promise.all([a, b, c].map((browser) => browser.waitForPeers(2)));
    await a.publish('A says something regrettable');
    await Promise.all([b.waitForPost('A says something regrettable'), c.waitForPost('A says something regrettable')]);
    await b.evaluate(`(() => {
      const card = [...document.querySelectorAll('#post-list .post-card')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A says something regrettable');
      card.querySelector('button[title="Reply"]').click();
      document.querySelector('#post-text').value = 'B answers A';
      document.querySelector('#post-form').requestSubmit();
      return true;
    })()`);
    await a.waitForPost('B answers A');
    await c.waitForPost('B answers A');
    await stop(c);

    const deleteButtons = (browser) => browser.evaluate(`[...document.querySelectorAll('button[title="Delete this post"]')]
      .map((button) => button.closest('article')?.querySelector('.post-body')?.textContent)`);
    const bButtons = await deleteButtons(b);
    if (bButtons.length !== 1) throw new Error(`B can delete only its own post, but has ${JSON.stringify(bButtons)}.`);
    await a.evaluate(`(() => {
      window.confirm = () => true;
      const card = [...document.querySelectorAll('#post-list article')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A says something regrettable');
      card.querySelector('button[title="Delete this post"]').click();
      return true;
    })()`);
    const gone = (browser, what) => waitFor(async () => !(await browser.posts()).includes('A says something regrettable'), what);
    await gone(a, 'the post to leave A');
    await gone(b, 'the post to leave B');
    const context = await b.evaluate(`[...document.querySelectorAll('#post-list article')]
      .find((entry) => entry.querySelector('.post-body')?.textContent === 'B answers A')?.querySelector('.reply-link')?.textContent ?? null`);
    if (context !== 'In reply to a deleted post') throw new Error(`The reply stayed without its note: ${context}`);

    c = await start('chromium', 'Deleter C again', 'Deleter C');
    await c.waitForPeers(1);
    await gone(c, 'the post to leave C, which was away');
    await sleep(2000);
    if ((await c.posts()).includes('A says something regrettable')) throw new Error('The deleted post came back to C.');
    if (!(await c.posts()).includes('B answers A')) throw new Error('The reply of B left C.');
  });

  await scenario('a post of another node removed here stays removed here and nowhere else', async () => {
    const [a, b] = [await start('chromium', 'Remover A'), await start('chromium', 'Remover B')];
    await a.waitForPeers(1);
    await a.publish('A writes something B does not want');
    await b.publish('B writes its own post');
    await b.waitForPost('A writes something B does not want');
    await a.waitForPost('B writes its own post');
    const buttons = await b.evaluate(`[...document.querySelectorAll('#post-list article')].map((card) => ({
      text: card.querySelector('.post-body')?.textContent,
      remove: card.querySelector('button[title="Remove from this node"]') !== null,
      delete: card.querySelector('button[title="Delete this post"]') !== null,
    }))`);
    const own = buttons.find(({ text }) => text === 'B writes its own post');
    const other = buttons.find(({ text }) => text === 'A writes something B does not want');
    if (!own?.delete || own.remove || !other?.remove || other.delete) throw new Error(`Unexpected buttons: ${JSON.stringify(buttons)}`);
    const question = await b.evaluate(`(() => {
      let asked = '';
      window.confirm = (text) => { asked = text; return true; };
      const card = [...document.querySelectorAll('#post-list article')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A writes something B does not want');
      card.querySelector('button[title="Remove from this node"]').click();
      return asked;
    })()`);
    if (!/from this node only/u.test(question) || !/Other nodes keep their copies/u.test(question)) throw new Error(`Unexpected question: ${question}`);
    await waitFor(async () => !(await b.posts()).includes('A writes something B does not want'), 'the post to leave B');
    // A keeps it, and a reload of B, which exchanges catalogs with A again,
    // does not bring it back.
    await sleep(1000);
    if (!(await a.posts()).includes('A writes something B does not want')) throw new Error('The removal reached A.');
    await stop(b);
    const again = await start('chromium', 'Remover B again', 'Remover B');
    await again.waitForPeers(1);
    await sleep(3000);
    if ((await again.posts()).includes('A writes something B does not want')) throw new Error('The removed post came back to B.');
    if (!(await again.posts()).includes('B writes its own post')) throw new Error('B lost its own post.');
  });

  await scenario('the search field finds stored posts without telling the site the query', async () => {
    const a = await start('chromium', 'Searcher');
    for (const text of ['Reading about #artificial gardens', 'Morning coffee notes #art', 'Coffee and poetry tonight', 'Nothing to see']) {
      await a.publish(text);
      await a.waitForPost(text);
    }
    const search = (query) => a.evaluate(`(() => {
      document.querySelector('#search-input').value = ${JSON.stringify(query)};
      document.querySelector('#search-form').requestSubmit();
      return true;
    })()`);
    const results = () => a.evaluate("location.pathname === '/search' ? [...document.querySelectorAll('#post-list .post-body')].map((body) => body.textContent) : null");
    await search('COFFEE');
    await waitFor(async () => (await results())?.length === 2, 'two results for "coffee"');
    const found = await results();
    if (found[0] !== 'Coffee and poetry tonight') throw new Error(`Unexpected order: ${found.join(' / ')}`);
    // A new search on the results page changes only the part after '#'.
    await search('coffee poetry');
    await waitFor(async () => JSON.stringify(await results()) === JSON.stringify(['Coffee and poetry tonight']), 'one result for "coffee poetry"');
    await search('tea');
    await waitFor(async () => (await results())?.length === 0, 'no results for "tea"');
    // A hashtag in a post links to a search for that whole tag.
    await search('gardens');
    await waitFor(async () => (await results())?.length === 1, 'one result for "gardens"');
    if (await a.evaluate("document.querySelector('#post-list a.hashtag')?.textContent") !== '#artificial') {
      throw new Error('The hashtag of a post is not a link.');
    }
    await search('notes');
    await waitFor(async () => (await results())?.length === 1, 'one result for "notes"');
    await a.evaluate(`(() => {
      [...document.querySelectorAll('#post-list a.hashtag')].find((link) => link.textContent === '#art').click();
      return true;
    })()`);
    await waitFor(async () => JSON.stringify(await results()) === JSON.stringify(['Morning coffee notes #art']), 'one result for "#art"');
    const leaked = requestedUrls.filter((url) => /coffee|poetry|tea|gardens|notes|%23|#/iu.test(url));
    if (leaked.length) throw new Error(`The site saw the query: ${leaked.join(', ')}`);
  });

  await scenario('a search reaches a node two hops away and its result returns along the chain', async () => {
    const page = `http://127.0.0.1:${web.address().port}`;
    // The middle node, which only relays, runs in Firefox when it is found.
    const [a, b, c] = [
      await start('chromium', 'A4', 'A4', `${page}/search`), await start(firefox ? 'firefox' : 'chromium', 'B4'), await start('chromium', 'C4'),
    ];
    const [bId, cId] = [await b.nodeId(), await c.nodeId()];
    // Connections are made by hand so that A and C never connect, and B keeps
    // no posts of others, so that only C can answer.
    for (const browser of [a, b, c]) {
      await browser.evaluate(`(() => {
        window.confirm = () => true;
        document.querySelector('#auto-connect').checked = false;
        document.querySelector('#signaling-form').requestSubmit();
        return true;
      })()`);
    }
    const setNodeSetting = (browser, id, value) => browser.evaluate(`(() => {
      document.querySelector('#${id}').value = '${value}';
      document.querySelector('#save-node-settings').click();
      return true;
    })()`);
    await setNodeSetting(b, 'temporary-storage-limit', 0);
    // B's feed already shows 10 posts, so posts of C wait behind the new
    // posts button there instead of being shown, which would keep them stored.
    await b.fillFeed();
    // A searches 1 hop away at first, and goes further by hand.
    await setNodeSetting(a, 'search-hops', 1);
    await c.publish('Lighthouse keeper diary');
    await c.waitForPost('Lighthouse keeper diary');
    const connect = (browser, nodeId) => waitFor(() => browser.evaluate(`(() => {
      const item = [...document.querySelectorAll('#available-nodes li')].find((entry) => entry.querySelector('code')?.title === ${JSON.stringify(nodeId)});
      const button = item?.querySelector('button');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`), `a Connect button for ${nodeId.slice(0, 15)}`);
    await connect(b, cId);
    await waitFor(() => b.connectedTo(cId), 'B to connect to C');
    // B receives C's post and then deletes it, as its limit is 0 MB.
    await sleep(4_000);
    if ((await b.posts()).includes('Lighthouse keeper diary') || await b.waitingPosts()) throw new Error('B kept the post of C.');
    await connect(a, bId);
    await waitFor(() => a.connectedTo(bId), 'A to connect to B');
    await a.evaluate(`(() => {
      document.querySelector('#search-input').value = 'lighthouse';
      document.querySelector('#search-form').requestSubmit();
      return true;
    })()`);
    const searchState = () => a.evaluate(`({
      status: document.querySelector('#network-search-status').textContent,
      further: !document.querySelector('#search-further').hidden,
    })`);
    await waitFor(async () => {
      const { status, further } = await searchState();
      return further && /up to 1 hop away\./u.test(status);
    }, 'the 1-hop search to end with Search further', 30_000);
    if ((await a.posts()).includes('Lighthouse keeper diary')) throw new Error('A found the post 1 hop away.');
    await a.evaluate("(() => { document.querySelector('#search-further').click(); return true; })()");
    await a.waitForPost('Lighthouse keeper diary', 30_000);
    if (await a.connectedTo(cId)) throw new Error('A connected to C directly.');
    const { status } = await searchState();
    if (!/2 hops/u.test(status)) throw new Error(`Unexpected search status: ${status}`);
  });

  await scenario('a relay-only node passes posts, history, likes, deletions, and searches on but keeps none of them', async () => {
    const page = `http://127.0.0.1:${web.address().port}`;
    // Connections are made by hand, so that A and B meet only through R:
    // automatic connection goes off before the privacy notice is read.
    const manual = { acceptPrivacy: false };
    const goManual = async (browser) => {
      await waitFor(() => browser.evaluate("document.querySelector('#privacy-notice').hidden === false").catch(() => false), 'the privacy notice');
      await browser.evaluate(`(async () => {
        window.confirm = () => true;
        document.querySelector('#auto-connect').checked = false;
        document.querySelector('#signaling-form').requestSubmit();
        await new Promise((resolve) => setTimeout(resolve, 300));
        document.querySelector('#confirm-age').click(); document.querySelector('#dismiss-privacy-notice').click();
        return true;
      })()`);
      await waitFor(() => browser.evaluate("!document.querySelector('#app-status').textContent.includes('press Got it')"),
        'the status to stop asking for the privacy notice');
    };
    const [a, r] = [await start('chromium', 'Relay A', 'Relay A', undefined, manual), await start('chromium', 'Relay R', 'Relay R', undefined, manual)];
    let b = await start('chromium', 'Relay B', 'Relay B', undefined, manual);
    for (const browser of [a, r, b]) await goManual(browser);
    const [rId, bId] = [await r.nodeId(), await b.nodeId()];
    await r.evaluate(`(() => {
      document.querySelector('#relay-only').checked = true;
      document.querySelector('#save-node-settings').click();
      return true;
    })()`);
    await waitFor(() => r.evaluate("document.querySelector('#node-settings-status').textContent === 'Node settings saved on this device.'"), 'R to save relay only');
    // A keeps no posts of others (0 MB), and its feed already shows 10 posts,
    // so that posts of B wait behind the new posts button and are deleted:
    // later only a search brings one back.
    await a.evaluate(`(() => {
      document.querySelector('#temporary-storage-limit').value = '0';
      document.querySelector('#save-node-settings').click();
      return true;
    })()`);
    await a.fillFeed();
    // Each wrote this before they met: history crosses the relay.
    await a.publish('A wrote this before meeting anyone');
    await b.publish('Harbor tide notes');
    await b.waitForPost('Harbor tide notes');
    const connect = (browser, nodeId) => waitFor(() => browser.evaluate(`(() => {
      const item = [...document.querySelectorAll('#available-nodes li')].find((entry) => entry.querySelector('code')?.title === ${JSON.stringify(nodeId)});
      const button = item?.querySelector('button');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`), `a Connect button for ${nodeId.slice(0, 15)}`);
    await connect(a, rId);
    await waitFor(() => a.connectedTo(rId), 'A to connect to R');
    await connect(b, rId);
    await waitFor(() => b.connectedTo(rId), 'B to connect to R');
    await b.waitForPost('A wrote this before meeting anyone');

    await a.publish('A posts through the relay');
    await b.waitForPost('A posts through the relay');
    await b.evaluate(`(() => {
      const card = [...document.querySelectorAll('#post-list .post-card')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A posts through the relay');
      card.querySelector('button[title="Like"]').click();
      return true;
    })()`);
    await waitFor(() => a.evaluate("document.querySelector('#notifications-count').textContent === '1'"), 'the like of B to reach A');
    if (await a.connectedTo(bId)) throw new Error('A connected to B directly.');

    // While B is away, A publishes and deletes; B gets both when it returns.
    await stop(b);
    await a.publish('A wrote this while B was away');
    await a.evaluate(`(() => {
      const card = [...document.querySelectorAll('#post-list article')]
        .find((entry) => entry.querySelector('.post-body')?.textContent === 'A posts through the relay');
      card.querySelector('button[title="Delete this post"]').click();
      return true;
    })()`);
    await sleep(1000);
    b = await start('chromium', 'Relay B again', 'Relay B');
    await b.evaluate("(() => { document.querySelector('#signaling-form').requestSubmit(); return true; })()");
    await connect(b, rId);
    await waitFor(() => b.connectedTo(rId), 'B to connect to R again');
    await b.waitForPost('A wrote this while B was away');
    await waitFor(async () => !(await b.posts()).includes('A posts through the relay'), 'the deletion to reach B, which was away');

    // A search of A finds the post of B two hops away; R has nothing to answer.
    if ((await a.posts()).includes('Harbor tide notes')) throw new Error('A kept the post of B.');
    await a.navigate(`${page}/search#q=harbor`);
    await waitFor(() => a.evaluate("/^sha256:/u.test(document.querySelector('#node-id')?.textContent ?? '')"), 'A to load the search page');
    // Without automatic connection, the reloaded page joins signaling only
    // when told to.
    await a.evaluate("(() => { document.querySelector('#signaling-form').requestSubmit(); return true; })()");
    await connect(a, rId);
    await waitFor(() => a.connectedTo(rId), 'A to connect to R again');
    await a.evaluate("(() => { window.location.hash = '#q=harbor%20tide'; return true; })()");
    await a.waitForPost('Harbor tide notes', 30_000);

    const stored = await r.evaluate(`new Promise((resolve, reject) => {
      const request = indexedDB.open('vanilla-local');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const names = ['received-posts', 'received-contents', 'events', 'deletions', 'peer-identities'];
        const transaction = database.transaction(names);
        const counts = {};
        for (const name of names) transaction.objectStore(name).count().onsuccess = (event) => { counts[name] = event.target.result; };
        transaction.oncomplete = () => { database.close(); resolve(counts); };
      };
    })`);
    if (Object.values(stored).some((count) => count !== 0)) throw new Error(`R kept records of others: ${JSON.stringify(stored)}`);
    if ((await r.posts()).length) throw new Error('R shows posts of others.');
  });

  await scenario('a post link finds the post two hops away', async () => {
    const page = `http://127.0.0.1:${web.address().port}`;
    // These nodes connect only when told to: automatic connection goes off
    // before the privacy notice is read, so it never starts.
    const manual = { acceptPrivacy: false };
    const [b, c] = [await start('chromium', 'B5', 'B5', undefined, manual), await start('chromium', 'C5', 'C5', undefined, manual)];
    const stopConnecting = async (browser) => {
      await waitFor(() => browser.evaluate("document.querySelector('#privacy-notice').hidden === false").catch(() => false), 'the privacy notice');
      await browser.evaluate(`(async () => {
        window.confirm = () => true;
        document.querySelector('#auto-connect').checked = false;
        document.querySelector('#signaling-form').requestSubmit();
        await new Promise((resolve) => setTimeout(resolve, 300));
        document.querySelector('#confirm-age').click(); document.querySelector('#dismiss-privacy-notice').click();
        return true;
      })()`);
    };
    for (const browser of [b, c]) await stopConnecting(browser);
    await b.evaluate(`(() => {
      document.querySelector('#temporary-storage-limit').value = '0';
      document.querySelector('#save-node-settings').click();
      return true;
    })()`);
    // B's feed already shows 10 posts, so posts of C wait behind the new
    // posts button there instead of being shown, which would keep them stored. C
    // publishes once automatic connection is off, so B cannot get it before.
    await b.fillFeed();
    await c.publish('Tide tables for the harbour');
    await c.waitForPost('Tide tables for the harbour');
    const postPath = await c.evaluate("document.querySelector('#post-list a[href^=\"/posts/\"]').getAttribute('href')");
    const a = await start('chromium', 'A5', 'A5', `${page}${postPath}`, manual);
    await stopConnecting(a);
    const [bId, cId] = [await b.nodeId(), await c.nodeId()];
    const connect = (browser, nodeId) => waitFor(() => browser.evaluate(`(() => {
      const item = [...document.querySelectorAll('#available-nodes li')].find((entry) => entry.querySelector('code')?.title === ${JSON.stringify(nodeId)});
      const button = item?.querySelector('button');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`), `a Connect button for ${nodeId.slice(0, 15)}`);
    await connect(b, cId);
    await waitFor(() => b.connectedTo(cId), 'B to connect to C');
    await sleep(4_000);
    if ((await b.posts()).includes('Tide tables for the harbour') || await b.waitingPosts()) throw new Error('B kept the post of C.');
    await connect(a, bId);
    await waitFor(() => a.connectedTo(bId), 'A to connect to B');
    // The search runs by itself if A connected in time; otherwise the
    // not-found page offers to search other nodes.
    await waitFor(async () => {
      if ((await a.posts()).includes('Tide tables for the harbour')) return true;
      await a.evaluate(`(() => {
        const button = document.querySelector('#post-not-found:not([hidden]) #search-further:not([hidden])');
        button?.click();
        return true;
      })()`);
      return false;
    }, 'A to find the post of C', 60_000);
    if (await a.connectedTo(cId)) throw new Error('A connected to C directly.');
  });

  await scenario('a node page finds the posts of a node two hops away, then older ones', async () => {
    const page = `http://127.0.0.1:${web.address().port}`;
    const [b, c] = [await start('chromium', 'B6'), await start('chromium', 'C6')];
    const [bId, cId] = [await b.nodeId(), await c.nodeId()];
    const a = await start('chromium', 'A6', 'A6', `${page}/nodes/${cId}`);
    for (const browser of [a, b, c]) {
      await browser.evaluate(`(() => {
        window.confirm = () => true;
        document.querySelector('#auto-connect').checked = false;
        document.querySelector('#signaling-form').requestSubmit();
        return true;
      })()`);
    }
    // The oldest post is beyond the 10 newest that a node answers with. The
    // posts are published once automatic connection is off, so that B and C
    // do not connect by themselves meanwhile.
    for (const text of ['Notes from the orchard', ...Array.from({ length: 11 }, (_, n) => `Orchard log ${n + 1}`)]) {
      await c.publish(text);
      await c.waitForPost(text);
    }
    await b.evaluate(`(() => {
      document.querySelector('#temporary-storage-limit').value = '0';
      document.querySelector('#save-node-settings').click();
      return true;
    })()`);
    // B's feed already shows 10 posts, so posts of C wait behind the new
    // posts button there instead of being shown, which would keep them stored.
    await b.fillFeed();
    const connect = (browser, nodeId) => waitFor(() => browser.evaluate(`(() => {
      const item = [...document.querySelectorAll('#available-nodes li')].find((entry) => entry.querySelector('code')?.title === ${JSON.stringify(nodeId)});
      const button = item?.querySelector('button');
      if (!button || button.disabled) return false;
      button.click();
      return true;
    })()`), `a Connect button for ${nodeId.slice(0, 15)}`);
    await connect(b, cId);
    await waitFor(() => b.connectedTo(cId), 'B to connect to C');
    await sleep(4_000);
    if ((await b.posts()).some((text) => text.startsWith('Orchard') || text.startsWith('Notes')) || await b.waitingPosts()) {
      throw new Error('B kept the posts of C.');
    }
    await connect(a, bId);
    await waitFor(() => a.connectedTo(bId), 'A to connect to B');
    await waitFor(async () => {
      if ((await a.posts()).includes('Orchard log 11')) return true;
      await a.evaluate(`(() => {
        document.querySelector('#search-further:not([hidden])')?.click();
        return true;
      })()`);
      return false;
    }, 'A to find the posts of C', 60_000);
    await waitFor(() => a.evaluate("!document.querySelector('#older-posts').hidden"), 'the Older posts button', 30_000);
    if ((await a.posts()).includes('Notes from the orchard')) throw new Error('A found more than the newest posts at first.');
    await a.evaluate("(() => { document.querySelector('#older-posts').click(); return true; })()");
    await a.waitForPost('Notes from the orchard', 30_000);
    if ((await a.posts()).filter((text) => text.startsWith('Orchard log')).length !== 11) throw new Error('A lost a newer post of C.');
    if (await a.connectedTo(cId)) throw new Error('A connected to C directly.');
  });

  // Browsers do not send STUN to loopback, so the server is asked at this
  // machine's network address; the answer then equals that address.
  const lanAddress = Object.values(networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
  await scenario("a site's STUN server gives a browser its address", async () => {
    const stun = await createStunServer({ host: '0.0.0.0', port: 0 });
    try {
      const browser = await start('chromium', 'Stun');
      const types = await browser.evaluate(`(async () => {
        const peer = new RTCPeerConnection({ iceServers: [{ urls: 'stun:${lanAddress}:${stun.port}' }] });
        peer.createDataChannel('stun');
        const found = [];
        peer.onicecandidate = (event) => { if (event.candidate) found.push(event.candidate.type + ' ' + event.candidate.address); };
        await peer.setLocalDescription(await peer.createOffer());
        await new Promise((resolve) => setTimeout(resolve, 3000));
        peer.close();
        return found;
      })()`);
      if (!types.includes(`srflx ${lanAddress}`)) throw new Error(`No reflexive candidate from the STUN server: ${JSON.stringify(types)}`);
    } finally {
      await stun.close();
    }
  }, lanAddress ? null : 'no network address on this machine');

  await scenario('Firefox and Chromium nodes exchange posts', async () => {
    const [a, b] = await Promise.all([start('chromium', 'Chromium'), start('firefox', 'Firefox')]);
    await Promise.all([a.waitForPeers(1), b.waitForPeers(1)]);
    await a.publish('From Chromium');
    await b.publish('From Firefox');
    await Promise.all([b.waitForPost('From Chromium'), a.waitForPost('From Firefox')]);
  }, firefox ? null : 'Firefox not found');

  await scenario('nodes of two sites that are not linked meet by affinity', async () => {
    // A and C are linked only to B. X uses only A, Y only C, and Z only B.
    const [a, b, c] = [await startSite(), await startSite(), await startSite()];
    const profiles = [['X', a, ['music', 'poetry']], ['Y', c, ['music', 'poetry']], ['Z', b, ['chess']]];
    // Each node saves its settings before the sites share anything, so
    // that no announcement without its interests spreads.
    for (const [name, site, interests] of profiles) {
      const browser = await start('chromium', `${name} setup`, name, site.siteUrl);
      if (name === 'X') {
        // The site's pages run under its content security policy, with the
        // styles applied and the node created through WebAssembly.
        const page = await browser.evaluate(`(async () => ({
          policy: (await fetch('/')).headers.get('content-security-policy'),
          styled: getComputedStyle(document.querySelector('.search-form')).display !== 'block',
          node: document.querySelector('#node-identicon svg') !== null,
        }))()`);
        if (!/script-src 'self' 'wasm-unsafe-eval'/u.test(page.policy ?? '') || !page.styled || !page.node) {
          throw new Error(`The site page did not work under its policy: ${JSON.stringify(page)}`);
        }
      }
      await browser.configure(interests);
      await stop(browser);
    }
    await register(a, b);
    await register(b, c);
    for (const site of [a, b, c]) site.server.federation.start();
    await waitFor(() => a.server.federation.nextHop(c.id) === b.id && c.server.federation.nextHop(a.id) === b.id,
      'routes between A and C through B');
    if (a.server.federation.linkedServerIds.includes(c.id)) throw new Error('A and C should not be linked.');

    const z = await start('chromium', 'Z', 'Z', b.siteUrl);
    const x = await start('chromium', 'X', 'X', a.siteUrl);
    const y = await start('chromium', 'Y', 'Y', c.siteUrl);
    const yId = await y.nodeId();
    await waitFor(() => x.connectedTo(yId), 'X to connect directly to Y', 120_000);
    // The connection was set up through federation: X and Y each stayed on
    // their own site, and B saw them only as present on A and C.
    const xId = await x.nodeId();
    for (const [name, browser] of [['X', x], ['Y', y]]) {
      const servers = await browser.evaluate("[...document.querySelectorAll('#server-list .peer-status')].filter((status) => /(^|· )connected$/u.test(status.textContent)).length");
      if (servers !== 1) throw new Error(`${name} is connected to ${servers} servers instead of one.`);
    }
    const seen = (nodeId) => b.server.federation.presentOn(nodeId).join();
    if (seen(xId) !== a.id || seen(yId) !== c.id) throw new Error('X and Y are not present on their own sites only.');
    await x.publish('From A to C');
    await y.waitForPost('From A to C');
  });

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

  await scenario('a page notices that its site serves a newer app', async () => {
    const site = await startSite();
    const a = await start('chromium', 'Updater', 'Updater', site.siteUrl);
    const page = join(sitesDir, 'index.html');
    const original = await readFile(page, 'utf8');
    try {
      if (await a.evaluate("document.querySelector('#reload-hint').hidden") !== true) throw new Error('The hint showed before any update.');
      // A new build has scripts with other content hashes.
      const updated = original.replace(/(<script[^>]*type="module"[^>]*src="\/assets\/[^"-]+-)/u, '$1new');
      if (updated === original) throw new Error('The built page has no module script to change.');
      await writeFile(page, updated);
      await a.evaluate("(() => { document.dispatchEvent(new Event('visibilitychange')); return true; })()");
      await waitFor(() => a.evaluate(`document.querySelector('#reload-hint').hidden === false &&
        document.querySelector('#reload-hint-text').textContent.startsWith('A new version of Vanilla is available')`), 'the new version note');
    } finally {
      await writeFile(page, original);
    }
  });

  await scenario('a node without connections suggests a reload but never reloads by itself', async () => {
    const hintShown = (browser) => browser.evaluate("document.querySelector('#reload-hint').hidden === false").catch(() => false);
    // Alone on a site, a node has nobody to reach, and a reload would not help.
    const site = await startSite();
    const alone = await start('chromium', 'Alone', 'Alone', site.siteUrl);
    await sleep(9_000);
    if (await hintShown(alone)) throw new Error('A node alone on its site was told to reload.');
    await stop(alone);

    // The signaling server of the previous scenario is gone.
    const a = await start('chromium', 'Unreachable');
    await a.evaluate(`(() => {
      window.reloadMarker = true;
      document.querySelector('#post-text').value = 'A draft in progress';
      return true;
    })()`);
    await waitFor(() => hintShown(a), 'the hint to reload', 20_000);
    const kept = await a.evaluate("window.reloadMarker === true && document.querySelector('#post-text').value === 'A draft in progress'");
    if (!kept) throw new Error('The page reloaded by itself.');
    await a.evaluate("(() => { document.querySelector('#reload-page').click(); return true; })()");
    await waitFor(() => a.evaluate("window.reloadMarker === undefined && document.querySelector('#node-id')?.textContent.startsWith('sha256:')").catch(() => false),
      'the page to reload');
  });
} catch (error) {
  results.push({ title: 'setup', status: 'failed' });
  console.log(`✖ ${error.message}`);
} finally {
  await Promise.all([...open].map((browser) => browser.close().catch(() => {})));
  await signaling?.close();
  await Promise.all(sites.map(({ server }) => server.close()));
  web?.close();
  await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
}

const failed = results.filter(({ status }) => status === 'failed').length;
console.log(`\n${results.filter(({ status }) => status === 'passed').length} passed, ${failed} failed, ` +
  `${results.filter(({ status }) => status === 'skipped').length} skipped`);
process.exit(failed > 0 ? 1 : 0);
