import * as THREE from 'three';
import { assistLook } from './aim-assist.mjs';
import { maps, getMap } from './maps/index.mjs';
import { getSpawnCoords } from './maps/spawns.mjs';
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
import { bindArmory, armoryItems } from './armory.mjs';
import { createLoadout } from './weapons.js';
import { PracticeRange } from './practice-range.js';
import { isFreezeCheatCombo, createTripleTapDetector } from './freeze-cheat.mjs';
import { EffectsManager } from './fx.js';
import { hasLOS, castShot, meleeHit, projectileImpact } from './combat.js';
import { damageIndicatorAngle, formatMatchStats } from './combat-math.mjs';

const WIN_SCORE = 5;

export class Game {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    this.state = 'menu';
    this.mode = 'ai'; // 'ai' | 'online' | 'range'
    this.onlineMode = 'teams'; // 'teams' | 'ffa'
    this.onlineMap = 'sunset';
    this.myTeam = 'blue';
    this.roomPlayers = [];
    this.aiDifficulty = 'hard';
    this.score = { you: 0, enemy: 0 };
    this.round = 0;
    this._pendingT = null;
    this._inputLockT = null;
    this._stateAcc = 0;
    this._eventSeq = 0;
    this._enemyFrozen = false;
    this._dmgDirT = null;
    this.matchStats = this._emptyStats();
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
    this.remotes = new Map();
    this.practice = new PracticeRange(scene);
    this.net = new NetClient();
    this._wireNet();

