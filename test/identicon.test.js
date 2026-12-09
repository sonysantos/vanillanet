import test from 'node:test';
import assert from 'node:assert/strict';
import { createIdenticon } from '../src/identicon.js';

function withFakeDocument(callback) {
  const originalDocument = globalThis.document;
  globalThis.document = {
    createElementNS(namespace, name) {
      return {
        namespace,
        name,
        attributes: {},
        setAttribute(key, value) { this.attributes[key] = value; },
      };
    },
  };

  try {
    callback();
  } finally {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  }
}

test('creates a stable SVG identicon for a node ID', () => {
  withFakeDocument(() => {
    const nodeId = `sha256:${'a'.repeat(64)}`;
    const first = createIdenticon(nodeId);
    const second = createIdenticon(nodeId);

    assert.equal(first.namespace, 'http://www.w3.org/2000/svg');
    assert.equal(first.name, 'svg');
    assert.equal(first.attributes.viewBox, '0 0 100 100');
    assert.equal(first.attributes['aria-label'], `Identicon for node ${nodeId}`);
    assert.equal(first.innerHTML.replace(/vanilla-identicon-\d+/gu, 'vanilla-identicon-ID'),
      second.innerHTML.replace(/vanilla-identicon-\d+/gu, 'vanilla-identicon-ID'));
  });
});

test('rejects node IDs that are not SHA-256 hashes', () => {
  withFakeDocument(() => {
    assert.throws(() => createIdenticon('invalid-node-id'), /SHA-256 hash/u);
  });
});
