import * as THREE from 'three';
import { createWeaponDetails } from './weapon-details.js';
import { batchStaticMeshes } from './static-batch.js';
import { arenaLayouts, getMap } from './maps/index.mjs';

/**
 * RIVALS-style compact duel arena:
 * mid cover, side lanes, ramps, high ground — bright Roblox block aesthetic.
 */
export function buildArena(scene) {
  const colliders = [];
  const group = new THREE.Group();
  scene.add(group);

  const floorTexture = new THREE.Texture();
  const concrete = new THREE.TextureLoader().load('assets/images/concrete.jpg', loaded => {
    floorTexture.image = loaded.image;
    floorTexture.needsUpdate = true;
  });
  concrete.colorSpace = THREE.SRGBColorSpace;
  concrete.wrapS = concrete.wrapT = THREE.RepeatWrapping;
  const palette = new Map([
    [0x352650, 0xc1beb8], [0x4c1d95, 0xa9aaa8], [0x5b21b6, 0xa0a4a7],
    [0x7c3aed, 0x3569c5], [0x9333ea, 0x3569c5], [0xa855f7, 0x4277cf],
    [0xdb2777, 0xcb6556], [0xf472b6, 0xe27a67], [0x0891b2, 0x3569c5],
    [0x22d3ee, 0xe8bd43], [0xec4899, 0xe8bd43], [0x6d28d9, 0xaeb0af],
    [0x0e7490, 0xb9b7b2], [0x155e75, 0x9b9d9f], [0xc026d3, 0xb8b7b2],
    [0xf0abfc, 0xc4c1bb], [0x164e63, 0xabaaa6], [0x8b5cf6, 0x3569c5],
    [0x06b6d4, 0xcb6556],
  ]);
  const materials = new Map();
  const layouts = new Map();
  let targetGroup = group;
  let targetColliders = colliders;

  const addBox = (x, y, z, w, h, d, color, opts = {}) => {
    const paint = palette.get(color) ?? color;
    if (!materials.has(paint)) materials.set(paint, new THREE.MeshLambertMaterial({ color: paint, map: concrete }));
    const mat = materials.get(paint);
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y + h / 2, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    targetGroup.add(mesh);
    if (opts.collide !== false) {
      const collider =
        new THREE.Box3(
          new THREE.Vector3(x - w / 2, y, z - d / 2),
          new THREE.Vector3(x + w / 2, y + h, z + d / 2)
        );
      collider.walkableStep = opts.step === true;
      targetColliders.push(collider);
    }
    return mesh;
  };

  // Floor
  floorTexture.colorSpace = THREE.SRGBColorSpace;
  floorTexture.wrapS = floorTexture.wrapT = THREE.RepeatWrapping;
  floorTexture.repeat.set(16, 12);
  const floor = new THREE.Mesh(
    new THREE.BoxGeometry(64, 1, 48),
    new THREE.MeshLambertMaterial({ color: 0xb2b0aa, map: floorTexture })
  );
  floor.position.set(0, -0.5, 0);
  floor.receiveShadow = true;
  group.add(floor);
  colliders.push(new THREE.Box3(new THREE.Vector3(-32, -1, -24), new THREE.Vector3(32, 0, 24)));

  // Floor tiles pattern
  for (let i = -3; i <= 3; i++) {
    for (let j = -2; j <= 2; j++) {
      if ((i + j) % 2 === 0) {
        addBox(i * 8, 0.01, j * 8, 7.6, 0.04, 7.6, 0x352650, { collide: false });
      }
    }
  }

  // Outer walls
  addBox(0, 0, -24, 64, 8, 1.2, 0x4c1d95);
  addBox(0, 0, 24, 64, 8, 1.2, 0x4c1d95);
  addBox(-32, 0, 0, 1.2, 8, 48, 0x5b21b6);
  addBox(32, 0, 0, 1.2, 8, 48, 0x5b21b6);

  // Accent trim
  addBox(0, 7.5, -24, 64, 0.4, 1.4, 0xec4899, { collide: false, emissive: 0xec4899, emissiveIntensity: 0.3 });
  addBox(0, 7.5, 24, 64, 0.4, 1.4, 0x22d3ee, { collide: false, emissive: 0x22d3ee, emissiveIntensity: 0.3 });

  const sharedCount = colliders.length;
  const spawns = { player: new THREE.Vector3(), enemy: new THREE.Vector3() };
  for (const map of arenaLayouts) {
    targetGroup = new THREE.Group();
    targetColliders = [];
    group.add(targetGroup);
    map.build(addBox);
    map.spawns.forEach(([x, , z], i) => addBox(x, 0.02, z, 4, 0.08, 4,
      i === 0 ? 0x3b82f6 : 0xef4444, { collide: false }));
    layouts.set(map.id, { group: targetGroup, colliders: targetColliders });
  }
  targetGroup = group;
  targetColliders = colliders;

  // Flat wayfinding paint does not alter collision or the arena layout.
  for (const z of [-15, 15]) {
    for (let i = -1; i <= 1; i++) addBox(i * 0.7, 0.075, z, 0.35, 0.015, 1.4, 0xe8bd43, { collide: false });
  }

  // Lights
  batchStaticMeshes(group);
  for (const layout of layouts.values()) batchStaticMeshes(layout.group);
  const ambient = new THREE.AmbientLight(0xffffff, 1.4);
  scene.add(ambient);
  const hemi = new THREE.HemisphereLight(0xd5e5ff, 0x8b766a, 1.2);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffd2a5, 2.4);
  sun.position.set(-25, 28, -35);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1024, 1024);
  sun.shadow.camera.near = 1;
  sun.shadow.camera.far = 100;
  sun.shadow.camera.left = -40;
  sun.shadow.camera.right = 40;
  sun.shadow.camera.top = 40;
  sun.shadow.camera.bottom = -40;
  scene.add(sun);

  const sky = new THREE.Mesh(new THREE.SphereGeometry(150, 20, 12), new THREE.ShaderMaterial({
    side: THREE.BackSide, depthWrite: false,
    uniforms: { horizon: { value: new THREE.Color(0xffc28a) }, zenith: { value: new THREE.Color(0xb95546) } },
    vertexShader: 'varying vec3 skyDirection; void main(){skyDirection=position; gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.0);}',
    fragmentShader: 'uniform vec3 horizon; uniform vec3 zenith; varying vec3 skyDirection; void main(){float h=normalize(skyDirection).y; gl_FragColor=vec4(mix(horizon,zenith,smoothstep(0.0,0.85,h)),1.0);\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n}',
  }));
  scene.add(sky);
  const sunset = new THREE.Mesh(new THREE.SphereGeometry(3.2, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffedbd, fog: false }));
  sunset.position.set(-85, 35, -115);
  scene.add(sunset);
  scene.background = new THREE.Color(0xe9ac8a);
  scene.fog = new THREE.Fog(0xd9b8a3, 48, 120);

  const arena = {
    select(id) {
      const map = getMap(id);
      for (const [key, layout] of layouts) layout.group.visible = key === map.id;
      colliders.splice(sharedCount, colliders.length - sharedCount, ...layouts.get(map.id).colliders);
      spawns.player.set(...map.spawns[0]);
      spawns.enemy.set(...map.spawns[1]);
      arena.id = map.id;
    },
    colliders,
    group,
    spawns,
  };
  arena.select('sunset');
  return arena;
}

