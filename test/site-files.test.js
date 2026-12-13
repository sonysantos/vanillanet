import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CONTENT_SECURITY_POLICY, createSiteFiles } from '../server/site-files.js';

test('pages carry the content security policy, other files do not need it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'vanilla-site-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, 'assets'));
  await writeFile(join(directory, 'index.html'), '<!doctype html>');
  await writeFile(join(directory, 'register.html'), '<!doctype html>');
  await writeFile(join(directory, 'assets', 'app-1.js'), '');
  const siteFile = createSiteFiles(directory);
  for (const path of ['/', '/posts/aaaaaaaa-0000-4000-8000-000000000001', '/register']) {
    const file = await siteFile(path);
    assert.equal(file.status, 200, path);
    assert.equal(file.headers['content-security-policy'], CONTENT_SECURITY_POLICY, path);
  }
  const script = await siteFile('/assets/app-1.js');
  assert.equal(script.headers['content-security-policy'], undefined);
  for (const directive of ["script-src 'self' 'wasm-unsafe-eval'", "style-src 'self'", "frame-ancestors 'none'"]) {
    assert.ok(CONTENT_SECURITY_POLICY.includes(directive), directive);
  }
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /unsafe-inline|'unsafe-eval'/u);
});
