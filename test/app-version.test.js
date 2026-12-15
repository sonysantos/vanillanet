import assert from 'node:assert/strict';
import test from 'node:test';

import { announcesNewerProtocol, checkForNewerApp, moduleScriptPaths, servesOtherApp } from '../src/app-version.js';

const page = (script) => `<!doctype html><html><head>
  <script type="module" crossorigin src="${script}"></script>
  <link rel="modulepreload" href="/assets/vendor-1.js">
  <script>/* not a module */</script>
</head><body><script type=module src='/assets/register-9.js'></script></body></html>`;

test('lists the module scripts of a page as paths', () => {
  assert.deepEqual(moduleScriptPaths(page('/assets/index-abc.js')), ['/assets/index-abc.js', '/assets/register-9.js']);
  assert.deepEqual(moduleScriptPaths(page('https://vanilla.example.org/assets/index-abc.js?x=1')), ['/assets/index-abc.js', '/assets/register-9.js']);
  assert.deepEqual(moduleScriptPaths('<p>no scripts</p>'), []);
});

test('a page with other module scripts is another app', () => {
  const running = ['/assets/index-abc.js', '/assets/register-9.js'];
  assert.equal(servesOtherApp(page('/assets/index-abc.js'), running), false);
  assert.equal(servesOtherApp(page('/assets/index-def.js'), running), true);
  // Without scripts on either side, nothing can be told.
  assert.equal(servesOtherApp('<p>maintenance</p>', running), false);
  assert.equal(servesOtherApp(page('/assets/index-def.js'), []), false);
});

test('higher protocol versions in announcements are noticed', () => {
  const base = { peerVersion: 5, signalingVersion: 3 };
  assert.equal(announcesNewerProtocol({ ...base, nodeAnnouncements: [{ payload: { protocol_version: 5 } }] }), false);
  assert.equal(announcesNewerProtocol({ ...base, nodeAnnouncements: [{ payload: { protocol_version: 4 } }, { payload: { protocol_version: 6 } }] }), true);
  assert.equal(announcesNewerProtocol({ ...base, serverAnnouncements: [{ payload: { signaling_version: 4 } }] }), true);
  assert.equal(announcesNewerProtocol({ ...base, serverAnnouncements: [{ payload: { signaling_version: 3 } }] }), false);
});

test("checks the site's page without its cache, and treats failures as no news", async () => {
  const running = ['/assets/index-abc.js', '/assets/register-9.js'];
  let options;
  const serve = (body, { status = 200, type = 'text/html; charset=utf-8' } = {}) => async (url, init) => {
    options = init;
    return new Response(body, { status, headers: { 'content-type': type } });
  };
  assert.equal(await checkForNewerApp({ runningPaths: running, fetch: serve(page('/assets/index-def.js')) }), true);
  assert.equal(options.cache, 'no-store');
  assert.equal(await checkForNewerApp({ runningPaths: running, fetch: serve(page('/assets/index-abc.js')) }), false);
  assert.equal(await checkForNewerApp({ runningPaths: running, fetch: serve(page('/assets/index-def.js'), { status: 503 }) }), false);
  assert.equal(await checkForNewerApp({ runningPaths: running, fetch: serve(page('/assets/index-def.js'), { type: 'text/plain' }) }), false);
  assert.equal(await checkForNewerApp({ runningPaths: running, fetch: async () => { throw new TypeError('offline'); } }), false);
});
