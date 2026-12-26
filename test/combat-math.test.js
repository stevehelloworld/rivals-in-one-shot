'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

test('damageIndicatorAngle computes relative direction in degrees', async () => {
  const { damageIndicatorAngle } = await import('../js/combat-math.mjs');
  const player = { x: 0, z: 0 };
  // Facing -Z (yaw = 0)
  assert.equal(Math.round(damageIndicatorAngle(0, player, { x: 0, z: -10 })), 0);
  assert.equal(Math.round(damageIndicatorAngle(0, player, { x: 10, z: 0 })), 90);
  assert.equal(Math.round(Math.abs(damageIndicatorAngle(0, player, { x: 0, z: 10 }))), 180);
  assert.equal(Math.round(damageIndicatorAngle(0, player, { x: -10, z: 0 })), -90);
  // Facing +X (yaw = -PI/2)
  assert.equal(Math.round(damageIndicatorAngle(-Math.PI / 2, player, { x: 10, z: 0 })), 0);
  // Same position returns null
  assert.equal(damageIndicatorAngle(0, player, { x: 0, z: 0 }), null);
});

test('formatMatchStats formats accuracy and rounded damage', async () => {
  const { formatMatchStats } = await import('../js/combat-math.mjs');
  assert.equal(
    formatMatchStats({ kills: 3, shots: 10, hits: 4, headshots: 1, damage: 145.6 }),
    'KILLS 3 · ACC 40% · HEADSHOTS 1 · DMG 146'
  );
  assert.equal(formatMatchStats({}), 'KILLS 0 · ACC 0% · HEADSHOTS 0 · DMG 0');
});
