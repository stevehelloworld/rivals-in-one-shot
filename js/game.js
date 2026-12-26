import * as THREE from 'three';
import { assistLook } from './aim-assist.mjs';
import { maps, getMap } from './maps/index.mjs';
import { buildArena, createRivalMesh, createViewmodel } from './map.js';
import { Player } from './player.js';
import { Bot } from './bot.js';
import { RemotePlayer } from './remote.js';
import { NetClient } from './net.js';
import { GameAudio } from './audio.js';
import { loadSettings, saveSettings } from './settings.js';
import { TouchControls } from './touch-controls.js';
import { AdaptiveQuality } from './adaptive-quality.mjs';
import { bindLobby } from './lobby.js';
import { bindArmory } from './armory.mjs';
import { armoryItems } from './armory.mjs';
import { createLoadout } from './weapons.js';
import { PracticeRange } from './practice-range.js';
import { isFreezeCheatCombo } from './freeze-cheat.mjs';

const WIN_SCORE = 5;

export class Game {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    this.state = 'menu';
    this.mode = 'ai'; // 'ai' | 'online'
    this.aiDifficulty = 'hard'; // 'easy' | 'hard'
    this.score = { you: 0, enemy: 0 };
    this.round = 0;
    this.grenades = [];
    this.tracers = [];
    this._pendingT = null;
    this._inputLockT = null;
    this._stateAcc = 0;
    this._eventSeq = 0;
    this._enemyFrozen = false;
    this.settings = loadSettings();
    this.adaptiveQuality = new AdaptiveQuality();
    this.audio = new GameAudio(this.settings.volume);

    this.arena = buildArena(scene);
    this.viewmodel = createViewmodel();
    camera.add(this.viewmodel);
    scene.add(camera);

    this.player = new Player(camera, document.body, this.arena.colliders, this.viewmodel);
    this.rivalMesh = createRivalMesh();
    scene.add(this.rivalMesh);

    this.bot = new Bot(this.rivalMesh, this.arena.colliders, (from, to) =>
      this.hasLOS(from, to)
    );
    this.remote = new RemotePlayer(this.rivalMesh);
    this.practice = new PracticeRange(scene);
    this.net = new NetClient();
    this._wireNet();