/** Simple capsule-like rival body with team colors, 3rd-person weapon, and slide posture */
export function createRivalMesh(teamColor = 0xef4444) {
  const g = new THREE.Group();
  const isBlue = teamColor === 0x3b82f6;
  const headColor = isBlue ? 0x93c5fd : 0xfca5a5;

  const body = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.4, 0.9, 4, 8),
    new THREE.MeshLambertMaterial({ color: teamColor })
  );
  body.position.y = 1.0;
  body.castShadow = true;
  g.add(body);

  const head = new THREE.Mesh(
    new THREE.BoxGeometry(0.55, 0.55, 0.55),
    new THREE.MeshLambertMaterial({ color: headColor })
  );
  head.position.y = 1.85;
  head.castShadow = true;
  g.add(head);

  // Visor
  const visor = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.15, 0.1),
    new THREE.MeshBasicMaterial({ color: 0x22d3ee })
  );
  visor.position.set(0, 1.9, 0.28);
  g.add(visor);

  // Team marker ring
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(0.55, 0.06, 6, 16),
    new THREE.MeshBasicMaterial({ color: teamColor })
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = 0.08;
  g.add(ring);

  // Third-person held weapon group
  const heldWeapon = new THREE.Group();
  heldWeapon.position.set(0.44, 1.08, 0.28);

  const gun = new THREE.Group();
  const gBody = new THREE.Mesh(
    new THREE.BoxGeometry(0.11, 0.13, 0.5),
    new THREE.MeshLambertMaterial({ color: 0x2d2d3a })
  );
  const gBarrel = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 0.06, 0.42),
    new THREE.MeshLambertMaterial({ color: 0x111827 })
  );
  gBarrel.position.set(0, 0.02, 0.36);
  const gScope = new THREE.Mesh(
    new THREE.CylinderGeometry(0.038, 0.038, 0.24, 8),
    new THREE.MeshLambertMaterial({ color: 0x171d29 })
  );
  gScope.rotation.x = Math.PI / 2;
  gScope.position.set(0, 0.11, 0.05);
  gScope.visible = false;
  gun.add(gBody, gBarrel, gScope);
  heldWeapon.add(gun);

  const rpg = new THREE.Group();
  const rTube = new THREE.Mesh(
    new THREE.CylinderGeometry(0.075, 0.09, 0.72, 8),
    new THREE.MeshLambertMaterial({ color: 0x374151 })
  );
  rTube.rotation.x = Math.PI / 2;
  const rTip = new THREE.Mesh(
    new THREE.ConeGeometry(0.085, 0.2, 8),
    new THREE.MeshLambertMaterial({ color: 0xf97316 })
  );
  rTip.rotation.x = Math.PI / 2;
  rTip.position.z = 0.44;
  rpg.add(rTube, rTip);
  rpg.visible = false;
  heldWeapon.add(rpg);

  const nade = new THREE.Mesh(
    new THREE.SphereGeometry(0.11, 8, 8),
    new THREE.MeshLambertMaterial({ color: 0x4ade80 })
  );
  nade.visible = false;
  heldWeapon.add(nade);

  g.add(heldWeapon);

  g.userData.body = body;
  g.userData.head = head;
  g.userData.visor = visor;
  g.userData.ring = ring;
  g.userData.baseBodyColor = teamColor;
  g.userData.baseHeadColor = headColor;
  g.userData.baseRingColor = teamColor;
  g.userData.heldWeapon = heldWeapon;
  g.userData.heldGun = gun;
  g.userData.heldGunBody = gBody;
  g.userData.heldGunBarrel = gBarrel;
  g.userData.heldGunScope = gScope;
  g.userData.heldRpg = rpg;
  g.userData.heldNade = nade;
  return g;
}

