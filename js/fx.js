import * as THREE from 'three';

/** Pooled visual effects and projectiles manager. */
export class EffectsManager {
  constructor(scene, camera, getQuality, getReducedMotion) {
    this.scene = scene;
    this.camera = camera;
    this.getQuality = getQuality;
    this.getReducedMotion = getReducedMotion;
    this.tracers = [];
    this.grenades = [];
    this._up = new THREE.Vector3(0, 1, 0);
    this._fxGeometry = {
      bullet: new THREE.CylinderGeometry(0.04, 0.085, 1, 8),
      trail: new THREE.CylinderGeometry(0.035, 0.065, 1, 6),
      blast: new THREE.SphereGeometry(1, 12, 12),
      impact: new THREE.SphereGeometry(1, 6, 6),
      smoke: new THREE.SphereGeometry(1, 8, 8),
      shock: new THREE.RingGeometry(0.86, 1, 32),
      flash: new THREE.PlaneGeometry(2, 2),
    };
    this._fxPools = {
      bullet: [],
      trail: [],
      blast: [],
      impact: [],
      smoke: [],
      shock: [],
      flash: [],
    };
    this._projectileGeometry = {
      rocket: new THREE.CylinderGeometry(0.18, 0.108, 0.7, 10),
      grenade: new THREE.SphereGeometry(0.15, 8, 8),
    };
    this._projectilePools = { rocket: [], grenade: [] };
  }

