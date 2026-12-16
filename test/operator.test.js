import assert from 'node:assert/strict';
import test from 'node:test';

import { readOperatorSettings } from '../server/operator.js';

test('a site without operator settings has no operator details', () => {
  assert.equal(readOperatorSettings({}), null);
  assert.equal(readOperatorSettings({ VANILLA_OPERATOR_NAME: '  ', VANILLA_OPERATOR_LOG_DAYS: '' }), null);
});

test('reads the operator details of a site', () => {
  assert.deepEqual(readOperatorSettings({
    VANILLA_OPERATOR_NAME: ' Ana Example ',
    VANILLA_OPERATOR_CONTACT: 'privacy@example.org',
    VANILLA_OPERATOR_HOSTING: 'Germany (Hetzner)',
    VANILLA_OPERATOR_LOG_DAYS: '14',
    VANILLA_OPERATOR_SUPPORT_NODE: 'relay',
    VANILLA_OPERATOR_REPRESENTATIVE_EU: 'Rep Example GmbH, rep@example.eu',
    VANILLA_OPERATOR_REPRESENTATIVE_BR: 'Representante Exemplo, rep@example.com.br',
  }), {
    name: 'Ana Example',
    contact: 'mailto:privacy@example.org',
    hosting: 'Germany (Hetzner)',
    access_log_days: 14,
    support_node: 'relay',
    representative_eu: 'Rep Example GmbH, rep@example.eu',
    representative_br: 'Representante Exemplo, rep@example.com.br',
  });
  assert.deepEqual(readOperatorSettings({ VANILLA_OPERATOR_CONTACT: 'https://example.org/contact' }), {
    contact: 'https://example.org/contact',
  });
  assert.deepEqual(readOperatorSettings({ VANILLA_OPERATOR_LOG_DAYS: '0', VANILLA_OPERATOR_SUPPORT_NODE: 'none' }), {
    access_log_days: 0, support_node: 'none',
  });
  assert.equal(readOperatorSettings({ VANILLA_OPERATOR_SUPPORT_NODE: 'storage' }).support_node, 'storage');
});

test('refuses operator settings that the notice could not show as intended', () => {
  for (const [name, value] of [
    ['VANILLA_OPERATOR_CONTACT', 'javascript:alert(1)'],
    ['VANILLA_OPERATOR_CONTACT', 'http://example.org/contact'],
    ['VANILLA_OPERATOR_CONTACT', 'https://user:secret@example.org/'],
    ['VANILLA_OPERATOR_CONTACT', 'not an address'],
    ['VANILLA_OPERATOR_NAME', 'x'.repeat(201)],
    ['VANILLA_OPERATOR_REPRESENTATIVE_EU', 'x'.repeat(201)],
    ['VANILLA_OPERATOR_REPRESENTATIVE_BR', 'line\nbreak'],
    ['VANILLA_OPERATOR_NAME', 'two\nlines'],
    ['VANILLA_OPERATOR_LOG_DAYS', '-1'],
    ['VANILLA_OPERATOR_LOG_DAYS', '1.5'],
    ['VANILLA_OPERATOR_LOG_DAYS', '3651'],
    ['VANILLA_OPERATOR_LOG_DAYS', 'forever'],
    ['VANILLA_OPERATOR_SUPPORT_NODE', 'yes'],
    ['VANILLA_OPERATOR_SUPPORT_NODE', 'true'],
  ]) {
    assert.throws(() => readOperatorSettings({ [name]: value }), RangeError, `${name}=${value}`);
  }
});
