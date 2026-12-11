import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { createIdentity, identityFromSeed } from '../src/identity.js';

const KEY_FILE_FORMAT = 'vanilla-server-key';
const KEY_FILE_VERSION = 1;

// Loads the server's Ed25519 identity from a JSON key file, creating the file
// with a fresh seed on first start. The file holds the private seed and must
// stay outside version control; losing it changes the server ID.
export async function loadOrCreateServerIdentity(path) {
  let serialized;
  try {
    serialized = await readFile(path, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    const identity = await createIdentity();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const contents = `${JSON.stringify({ format: KEY_FILE_FORMAT, version: KEY_FILE_VERSION, seed: identity.privateSeed }, null, 2)}\n`;
    try {
      await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
      return { identity, created: true };
    } catch (writeError) {
      // Another process created the file first; use the stored key.
      if (writeError?.code !== 'EEXIST') throw writeError;
      serialized = await readFile(path, 'utf8');
    }
  }

  let record;
  try {
    record = JSON.parse(serialized);
  } catch {
    throw new TypeError(`Server key file ${path} is not valid JSON.`);
  }
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
    Object.keys(record).sort().join(',') !== 'format,seed,version' ||
    record.format !== KEY_FILE_FORMAT || record.version !== KEY_FILE_VERSION) {
    throw new TypeError(`Server key file ${path} has an unsupported format.`);
  }
  return { identity: await identityFromSeed(record.seed), created: false };
}
