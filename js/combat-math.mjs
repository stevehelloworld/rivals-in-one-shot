export function damageIndicatorAngle(cameraYaw, playerPos, attackerPos) {
  if (!playerPos || !attackerPos) return null;
  const dx = attackerPos.x - playerPos.x;
  const dz = attackerPos.z - playerPos.z;
  if (dx * dx + dz * dz < 1e-6) return null;
  const sin = Math.sin(cameraYaw);
  const cos = Math.cos(cameraYaw);
  const forwardDot = dx * -sin + dz * -cos;
  const rightDot = dx * cos + dz * -sin;
  return (Math.atan2(rightDot, forwardDot) * 180) / Math.PI;
}

export function formatMatchStats({ kills = 0, shots = 0, hits = 0, headshots = 0, damage = 0 } = {}) {
  const acc = shots > 0 ? Math.round((hits / shots) * 100) : 0;
  return `KILLS ${kills} · ACC ${acc}% · HEADSHOTS ${headshots} · DMG ${Math.round(damage)}`;
}