export function setRivalFrozenVisual(mesh, frozen) {
  const {
    body,
    head,
    ring,
    baseBodyColor = 0xef4444,
    baseHeadColor = 0xfca5a5,
    baseRingColor = 0xef4444,
  } = mesh?.userData || {};
  if (frozen) {
    body?.material?.color?.setHex(0x38bdf8);
    if (body?.material?.emissive) body.material.emissive.setHex(0x0ea5e9);
    if (body?.material) body.material.emissiveIntensity = 0.45;
    head?.material?.color?.setHex(0xbae6fd);
    if (head?.material?.emissive) head.material.emissive.setHex(0x38bdf8);
    if (head?.material) head.material.emissiveIntensity = 0.35;
    ring?.material?.color?.setHex(0x38bdf8);
  } else {
    body?.material?.color?.setHex(baseBodyColor);
    if (body?.material?.emissive) body.material.emissive.setHex(0x000000);
    if (body?.material) body.material.emissiveIntensity = 0;
    head?.material?.color?.setHex(baseHeadColor);
    if (head?.material?.emissive) head.material.emissive.setHex(0x000000);
    if (head?.material) head.material.emissiveIntensity = 0;
    ring?.material?.color?.setHex(baseRingColor);
  }
}

export function setRivalWeaponVisual(mesh, weaponId) {
  const {
    heldWeapon,
    heldGun,
    heldGunBody,
    heldGunBarrel,
    heldGunScope,
    heldRpg,
    heldNade,
  } = mesh?.userData || {};
  if (!heldWeapon) return;
  heldGun.visible = false;
  heldRpg.visible = false;
  heldNade.visible = false;
  heldGunScope.visible = false;

  if (weaponId === 'fists') return;
  if (weaponId === 'rpg') {
    heldRpg.visible = true;
    return;
  }
  if (weaponId === 'grenade') {
    heldNade.visible = true;
    return;
  }

  heldGun.visible = true;
  const scales = {
    smg: [0.85, 0.9, 0.72, 0.68],
    handgun: [0.8, 0.9, 0.48, 0.55],
    revolver: [0.9, 1.0, 0.5, 0.65],
    shotgun: [1.15, 1.0, 1.15, 1.35],
    marksman: [0.95, 0.9, 1.2, 1.4],
    sniper: [0.9, 0.85, 1.35, 1.75],
    lmg: [1.35, 1.25, 1.2, 1.2],
    ar: [1, 1, 1, 1],
  };
  const [bx, by, bz, barrelLen] = scales[weaponId] || scales.ar;
  heldGunBody.scale.set(bx, by, bz);
  heldGunBarrel.scale.set(1, 1, barrelLen);
  heldGunBarrel.position.z = 0.25 * bz + 0.2 * barrelLen;
  heldGunScope.visible = weaponId === 'sniper' || weaponId === 'marksman';
}