    this.ui = this._bindUI();
    this.rewardRoundWin = bindArmory(this.player);
    document.getElementById('btn-practice').addEventListener('click', () => this.startPractice());
    const rangeWeapon = document.getElementById('range-weapon');
    rangeWeapon.replaceChildren(...armoryItems.filter(item => item.slot !== 'skin').map(item => new Option(item.name, item.key)));
    rangeWeapon.addEventListener('change', () => this._selectPracticeWeapon(rangeWeapon.value));
    document.addEventListener('keydown', event => {
      if (event.code !== 'KeyT' || event.repeat || this.mode !== 'range' || this.state !== 'playing') return;
      rangeWeapon.selectedIndex = (rangeWeapon.selectedIndex + 1) % rangeWeapon.options.length;
      this._selectPracticeWeapon(rangeWeapon.value);
    });
    document.getElementById('range-reset').addEventListener('click', () => { this.practice.reset(); this._clearProjectiles(); this.clearTracers(); });
    document.getElementById('range-exit').addEventListener('click', () => this.toMenu());
    this.touchControls = new TouchControls(
      document.getElementById('touch-controls'),
      this.player,
      {
        getSensitivity: () => this.settings.sensitivity,
        onPause: () => this._pauseTouchGame(),
        getLayout: () => this.settings.touchLayout,
        saveLayout: layout => {
          this.settings = saveSettings({ ...this.settings, touchLayout: layout });
        },
      }
    );
    this._initEffects();
    this.player.getAimAssist = (look, dx, dy, fireDrag) => this._assistTouchLook(look, dx, dy, fireDrag);
    this._bindSettings();
    this._bindPause();
    this._bindCheat();
  }

  _bindCheat() {
    document.addEventListener('keydown', (event) => {
      if (!isFreezeCheatCombo(event)) return;
      if (this.state !== 'playing') return;
      if (this.mode !== 'ai' && this.mode !== 'online') return;
      event.preventDefault();
      this._toggleFreezeOpponent();
    });
  }

  _toggleFreezeOpponent() {
    if (this.mode === 'ai') {
      this._enemyFrozen = !this._enemyFrozen;
      this.bot.setFrozen(this._enemyFrozen);
      this.audio.freeze(this._enemyFrozen);
    } else if (this.mode === 'online') {
      if (this.net.role !== 'host' || this.player.frozen) return;
      this.net.send({ type: 'freeze', frozen: !this._enemyFrozen });
    }
  }

  _clearFreeze() {
    this._enemyFrozen = false;
    this.bot.setFrozen(false);
    this.remote.setFrozen(false);
    this.player.setFrozen(false);
    document.body.classList.remove('frozen');
  }

  _onNetFreezeState(msg) {
    if (this.mode !== 'online') return;
    if (msg.target === 'other') {
      this._enemyFrozen = Boolean(msg.frozen);
      this.remote.setFrozen(this._enemyFrozen);
      this.audio.freeze(this._enemyFrozen);
    } else if (msg.target === 'self') {
      const frozen = Boolean(msg.frozen);
      this.player.setFrozen(frozen);
      document.body.classList.toggle('frozen', frozen);
      this.audio.freeze(frozen);
    }
  }

  /** Active opponent entity for hit tests */
  get opponent() {
    return this.mode === 'online' ? this.remote : this.bot;
  }

  _assistTouchLook(look, dx, dy, fireDrag) {
    const p = this.player;
    if (this.state !== 'playing' || !p.touchActive || p.weapon.type !== 'gun' || this.settings.aimAssist === 'off') return null;
    const origin = this.camera.position;
    const targets = [];
    for (const entity of this.mode === 'range' ? this.practice.targets : [this.opponent]) {
      if (!entity.alive || entity.mesh?.visible === false) continue;
      const point = entity.position.clone();
      point.y += 1.2;
      const x = point.x - origin.x, y = point.y - origin.y, z = point.z - origin.z;
      const distance = Math.hypot(x, y, z);
      if (distance < 0.5 || distance > Math.min(p.weapon.range, 42)) continue;
      targets.push({ point, yaw: Math.atan2(-x, -z), pitch: Math.atan2(y, Math.hypot(x, z)) });
    }
    return assistLook({ yaw: look.y, pitch: look.x, dx, dy,
      zoom: 1 + ((p.weapon.zoom || 1) - 1) * p.ads, level: this.settings.aimAssist,
      pull: p.aiming || p.shooting || fireDrag, targets, visible: target => this.hasLOS(origin, target.point, 0.02) });
  }

  _bindUI() {
    return {
      menu: document.getElementById('menu'),
      hud: document.getElementById('hud'),
      scoreYou: document.getElementById('score-you'),
      scoreEnemy: document.getElementById('score-enemy'),
      enemyName: document.querySelector('#scoreboard .enemy .name'),
      hpFill: document.getElementById('hp-fill'),
      hpNum: document.getElementById('hp-num'),
      weaponName: document.getElementById('weapon-name'),
      ammoCur: document.getElementById('ammo-cur'),
      ammoMax: document.getElementById('ammo-max'),
      slots: document.querySelectorAll('.wslot'),
      crosshair: document.getElementById('crosshair'),
      scope: document.getElementById('scope-overlay'),
      aimButton: document.querySelector('[data-action="aim"]'),
      performance: document.getElementById('performance-readout'),
      hitmarker: document.getElementById('hitmarker'),
      killFeed: document.getElementById('kill-feed'),
      damageLayer: document.getElementById('damage-layer'),
      roundBanner: document.getElementById('round-banner'),
      roundEnd: document.getElementById('round-end'),
      roundEndTitle: document.getElementById('round-end-title'),
      roundEndSub: document.getElementById('round-end-sub'),
      matchEnd: document.getElementById('match-end'),
      matchEndTitle: document.getElementById('match-end-title'),
      matchEndScore: document.getElementById('match-end-score'),
      pause: document.getElementById('pause'),
      pauseTitle: document.getElementById('pause-title'),
      resumeButton: document.getElementById('btn-resume'),
      abilityHint: document.getElementById('ability-hint'),
      lobbyStatus: document.getElementById('lobby-status'),
      roomCode: document.getElementById('room-code-display'),
      joinInput: document.getElementById('join-code'),
      onlinePanel: document.getElementById('online-panel'),
      netStatus: document.getElementById('net-status'),
    };
  }

  _bindSettings() {
    const sensitivity = document.getElementById('setting-sensitivity');
    const aimAssist = document.getElementById('setting-aim-assist');
    const volume = document.getElementById('setting-volume');
    const fov = document.getElementById('setting-fov');
    const effects = document.getElementById('setting-effects');
    const reducedMotion = document.getElementById('setting-reduced-motion');
    const autoQuality = document.getElementById('setting-auto-quality');
    const showPerformance = document.getElementById('setting-performance');

    if (sensitivity) sensitivity.value = this.settings.sensitivity;
    aimAssist.value = this.settings.aimAssist;
    if (volume) volume.value = this.settings.volume;
    if (fov) fov.value = this.settings.fov;
    if (effects) effects.value = this.settings.effects;
    if (reducedMotion) reducedMotion.checked = this.settings.reducedMotion;
    autoQuality.checked = this.settings.autoQuality;
    showPerformance.checked = this.settings.showPerformance;

    const apply = () => {
      this.settings = saveSettings({
        ...this.settings,
        sensitivity: sensitivity?.value,
        aimAssist: aimAssist.value,
        volume: volume?.value,
        fov: fov?.value,
        effects: effects?.value,
        reducedMotion: reducedMotion?.checked,
        autoQuality: autoQuality.checked,
        showPerformance: showPerformance.checked,
      });
      this.player.controls.pointerSpeed = this.settings.sensitivity;
      this.camera.fov = this.settings.fov;
      this.player.baseFov = this.settings.fov;
      this.player.reducedMotion = this.settings.reducedMotion || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.camera.updateProjectionMatrix();
      this.adaptiveQuality.reset();
      this._applyRenderQuality();
      this.audio.setVolume(this.settings.volume);
      document.body.classList.toggle('reduced-motion', this.settings.reducedMotion);
    };

    for (const element of [sensitivity, aimAssist, volume, fov, effects, reducedMotion, autoQuality, showPerformance]) {
      element?.addEventListener('input', apply);
      element?.addEventListener('change', apply);
    }
    apply();
  }

  recordFrame(dt) {
    const readout = this.ui.performance;
    readout.hidden = !this.settings.showPerformance;
    if (dt > 0 && dt < 0.5 && !document.hidden) {
      this._perfElapsed = (this._perfElapsed || 0) + dt;
      this._perfFrames = (this._perfFrames || 0) + 1;
      if (this._perfElapsed >= 1) {
        readout.textContent = `${Math.round(this._perfFrames / this._perfElapsed)} FPS · ${this.renderer.info.render.calls} draws · ${this.renderer.domElement.width}×${this.renderer.domElement.height}`;
        this._perfElapsed = 0; this._perfFrames = 0;
      }
    }
    if (!this.settings.autoQuality) return;
    if (this.adaptiveQuality.sample(dt, this.state === 'playing' && !document.hidden)) {
      this._applyRenderQuality();
    }
  }

  _applyRenderQuality() {
    const level = this.settings.autoQuality ? this.adaptiveQuality.level : 2;
    const cap = this.settings.effects === 'low' ? 1 : 2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, [0.65, 0.85, cap][level]));
    this.effectsQuality = level < 2 ? 'low' : this.settings.effects;
    const shadows = this.effectsQuality === 'high';
    if (this.renderer.shadowMap.enabled !== shadows) {
      this.renderer.shadowMap.enabled = shadows;
      this.scene.traverse(object => {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) if (material) material.needsUpdate = true;
      });
    }
    const status = document.getElementById('quality-status');
    status.textContent = this.settings.autoQuality
      ? `Auto quality: ${['performance', 'balanced', 'preferred'][level]}`
      : `Manual quality: ${this.settings.effects}`;
  }

  _initEffects() {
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

  _bindPause() {
    const unlockAudio = () => {
      this.audio.resume().catch(() => {});
    };
    window.addEventListener('pointerdown', unlockAudio, { once: true });
    window.addEventListener('keydown', unlockAudio, { once: true });

    const startAi = (diff) => {
      unlockAudio();
      this.mode = 'ai';
      this.aiDifficulty = diff;
      this.bot.setDifficulty(diff);
      this.startMatch();
    };
    bindLobby(startAi);
    document.getElementById('btn-create').addEventListener('click', () => this.createOnline());
    document.getElementById('btn-join').addEventListener('click', () => this.joinOnline());
    document.getElementById('btn-rematch').addEventListener('click', () => {
      if (this.mode === 'online') {
        if (this.net.role === 'host') {
          this.net.send({ type: 'rematch' });
          this.startMatch();
        } else {
          this._setLobbyStatus('Waiting for host rematch…');
        }
      } else {
        this.bot.setDifficulty(this.aiDifficulty);
        this.startMatch();
      }
    });
    document.getElementById('btn-menu').addEventListener('click', () => this.toMenu());
    document.getElementById('btn-resume').addEventListener('click', () => {
      if (this._networkPaused) return;
      this._focusPaused = false;
      this._requestInputLock();
    });
    document.getElementById('btn-quit').addEventListener('click', () => this.toMenu());

    this.player.controls.addEventListener('unlock', () => {
      this.player.resetInput();
      this.ui.scope.hidden = true;
      this.player.viewmodel.visible = true;
      if (this.state === 'playing') {
        this.state = 'pause';
        if (this.ui.pauseTitle) this.ui.pauseTitle.textContent = 'PAUSED';
        if (this.ui.resumeButton) this.ui.resumeButton.disabled = false;
        this.ui.pause.classList.remove('hidden');
      }
    });
    this.player.controls.addEventListener('lock', () => {
      if (this.state === 'pause') {
        this.ui.pause.classList.add('hidden');
        this.state = 'playing';
      }
    });
    document.addEventListener('pointerlockerror', () => this._showInputGate());
    this._suspendForFocus = () => {
      this.audio.suspend();
      this.player.resetInput();
      this.touchControls.reset();
      if (this.state !== 'playing') return;
      this._focusPaused = true;
      this.state = 'pause';
      this.ui.pauseTitle.textContent = 'PAUSED';
      this.ui.resumeButton.disabled = this._networkPaused;
      this.ui.pause.classList.remove('hidden');
      this._disableTouchGameplay();
      this.player.unlock();
    };
    window.addEventListener('blur', this._suspendForFocus);
    window.addEventListener('pagehide', this._suspendForFocus);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this._suspendForFocus();
    });
  }

  _showInputGate() {
    if (this.touchControls?.supported) return;
    if (this.state !== 'playing' || this.player.isLocked) return;
    this.state = 'pause';
    if (this.ui.pauseTitle) this.ui.pauseTitle.textContent = 'CLICK TO PLAY';
    this.ui.pause.classList.remove('hidden');
  }

  _requestInputLock() {
    if (document.hidden || this._focusPaused) {
      this._suspendForFocus();
      return;
    }
    this.audio.resume().catch(() => {});
    if (this._inputLockT) clearTimeout(this._inputLockT);
    if (this.touchControls?.supported) {
      this.player.setTouchActive(true);
      this.touchControls.setActive(true);
      if (this.state === 'pause') {
        this.ui.pause.classList.add('hidden');
        this.state = 'playing';
      }
      return;
    }
    this.player.lock();
    this._inputLockT = setTimeout(() => {
      this._inputLockT = null;
      this._showInputGate();
    }, 180);
  }

  _wireNet() {
    this.net.on('room', (msg) => {
      if (this.ui.roomCode) {
        this.ui.roomCode.textContent = msg.code;
        this.ui.roomCode.classList.remove('hidden');
      }
      this._setLobbyStatus(
        msg.role === 'host'
          ? `Room ${msg.code} — share code, waiting for rival…`
          : `Joined ${msg.code} — waiting for host…`
      );
    });

    this.net.on('peer_joined', () => {
      this._setLobbyStatus('Rival connected! Starting…');
      // Host starts the match
      if (this.net.role === 'host') {
        setTimeout(() => {
          this.mode = 'online';
          this.net.send({ type: 'match_start' });
          this.startMatch();
        }, 600);
      }
    });

    this.net.on('match_start', () => {
      if (this.net.role === 'guest') {
        this.mode = 'online';
        this.startMatch();
      }
    });

    this.net.on('peer_left', () => {
      this._clearFreeze();
      this._setLobbyStatus('Rival disconnected');
      if (this.state === 'playing' || this.state === 'pause' || this.state === 'round_end') {
        this.showBanner('RIVAL LEFT');
        this._pendingT = setTimeout(() => this.toMenu(), 1500);
      }
    });

    this.net.on('peer_reconnecting', () => {
      this._pauseForNetwork('RIVAL RECONNECTING');
      this._setNetStatus('RIVAL RECONNECTING');
      this.showBanner('RIVAL RECONNECTING');
    });

    this.net.on('peer_resumed', () => {
      this._resumeAfterNetwork();
      this._setNetStatus(this.net.latency === null ? 'ONLINE' : `${this.net.latency} MS`);
      this.showBanner('RIVAL RECONNECTED');
    });

    this.net.on('reconnecting', ({ attempt }) => {
      this._pauseForNetwork('RECONNECTING…');
      this._setNetStatus(`RECONNECTING ${attempt}/5`);
      this._setLobbyStatus(`Connection lost — reconnecting ${attempt}/5…`);
    });

    this.net.on('reconnected', (msg) => {
      if (this.net.peerReady) this._resumeAfterNetwork();
      this._setLobbyStatus('Reconnected');
      this._setNetStatus(this.net.latency === null ? 'ONLINE' : `${this.net.latency} MS`);
      if (typeof msg.hp === 'number') {
        this.player.hp = msg.hp;
        this.player.alive = msg.hp > 0;
      }
      if (msg.frozen) {
        const selfFrozen = Boolean(msg.frozen.self);
        const enemyFrozen = Boolean(msg.frozen.enemy);
        this._enemyFrozen = enemyFrozen;
        this.remote.setFrozen(enemyFrozen);
        this.player.setFrozen(selfFrozen);
        document.body.classList.toggle('frozen', selfFrozen);
      }
      if (msg.score) this.score = { ...msg.score };
      this._updateScore();
      this.showBanner('RECONNECTED');
    });

    this.net.on('reconnect_failed', () => {
      this._clearFreeze();
      this._setNetStatus('OFFLINE');
      this._setLobbyStatus('Could not reconnect to the room');
      if (this.state === 'playing' || this.state === 'pause' || this.state === 'round_end') {
        this.showBanner('CONNECTION LOST');
        this._pendingT = setTimeout(() => this.toMenu(), 1500);
      }
    });

    this.net.on('latency', ({ ms }) => {
      this._setNetStatus(`${ms} MS`);
    });

    this.net.on('error', (msg) => {
      this._setLobbyStatus(msg.message || 'Network error');
    });

    this.net.on('state', (msg) => {
      if (this.mode !== 'online') return;
      this.remote.applyState(msg);
    });

    this.net.on('melee', (msg) => this._onNetMelee(msg));
    this.net.on('nade', (msg) => this._onNetNade(msg));
    this.net.on('damage', (msg) => this._onNetDamage(msg));
    this.net.on('damage_ack', (msg) => this._onNetDamageAck(msg));
    this.net.on('freeze_state', (msg) => this._onNetFreezeState(msg));
    this.net.on('shot_fx', (msg) => this._onNetShotFx(msg));
    this.net.on('round_start', (msg) => this._onNetRoundStart(msg));
    this.net.on('round_result', (msg) => this._onNetRoundResult(msg));
    this.net.on('rematch', () => {
      if (this.net.role === 'guest') {
        this.mode = 'online';
        this.startMatch();
      }
    });
  }

  _setLobbyStatus(text) {
    if (this.ui.lobbyStatus) this.ui.lobbyStatus.textContent = text;
  }

  _setNetStatus(text) {
    if (!this.ui.netStatus) return;
    this.ui.netStatus.textContent = text;
    this.ui.netStatus.classList.toggle('bad', text === 'OFFLINE' || text.startsWith('RECONNECTING'));
  }

  _pauseForNetwork(title) {
    if (this.state !== 'playing') return;
    this._networkPaused = true;
    this.state = 'pause';
    if (this.ui.pauseTitle) this.ui.pauseTitle.textContent = title;
    if (this.ui.resumeButton) this.ui.resumeButton.disabled = true;
    this.ui.pause.classList.remove('hidden');
    this.touchControls?.setActive(false);
    this.player.unlock();
  }

  _resumeAfterNetwork() {
    if (!this._networkPaused || this.state !== 'pause') return;
    this._networkPaused = false;
    if (this.ui.resumeButton) this.ui.resumeButton.disabled = false;
    this.ui.pause.classList.add('hidden');
    this.state = 'playing';
    if (!this.player.isLocked) this._requestInputLock();
  }

  _pauseTouchGame() {
    if (!this.touchControls?.supported || this.state !== 'playing') return;
    this.state = 'pause';
    if (this.ui.pauseTitle) this.ui.pauseTitle.textContent = 'PAUSED';
    if (this.ui.resumeButton) this.ui.resumeButton.disabled = false;
    this.ui.pause.classList.remove('hidden');
    this.touchControls.setActive(false);
    this.player.setTouchActive(false);
  }

  _disableTouchGameplay() {
    document.getElementById('scope-overlay').hidden = true;
    this.touchControls?.setActive(false);
    this.player.setTouchActive(false);
  }

  async createOnline() {
    try {
      this.audio.resume().catch(() => {});
      this._setLobbyStatus('Connecting…');
      await this.net.connect();
      this.net.createRoom();
    } catch (e) {
      this._setLobbyStatus(e.message || 'Server offline — run npm start');
    }
  }

  async joinOnline() {
    const code = this.ui.joinInput?.value || '';
    if (!code.trim()) {
      this._setLobbyStatus('Enter a room code');
      return;
    }
    try {
      this.audio.resume().catch(() => {});
      this._setLobbyStatus('Connecting…');
      await this.net.connect();
      this.net.joinRoom(code);
    } catch (e) {
      this._setLobbyStatus(e.message || 'Server offline — run npm start');
    }
  }

  _clearPending() {
    if (this._pendingT) {
      clearTimeout(this._pendingT);
      this._pendingT = null;
    }
    if (this._inputLockT) {
      clearTimeout(this._inputLockT);
      this._inputLockT = null;
    }
  }

  toMenu() {
    document.body.classList.remove('practice-mode');
    this.practice.group.visible = false;
    document.getElementById('range-panel').hidden = true;
    this._clearFreeze();
    this._clearPending();
    this._disableTouchGameplay();
    this._networkPaused = false;
    if (this.ui.resumeButton) this.ui.resumeButton.disabled = false;
    this.state = 'menu';
    this.mode = 'ai';
    this.player.unlock();
    this._clearProjectiles();
    if (this.net.connected) this.net.leave();
    this.ui.menu.classList.remove('hidden');
    this.ui.hud.classList.add('hidden');
    this.ui.pause.classList.add('hidden');
    this.ui.matchEnd.classList.add('hidden');
    this.ui.roundEnd.classList.add('hidden');
    if (this.ui.roomCode) {
      this.ui.roomCode.textContent = '----';
    }
    this._setLobbyStatus('');
    this._setNetStatus('');
    this.rivalMesh.visible = true;
  }

  startMatch() {
    const map = document.getElementById('ai-map').value;
    this.practice.group.visible = false;
    document.getElementById('range-panel').hidden = this.mode !== 'range';
    this.arena.select(this.mode === 'range' ? 'range' : this.mode !== 'ai' ? 'sunset' : map === 'random' ? maps[Math.floor(Math.random() * maps.length)].id : map);
    this._focusPaused = false;
    this._clearFreeze();
    this._clearPending();
    this._networkPaused = false;
    if (this.ui.resumeButton) this.ui.resumeButton.disabled = false;
    this.score = { you: 0, enemy: 0 };
    this.round = 0;
    this._clearProjectiles();
    this.clearTracers();
    this.ui.menu.classList.add('hidden');
    this.ui.matchEnd.classList.add('hidden');
    this.ui.pause.classList.add('hidden');
    this.ui.roundEnd.classList.add('hidden');
    this.ui.hud.classList.remove('hidden');
    if (this.ui.enemyName) {
      if (this.mode === 'online') {
        this.ui.enemyName.textContent = 'PLAYER';
      } else {
        this.ui.enemyName.textContent =
          this.aiDifficulty === 'easy' ? 'EASY' : 'HARD';
      }
    }
    if (this.mode === 'ai') {
      this.bot.setDifficulty(this.aiDifficulty);
      this.bot.vantageRoutes = getMap(this.arena.id).vantageRoutes;
    }
    this._updateScore();

    if (this.mode === 'online' && this.net.role === 'host') {
      this.startRound();
      // Notify guest of round (startRound sends)
    } else if (this.mode === 'online' && this.net.role === 'guest') {
      // Wait for host round_start — but still show HUD
      this.state = 'playing';
      // Guest will get round_start almost immediately
    } else {
      this.startRound();
    }
  }

  startRound() {
    this._networkPaused = false;
    this._clearFreeze();
    this.round++;
    this.state = 'playing';
    this._clearProjectiles();
    this.clearTracers();

    const swap = this.round % 2 === 0;
    // Host always uses "player" spawn side mapping: host at blue pad first round
    let pSpawn;
    let eSpawn;
    if (this.mode === 'online') {
      if (this.net.role === 'host') {
        pSpawn = swap ? this.arena.spawns.enemy.clone() : this.arena.spawns.player.clone();
        eSpawn = swap ? this.arena.spawns.player.clone() : this.arena.spawns.enemy.clone();
      } else {
        // guest opposite of host
        pSpawn = swap ? this.arena.spawns.player.clone() : this.arena.spawns.enemy.clone();
        eSpawn = swap ? this.arena.spawns.enemy.clone() : this.arena.spawns.player.clone();
      }
    } else {
      pSpawn = swap ? this.arena.spawns.enemy.clone() : this.arena.spawns.player.clone();
      eSpawn = swap ? this.arena.spawns.player.clone() : this.arena.spawns.enemy.clone();
    }

    this.player.spawn(pSpawn);

    if (this.mode === 'online') {
      this.remote.spawn(eSpawn);
      if (this.net.role === 'host') {
        this.net.send({
          type: 'round_start',
          round: this.round,
          score: this.score,
        });
      }
    } else {
      this.bot.spawn(eSpawn);
    }

    this.ui.roundEnd.classList.add('hidden');
    this.showBanner(`ROUND ${this.round}`);
    if (!this.player.isLocked) this._requestInputLock();
    this._updateHUD();
  }

  startPractice() {
    document.body.classList.add('practice-mode');
    if (this.net.connected) this.net.leave();
    this.mode = 'range';
    this.startMatch();
    this.practice.group.visible = true;
    this.rivalMesh.visible = false;
    this.player.camera.lookAt(0, 1.5, 0);
    this.practice.reset();
    document.getElementById('range-weapon').value = 'ar';
    this._selectPracticeWeapon('ar');
    this.showBanner('PRACTICE');
  }

  _selectPracticeWeapon(key) {
    if (this.mode !== 'range') return;
    const item = armoryItems.find(item => item.key === key && item.slot !== 'skin');
    if (!item) return;
    this.player.loadout = createLoadout({ ...this.player.armory, [item.slot]: item.isDefault ? null : key });
    this.player.switchSlot(item.slot);
    this.player.setTouchActive(this.touchControls.supported);
    this._updateHUD();
    if (!this.touchControls.supported && this.state === 'pause') { this._focusPaused = false; this._requestInputLock(); }
  }

  _onNetRoundStart(msg) {
    if (this.net.role !== 'guest') return;
    this._networkPaused = false;
    this._clearFreeze();
    this.mode = 'online';
    this.round = msg.round || this.round + 1;
    if (msg.score) {
      this.score = { you: msg.score.enemy, enemy: msg.score.you };
    }
    this._updateScore();
    this.state = 'playing';
    this._clearProjectiles();
    this.clearTracers();

    const swap = this.round % 2 === 0;
    const pSpawn = swap ? this.arena.spawns.player.clone() : this.arena.spawns.enemy.clone();
    const eSpawn = swap ? this.arena.spawns.enemy.clone() : this.arena.spawns.player.clone();
    this.player.spawn(pSpawn);
    this.remote.spawn(eSpawn);
    this.ui.menu.classList.add('hidden');
    this.ui.hud.classList.remove('hidden');
    this.ui.roundEnd.classList.add('hidden');
    this.ui.matchEnd.classList.add('hidden');
    this.showBanner(`ROUND ${this.round}`);
    if (!this.player.isLocked) this._requestInputLock();
    this._updateHUD();
  }

  showBanner(text) {
    const el = this.ui.roundBanner;
    el.textContent = text;
    el.classList.remove('hidden');
    setTimeout(() => el.classList.add('hidden'), 1400);
  }

  _updateScore() {
    this.ui.scoreYou.textContent = this.score.you;
    this.ui.scoreEnemy.textContent = this.score.enemy;
  }

  _updateHUD() {
    const p = this.player;
    const w = p.weapon;
    this.ui.hpNum.textContent = Math.ceil(p.hp);
    const healthRatio = Math.max(0, Math.min(1, p.hp / p.maxHp));
    this.ui.hpFill.style.transform = `scaleX(${healthRatio})`;
    this.ui.hpFill.classList.toggle('low', p.hp <= 30);
    this.ui.weaponName.textContent = w.reloading ? 'RELOADING…' : w.name;

    if (w.type === 'gun' || w.type === 'launcher') {
      this.ui.ammoCur.textContent = w.ammo;
      this.ui.ammoMax.textContent = w.magSize;
    } else if (w.type === 'melee') {
      this.ui.ammoCur.textContent = '∞';
      this.ui.ammoMax.textContent = '';
    } else {
      this.ui.ammoCur.textContent = w.ammo;
      this.ui.ammoMax.textContent = w.cd > 0 ? `${Math.ceil(w.cd)}s` : '1';
    }

    this.ui.slots.forEach((el, i) => {
      el.classList.toggle('active', i === p.slot);
      const weapon = p.loadout[i];
      const label = el.querySelector('span');
      if (label && label.textContent !== weapon.short) {
        label.textContent = weapon.short;
        el.setAttribute('aria-label', weapon.name);
      }
    });

    if (w.id === 'fists') {
      this.ui.abilityHint.textContent = 'FISTS · DOUBLE JUMP';
      this.ui.abilityHint.classList.remove('hidden');
    } else if (w.id === 'grenade') {
      this.ui.abilityHint.textContent = w.cd > 0 ? `GRENADE CD ${w.cd.toFixed(1)}s` : 'GRENADE READY';
      this.ui.abilityHint.classList.remove('hidden');
    } else if (w.id === 'rpg') {
      this.ui.abilityHint.textContent = 'RPG · IMPACT SPLASH DAMAGE';
      this.ui.abilityHint.classList.remove('hidden');
    } else if (this.mode === 'online' && this.net.code) {
      this.ui.abilityHint.textContent = `ONLINE · ${this.net.code}`;
      this.ui.abilityHint.classList.remove('hidden');
    } else if (this.mode === 'ai') {
      this.ui.abilityHint.textContent = `AI · ${this.aiDifficulty.toUpperCase()}`;
      this.ui.abilityHint.classList.remove('hidden');
    } else {
      this.ui.abilityHint.classList.add('hidden');
    }

    this.ui.crosshair.classList.toggle('spread', p.sprinting || p.sliding);
    this.ui.crosshair.classList.toggle('aiming', p.ads > 0.5);
    this.ui.crosshair.classList.toggle('assisted', p.touchActive && p.assistUntil > performance.now());
    const scoped = w.id === 'sniper' && p.ads > 0.9;
    this.ui.scope.hidden = !scoped;
    this.ui.aimButton.setAttribute('aria-pressed', String(p.aiming));
    document.body.classList.toggle('aiming', p.aiming);
  }

  addKillFeed(killer, victim, weapon, enemyKill) {
    const line = document.createElement('div');
    line.className = 'kill-line' + (enemyKill ? ' enemy-kill' : '');
    const killerEl = document.createElement('span');
    killerEl.className = 'killer';
    killerEl.textContent = String(killer);
    const victimEl = document.createElement('span');
    victimEl.className = 'victim';
    victimEl.textContent = String(victim);
    line.append(killerEl, document.createTextNode(` [${String(weapon)}] `), victimEl);
    this.ui.killFeed.prepend(line);
    setTimeout(() => line.remove(), 3500);
    while (this.ui.killFeed.children.length > 5) {
      this.ui.killFeed.lastChild.remove();
    }
  }

  showDamageNumber(isHead, amount) {
    const el = document.createElement('div');
    el.className = 'dmg-num' + (isHead ? ' head' : '');
    el.textContent = isHead ? `${amount}!` : `${amount}`;
    el.style.left = `${48 + Math.random() * 8}%`;
    el.style.top = `${42 + Math.random() * 10}%`;
    this.ui.damageLayer.appendChild(el);
    setTimeout(() => el.remove(), 700);
  }

  flashHitmarker(kill) {
    const h = this.ui.hitmarker;
    h.classList.remove('hidden', 'kill');
    if (kill) h.classList.add('kill');
    clearTimeout(this._hmT);
    this._hmT = setTimeout(() => h.classList.add('hidden'), 120);
  }

  hurtVignette() {
    document.body.classList.add('hurt');
    clearTimeout(this._hurtT);
    this._hurtT = setTimeout(() => document.body.classList.remove('hurt'), 200);
  }

  // ── Network combat handlers ──────────────────────────

  _packVec(v) {
    return { x: v.x, y: v.y, z: v.z };
  }

  _nextEventId(prefix = 'evt') {
    this._eventSeq = (this._eventSeq + 1) % 1_000_000;
    return `${prefix}-${Date.now().toString(36)}-${this._eventSeq.toString(36)}`;
  }

  _handlePlayerEvents(events = []) {
    for (const event of events) {
      if (event.type === 'reload_start') this.audio.reloadStart(event.weaponId);
      if (event.type === 'reload_complete') this.audio.reloadComplete(event.weaponId);
    }
  }

  _vec(o) {
    if (
      !o ||
      !Number.isFinite(o.x) ||
      !Number.isFinite(o.y) ||
      !Number.isFinite(o.z)
    ) {
      return null;
    }
    return new THREE.Vector3(o.x, o.y, o.z);
  }

  _sendState() {
    if (this.mode !== 'online' || !this.net.connected) return;
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    euler.setFromQuaternion(this.camera.quaternion);
    this.net.send({
      type: 'state',
      x: this.player.position.x,
      y: this.player.position.y,
      z: this.player.position.z,
      yaw: euler.y,
      slot: this.player.slot,
      hp: this.player.hp,
      alive: this.player.alive,
    });
  }

  _onNetShotFx(msg) {
    const origin = this._vec(msg.origin);
    const dir = this._vec(msg.dir);
    const muzzle = msg.muzzle ? this._vec(msg.muzzle) : origin;
    if (!origin || !dir || !muzzle || dir.lengthSq() < 0.0001) return;
    this._spawnTracer(
      origin,
      dir,
      msg.color || 0xef4444,
      msg.stopDist || 40,
      muzzle
    );
    if (msg.impact) {
      this._spawnImpact(
        origin.clone().add(dir.clone().normalize().multiplyScalar(msg.stopDist)),
        0xfca5a5
      );
    }
    this.audio.shoot(msg.weaponId || 'ar', true);
  }

  _onNetMelee(msg) {
    void msg;
    this.audio.melee(true);
  }

  _onNetNade(msg) {
    const pos = this._vec(msg.pos);
    const vel = this._vec(msg.vel);
    if (!pos || !vel) return;
    this.grenades.push({
      pos,
      vel,
      damage: msg.damage,
      splash: msg.splash,
      fuse: msg.fuse,
      weapon: msg.weapon,
      kind: msg.kind || 'grenade',
      gravity: msg.gravity ?? 18,
      impact: Boolean(msg.impact),
      radius: msg.radius ?? 0.15,
      color: msg.color ?? 0x4ade80,
      age: 0,
      fromNet: true,
      ownerIsMe: false,
      eventId: msg.eventId,
      weaponId: msg.weaponId,
    });
    if (msg.kind === 'rocket') this.audio.shoot('rpg', true);
    else this.audio.throw(true);
  }

  _onNetDamage(msg) {
    if (!Number.isFinite(msg.hp)) return;
    this.player.hp = Math.max(0, Math.min(this.player.maxHp, msg.hp));
    this.player.alive = this.player.hp > 0;
    if (!this.player.alive) this.player.velocity.set(0, 0, 0);
    this.hurtVignette();
    this.audio.hurt();
  }

  _onNetDamageAck(msg) {
    if (msg.target !== 'other' || !Number.isFinite(msg.hp)) return;
    this.remote.hp = Math.max(0, Math.min(this.remote.maxHp, msg.hp));
    this.remote.alive = this.remote.hp > 0;
    this.remote.mesh.visible = this.remote.alive;
    if (msg.dead) {
      this.flashHitmarker(true);
      this.audio.hit(true);
    }
  }

  _onNetRoundResult(msg) {
    if (msg.score) this.score = { ...msg.score };
    this._applyRoundEnd(msg.winner === 'self', msg.weapon || 'UNKNOWN', this.score);
  }

  // ── Main loop ────────────────────────────────────────

  update(dt, now) {
    this.player.controls.pointerSpeed = this.player.frozen
      ? 0
      : this.settings.sensitivity / (1 + ((this.player.weapon.zoom || 1) - 1) * this.player.ads * 0.65);
    if (this.state !== 'playing') {
      this._updateTracers(dt);
      if (this.mode === 'online') this.remote.update(dt);
      return;
    }

    // Local player
    const pAct = this.player.update(dt, now, {
      onDoubleJump: () => this.showBanner('DOUBLE JUMP'),
    });
    this._handlePlayerEvents(pAct.events);

    // Network state stream
    this._stateAcc += dt;
    if (this._stateAcc >= 0.05) {
      this._stateAcc = 0;
      this._sendState();
    }

    if (this.mode === 'online') {
      this.remote.update(dt);
      this._resolveLocalActionsOnline(pAct);
    } else if (this.mode === 'range') {
      this._resolvePractice(pAct, dt);
    } else {
      this._resolveAiMode(pAct, dt, now);
    }

    this._updateGrenades(dt);
    this._updateTracers(dt);
    this._updateHUD();
  }

  _resolveAiMode(pAct, dt, now) {
    const bAct = this.bot.update(
      dt,
      now,
      this.player.position.clone(),
      this.player.alive
    );

    for (const s of pAct.shots) {
      this.audio.shoot(s.weaponId);
      const result = this._castShot(s, this.bot);
      this._spawnTracer(s.origin, s.dir, 0x67e8f9, result.stopDist, s.muzzle);
      this._spawnImpact(result.point, result.hitTarget ? 0xf87171 : 0xfef3c7);
      if (result.hitTarget && this.bot.alive) {
        const dmg = Math.round(s.damage * (result.head ? s.headMult : 1));
        const dead = this.bot.takeDamage(dmg);
        this.flashHitmarker(dead);
        this.audio.hit(dead);
        this.showDamageNumber(result.head, dmg);
        if (dead) this._onKill(true, s.weapon);
      }
    }

    if (pAct.melee && this.bot.alive) {
      this.audio.melee();
      if (this._meleeHit(pAct.melee, this.bot)) {
        const dmg = pAct.melee.damage;
        const dead = this.bot.takeDamage(dmg);
        this.flashHitmarker(dead);
        this.audio.hit(dead);
        this.showDamageNumber(false, dmg);
        if (dead) this._onKill(true, pAct.melee.weapon);
      }
    }

    for (const s of bAct.shots) {
      this.audio.shoot(s.weaponId || 'ar', true);
      const result = this._castShot(s, this.player);
      this._spawnTracer(s.origin, s.dir, 0xef4444, result.stopDist);
      this._spawnImpact(result.point, result.hitTarget ? 0xf87171 : 0xfef3c7);
      if (result.hitTarget && this.player.alive) {
        const dmg = Math.round(s.damage * (result.head ? s.headMult : 1));
        const dead = this.player.takeDamage(dmg);
        this.hurtVignette();
        this.audio.hurt();
        if (dead) this._onKill(false, s.weapon);
      }
    }

    if (bAct.melee && this.player.alive) {
      this.audio.melee(true);
      if (this._meleeHit(bAct.melee, this.player)) {
        const dead = this.player.takeDamage(bAct.melee.damage);
        this.hurtVignette();
        this.audio.hurt();
        if (dead) this._onKill(false, bAct.melee.weapon);
      }
    }

    for (const n of pAct.nades) {
      if (n.weaponId === 'rpg') this.audio.shoot('rpg');
      else this.audio.throw();
      this.grenades.push({ ...n, age: 0, ownerIsMe: true });
    }
    for (const n of bAct.nades) {
      if (n.weaponId === 'rpg') this.audio.shoot('rpg', true);
      else this.audio.throw(true);
      this.grenades.push({ ...n, age: 0, ownerIsMe: false });
    }
  }

  _resolvePractice(actions, dt) {
    this.practice.update(dt);
    for (const shot of actions.shots) {
      this.practice.shots++;
      let result = this._castShot(shot, null), hitTarget = null;
      for (const target of this.practice.targets) {
        const hit = this._castShot(shot, target);
        if (hit.hitTarget && hit.stopDist < result.stopDist) { result = hit; hitTarget = target; }
      }
      this.audio.shoot(shot.weaponId);
      this._spawnTracer(shot.origin, shot.dir, 0x67e8f9, result.stopDist, shot.muzzle);
      this._spawnImpact(result.point, result.hitTarget ? 0xff9b88 : 0xfef3c7);
      const damage = Math.round(shot.damage * (result.head ? shot.headMult : 1));
      this.practice.record(hitTarget, damage, result.head);
      if (hitTarget) { this.flashHitmarker(false); this.audio.hit(); this.showDamageNumber(result.head, damage); }
    }
    if (actions.melee) {
      this.practice.shots++;
      this.audio.melee();
      const target = this.practice.targets.find(target => this._meleeHit(actions.melee, target));
      this.practice.record(target, actions.melee.damage);
      if (target) { this.flashHitmarker(false); this.showDamageNumber(false, actions.melee.damage); }
    }
    for (const n of actions.nades) { this.practice.shots++; this.practice.started = true; this.audio.shoot(n.weaponId); this.grenades.push({ ...n, age: 0, ownerIsMe: true }); }
    document.getElementById('range-stats').textContent = this.practice.summary;
  }

  _resolveLocalActionsOnline(pAct) {
    const opp = this.remote;

    for (const s of pAct.shots) {
      const eventId = this._nextEventId('shot');
      this.audio.shoot(s.weaponId);
      const result = this._castShot(s, opp);
      this._spawnTracer(s.origin, s.dir, 0x67e8f9, result.stopDist, s.muzzle);
      this._spawnImpact(result.point, result.hitTarget ? 0xf87171 : 0xfef3c7);

      // Tell peer to draw our tracer
      this.net.send({
        type: 'shot_fx',
        origin: this._packVec(s.origin),
        muzzle: this._packVec(s.muzzle),
        dir: this._packVec(s.dir),
        stopDist: result.stopDist,
        color: 0xef4444,
        eventId,
        weaponId: s.weaponId,
        impact: Boolean(result.point),
      });

      if (result.hitTarget && opp.alive) {
        const dmg = Math.round(s.damage * (result.head ? s.headMult : 1));
        this.flashHitmarker(false);
        this.audio.hit(false);
        this.showDamageNumber(result.head, dmg);
        this.net.send({
          type: 'damage',
          damage: dmg,
          head: result.head,
          weapon: s.weapon,
          weaponId: s.weaponId,
          eventId,
          target: 'other',
        });
      }
    }

    if (pAct.melee && opp.alive) {
      const eventId = this._nextEventId('melee');
      this.audio.melee();
      if (this._meleeHit(pAct.melee, opp)) {
        const dmg = pAct.melee.damage;
        this.flashHitmarker(false);
        this.audio.hit(false);
        this.showDamageNumber(false, dmg);
        this.net.send({
          type: 'melee',
          weapon: pAct.melee.weapon,
          weaponId: pAct.melee.weaponId,
          eventId,
        });
        this.net.send({
          type: 'damage',
          damage: dmg,
          head: false,
          weapon: pAct.melee.weapon,
          weaponId: pAct.melee.weaponId,
          eventId,
          target: 'other',
        });
      }
    }

    for (const n of pAct.nades) {
      const eventId = this._nextEventId(n.kind === 'rocket' ? 'rocket' : 'nade');
      if (n.weaponId === 'rpg') this.audio.shoot('rpg');
      else this.audio.throw();
      this.grenades.push({ ...n, age: 0, ownerIsMe: true, eventId });
      this.net.send({
        type: 'nade',
        pos: this._packVec(n.pos),
        vel: this._packVec(n.vel),
        damage: n.damage,
        splash: n.splash,
        fuse: n.fuse,
        weapon: n.weapon,
        kind: n.kind,
        gravity: n.gravity,
        impact: n.impact,
        radius: n.radius,
        color: n.color,
        weaponId: n.weaponId,
        eventId,
      });
    }
  }

  _castShot(shot, target) {
    const maxRange = shot.range ?? 120;
    const wallDist = this._wallDistance(shot.origin, shot.dir, maxRange);

    let targetDist = Infinity;
    let head = false;
    let targetPoint = null;

    if (target && target.alive) {
      const boxes = target.getHitboxes();
      const ray = new THREE.Ray(shot.origin, shot.dir);
      const tmp = new THREE.Vector3();

      const headPt = ray.intersectBox(boxes.head, tmp);
      if (headPt) {
        const d = headPt.distanceTo(shot.origin);
        if (d <= maxRange && d < targetDist) {
          targetDist = d;
          head = true;
          targetPoint = headPt.clone();
        }
      }
      const bodyPt = ray.intersectBox(boxes.body, tmp);
      if (bodyPt) {
        const d = bodyPt.distanceTo(shot.origin);
        if (d <= maxRange && d < targetDist) {
          targetDist = d;
          head = false;
          targetPoint = bodyPt.clone();
        }
      }
    }

    if (targetDist < Infinity && targetDist < wallDist - 0.02) {
      return { hitTarget: true, head, point: targetPoint, stopDist: targetDist };
    }
    return {
      hitTarget: false,
      head: false,
      point:
        wallDist < maxRange
          ? shot.origin.clone().add(shot.dir.clone().normalize().multiplyScalar(wallDist))
          : null,
      stopDist: Math.min(wallDist, maxRange),
    };
  }

  _wallDistance(origin, dir, maxDist) {
    const ray = new THREE.Ray(origin, dir.clone().normalize());
    let best = maxDist;
    const tmp = new THREE.Vector3();
    for (const c of this.arena.colliders) {
      if (c.containsPoint(origin)) continue;
      const hit = ray.intersectBox(c, tmp);
      if (!hit) continue;
      const d = origin.distanceTo(hit);
      if (d < 0.08) continue;
      if (d < best) best = d;
    }
    return best;
  }

  hasLOS(from, to, epsilon = 0.15) {
    const delta = to.clone().sub(from);
    const dist = delta.length();
    if (dist < 0.01) return true;
    const dir = delta.normalize();
    return this._wallDistance(from, dir, dist) >= dist - epsilon;
  }

  _meleeHit(melee, target) {
    if (!target.alive) return false;
    const chest = target.position.clone().add(new THREE.Vector3(0, 1, 0));
    const to = chest.clone().sub(melee.origin);
    const dist = to.length();
    if (dist > melee.range) return false;
    if (to.clone().normalize().dot(melee.dir) < 0.35) return false;
    if (!this.hasLOS(melee.origin, chest, 0.2)) return false;
    return true;
  }

  _acquireFx(kind, color) {
    const pool = this._fxPools[kind];
    let mesh = pool.pop();
    if (!mesh) {
      const material = new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 1,
        blending: ['bullet', 'blast', 'shock'].includes(kind) ? THREE.AdditiveBlending : THREE.NormalBlending,
        side: ['blast', 'shock'].includes(kind) ? THREE.DoubleSide : THREE.FrontSide,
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

  _releaseFx(mesh, kind) {
    mesh.removeFromParent();
    mesh.visible = false;
    this._fxPools[kind].push(mesh);
  }

  _acquireProjectile(kind, color, radius) {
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

  _releaseProjectile(mesh, kind) {
    const poolKind = kind === 'rocket' ? 'rocket' : 'grenade';
    this.scene.remove(mesh);
    mesh.visible = false;
    this._projectilePools[poolKind].push(mesh);
  }

  _spawnTracer(origin, dir, color, stopDist = 40, visualOrigin = null) {
    const len = Math.max(0.2, Math.min(stopDist, 80));
    const end = origin.clone().add(dir.clone().normalize().multiplyScalar(len));
    const start = (visualOrigin || origin).clone();
    const travel = end.clone().sub(start);
    const distance = travel.length();
    if (distance < 0.05) return;

    // A near-wall shot must not create a streak longer than its entire path.
    const streakLength = Math.min(distance, THREE.MathUtils.clamp(distance * 0.1, 0.15, 2.4));
    const travelDir = travel.clone().normalize();
    const bullet = this._acquireFx('bullet', color);
    bullet.scale.set(1, streakLength, 1);
    bullet.quaternion.setFromUnitVectors(
      this._up,
      travelDir
    );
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

  _spawnRocketTrail(from, to, color = 0xf97316) {
    const delta = to.clone().sub(from);
    const length = delta.length();
    if (length < 0.01) return;

    const trail = this._acquireFx('trail', color);
    trail.scale.set(1, length, 1);
    trail.material.opacity = 0.9;
    trail.position.copy(from).add(to).multiplyScalar(0.5);
    trail.quaternion.setFromUnitVectors(
      this._up,
      delta.normalize()
    );
    this.tracers.push({
      line: trail,
      life: 0.18,
      maxLife: 0.18,
      startOpacity: 0.9,
      poolKind: 'trail',
    });
  }

  _spawnImpact(point, color = 0xfef3c7) {
    if (!point) return;
    const impact = this._acquireFx('impact', color);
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

  _updateTracers(dt) {
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.life -= dt;
      const progress = 1 - Math.max(0, t.life) / t.maxLife;
      if (t.growth) t.line.scale.setScalar(t.initialScale + t.growth * (1 - Math.pow(1 - progress, 3)));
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
        this._releaseFx(t.line, t.poolKind);
        this.tracers.splice(i, 1);
      }
    }
    const budget = this.effectsQuality === 'low' ? 100 : 240;
    while (this.tracers.length > budget) {
      const old = this.tracers.shift(); this._releaseFx(old.line, old.poolKind);
    }
  }

  clearTracers() {
    for (const t of this.tracers) {
      this._releaseFx(t.line, t.poolKind);
    }
    this.tracers = [];
  }

  _clearProjectiles() {
    for (const projectile of this.grenades) {
      if (!projectile.mesh) continue;
      this._releaseProjectile(projectile.mesh, projectile.kind);
    }
    this.grenades = [];
  }

  _projectileImpact(g, from, to) {
    const delta = to.clone().sub(from);
    const travel = delta.length();
    if (travel < 0.0001) return null;

    const dir = delta.multiplyScalar(1 / travel);
    let best = travel + 1;
    const wallDist = this._wallDistance(from, dir, travel + (g.radius || 0));
    if (wallDist < travel + (g.radius || 0) - 0.0001) {
      best = Math.max(0, wallDist - (g.radius || 0));
    }

    let target;
    if (this.mode === 'online') {
      target = g.ownerIsMe ? this.remote : this.player;
    } else {
      target = g.ownerIsMe ? this.bot : this.player;
    }

    const targets = this.mode === 'range' ? this.practice.targets : [target];
    for (const target of targets) if (target?.alive) {
      const ray = new THREE.Ray(from, dir);
      const tmp = new THREE.Vector3();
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

  _updateGrenades(dt) {
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i];
      g.age += dt;
      g.vel.y -= (g.gravity ?? 18) * dt;
      const previous = g.pos.clone();
      const next = g.pos.clone().add(g.vel.clone().multiplyScalar(dt));
      let impacted = false;

      if (g.impact) {
        const impactPoint = this._projectileImpact(g, previous, next);
        if (impactPoint) {
          g.pos.copy(impactPoint);
          impacted = true;
        } else {
          g.pos.copy(next);
        }
      } else {
        g.pos.copy(next);
        if (g.pos.y < 0.2) {
          g.pos.y = 0.2;
          g.vel.y *= -0.35;
          g.vel.x *= 0.7;
          g.vel.z *= 0.7;
        }
      }

      // Draw the path before resolving the explosion so even an immediate hit
      // leaves a visible segment. Missed rockets build a continuous trail.
      if (g.kind === 'rocket') {
        g.trailT = (g.trailT || 0) + dt;
        const trailInterval =
          this.effectsQuality === 'low' || this.settings.reducedMotion ? 0.05 : 0;
        if (g.trailT >= trailInterval) {
          this._spawnRocketTrail(previous, g.pos, g.color);
          g.trailT = 0;
        }
      }

      if (!g.mesh) {
        g.mesh = this._acquireProjectile(
          g.kind,
          g.color ?? 0x4ade80,
          g.radius || (g.kind === 'rocket' ? 0.18 : 0.15)
        );
      }
      g.mesh.position.copy(g.pos);
      if (g.kind === 'rocket' && g.vel.lengthSq() > 0.001) {
        g.mesh.quaternion.setFromUnitVectors(
          this._up,
          g.vel.clone().normalize()
        );
      }

      if (impacted || g.age >= g.fuse) {
        this._explode(g);
        this._releaseProjectile(g.mesh, g.kind);
        this.grenades.splice(i, 1);
      }
    }
  }

  _explode(g) {
    const reduced = this.settings.reducedMotion;
    const blast = this._acquireFx(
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
    const count = reduced ? 4 : this.effectsQuality === 'low' ? 8 : 18;
    for (let i = 0; i < count; i++) {
      const spark = this._acquireFx('impact', i % 2 ? 0xffd580 : 0xff733b);
      spark.position.copy(g.pos);
      spark.scale.setScalar(i % 3 ? 0.065 : 0.12);
      const angle = i * 2.39996;
      const speed = reduced ? 1.5 : 3 + Math.random() * 5;
      this.tracers.push({ line: spark, poolKind: 'impact', life: 0.45 + Math.random() * 0.3, maxLife: 0.75, startOpacity: 1,
        velocity: new THREE.Vector3(Math.cos(angle) * speed, 1 + Math.random() * speed, Math.sin(angle) * speed) });
    }
    const shock = this._acquireFx('shock', 0xffc16b);
    shock.position.copy(g.pos);
    shock.position.y = Math.max(0.04, g.pos.y);
    shock.rotation.x = -Math.PI / 2;
    shock.scale.setScalar(0.25);
    this.tracers.push({ line: shock, poolKind: 'shock', life: 0.5, maxLife: 0.5, startOpacity: 0.65, initialScale: 0.25, growth: reduced ? 1 : g.splash * 0.8 });
    if (!reduced && this.effectsQuality !== 'low') {
      for (let i = 0; i < 3; i++) {
        const smoke = this._acquireFx('smoke', 0x655b55);
        smoke.position.copy(g.pos).add(new THREE.Vector3(Math.sin(i * 2.1) * 0.5, 0.3, Math.cos(i * 2.1) * 0.5));
        smoke.scale.setScalar(0.35);
        this.tracers.push({ line: smoke, poolKind: 'smoke', life: 0.85, maxLife: 0.85, startOpacity: 0.22, initialScale: 0.35, growth: 1.1,
          velocity: new THREE.Vector3(0, 0.8, 0), gravity: 0 });
      }
    }
    // Camera-inside explosions must still register. Keep this subtle, brief,
    // LOS-gated and independent of camera direction; never shake the aim.
    const distance = this.camera.position.distanceTo(g.pos);
    if (distance < g.splash * 1.4 && this.hasLOS(g.pos, this.camera.position, 0.3)) {
      const flash = this._acquireFx('flash', 0xffba73);
      this.camera.add(flash);
      flash.position.set(0, 0, -Math.max(this.camera.near * 2, 0.2));
      flash.renderOrder = 1000;
      const opacity = (reduced ? 0.08 : 0.2) * (1 - distance / (g.splash * 1.4));
      flash.material.opacity = opacity;
      this.tracers.push({ line: flash, poolKind: 'flash', life: reduced ? 0.12 : 0.22, maxLife: reduced ? 0.12 : 0.22, startOpacity: opacity });
    }
    this.audio.explosion(!g.ownerIsMe);
    if (this.mode === 'range') {
      for (const target of this.practice.targets) {
        const chest = target.position.clone().add(new THREE.Vector3(0, 1, 0));
        const distance = chest.distanceTo(g.pos);
        if (distance < g.splash && this.hasLOS(g.pos, chest, 0.25)) {
          const damage = Math.round(g.damage * (1 - distance / g.splash));
          this.practice.record(target, damage);
          this.showDamageNumber(false, damage);
        }
      }
      return;
    }

    // Damage only applied by owner (avoid double damage online)
    if (this.mode === 'online' && g.fromNet) {
      // Peer owns damage calc for their nade — wait, peer sent nade for FX only.
      // Owner applies damage to remote + self and nets damage.
    }

    const applyTo = (ent, isMe) => {
      if (this.state !== 'playing' && this.state !== 'pause') return;
      if (!ent.alive) return;
      const chest = ent.position.clone().add(new THREE.Vector3(0, 1, 0));
      const d = chest.distanceTo(g.pos);
      if (d >= g.splash) return;
      if (!this.hasLOS(g.pos, chest, 0.25)) return;
      const falloff = 1 - d / g.splash;
      const dmg = Math.round(g.damage * falloff);
      if (dmg < 5) return;

      if (this.mode === 'online') {
        // The projectile owner reports the candidate damage; the server owns HP,
        // death, score and round completion.
        if (!g.ownerIsMe) return;
        if (isMe) {
          this.player.takeDamage(dmg);
          this.hurtVignette();
          this.audio.hurt();
          this.net.send({
            type: 'damage',
            damage: dmg,
            head: false,
            weapon: g.weapon,
            weaponId: g.weaponId,
            eventId: g.eventId,
            target: 'self',
          });
        } else {
          this.flashHitmarker(false);
          this.audio.hit(false);
          this.showDamageNumber(false, dmg);
          this.net.send({
            type: 'damage',
            damage: dmg,
            head: false,
            weapon: g.weapon,
            weaponId: g.weaponId,
            eventId: g.eventId,
            target: 'other',
          });
        }
        return;
      }

      // AI mode
      const dead = ent.takeDamage(dmg);
      if (isMe) {
        this.hurtVignette();
        this.audio.hurt();
        if (dead) this._onKill(false, g.weapon);
      } else {
        this.flashHitmarker(dead);
        this.showDamageNumber(false, dmg);
        if (dead) this._onKill(true, g.weapon);
      }
    };

    if (this.mode === 'online') {
      applyTo(this.player, true);
      applyTo(this.remote, false);
    } else {
      applyTo(this.player, true);
      applyTo(this.bot, false);
    }
  }

  _onKill(playerWonRound, weapon) {
    if (this.state !== 'playing' && this.state !== 'pause') return;
    // Online HP, score and round results are owned by the server.
    if (this.mode === 'online') return;

    if (playerWonRound) this.score.you++;
    else this.score.enemy++;

    this._applyRoundEnd(playerWonRound, weapon, this.score);
  }

  _applyRoundEnd(playerWonRound, weapon, score) {
    if (this.state !== 'playing' && this.state !== 'pause') return;
    this._clearFreeze();
    if (playerWonRound) this.rewardRoundWin();
    this.state = 'round_end';
    this._disableTouchGameplay();
    this.ui.pause.classList.add('hidden');

    if (score && score.you !== undefined) {
      this.score = { you: score.you, enemy: score.enemy };
    }

    if (playerWonRound) {
      this.addKillFeed('YOU', this.mode === 'online' ? 'PLAYER' : 'RIVAL', weapon, false);
      this.ui.roundEndTitle.textContent = 'ELIMINATED';
      this.ui.roundEndTitle.classList.remove('defeat');
      this.ui.roundEndSub.textContent = 'You won the round · +50 CR';
    } else {
      this.addKillFeed(this.mode === 'online' ? 'PLAYER' : 'RIVAL', 'YOU', weapon, true);
      this.ui.roundEndTitle.textContent = 'YOU DIED';
      this.ui.roundEndTitle.classList.add('defeat');
      this.ui.roundEndSub.textContent = 'Rival won the round';
    }
    this._updateScore();
    this.ui.roundEnd.classList.remove('hidden');

    if (this.score.you >= WIN_SCORE || this.score.enemy >= WIN_SCORE) {
      this._pendingT = setTimeout(() => {
        this._matchEnd();
      }, 1600);
    } else {
      this._pendingT = setTimeout(() => {
        if (this.mode === 'online') {
          // Host drives next round
          if (this.net.role === 'host') this.startRound();
          // Guest waits for round_start
        } else {
          this.startRound();
        }
      }, 2200);
    }
  }

  _matchEnd() {
    this.state = 'match_end';
    this._disableTouchGameplay();
    this.player.unlock();
    this.ui.pause.classList.add('hidden');
    this.ui.roundEnd.classList.add('hidden');
    this.ui.matchEnd.classList.remove('hidden');
    const won = this.score.you >= WIN_SCORE;
    this.ui.matchEndTitle.textContent = won ? 'VICTORY' : 'DEFEAT';
    this.ui.matchEndTitle.classList.toggle('defeat', !won);
    this.ui.matchEndScore.textContent = `${this.score.you} — ${this.score.enemy}`;
  }
}
