'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('isFreezeCheatCombo matches Shift+Alt+KeyF only without repeats or extra modifiers', async () => {
  const { isFreezeCheatCombo } = await import('../js/freeze-cheat.mjs');
  const base = {
    code: 'KeyF',
    key: 'Ï', // macOS Option+Shift+F output
    shiftKey: true,
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
  };

  assert.equal(isFreezeCheatCombo(base), true);
  assert.equal(isFreezeCheatCombo({ ...base, key: 'F' }), true);
  assert.equal(isFreezeCheatCombo({ ...base, repeat: true }), false);
  assert.equal(isFreezeCheatCombo({ ...base, shiftKey: false }), false);
  assert.equal(isFreezeCheatCombo({ ...base, altKey: false }), false);
  assert.equal(isFreezeCheatCombo({ ...base, ctrlKey: true }), false);
  assert.equal(isFreezeCheatCombo({ ...base, metaKey: true }), false);
  assert.equal(isFreezeCheatCombo({ ...base, code: 'KeyG' }), false);
  assert.equal(isFreezeCheatCombo(null), false);
});

test('createTripleTapDetector triggers only on 3 taps within window', async () => {
  const { createTripleTapDetector } = await import('../js/freeze-cheat.mjs');
  const tap = createTripleTapDetector(1000);

  assert.equal(tap(100), false);
  assert.equal(tap(400), false);
  assert.equal(tap(900), true);
  // Resets after trigger
  assert.equal(tap(1000), false);
  assert.equal(tap(1200), false);
  // Old taps expire
  assert.equal(tap(2500), false);
  assert.equal(tap(2700), false);
  assert.equal(tap(2900), true);
});