export function setRivalSlideVisual(mesh, sliding) {
  const { body, head, visor, heldWeapon } = mesh?.userData || {};
  if (!body || !head || !visor) return;
  if (sliding) {
    body.scale.y = 0.6;
    body.position.y = 0.6;
    head.position.y = 1.22;
    visor.position.y = 1.27;
    if (heldWeapon) heldWeapon.position.y = 0.72;
  } else {
    body.scale.y = 1;
    body.position.y = 1.0;
    head.position.y = 1.85;
    visor.position.y = 1.9;
    if (heldWeapon) heldWeapon.position.y = 1.08;
  }
}

/** First-person viewmodel gun */
export function createViewmodel() {
  const root = new THREE.Group();

  const gun = new THREE.Group();
  gun.name = 'gun';

  // Body
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(0.12, 0.14, 0.55),
    new THREE.MeshLambertMaterial({ color: 0x2d2d3a })
  );
  body.position.set(0, 0, -0.15);
  gun.add(body);

  // Barrel
  const barrel = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 0.06, 0.4),
    new THREE.MeshLambertMaterial({ color: 0x1a1a22 })
  );
  barrel.position.set(0, 0.02, -0.5);
  gun.add(barrel);

  // Muzzle flash, toggled briefly by Player when firing.
  const gunFlash = new THREE.Group();
  const flashCore = new THREE.Mesh(
    new THREE.SphereGeometry(0.055, 8, 8),
    new THREE.MeshBasicMaterial({
      color: 0xfff7b2,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
  );
  const flashCone = new THREE.Mesh(
    new THREE.ConeGeometry(0.075, 0.22, 8),
    new THREE.MeshBasicMaterial({
      color: 0xff8a00,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
  );
  flashCone.rotation.x = -Math.PI / 2;
  flashCone.position.z = -0.11;
  gunFlash.add(flashCore, flashCone);
  gunFlash.position.set(0, 0.02, -0.75);
  gunFlash.visible = false;
  gun.add(gunFlash);

  // Magazine
  const mag = new THREE.Mesh(
    new THREE.BoxGeometry(0.08, 0.18, 0.12),
    new THREE.MeshLambertMaterial({ color: 0x3f3f50 })
  );
  mag.position.set(0, -0.14, -0.05);
  gun.add(mag);

  // Accent
  const accent = new THREE.Mesh(
    new THREE.BoxGeometry(0.13, 0.04, 0.2),
    new THREE.MeshBasicMaterial({ color: 0xf5d84f })
  );
  accent.position.set(0, 0.08, -0.1);
  gun.add(accent);

  const scope = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.3, 12), new THREE.MeshLambertMaterial({ color: 0x171d29 }));
  scope.rotation.x = Math.PI / 2;
  scope.position.set(0, 0.15, -0.2);
  scope.visible = false;
  gun.add(scope);

  // Handgun variant parts stored
  gun.position.set(0.28, -0.28, -0.55);
  root.add(gun);

  // Fists
  const fists = new THREE.Group();
  fists.name = 'fists';
  const makeFist = (x) => {
    const f = new THREE.Mesh(
      new THREE.BoxGeometry(0.12, 0.12, 0.18),
      new THREE.MeshLambertMaterial({ color: 0xf5c6a0 })
    );
    f.position.set(x, -0.25, -0.4);
    return f;
  };
  fists.add(makeFist(0.2));
  fists.add(makeFist(-0.15));
  fists.visible = false;
  root.add(fists);

  // Grenade
  const nade = new THREE.Group();
  nade.name = 'nade';
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.08, 10, 10),
    new THREE.MeshLambertMaterial({ color: 0x3f7f3f })
  );
  sphere.position.set(0.25, -0.22, -0.4);
  nade.add(sphere);
  const pin = new THREE.Mesh(
    new THREE.BoxGeometry(0.03, 0.08, 0.03),
    new THREE.MeshLambertMaterial({ color: 0xcccc00 })
  );
  pin.position.set(0.25, -0.14, -0.4);
  nade.add(pin);
  nade.visible = false;
  root.add(nade);

  // RPG
  const rpg = new THREE.Group();
  rpg.name = 'rpg';
  const tube = new THREE.Mesh(
    new THREE.CylinderGeometry(0.07, 0.09, 0.62, 10),
    new THREE.MeshLambertMaterial({ color: 0x374151 })
  );
  tube.rotation.x = Math.PI / 2;
  tube.position.set(0.24, -0.2, -0.45);
  rpg.add(tube);
  const rocketTip = new THREE.Mesh(
    new THREE.ConeGeometry(0.085, 0.18, 10),
    new THREE.MeshLambertMaterial({ color: 0xf97316 })
  );
  rocketTip.rotation.x = -Math.PI / 2;
  rocketTip.position.set(0.24, -0.2, -0.84);
  rpg.add(rocketTip);
  const grip = new THREE.Mesh(
    new THREE.BoxGeometry(0.08, 0.18, 0.08),
    new THREE.MeshLambertMaterial({ color: 0x1f2937 })
  );
  grip.position.set(0.24, -0.31, -0.42);
  rpg.add(grip);
  const rpgFlash = gunFlash.clone(true);
  rpgFlash.position.set(0.24, -0.2, -0.96);
  rpgFlash.scale.setScalar(1.45);
  rpgFlash.visible = false;
  rpg.add(rpgFlash);
  rpg.visible = false;
  root.add(rpg);

  root.userData.gun = gun;
  root.userData.fists = fists;
  root.userData.nade = nade;
  root.userData.rpg = rpg;
  root.userData.accent = accent;
  root.userData.barrel = barrel;
  root.userData.body = body;
  root.userData.mag = mag;
  root.userData.scope = scope;
  root.userData.details = createWeaponDetails(gun);
  root.userData.gunFlash = gunFlash;
  root.userData.rpgFlash = rpgFlash;

  return root;
}

