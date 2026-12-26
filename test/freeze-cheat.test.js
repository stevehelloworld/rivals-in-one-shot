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
