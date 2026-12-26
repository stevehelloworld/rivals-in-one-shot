import * as THREE from 'three';
import {
  setRivalFrozenVisual,
  setRivalWeaponVisual,
  setRivalSlideVisual,
} from './map.js';

/** Networked rival avatar (position driven by peer state packets). */
export class RemotePlayer {
  constructor(mesh, meta = {}) {
    this.mesh = mesh;
    this.id = meta.id || null;
    this.team = meta.team || 'red';
    this.name = meta.name || 'RIVAL';
    this.position = new THREE.Vector3();
    this.targetPos = new THREE.Vector3();
    this.yaw = 0;
    this.targetYaw = 0;
    this.hp = 100;
    this.maxHp = 100;
    this.alive = true;
    this.slot = 0;
    this.weaponId = meta.weaponId || 'ar';
    this.sliding = false;
    this._gotState = false;
    this.frozen = false;
    this._hitFlashT = null;
  }

  setFrozen(frozen) {
    this.frozen = Boolean(frozen);
    setRivalFrozenVisual(this.mesh, this.frozen);
  }

  spawn(pos) {
    if (this._hitFlashT) {
      clearTimeout(this._hitFlashT);
      this._hitFlashT = null;
    }
    this.setFrozen(false);
    this.sliding = false;
    this.weaponId = 'ar';
    setRivalSlideVisual(this.mesh, false);
    setRivalWeaponVisual(this.mesh, 'ar');
    this.position.copy(pos);
    this.targetPos.copy(pos);
    this.hp = this.maxHp;
    this.alive = true;
    this.mesh.visible = true;
    this.mesh.position.copy(pos);
    this._gotState = true;
  }

  applyState(s) {
    this.targetPos.set(s.x, s.y, s.z);
    this.targetYaw = s.yaw ?? 0;
    this.slot = s.slot ?? 0;
    if (typeof s.hp === 'number') this.hp = s.hp;
    if (typeof s.alive === 'boolean') {
      this.alive = s.alive;
      this.mesh.visible = s.alive;
    }
    if (typeof s.sliding === 'boolean' && s.sliding !== this.sliding) {
      this.sliding = s.sliding;
      setRivalSlideVisual(this.mesh, this.sliding);
    }
    if (typeof s.weaponId === 'string' && s.weaponId !== this.weaponId) {
      this.weaponId = s.weaponId;
      setRivalWeaponVisual(this.mesh, this.weaponId);
    }
    if (!this._gotState) {
      this.position.copy(this.targetPos);
      this._gotState = true;
    }
  }

  takeDamage(amount) {
    if (!this.alive) return false;
    this.hp = Math.max(0, this.hp - amount);
    const body = this.mesh.userData.body;
    if (body) {
      if (this._hitFlashT) clearTimeout(this._hitFlashT);
      body.material.emissive = new THREE.Color(0xffffff);
      body.material.emissiveIntensity = 0.8;
      this._hitFlashT = setTimeout(() => {
        this._hitFlashT = null;
        setRivalFrozenVisual(this.mesh, this.frozen);
      }, 60);
    }
    if (this.hp <= 0) {
      this.alive = false;
      this.mesh.visible = false;
      return true;
    }
    return false;
  }

  /** Smooth render interpolation */
  update(dt) {
    if (!this._gotState) return;
    this.position.lerp(this.targetPos, Math.min(1, 14 * dt));
    let dy = this.targetYaw - this.yaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    this.yaw += dy * Math.min(1, 12 * dt);
    this.mesh.position.copy(this.position);
    this.mesh.rotation.y = this.yaw;
  }

  getHitboxes() {
    const p = this.position;
    const bodyTop = this.sliding ? 1.05 : 1.55;
    const headTop = this.sliding ? 1.55 : 2.1;
    return {
      body: new THREE.Box3(
        new THREE.Vector3(p.x - 0.4, p.y, p.z - 0.4),
        new THREE.Vector3(p.x + 0.4, p.y + bodyTop, p.z + 0.4)
      ),
      head: new THREE.Box3(
        new THREE.Vector3(p.x - 0.28, p.y + bodyTop, p.z - 0.28),
        new THREE.Vector3(p.x + 0.28, p.y + headTop, p.z + 0.28)
      ),
    };
  }

  destroy() {
    if (this._hitFlashT) {
      clearTimeout(this._hitFlashT);
      this._hitFlashT = null;
    }
    this.mesh?.removeFromParent();
  }
}
