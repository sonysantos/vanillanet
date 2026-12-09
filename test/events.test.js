import assert from 'node:assert/strict';
import test from 'node:test';

import { identityFromSeed } from '../src/identity.js';
import { activeInteractions, createInteractionEvent, interactionCounts, validateInteractionEvent } from '../src/events.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
const target = 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108';

test('signs and validates like and flag events with revisions', async () => {
  const identity = await identityFromSeed(seed);
  const like = await createInteractionEvent(identity, target, 'like', 1, {
    createdAt: '2026-12-09T12:00:00.000Z',
    eventId: '6234198d-25e2-4685-87b4-b479cd8688dc',
  });
  const flag = await createInteractionEvent(identity, target, 'flag', 2, {
    createdAt: '2026-12-09T12:01:00.000Z',
    eventId: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108',
    category: 'spam',
  });
  assert.equal(await validateInteractionEvent(identity.publicKey, like), true);
  assert.equal(await validateInteractionEvent(identity.publicKey, flag), true);
  assert.equal((await validateInteractionEvent(identity.publicKey, { ...flag, signature: like.signature })), false);
  assert.deepEqual(interactionCounts([like, flag], target), { likes: 0, flags: 1 });
});

test('resolves concurrent interaction revisions deterministically', async () => {
  const identity = await identityFromSeed(seed);
  const first = await createInteractionEvent(identity, target, 'like', 3, {
    eventId: '6234198d-25e2-4685-87b4-b479cd8688dc',
  });
  const second = await createInteractionEvent(identity, target, 'flag', 3, {
    eventId: 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108',
  });
  assert.deepEqual(activeInteractions([first, second]), [second]);
});
