import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadOrCreateServerIdentity } from '../server/server-key.js';

test('creates a server key once and reloads the same identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vanilla-server-key-'));
  try {
    const path = join(directory, 'nested', 'server-key.json');
    const first = await loadOrCreateServerIdentity(path);
    assert.equal(first.created, true);
    assert.match(first.identity.nodeId, /^sha256:[0-9a-f]{64}$/u);
    const stored = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(Object.keys(stored).sort(), ['format', 'seed', 'version']);

    const second = await loadOrCreateServerIdentity(path);
    assert.equal(second.created, false);
    assert.deepEqual(second.identity, first.identity);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects a server key file with an unsupported format', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'vanilla-server-key-'));
  try {
    const path = join(directory, 'server-key.json');
    await writeFile(path, JSON.stringify({ format: 'other', version: 1, seed: 'x' }));
    await assert.rejects(loadOrCreateServerIdentity(path), /unsupported format/u);
    await writeFile(path, '{');
    await assert.rejects(loadOrCreateServerIdentity(path), /not valid JSON/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
