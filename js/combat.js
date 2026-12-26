import * as THREE from 'three';

export function wallDistance(colliders, origin, dir, maxDist) {
  const ray = new THREE.Ray(origin, dir.clone().normalize());
  let best = maxDist;
  const tmp = new THREE.Vector3();
  for (const c of colliders) {
    if (c.containsPoint(origin)) continue;
    const hit = ray.intersectBox(c, tmp);
    if (!hit) continue;
    const d = origin.distanceTo(hit);
    if (d < 0.08) continue;
    if (d < best) best = d;
  }
  return best;
}

export function hasLOS(colliders, from, to, epsilon = 0.15) {
  const delta = to.clone().sub(from);
  const dist = delta.length();
  if (dist < 0.01) return true;
  const dir = delta.normalize();
  return wallDistance(colliders, from, dir, dist) >= dist - epsilon;
}

export function castShot(colliders, shot, targets) {
  const maxRange = shot.range ?? 120;
  const wallDist = wallDistance(colliders, shot.origin, shot.dir, maxRange);
  const list = Array.isArray(targets) ? targets : targets ? [targets] : [];

  let targetDist = Infinity;
  let head = false;
  let targetPoint = null;
  let hitEntity = null;
  const ray = new THREE.Ray(shot.origin, shot.dir);
  const tmp = new THREE.Vector3();

  for (const target of list) {
    if (!target || !target.alive) continue;
    const boxes = target.getHitboxes();
    const headPt = ray.intersectBox(boxes.head, tmp);
    if (headPt) {
      const d = headPt.distanceTo(shot.origin);
      if (d <= maxRange && d < targetDist) {
        targetDist = d;
        head = true;
        targetPoint = headPt.clone();
        hitEntity = target;
      }
    }
    const bodyPt = ray.intersectBox(boxes.body, tmp);
    if (bodyPt) {
      const d = bodyPt.distanceTo(shot.origin);
      if (d <= maxRange && d < targetDist) {
        targetDist = d;
        head = false;
        targetPoint = bodyPt.clone();
        hitEntity = target;
      }
    }
  }

  if (hitEntity && targetDist < wallDist - 0.02) {
    return {
      hitTarget: true,
      target: hitEntity,
      head,
      point: targetPoint,
      stopDist: targetDist,
    };
  }
  return {
    hitTarget: false,
    target: null,
    head: false,
    point:
      wallDist < maxRange
        ? shot.origin
            .clone()
            .add(shot.dir.clone().normalize().multiplyScalar(wallDist))
        : null,
    stopDist: Math.min(wallDist, maxRange),
  };
}

export function meleeHit(colliders, melee, targets) {
  const list = Array.isArray(targets) ? targets : targets ? [targets] : [];
  let closest = null;
  let bestDist = Infinity;
  for (const target of list) {
    if (!target || !target.alive) continue;
    const chest = target.position.clone().add(new THREE.Vector3(0, 1, 0));
    const to = chest.clone().sub(melee.origin);
    const dist = to.length();
    if (dist > melee.range || dist >= bestDist) continue;
    if (to.clone().normalize().dot(melee.dir) < 0.35) continue;
    if (!hasLOS(colliders, melee.origin, chest, 0.2)) continue;
    bestDist = dist;
    closest = target;
  }
  return closest;
}

export function projectileImpact(colliders, g, from, to, targets) {
  const delta = to.clone().sub(from);
  const travel = delta.length();
  if (travel < 0.0001) return null;

  const dir = delta.multiplyScalar(1 / travel);
  let best = travel + 1;
  const wallDist = wallDistance(colliders, from, dir, travel + (g.radius || 0));
  if (wallDist < travel + (g.radius || 0) - 0.0001) {
    best = Math.max(0, wallDist - (g.radius || 0));
  }

  const ray = new THREE.Ray(from, dir);
  const tmp = new THREE.Vector3();
  for (const target of targets || []) {
    if (!target?.alive) continue;
    const boxes = target.getHitboxes();
    for (const box of [boxes.head, boxes.body]) {
      const hit = ray.intersectBox(box, tmp);
      if (!hit) continue;
      const d = hit.distanceTo(from);
      if (d <= travel && d < best) best = d;
    }
  }

  return best <= travel ? from.clone().add(dir.multiplyScalar(best)) : null;
}
