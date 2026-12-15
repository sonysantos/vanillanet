import assert from 'node:assert/strict';
import test from 'node:test';

import { identityFromSeed } from '../src/identity.js';
import {
  activeInteractions, createDeleteEvent, createInteractionEvent, createShareEvent, interactionCounts, nextInteractionKind,
  validateDeleteEvent, validateInteractionEvent,
} from '../src/events.js';

const seed = Uint8Array.from({ length: 32 }, (_, index) => index);
const target = 'c9e1f675-f0e1-4f25-a2df-6b44d43ea108';

test('clicking an active Like or Flag again selects its signed clear event', () => {
  assert.equal(nextInteractionKind({ type: 'like_event' }, 'like'), 'clear');
  assert.equal(nextInteractionKind({ type: 'flag_event' }, 'flag'), 'clear');
  assert.equal(nextInteractionKind({ type: 'like_event' }, 'flag'), 'flag');
  assert.equal(nextInteractionKind(null, 'like'), 'like');
});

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
  const share = await createShareEvent(identity, target, {
    createdAt: '2026-12-09T12:02:00.000Z',
    eventId: 'e4e2c851-013c-4bb2-9187-dbb59601dd4c',
  });
  assert.equal(await validateInteractionEvent(identity.publicKey, like), true);
  assert.equal(await validateInteractionEvent(identity.publicKey, flag), true);
  assert.equal(await validateInteractionEvent(identity.publicKey, share), true);
  assert.equal((await validateInteractionEvent(identity.publicKey, { ...flag, signature: like.signature })), false);
  assert.deepEqual(interactionCounts([like, flag, share], target), { likes: 0, shares: 1, flags: 1 });
  assert.deepEqual(activeInteractions([like, flag, share]), [flag, share]);
  assert.equal(await validateInteractionEvent(identity.publicKey, { ...share, signature: like.signature }), false);
});

test('counts each signed share independently without superseding the author’s like', async () => {
  const identity = await identityFromSeed(seed);
  const like = await createInteractionEvent(identity, target, 'like', 1, {
    eventId: '6234198d-25e2-4685-87b4-b479cd8688dc',
  });
  const firstShare = await createShareEvent(identity, target, {
    eventId: 'e4e2c851-013c-4bb2-9187-dbb59601dd4c',
  });
  const secondShare = await createShareEvent(identity, target, {
    eventId: 'a05e12c8-2e6c-4c2e-998e-0bc9f18a0bd1',
  });

  assert.deepEqual(activeInteractions([like, firstShare, secondShare]), [like, firstShare, secondShare]);
  assert.deepEqual(interactionCounts([like, firstShare, secondShare], target), { likes: 1, shares: 2, flags: 0 });
});

test('a signed clear event withdraws the author’s active like or flag', async () => {
  const identity = await identityFromSeed(seed);
  const like = await createInteractionEvent(identity, target, 'like', 1, {
    eventId: '6234198d-25e2-4685-87b4-b479cd8688dc',
  });
  const clearLike = await createInteractionEvent(identity, target, 'clear', 2, {
    eventId: 'e4e2c851-013c-4bb2-9187-dbb59601dd4c',
  });
  const flag = await createInteractionEvent(identity, target, 'flag', 3, {
    eventId: 'a05e12c8-2e6c-4c2e-998e-0bc9f18a0bd1',
  });
  const clearFlag = await createInteractionEvent(identity, target, 'clear', 4, {
    eventId: 'dbff4bb8-1dd6-44e4-ae31-6b46c410be75',
  });

  assert.equal(await validateInteractionEvent(identity.publicKey, clearLike), true);
  assert.equal(await validateInteractionEvent(identity.publicKey, clearFlag), true);
  assert.deepEqual(activeInteractions([like, clearLike]), [clearLike]);
  assert.deepEqual(interactionCounts([like, clearLike], target), { likes: 0, shares: 0, flags: 0 });
  assert.deepEqual(activeInteractions([like, clearLike, flag, clearFlag]), [clearFlag]);
  assert.deepEqual(interactionCounts([like, clearLike, flag, clearFlag], target), { likes: 0, shares: 0, flags: 0 });

  for (const [history, choice, expectedRevision] of [
    [[like, clearLike], 'like', 3],
    [[like, clearLike, flag, clearFlag], 'flag', 5],
  ]) {
    const revised = history.filter((event) => ['like_event', 'flag_event', 'clear_event'].includes(event.type));
    const current = activeInteractions(revised)[0];
    const currentRevision = Math.max(0, ...revised.map((event) => event.payload.revision));
    assert.equal(nextInteractionKind(current, choice), choice);
    assert.equal(currentRevision + 1, expectedRevision);
  }
});

test('a clear event from another node cannot withdraw the original author’s Like', async () => {
  const author = await identityFromSeed(seed);
  const otherNode = await identityFromSeed(Uint8Array.from(seed, (byte) => byte + 1));
  const like = await createInteractionEvent(author, target, 'like', 1, {
    eventId: '6234198d-25e2-4685-87b4-b479cd8688dc',
  });
  const unrelatedClear = await createInteractionEvent(otherNode, target, 'clear', 1, {
    eventId: 'e4e2c851-013c-4bb2-9187-dbb59601dd4c',
  });

  assert.equal(await validateInteractionEvent(otherNode.publicKey, unrelatedClear), true);
  assert.deepEqual(interactionCounts([like, unrelatedClear], target), { likes: 1, shares: 0, flags: 0 });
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

test('signs and validates the deletion of a post by its author', async () => {
  const identity = await identityFromSeed(seed);
  const other = await identityFromSeed(Uint8Array.from({ length: 32 }, (_, index) => 31 - index));
  const deletion = await createDeleteEvent(identity, target, {
    createdAt: '2026-12-15T12:00:00.000Z',
    eventId: '6234198d-25e2-4685-87b4-b479cd8688dc',
  });
  assert.equal(deletion.type, 'delete_event');
  assert.deepEqual(Object.keys(deletion.payload).sort(), ['author', 'created_at', 'event_id', 'target_post_id']);
  assert.equal(await validateDeleteEvent(identity.publicKey, deletion), true);
  assert.equal(await validateDeleteEvent(other.publicKey, deletion), false);
  assert.equal(await validateDeleteEvent(identity.publicKey, { ...deletion, payload: { ...deletion.payload, target_post_id: 'e4e2c851-013c-4bb2-9187-dbb59601dd4c' } }), false);
  assert.equal(await validateDeleteEvent(identity.publicKey, { ...deletion, payload: { ...deletion.payload, revision: 1 } }), false);
  assert.equal(await validateDeleteEvent(identity.publicKey, { ...deletion, type: 'clear_event' }), false);
  // A deletion is not an interaction, and an interaction is not a deletion.
  assert.equal(await validateInteractionEvent(identity.publicKey, deletion), false);
  const like = await createInteractionEvent(identity, target, 'like', 1);
  assert.equal(await validateDeleteEvent(identity.publicKey, like), false);
});