    this.ui = this._bindUI();
    this.rewardRoundWin = bindArmory(this.player);
    document.getElementById('btn-practice').addEventListener('click', () => this.startPractice());
    const rangeWeapon = document.getElementById('range-weapon');
    rangeWeapon.replaceChildren(
      ...armoryItems
        .filter((item) => item.slot !== 'skin')
        .map((item) => new Option(item.name, item.key))
    );
    rangeWeapon.addEventListener('change', () => this._selectPracticeWeapon(rangeWeapon.value));
    document.addEventListener('keydown', (event) => {
      if (event.code !== 'KeyT' || event.repeat || this.mode !== 'range' || this.state !== 'playing') {
        return;
      }
      rangeWeapon.selectedIndex = (rangeWeapon.selectedIndex + 1) % rangeWeapon.options.length;
      this._selectPracticeWeapon(rangeWeapon.value);
    });
    document.getElementById('range-reset').addEventListener('click', () => {
      this.practice.reset();
      this._clearProjectiles();
      this.clearTracers();
    });
    document.getElementById('range-exit').addEventListener('click', () => this.toMenu());
    this.touchControls = new TouchControls(
      document.getElementById('touch-controls'),
      this.player,
      {
        getSensitivity: () => this.settings.sensitivity,
        onPause: () => this._pauseTouchGame(),
        getLayout: () => this.settings.touchLayout,
        saveLayout: (layout) => {
          this.settings = saveSettings({ ...this.settings, touchLayout: layout });
        },
      }
    );
    this.fx = new EffectsManager(
      scene,
      camera,
      () => this.effectsQuality,
      () => this.settings.reducedMotion
    );
    this.player.getAimAssist = (look, dx, dy, fireDrag) =>
      this._assistTouchLook(look, dx, dy, fireDrag);
    this._bindSettings();
    this._bindPause();
    this._bindCheat();
    this._checkInviteParam();
  }

  get tracers() {
    return this.fx.tracers;
  }

  set tracers(value) {
    this.fx.tracers = value;
  }

  get grenades() {
    return this.fx.grenades;
  }

  set grenades(value) {
    this.fx.grenades = value;
  }

  _emptyStats() {
    return { shots: 0, hits: 0, headshots: 0, damage: 0, kills: 0 };
  }

  /** Active opponent entity for single-target helpers & aim assist */
  get opponent() {
    if (this.mode !== 'online') return this.bot;
    for (const r of this.hostileRemotes()) if (r.alive) return r;
    return this.remote;
  }

  hostileRemotes() {
    const list = [];
    for (const r of this.remotes.values()) {
      if (this.onlineMode === 'teams' && r.team === this.myTeam) continue;
      list.push(r);
    }
    return list;
  }

  _bindCheat() {
    document.addEventListener('keydown', (event) => {
      if (!isFreezeCheatCombo(event)) return;
      if (this.state !== 'playing') return;
      if (this.mode !== 'ai' && this.mode !== 'online') return;
      event.preventDefault();
      this._toggleFreezeOpponent();
    });
    const tripleTap = createTripleTapDetector(1200);
    document.getElementById('scoreboard')?.addEventListener('pointerdown', () => {
      if (this.state !== 'playing') return;
      if (this.mode !== 'ai' && this.mode !== 'online') return;
      if (tripleTap()) this._toggleFreezeOpponent();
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
    for (const r of this.remotes.values()) r.setFrozen(false);
    this.player.setFrozen(false);
    document.body.classList.remove('frozen');
  }

  _onNetFreezeState(msg) {
    if (this.mode !== 'online') return;
    if (msg.target === 'other') {
      this._enemyFrozen = Boolean(msg.frozen);
      const ids = Array.isArray(msg.frozenIds) ? new Set(msg.frozenIds) : null;
      for (const r of this.remotes.values()) {
        if (ids ? ids.has(r.id) : this.onlineMode !== 'teams' || r.team !== this.myTeam) {
          r.setFrozen(this._enemyFrozen);
        }
      }
      this.audio.freeze(this._enemyFrozen);
    } else if (msg.target === 'self') {
      const frozen = Boolean(msg.frozen);
      this.player.setFrozen(frozen);
      if (frozen && this.ui.scope) this.ui.scope.hidden = true;
      document.body.classList.toggle('frozen', frozen);
      this.audio.freeze(frozen);
    }
  }

  _assistTouchLook(look, dx, dy, fireDrag) {
    const p = this.player;
    if (
      this.state !== 'playing' ||
      !p.touchActive ||
      p.weapon.type !== 'gun' ||
      this.settings.aimAssist === 'off'
    ) {
      return null;
    }
    const origin = this.camera.position;
    const targets = [];
    const pool = this.mode === 'range' ? this.practice.targets : this.mode === 'online' ? this.hostileRemotes() : [this.bot];
    for (const entity of pool) {
      if (!entity.alive || entity.mesh?.visible === false) continue;
      const point = entity.position.clone();
      point.y += 1.2;
      const x = point.x - origin.x;
      const y = point.y - origin.y;
      const z = point.z - origin.z;
      const distance = Math.hypot(x, y, z);
      if (distance < 0.5 || distance > Math.min(p.weapon.range, 42)) continue;
      targets.push({
        point,
        yaw: Math.atan2(-x, -z),
        pitch: Math.atan2(y, Math.hypot(x, z)),
      });
    }
    return assistLook({
      yaw: look.y,
      pitch: look.x,
      dx,
      dy,
      zoom: 1 + ((p.weapon.zoom || 1) - 1) * p.ads,
      level: this.settings.aimAssist,
      pull: p.aiming || p.shooting || fireDrag,
      targets,
      visible: (target) => this.hasLOS(origin, target.point, 0.02),
    });
  }

  _bindUI() {
    return {
      menu: document.getElementById('menu'),
      hud: document.getElementById('hud'),
      scoreYou: document.getElementById('score-you'),
      scoreEnemy: document.getElementById('score-enemy'),
      youName: document.querySelector('#scoreboard .you .name'),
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
      damageIndicator: document.getElementById('damage-indicator'),
      killFeed: document.getElementById('kill-feed'),
      damageLayer: document.getElementById('damage-layer'),
      roundBanner: document.getElementById('round-banner'),
      roundEnd: document.getElementById('round-end'),
      roundEndTitle: document.getElementById('round-end-title'),
      roundEndSub: document.getElementById('round-end-sub'),
      matchEnd: document.getElementById('match-end'),
      matchEndTitle: document.getElementById('match-end-title'),
      matchEndScore: document.getElementById('match-end-score'),
      matchEndStats: document.getElementById('match-end-stats'),
      pause: document.getElementById('pause'),
      pauseTitle: document.getElementById('pause-title'),
      resumeButton: document.getElementById('btn-resume'),
      abilityHint: document.getElementById('ability-hint'),
      lobbyStatus: document.getElementById('lobby-status'),
      roomCode: document.getElementById('room-code-display'),
      roomPlayers: document.getElementById('room-players'),
      copyInvite: document.getElementById('btn-copy-invite'),
      startOnline: document.getElementById('btn-start-online'),
      onlineMode: document.getElementById('online-mode'),
      onlineMap: document.getElementById('online-map'),
      joinInput: document.getElementById('join-code'),
      onlinePanel: document.getElementById('online-panel'),
      netStatus: document.getElementById('net-status'),
    };
  }

  _checkInviteParam() {
    try {
      const code = new URLSearchParams(window.location.search)
        .get('room')
        ?.trim()
        .toUpperCase();
      if (!code || !/^[A-Z0-9]{4}$/.test(code)) return;
      this.lobby?.selectOnlineTab?.();
      if (this.ui.joinInput) this.ui.joinInput.value = code;
      this.joinOnline();
    } catch {
      // Ignore malformed URL query
    }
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
      this.player.reducedMotion =
        this.settings.reducedMotion ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.camera.updateProjectionMatrix();
      this.adaptiveQuality.reset();
      this._applyRenderQuality();
      this.audio.setVolume(this.settings.volume);
      document.body.classList.toggle('reduced-motion', this.settings.reducedMotion);
    };

    for (const element of [
      sensitivity,
      aimAssist,
      volume,
      fov,
      effects,
      reducedMotion,
      autoQuality,
      showPerformance,
    ]) {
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
        this._perfElapsed = 0;
        this._perfFrames = 0;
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
      this.scene.traverse((object) => {
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) if (material) material.needsUpdate = true;
      });
    }
    const status = document.getElementById('quality-status');
    status.textContent = this.settings.autoQuality
      ? `Auto quality: ${['performance', 'balanced', 'preferred'][level]}`
      : `Manual quality: ${this.settings.effects}`;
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
    this.lobby = bindLobby(startAi);
    document.getElementById('btn-create').addEventListener('click', () => this.createOnline());
    document.getElementById('btn-join').addEventListener('click', () => this.joinOnline());
    this.ui.copyInvite?.addEventListener('click', () => this._copyInviteLink());
    this.ui.startOnline?.addEventListener('click', () => this._hostStartOnlineMatch());
    this.ui.onlineMode?.addEventListener('change', () => this._sendRoomConfig());
    this.ui.onlineMap?.addEventListener('change', () => this._sendRoomConfig());
    document.getElementById('btn-rematch').addEventListener('click', () => {
      if (this.mode === 'online') {
        if (this.net.role === 'host') {
          this.net.send({ type: 'rematch', mode: this.onlineMode });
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

  _sendRoomConfig() {
    if (!this.net.connected || this.net.role !== 'host') return;
    this.net.send({
      type: 'room_config',
      mode: this.ui.onlineMode?.value || 'teams',
      map: this.ui.onlineMap?.value || 'sunset',
    });
  }

  _copyInviteLink() {
    if (!this.net.code) return;
    const url = `${window.location.origin}${window.location.pathname}?room=${this.net.code}`;
    navigator.clipboard
      ?.writeText(url)
      .then(() => this._setLobbyStatus(`Copied invite link for ${this.net.code}`))
      .catch(() => this._setLobbyStatus(url));
  }

  _hostStartOnlineMatch() {
    if (!this.net.connected || this.net.role !== 'host') return;
    if (this.roomPlayers.length < 2) {
      this._setLobbyStatus('Need at least 2 players to start');
      return;
    }
    this.mode = 'online';
    const mapChoice = this.ui.onlineMap?.value || this.onlineMap;
    const payload = {
      type: 'match_start',
      mode: this.ui.onlineMode?.value || this.onlineMode,
    };
    if (mapChoice && mapChoice !== 'random') payload.map = mapChoice;
    this.net.send(payload);
    this.startMatch();
  }

  _syncRoomPlayers(players = [], meta = {}) {
    if (Array.isArray(players)) this.roomPlayers = players;
    if (meta.mode) this.onlineMode = meta.mode;
    if (meta.map) this.onlineMap = meta.map;
    const me = this.roomPlayers.find((p) => p.id === this.net.playerId);
    if (me) {
      this.myTeam = me.team;
      this.net.role = me.role;
    }

    const isHost = this.net.role === 'host';
    if (this.ui.onlineMode) {
      this.ui.onlineMode.value = this.onlineMode;
      this.ui.onlineMode.disabled = Boolean(this.net.code) && !isHost;
    }
    if (this.ui.onlineMap) {
      const displayMap = meta.mapSetting || this.ui.onlineMap.value;
      if (meta.mapSetting) {
        this.ui.onlineMap.value = displayMap;
        this.lobby?.updatePreview?.();
      }
      this.ui.onlineMap.disabled = Boolean(this.net.code) && !isHost;
    }

    if (this.ui.copyInvite) this.ui.copyInvite.hidden = !this.net.code;

    if (this.ui.roomPlayers) {
      const show = Boolean(this.net.code && this.roomPlayers.length > 0);
      this.ui.roomPlayers.classList.toggle('hidden', !show);
      if (show) {
        const countEl = document.createElement('span');
        countEl.className = 'room-players-count';
        countEl.textContent = `PLAYERS ${this.roomPlayers.length}/6 · ${this.onlineMode === 'ffa' ? 'FFA' : 'TEAMS'}`;
        const chips = this.roomPlayers.map((p) => {
          const el = document.createElement('span');
          const teamClass = this.onlineMode === 'teams' ? ` ${p.team}` : '';
          const hostClass = p.role === 'host' ? ' host' : '';
          const offClass = p.connected === false ? ' offline' : '';
          el.className = `player-chip${teamClass}${hostClass}${offClass}`;
          el.textContent = p.id === this.net.playerId ? `${p.name} (YOU)` : p.name;
          return el;
        });
        this.ui.roomPlayers.replaceChildren(countEl, ...chips);
      }
    }

    if (this.ui.startOnline) {
      this.ui.startOnline.classList.toggle('hidden', !isHost || !this.net.code);
      this.ui.startOnline.disabled = !isHost || this.roomPlayers.length < 2;
      this.ui.startOnline.textContent =
        this.roomPlayers.length >= 2
          ? `START MATCH (${this.roomPlayers.length}P)`
          : 'START MATCH (2+)';
    }

    if (this.mode === 'online' && this.net.playerId) {
      this._rebuildRemotes();
    }
  }

  _rebuildRemotes() {
    const activeIds = new Set();
    for (const p of this.roomPlayers) {
      if (p.id === this.net.playerId) continue;
      activeIds.add(p.id);
      const isTeammate = this.onlineMode === 'teams' && p.team === this.myTeam;
      const color = isTeammate ? 0x3b82f6 : 0xef4444;
      let r = this.remotes.get(p.id);
      if (!r || r.team !== p.team) {
        if (r) r.destroy();
        const mesh = createRivalMesh(color);
        this.scene.add(mesh);
        r = new RemotePlayer(mesh, {
          id: p.id,
          name: p.name,
          team: p.team,
        });
        this.remotes.set(p.id, r);
      } else {
        r.name = p.name;
      }
      if (typeof p.hp === 'number') r.hp = p.hp;
      if (typeof p.alive === 'boolean') {
        r.alive = p.alive;
        r.mesh.visible = p.alive;
      }
    }
    for (const [id, r] of this.remotes) {
      if (!activeIds.has(id)) {
        r.destroy();
        this.remotes.delete(id);
      }
    }
    const first = this.remotes.values().next().value;
    if (first) this.remote = first;
  }

  _clearRemotes() {
    for (const r of this.remotes.values()) r.destroy();
    this.remotes.clear();
    this.remote = new RemotePlayer(this.rivalMesh);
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
      this._syncRoomPlayers(msg.players || [], msg);
      this._setLobbyStatus(
        msg.role === 'host'
          ? `Room ${msg.code} — share code or link, click Start when ready (2–6 players).`
          : `Joined ${msg.code} — waiting for host to start…`
      );
    });

    this.net.on('room_update', (msg) => {
      this._syncRoomPlayers(msg.players || [], msg);
    });

    this.net.on('peer_joined', (msg) => {
      if (msg.players) this._syncRoomPlayers(msg.players);
      this._setLobbyStatus(
        this.net.role === 'host'
          ? `${this.roomPlayers.length}/6 players ready — click Start Match`
          : `${this.roomPlayers.length}/6 players — waiting for host…`
      );
    });

    this.net.on('match_start', (msg) => {
      if (this.net.role !== 'host') {
        this.mode = 'online';
        if (msg.mode) this.onlineMode = msg.mode;
        if (msg.map) this.onlineMap = msg.map;
        if (msg.players) this._syncRoomPlayers(msg.players, msg);
        this.startMatch();
      }
    });

    this.net.on('peer_left', (msg) => {
      if (msg.playerId && this.remotes.has(msg.playerId)) {
        this.remotes.get(msg.playerId).destroy();
        this.remotes.delete(msg.playerId);
      }
      if (msg.remaining < 2) {
        this._clearFreeze();
        this._setLobbyStatus('Rival disconnected');
        if (this.state === 'playing' || this.state === 'pause' || this.state === 'round_end') {
          this.showBanner('RIVAL LEFT');
          this._pendingT = setTimeout(() => this.toMenu(), 1500);
        }
      } else {
        this.showBanner('PLAYER LEFT');
      }
    });

    this.net.on('peer_reconnecting', (msg) => {
      if ((msg.connectedCount ?? 1) < 2) {
        this._pauseForNetwork('RIVAL RECONNECTING');
        this._setNetStatus('RIVAL RECONNECTING');
        this.showBanner('RIVAL RECONNECTING');
      }
    });

    this.net.on('peer_resumed', (msg) => {
      if (msg.players) this._syncRoomPlayers(msg.players);
      this._resumeAfterNetwork();
      this._setNetStatus(this.net.latency === null ? 'ONLINE' : `${this.net.latency} MS`);
      this.showBanner('PLAYER RECONNECTED');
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
      if (msg.players) this._syncRoomPlayers(msg.players, msg);
      if (msg.frozen) {
        const selfFrozen = Boolean(msg.frozen.self);
        const enemyFrozen = Boolean(msg.frozen.enemy);
        this._enemyFrozen = enemyFrozen;
        for (const r of this.hostileRemotes()) r.setFrozen(enemyFrozen);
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
      const target = (msg.fromId && this.remotes.get(msg.fromId)) || this.remote;
      target?.applyState(msg);
    });

    this.net.on('melee', (msg) => this._onNetMelee(msg));
    this.net.on('nade', (msg) => this._onNetNade(msg));
    this.net.on('damage', (msg) => this._onNetDamage(msg));
    this.net.on('damage_ack', (msg) => this._onNetDamageAck(msg));
    this.net.on('player_killed', (msg) => this._onNetPlayerKilled(msg));
    this.net.on('freeze_state', (msg) => this._onNetFreezeState(msg));
    this.net.on('shot_fx', (msg) => this._onNetShotFx(msg));
    this.net.on('round_sync', (msg) => this._applyRoundSpawns(msg));
    this.net.on('round_start', (msg) => this._onNetRoundStart(msg));
    this.net.on('round_result', (msg) => this._onNetRoundResult(msg));
    this.net.on('rematch', (msg) => {
      if (this.net.role !== 'host') {
        this.mode = 'online';
        if (msg.mode) this.onlineMode = msg.mode;
        if (msg.map) this.onlineMap = msg.map;
        if (msg.players) this._syncRoomPlayers(msg.players, msg);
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
      this.net.createRoom({
        mode: this.ui.onlineMode?.value || 'teams',
        map: this.ui.onlineMap?.value || 'sunset',
      });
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
    if (this._dmgDirT) {
      clearTimeout(this._dmgDirT);
      this._dmgDirT = null;
    }
    this.ui.damageIndicator?.classList.add('hidden');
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
    this._clearRemotes();
    this.roomPlayers = [];
    if (this.net.connected) this.net.leave();
    if (this.ui.copyInvite) this.ui.copyInvite.hidden = true;
    if (this.ui.roomPlayers) this.ui.roomPlayers.classList.add('hidden');
    if (this.ui.startOnline) this.ui.startOnline.classList.add('hidden');
    if (this.ui.onlineMode) this.ui.onlineMode.disabled = false;
    if (this.ui.onlineMap) this.ui.onlineMap.disabled = false;
    this.ui.menu.classList.remove('hidden');
    this.ui.hud.classList.add('hidden');
    this.ui.pause.classList.add('hidden');
    this.ui.matchEnd.classList.add('hidden');
    this.ui.roundEnd.classList.add('hidden');
    if (this.ui.roomCode) this.ui.roomCode.textContent = '----';
    this._setLobbyStatus('');
    this._setNetStatus('');
    this.rivalMesh.visible = true;
  }

  startMatch() {
    const aiMap = document.getElementById('ai-map').value;
    this.practice.group.visible = false;
    document.getElementById('range-panel').hidden = this.mode !== 'range';
    const chosenMap =
      this.mode === 'range'
        ? 'range'
        : this.mode === 'online'
          ? this.onlineMap || 'sunset'
          : aiMap === 'random'
            ? maps[Math.floor(Math.random() * maps.length)].id
            : aiMap;
    this.arena.select(chosenMap);
    this._focusPaused = false;
    this._clearFreeze();
    this._clearPending();
    this._networkPaused = false;
    this.matchStats = this._emptyStats();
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
    if (this.mode === 'online') {
      this.rivalMesh.visible = false;
      this._rebuildRemotes();
      if (this.ui.youName) {
        this.ui.youName.textContent =
          this.onlineMode === 'teams' ? this.myTeam.toUpperCase() : 'YOU';
      }
      if (this.ui.enemyName) {
        this.ui.enemyName.textContent =
          this.onlineMode === 'teams'
            ? this.myTeam === 'blue'
              ? 'RED'
              : 'BLUE'
            : 'LEAD';
      }
    } else {
      this.rivalMesh.visible = true;
      if (this.ui.youName) this.ui.youName.textContent = 'YOU';
      if (this.ui.enemyName) {
        this.ui.enemyName.textContent = this.aiDifficulty === 'easy' ? 'EASY' : 'HARD';
      }
    }
    if (this.mode === 'ai') {
      this.bot.setDifficulty(this.aiDifficulty);
      this.bot.vantageRoutes = getMap(this.arena.id).vantageRoutes;
    }
    this._updateScore();

    if (this.mode === 'online' && this.net.role === 'host') {
      this.startRound();
    } else if (this.mode === 'online' && this.net.role === 'guest') {
      this.state = 'playing';
    } else {
      this.startRound();
    }
  }

  _applyRoundSpawns(msg) {
    if (msg.map && msg.map !== this.arena.id) {
      this.onlineMap = msg.map;
      this.arena.select(msg.map);
    }
    if (msg.mode) this.onlineMode = msg.mode;
    if (msg.players) this._syncRoomPlayers(msg.players, msg);
    const mapData = getMap(this.arena.id);
    if (msg.spawns && this.net.playerId && Number.isInteger(msg.spawns[this.net.playerId])) {
      const [x, y, z] = getSpawnCoords(mapData, msg.spawns[this.net.playerId]);
      this.player.spawn(new THREE.Vector3(x, y, z));
    }
    for (const [id, r] of this.remotes) {
      if (msg.spawns && Number.isInteger(msg.spawns[id])) {
        const [x, y, z] = getSpawnCoords(mapData, msg.spawns[id]);
        r.spawn(new THREE.Vector3(x, y, z));
      }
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
    const pSpawn = swap ? this.arena.spawns.enemy.clone() : this.arena.spawns.player.clone();
    const eSpawn = swap ? this.arena.spawns.player.clone() : this.arena.spawns.enemy.clone();

    this.player.spawn(pSpawn);

    if (this.mode === 'online') {
      this.rivalMesh.visible = false;
      this._rebuildRemotes();
      if (this.net.role === 'host') {
        const payload = { type: 'round_start', round: this.round };
        const mapChoice = this.ui.onlineMap?.value;
        if (mapChoice && mapChoice !== 'random') payload.map = mapChoice;
        this.net.send(payload);
      }
    } else {
      this.rivalMesh.visible = true;
      this.bot.spawn(eSpawn, this.arena.id);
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
    const item = armoryItems.find((item) => item.key === key && item.slot !== 'skin');
    if (!item) return;
    this.player.loadout = createLoadout({
      ...this.player.armory,
      [item.slot]: item.isDefault ? null : key,
    });
    this.player.switchSlot(item.slot);
    this.player.setTouchActive(this.touchControls.supported);
    this._updateHUD();
    if (!this.touchControls.supported && this.state === 'pause') {
      this._focusPaused = false;
      this._requestInputLock();
    }
  }

  _onNetRoundStart(msg) {
    if (this.net.role === 'host') return;
    this._networkPaused = false;
    this._clearFreeze();
    this.mode = 'online';
    this.rivalMesh.visible = false;
    this.round = msg.round || this.round + 1;
    if (msg.mode) this.onlineMode = msg.mode;
    if (msg.map) {
      this.onlineMap = msg.map;
      this.arena.select(msg.map);
    }
    if (msg.players) this._syncRoomPlayers(msg.players, msg);
    if (msg.score) {
      this.score =
        this.onlineMode === 'teams' && this.myTeam === 'blue'
          ? { you: msg.score.you, enemy: msg.score.enemy }
          : { you: msg.score.enemy, enemy: msg.score.you };
    }
    this._updateScore();
    this.state = 'playing';
    this._clearProjectiles();
    this.clearTracers();

    this._applyRoundSpawns(msg);
    if (!msg.spawns) {
      const swap = this.round % 2 === 0;
      const pSpawn = swap ? this.arena.spawns.player.clone() : this.arena.spawns.enemy.clone();
      this.player.spawn(pSpawn);
    }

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

  showDamageDirection(attackerPos) {
    const el = this.ui.damageIndicator;
    if (!el || !attackerPos) return;
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    euler.setFromQuaternion(this.camera.quaternion);
    const angle = damageIndicatorAngle(euler.y, this.player.position, attackerPos);
    if (angle === null) return;
    el.style.setProperty('--dmg-angle', `${angle.toFixed(1)}deg`);
    el.classList.remove('hidden');
    clearTimeout(this._dmgDirT);
    this._dmgDirT = setTimeout(() => el.classList.add('hidden'), 520);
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

    if (!p.alive && this.mode === 'online' && this.state === 'playing') {
      this.ui.abilityHint.textContent = 'ELIMINATED · SPECTATING';
      this.ui.abilityHint.classList.remove('hidden');
    } else if (w.id === 'fists') {
      this.ui.abilityHint.textContent = 'FISTS · DOUBLE JUMP';
      this.ui.abilityHint.classList.remove('hidden');
    } else if (w.id === 'grenade') {
      this.ui.abilityHint.textContent =
        w.cd > 0 ? `GRENADE CD ${w.cd.toFixed(1)}s` : 'GRENADE READY';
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
    this.ui.crosshair.classList.toggle(
      'assisted',
      p.touchActive && p.assistUntil > performance.now()
    );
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
    if (!o || !Number.isFinite(o.x) || !Number.isFinite(o.y) || !Number.isFinite(o.z)) {
      return null;
    }
    return new THREE.Vector3(o.x, o.y, o.z);
  }

  _sendState() {
    if (this.mode !== 'online' || !this.net.connected || this.player.frozen) return;
    const euler = new THREE.Euler(0, 0, 0, 'YXZ');
    euler.setFromQuaternion(this.camera.quaternion);
    this.net.send({
      type: 'state',
      x: this.player.position.x,
      y: this.player.position.y,
      z: this.player.position.z,
      yaw: euler.y,
      slot: this.player.slot,
      sliding: this.player.sliding,
      weaponId: this.player.weapon.id,
      hp: this.player.hp,
      alive: this.player.alive,
    });
  }

  _onNetShotFx(msg) {
    const origin = this._vec(msg.origin);
    const dir = this._vec(msg.dir);
    const muzzle = msg.muzzle ? this._vec(msg.muzzle) : origin;
    if (!origin || !dir || !muzzle || dir.lengthSq() < 0.0001) return;
    this.fx.spawnTracer(origin, dir, msg.color || 0xef4444, msg.stopDist || 40, muzzle);
    if (msg.impact) {
      this.fx.spawnImpact(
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
    this.fx.grenades.push({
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
    if (msg.attackerPos) this.showDamageDirection(msg.attackerPos);
    this.audio.hurt();
  }

  _onNetDamageAck(msg) {
    if (msg.target !== 'other' || !Number.isFinite(msg.hp)) return;
    const remote = (msg.targetId && this.remotes.get(msg.targetId)) || this.remote;
    if (remote) {
      remote.hp = Math.max(0, Math.min(remote.maxHp, msg.hp));
      remote.alive = remote.hp > 0;
      remote.mesh.visible = remote.alive;
    }
    this.matchStats.hits++;
    if (msg.head) this.matchStats.headshots++;
    this.matchStats.damage += msg.damage || 0;
    if (msg.dead) {
      this.flashHitmarker(true);
      this.audio.hit(true);
    }
  }

  _onNetPlayerKilled(msg) {
    if (msg.killerId === this.net.playerId) this.matchStats.kills++;
    const isEnemyKill =
      msg.victimId === this.net.playerId ||
      (this.onlineMode === 'teams' && msg.victimTeam === this.myTeam);
    this.addKillFeed(
      msg.killerId === this.net.playerId ? 'YOU' : msg.killerName,
      msg.victimId === this.net.playerId ? 'YOU' : msg.victimName,
      msg.weapon,
      isEnemyKill
    );
  }

  _onNetRoundResult(msg) {
    if (msg.score) this.score = { ...msg.score };
    if (msg.players) this._syncRoomPlayers(msg.players, msg);
    this._applyRoundEnd(
      msg.winner === 'self',
      msg.weapon || 'UNKNOWN',
      this.score,
      msg.winnerName
    );
  }

  _updateSpectator(dt) {
    let target = null;
    for (const r of this.remotes.values()) {
      if (r.alive && (this.onlineMode !== 'teams' || r.team === this.myTeam)) {
        target = r;
        break;
      }
    }
    if (!target) {
      for (const r of this.remotes.values()) {
        if (r.alive) {
          target = r;
          break;
        }
      }
    }
    if (!target) return;
    const desired = target.position.clone().add(new THREE.Vector3(0, 4.2, 6));
    this.camera.position.lerp(desired, Math.min(1, 5 * dt));
    this.camera.lookAt(target.position.x, target.position.y + 1.3, target.position.z);
  }

  // ── Main loop ────────────────────────────────────────

  update(dt, now) {
    this.player.controls.pointerSpeed = this.player.frozen
      ? 0
      : this.settings.sensitivity /
        (1 + ((this.player.weapon.zoom || 1) - 1) * this.player.ads * 0.65);
    if (this.state !== 'playing') {
      this.fx.updateTracers(dt);
      if (this.mode === 'online') {
        for (const r of this.remotes.values()) r.update(dt);
      }
      return;
    }

    const pAct = this.player.update(dt, now, {
      onDoubleJump: () => this.showBanner('DOUBLE JUMP'),
    });
    this._handlePlayerEvents(pAct.events);

    this._stateAcc += dt;
    if (this._stateAcc >= 0.05) {
      this._stateAcc = 0;
      this._sendState();
    }

    if (this.mode === 'online') {
      for (const r of this.remotes.values()) r.update(dt);
      if (!this.player.alive) this._updateSpectator(dt);
      this._resolveLocalActionsOnline(pAct);
    } else if (this.mode === 'range') {
      this._resolvePractice(pAct, dt);
    } else {
      this._resolveAiMode(pAct, dt, now);
    }

    this._updateGrenades(dt);
    this.fx.updateTracers(dt);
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
      this.matchStats.shots++;
      this.audio.shoot(s.weaponId);
      const result = castShot(this.arena.colliders, s, this.bot);
      this.fx.spawnTracer(s.origin, s.dir, 0x67e8f9, result.stopDist, s.muzzle);
      this.fx.spawnImpact(result.point, result.hitTarget ? 0xf87171 : 0xfef3c7);
      if (result.hitTarget && this.bot.alive) {
        const dmg = Math.round(s.damage * (result.head ? s.headMult : 1));
        this.matchStats.hits++;
        if (result.head) this.matchStats.headshots++;
        this.matchStats.damage += dmg;
        const dead = this.bot.takeDamage(dmg);
        if (dead) this.matchStats.kills++;
        this.flashHitmarker(dead);
        this.audio.hit(dead);
        this.showDamageNumber(result.head, dmg);
        if (dead) this._onKill(true, s.weapon);
      }
    }

    if (pAct.melee && this.bot.alive) {
      this.audio.melee();
      if (meleeHit(this.arena.colliders, pAct.melee, this.bot)) {
        const dmg = pAct.melee.damage;
        this.matchStats.hits++;
        this.matchStats.damage += dmg;
        const dead = this.bot.takeDamage(dmg);
        if (dead) this.matchStats.kills++;
        this.flashHitmarker(dead);
        this.audio.hit(dead);
        this.showDamageNumber(false, dmg);
        if (dead) this._onKill(true, pAct.melee.weapon);
      }
    }

    for (const s of bAct.shots) {
      this.audio.shoot(s.weaponId || 'ar', true);
      const result = castShot(this.arena.colliders, s, this.player);
      this.fx.spawnTracer(s.origin, s.dir, 0xef4444, result.stopDist);
      this.fx.spawnImpact(result.point, result.hitTarget ? 0xf87171 : 0xfef3c7);
      if (result.hitTarget && this.player.alive) {
        const dmg = Math.round(s.damage * (result.head ? s.headMult : 1));
        const dead = this.player.takeDamage(dmg);
        this.hurtVignette();
        this.showDamageDirection(this.bot.position);
        this.audio.hurt();
        if (dead) this._onKill(false, s.weapon);
      }
    }

    if (bAct.melee && this.player.alive) {
      this.audio.melee(true);
      if (meleeHit(this.arena.colliders, bAct.melee, this.player)) {
        const dead = this.player.takeDamage(bAct.melee.damage);
        this.hurtVignette();
        this.showDamageDirection(this.bot.position);
        this.audio.hurt();
        if (dead) this._onKill(false, bAct.melee.weapon);
      }
    }

    for (const n of pAct.nades) {
      if (n.weaponId === 'rpg') this.audio.shoot('rpg');
      else this.audio.throw();
      this.fx.grenades.push({ ...n, age: 0, ownerIsMe: true });
    }
    for (const n of bAct.nades) {
      if (n.weaponId === 'rpg') this.audio.shoot('rpg', true);
      else this.audio.throw(true);
      this.fx.grenades.push({ ...n, age: 0, ownerIsMe: false });
    }
  }

  _resolvePractice(actions, dt) {
    this.practice.update(dt);
    for (const shot of actions.shots) {
      this.practice.shots++;
      const result = castShot(this.arena.colliders, shot, this.practice.targets);
      this.audio.shoot(shot.weaponId);
      this.fx.spawnTracer(shot.origin, shot.dir, 0x67e8f9, result.stopDist, shot.muzzle);
      this.fx.spawnImpact(result.point, result.hitTarget ? 0xff9b88 : 0xfef3c7);
      const damage = Math.round(shot.damage * (result.head ? shot.headMult : 1));
      this.practice.record(result.target, damage, result.head);
      if (result.target) {
        this.flashHitmarker(false);
        this.audio.hit();
        this.showDamageNumber(result.head, damage);
      }
    }
    if (actions.melee) {
      this.practice.shots++;
      this.audio.melee();
      const target = meleeHit(this.arena.colliders, actions.melee, this.practice.targets);
      this.practice.record(target, actions.melee.damage);
      if (target) {
        this.flashHitmarker(false);
        this.showDamageNumber(false, actions.melee.damage);
      }
    }
    for (const n of actions.nades) {
      this.practice.shots++;
      this.practice.started = true;
      this.audio.shoot(n.weaponId);
      this.fx.grenades.push({ ...n, age: 0, ownerIsMe: true });
    }
    document.getElementById('range-stats').textContent = this.practice.summary;
  }

  _resolveLocalActionsOnline(pAct) {
    const targets = this.hostileRemotes();

    for (const s of pAct.shots) {
      this.matchStats.shots++;
      const eventId = this._nextEventId('shot');
      this.audio.shoot(s.weaponId);
      const result = castShot(this.arena.colliders, s, targets);
      this.fx.spawnTracer(s.origin, s.dir, 0x67e8f9, result.stopDist, s.muzzle);
      this.fx.spawnImpact(result.point, result.hitTarget ? 0xf87171 : 0xfef3c7);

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

      if (result.hitTarget && result.target?.alive) {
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
          targetId: result.target.id,
        });
      }
    }

    if (pAct.melee) {
      const eventId = this._nextEventId('melee');
      this.audio.melee();
      const hitTarget = meleeHit(this.arena.colliders, pAct.melee, targets);
      if (hitTarget) {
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
          targetId: hitTarget.id,
        });
      }
    }

    for (const n of pAct.nades) {
      const eventId = this._nextEventId(n.kind === 'rocket' ? 'rocket' : 'nade');
      if (n.weaponId === 'rpg') this.audio.shoot('rpg');
      else this.audio.throw();
      this.fx.grenades.push({ ...n, age: 0, ownerIsMe: true, eventId });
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

  hasLOS(from, to, epsilon = 0.15) {
    return hasLOS(this.arena.colliders, from, to, epsilon);
  }

  clearTracers() {
    this.fx.clearTracers();
  }

  _clearProjectiles() {
    this.fx.clearProjectiles();
  }

  _updateGrenades(dt) {
    const grenades = this.fx.grenades;
    for (let i = grenades.length - 1; i >= 0; i--) {
      const g = grenades[i];
      g.age += dt;
      g.vel.y -= (g.gravity ?? 18) * dt;
      const previous = g.pos.clone();
      const next = g.pos.clone().add(g.vel.clone().multiplyScalar(dt));
      let impacted = false;

      if (g.impact) {
        const targets =
          this.mode === 'range'
            ? this.practice.targets
            : this.mode === 'online'
              ? g.ownerIsMe
                ? this.hostileRemotes()
                : [this.player]
              : [g.ownerIsMe ? this.bot : this.player];
        const impactPoint = projectileImpact(
          this.arena.colliders,
          g,
          previous,
          next,
          targets
        );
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

      if (g.kind === 'rocket') {
        g.trailT = (g.trailT || 0) + dt;
        const trailInterval =
          this.effectsQuality === 'low' || this.settings.reducedMotion ? 0.05 : 0;
        if (g.trailT >= trailInterval) {
          this.fx.spawnRocketTrail(previous, g.pos, g.color);
          g.trailT = 0;
        }
      }

      if (!g.mesh) {
        g.mesh = this.fx.acquireProjectile(
          g.kind,
          g.color ?? 0x4ade80,
          g.radius || (g.kind === 'rocket' ? 0.18 : 0.15)
        );
      }
      g.mesh.position.copy(g.pos);
      if (g.kind === 'rocket' && g.vel.lengthSq() > 0.001) {
        g.mesh.quaternion.setFromUnitVectors(
          this.fx._up,
          g.vel.clone().normalize()
        );
      }

      if (impacted || g.age >= g.fuse) {
        this._explode(g);
        this.fx.releaseProjectile(g.mesh, g.kind);
        grenades.splice(i, 1);
      }
    }
  }

  _explode(g) {
    this.fx.spawnExplosion(g, (from, to, eps) => this.hasLOS(from, to, eps));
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

    const applyTo = (ent, isMe) => {
      if (this.state !== 'playing' && this.state !== 'pause') return;
      if (!ent?.alive) return;
      const chest = ent.position.clone().add(new THREE.Vector3(0, 1, 0));
      const d = chest.distanceTo(g.pos);
      if (d >= g.splash) return;
      if (!this.hasLOS(g.pos, chest, 0.25)) return;
      const falloff = 1 - d / g.splash;
      const dmg = Math.round(g.damage * falloff);
      if (dmg < 5) return;

      if (this.mode === 'online') {
        if (!g.ownerIsMe) return;
        if (isMe) {
          this.player.takeDamage(dmg);
          this.hurtVignette();
          this.showDamageDirection(g.pos);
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
            targetId: ent.id,
          });
        }
        return;
      }

      const dead = ent.takeDamage(dmg);
      if (isMe) {
        this.hurtVignette();
        this.showDamageDirection(g.pos);
        this.audio.hurt();
        if (dead) this._onKill(false, g.weapon);
      } else {
        this.matchStats.hits++;
        this.matchStats.damage += dmg;
        if (dead) this.matchStats.kills++;
        this.flashHitmarker(dead);
        this.showDamageNumber(false, dmg);
        if (dead) this._onKill(true, g.weapon);
      }
    };

    if (this.mode === 'online') {
      applyTo(this.player, true);
      for (const r of this.hostileRemotes()) applyTo(r, false);
    } else {
      applyTo(this.player, true);
      applyTo(this.bot, false);
    }
  }

  _onKill(playerWonRound, weapon) {
    if (this.state !== 'playing' && this.state !== 'pause') return;
    if (this.mode === 'online') return;

    if (playerWonRound) this.score.you++;
    else this.score.enemy++;

    this._applyRoundEnd(playerWonRound, weapon, this.score);
  }

  _applyRoundEnd(playerWonRound, weapon, score, winnerName = null) {
    if (this.state !== 'playing' && this.state !== 'pause') return;
    this._clearFreeze();
    if (playerWonRound) this.rewardRoundWin();
    this.state = 'round_end';
    this._disableTouchGameplay();
    this.ui.pause.classList.add('hidden');

    if (score && score.you !== undefined) {
      this.score = { you: score.you, enemy: score.enemy };
    }

    if (this.mode !== 'online') {
      if (playerWonRound) this.addKillFeed('YOU', 'RIVAL', weapon, false);
      else this.addKillFeed('RIVAL', 'YOU', weapon, true);
    }

    if (playerWonRound) {
      this.ui.roundEndTitle.textContent =
        this.mode === 'online' ? 'ROUND WON' : 'ELIMINATED';
      this.ui.roundEndTitle.classList.remove('defeat');
      this.ui.roundEndSub.textContent = 'You won the round · +50 CR';
    } else {
      this.ui.roundEndTitle.textContent =
        this.mode === 'online' && winnerName ? `${winnerName} WINS` : 'YOU DIED';
      this.ui.roundEndTitle.classList.add('defeat');
      this.ui.roundEndSub.textContent =
        this.onlineMode === 'teams' && this.mode === 'online'
          ? 'Enemy team won the round'
          : 'Rival won the round';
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
          if (this.net.role === 'host') this.startRound();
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
    if (this.ui.matchEndStats) {
      this.ui.matchEndStats.textContent = formatMatchStats(this.matchStats);
    }
  }
}