  acquireFx(kind, color) {
    const pool = this._fxPools[kind];
    let mesh = pool.pop();
    if (!mesh) {
      const material = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
        blending: ['bullet', 'blast', 'shock'].includes(kind)
          ? THREE.AdditiveBlending
          : THREE.NormalBlending,
        side: ['blast', 'shock'].includes(kind)
          ? THREE.DoubleSide
          : THREE.FrontSide,
        depthTest: kind !== 'flash',
        depthWrite: false,
      });
      mesh = new THREE.Mesh(this._fxGeometry[kind], material);
    }
    mesh.material.color.setHex(color);
    mesh.material.opacity = 1;
    mesh.visible = true;
    mesh.scale.set(1, 1, 1);
    mesh.rotation.set(0, 0, 0);
    this.scene.add(mesh);
    return mesh;
  }

  releaseFx(mesh, kind) {
    mesh.removeFromParent();
    mesh.visible = false;
    this._fxPools[kind].push(mesh);
  }

  acquireProjectile(kind, color, radius) {
    const poolKind = kind === 'rocket' ? 'rocket' : 'grenade';
    let mesh = this._projectilePools[poolKind].pop();
    if (!mesh) {
      mesh = new THREE.Mesh(
        this._projectileGeometry[poolKind],
        new THREE.MeshBasicMaterial({ color })
      );
    }
    mesh.material.color.setHex(color);
    const baseRadius = poolKind === 'rocket' ? 0.18 : 0.15;
    const radialScale = radius / baseRadius;
    mesh.scale.set(radialScale, 1, radialScale);
    mesh.visible = true;
    this.scene.add(mesh);
    return mesh;
  }

  releaseProjectile(mesh, kind) {
    const poolKind = kind === 'rocket' ? 'rocket' : 'grenade';
    this.scene.remove(mesh);
    mesh.visible = false;
    this._projectilePools[poolKind].push(mesh);
  }

  spawnTracer(origin, dir, color, stopDist = 40, visualOrigin = null) {
    const len = Math.max(0.2, Math.min(stopDist, 80));
    const end = origin.clone().add(dir.clone().normalize().multiplyScalar(len));
    const start = (visualOrigin || origin).clone();
    const travel = end.clone().sub(start);
    const distance = travel.length();
    if (distance < 0.05) return;

    const streakLength = Math.min(
      distance,
      THREE.MathUtils.clamp(distance * 0.1, 0.15, 2.4)
    );
    const travelDir = travel.clone().normalize();
    const bullet = this.acquireFx('bullet', color);
    bullet.scale.set(1, streakLength, 1);
    bullet.quaternion.setFromUnitVectors(this._up, travelDir);
    const renderStart = start.clone().addScaledVector(travelDir, streakLength * 0.5);
    const renderEnd = end.clone().addScaledVector(travelDir, -streakLength * 0.5);
    bullet.position.copy(renderStart);

    const duration = THREE.MathUtils.clamp(distance / 160, 0.14, 0.4);
    this.tracers.push({
      line: bullet,
      kind: 'bullet',
      start: renderStart,
      end: renderEnd,
      life: duration,
      maxLife: duration,
      startOpacity: 1,
      poolKind: 'bullet',
    });
  }

  spawnRocketTrail(from, to, color = 0xf97316) {
    const delta = to.clone().sub(from);
    const length = delta.length();
    if (length < 0.01) return;

    const trail = this.acquireFx('trail', color);
    trail.scale.set(1, length, 1);
    trail.material.opacity = 0.9;
    trail.position.copy(from).add(to).multiplyScalar(0.5);
    trail.quaternion.setFromUnitVectors(this._up, delta.normalize());
    this.tracers.push({
      line: trail,
      life: 0.18,
      maxLife: 0.18,
      startOpacity: 0.9,
      poolKind: 'trail',
    });
  }

  spawnImpact(point, color = 0xfef3c7) {
    if (!point) return;
    const impact = this.acquireFx('impact', color);
    impact.position.copy(point);
    impact.scale.setScalar(0.12);
    this.tracers.push({
      line: impact,
      life: 0.2,
      maxLife: 0.2,
      startOpacity: 0.85,
      poolKind: 'impact',
    });
  }

  spawnExplosion(g, hasLOS) {
    const reduced = this.getReducedMotion();
    const quality = this.getQuality();
    const blast = this.acquireFx(
      'blast',
      g.kind === 'rocket' ? 0xf97316 : 0xfbbf24
    );
    blast.position.copy(g.pos);
    blast.scale.setScalar(0.3);
    blast.material.opacity = 0.75;
    this.tracers.push({
      line: blast,
      life: 0.48,
      maxLife: 0.48,
      startOpacity: 0.75,
      initialScale: 0.3,
      growth: g.splash * (reduced ? 0.15 : 0.45),
      poolKind: 'blast',
    });
    const count = reduced ? 4 : quality === 'low' ? 8 : 18;
    for (let i = 0; i < count; i++) {
      const spark = this.acquireFx('impact', i % 2 ? 0xffd580 : 0xff733b);
      spark.position.copy(g.pos);
      spark.scale.setScalar(i % 3 ? 0.065 : 0.12);
      const angle = i * 2.39996;
      const speed = reduced ? 1.5 : 3 + Math.random() * 5;
      this.tracers.push({
        line: spark,
        poolKind: 'impact',
        life: 0.45 + Math.random() * 0.3,
        maxLife: 0.75,
        startOpacity: 1,
        velocity: new THREE.Vector3(
          Math.cos(angle) * speed,
          1 + Math.random() * speed,
          Math.sin(angle) * speed
        ),
      });
    }
    const shock = this.acquireFx('shock', 0xffc16b);
    shock.position.copy(g.pos);
    shock.position.y = Math.max(0.04, g.pos.y);
    shock.rotation.x = -Math.PI / 2;
    shock.scale.setScalar(0.25);
    this.tracers.push({
      line: shock,
      poolKind: 'shock',
      life: 0.5,
      maxLife: 0.5,
      startOpacity: 0.65,
      initialScale: 0.25,
      growth: reduced ? 1 : g.splash * 0.8,
    });
    if (!reduced && quality !== 'low') {
      for (let i = 0; i < 3; i++) {
        const smoke = this.acquireFx('smoke', 0x655b55);
        smoke.position
          .copy(g.pos)
          .add(new THREE.Vector3(Math.sin(i * 2.1) * 0.5, 0.3, Math.cos(i * 2.1) * 0.5));
        smoke.scale.setScalar(0.35);
        this.tracers.push({
          line: smoke,
          poolKind: 'smoke',
          life: 0.85,
          maxLife: 0.85,
          startOpacity: 0.22,
          initialScale: 0.35,
          growth: 1.1,
          velocity: new THREE.Vector3(0, 0.8, 0),
          gravity: 0,
        });
      }
    }
    const distance = this.camera.position.distanceTo(g.pos);
    if (distance < g.splash * 1.4 && hasLOS(g.pos, this.camera.position, 0.3)) {
      const flash = this.acquireFx('flash', 0xffba73);
      this.camera.add(flash);
      flash.position.set(0, 0, -Math.max(this.camera.near * 2, 0.2));
      flash.renderOrder = 1000;
      const opacity = (reduced ? 0.08 : 0.2) * (1 - distance / (g.splash * 1.4));
      flash.material.opacity = opacity;
      this.tracers.push({
        line: flash,
        poolKind: 'flash',
        life: reduced ? 0.12 : 0.22,
        maxLife: reduced ? 0.12 : 0.22,
        startOpacity: opacity,
      });
    }
  }

  updateTracers(dt) {
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.life -= dt;
      const progress = 1 - Math.max(0, t.life) / t.maxLife;
      if (t.growth) {
        t.line.scale.setScalar(
          t.initialScale + t.growth * (1 - Math.pow(1 - progress, 3))
        );
      }
      if (t.velocity) {
        t.line.position.addScaledVector(t.velocity, dt);
        t.velocity.y -= (t.gravity ?? 8) * dt;
      }
      if (t.kind === 'bullet') {
        t.line.position.lerpVectors(t.start, t.end, progress);
      }
      if (t.line.material.transparent && t.maxLife) {
        t.line.material.opacity =
          (t.startOpacity ?? 1) * Math.max(0, t.life / t.maxLife);
      }
      if (t.life <= 0) {
        this.releaseFx(t.line, t.poolKind);
        this.tracers.splice(i, 1);
      }
    }
    const budget = this.getQuality() === 'low' ? 100 : 240;
    while (this.tracers.length > budget) {
      const old = this.tracers.shift();
      this.releaseFx(old.line, old.poolKind);
    }
  }

  clearTracers() {
    for (const t of this.tracers) {
      this.releaseFx(t.line, t.poolKind);
    }
    this.tracers = [];
  }

  clearProjectiles() {
    for (const projectile of this.grenades) {
      if (!projectile.mesh) continue;
      this.releaseProjectile(projectile.mesh, projectile.kind);
    }
    this.grenades = [];
  }
}