export function setViewmodelWeapon(vm, weaponId) {
  const { gun, fists, nade, rpg, accent, barrel, body, mag, scope, gunFlash, rpgFlash } =
    vm.userData;
  gun.visible = false;
  fists.visible = false;
  nade.visible = false;
  rpg.visible = false;
  gunFlash.visible = false;
  rpgFlash.visible = false;
  mag.scale.set(1, 1, 1);
  scope.visible = false;
  mag.visible = !['revolver', 'shotgun'].includes(weaponId);
  for (const [id, parts] of Object.entries(vm.userData.details)) {
    parts.group.visible = id === weaponId;
    parts.moving.position.set(0, 0, 0);
    parts.moving.rotation.set(0, 0, 0);
  }

  const profiles = {
    smg: [0.85, 0.9, 0.75, 0.75, -0.43, 0x70dac7],
    shotgun: [1.15, 1.05, 1.2, 1.45, -0.6, 0xd6a167],
    marksman: [0.95, 0.9, 1.3, 1.55, -0.65, 0x8ab89e],
    sniper: [0.9, 0.85, 1.45, 1.9, -0.74, 0xa6aec8],
    lmg: [1.35, 1.3, 1.25, 1.3, -0.58, 0xdfb559],
    revolver: [0.95, 1.1, 0.55, 0.8, -0.4, 0xc7a5e7],
  };
  if (profiles[weaponId]) {
    const [x, y, z, length, barrelZ, color] = profiles[weaponId];
    gun.visible = true;
    body.scale.set(x, y, z);
    barrel.scale.set(weaponId === 'shotgun' ? 1.6 : 1, 1, length);
    barrel.position.z = barrelZ;
    gunFlash.position.z = barrelZ - 0.2 * length;
    accent.material.color.set(vm.userData.skinColor ?? color);
    scope.visible = weaponId === 'sniper' || weaponId === 'marksman';
    if (weaponId === 'lmg') mag.scale.set(2.4, 1.4, 1.8);
    if (weaponId === 'shotgun') mag.scale.set(1, 0.5, 1.6);
    if (weaponId === 'revolver') mag.scale.set(1.5, 0.5, 1);
    return;
  }

  if (weaponId === 'ar') {
    gun.visible = true;
    body.scale.set(1, 1, 1.15);
    barrel.scale.set(1, 1, 1.2);
    barrel.position.z = -0.55;
    gunFlash.position.z = -0.79;
    accent.material.color.set(vm.userData.skinColor ?? 0xf5d84f);
  } else if (weaponId === 'handgun') {
    gun.visible = true;
    body.scale.set(0.85, 0.9, 0.55);
    barrel.scale.set(0.9, 0.9, 0.5);
    barrel.position.z = -0.35;
    gunFlash.position.z = -0.47;
    accent.material.color.set(vm.userData.skinColor ?? 0x22d3ee);
  } else if (weaponId === 'fists') {
    fists.visible = true;
  } else if (weaponId === 'grenade') {
    nade.visible = true;
  } else if (weaponId === 'rpg') {
    rpg.visible = true;
  }
}
