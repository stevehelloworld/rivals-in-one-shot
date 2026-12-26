/**
 * RIVALS online duel & multiplayer server (up to 6 players, teams or FFA)
 * Serves static files + WebSocket rooms on one port.
 *
 * Local:  npm start  →  http://localhost:8770
 * Railway: binds 0.0.0.0 + process.env.PORT
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { sanitizeRelayMessage, VALID_MODES, VALID_MAPS } = require('./server/protocol');

const PORT = Number(process.env.PORT || process.env.RAILWAY_PORT || 8770);
const HOST = '0.0.0.0';
const ROOT = path.resolve(__dirname);
const BUILD =
  process.env.RAILWAY_GIT_COMMIT_SHA?.slice(0, 12) ||
  process.env.GIT_COMMIT_SHA?.slice(0, 12) ||
  'multiplayer-6p-2026-12-26';
const RECONNECT_GRACE_MS = 15_000;
const MAX_MESSAGES_PER_SECOND = 120;
const MAX_PLAYERS = 6;
const MAP_LIST = [...VALID_MAPS];

const MIN_FIRE_INTERVAL_MS = {
  smg: 45,
  ar: 65,
  lmg: 75,
  handgun: 110,
  marksman: 200,
  fists: 220,
  revolver: 280,
  grenade: 300,
  rpg: 500,
  shotgun: 520,
  sniper: 750,
};
const SHOTGUN_BURST_MAX = 6;
const SHOTGUN_BURST_WINDOW_MS = 80;

const MAX_EVENT_DAMAGE = {
  smg: 10,
  shotgun: 12,
  marksman: 48,
  sniper: 104,
  lmg: 14,
  revolver: 57,
  ar: 15,
  handgun: 27,
  fists: 30,
  grenade: 75,
  rpg: 100,
};

console.log('[boot] node', process.version);
console.log('[boot] PORT=', PORT, 'HOST=', HOST);
console.log('[boot] ROOT=', ROOT);
console.log('[boot] BUILD=', BUILD);
console.log('[boot] files=', {
  index: fs.existsSync(path.join(ROOT, 'index.html')),
  main: fs.existsSync(path.join(ROOT, 'js', 'main.js')),
  package: fs.existsSync(path.join(ROOT, 'package.json')),
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

function send(res, status, body, type = 'text/plain; charset=utf-8', headOnly = false) {
  res.writeHead(status, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': status === 200 ? 'public, max-age=0, must-revalidate' : 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  });
  res.end(headOnly ? undefined : body);
}

function sendFile(res, filePath, headOnly = false) {
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      send(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    fs.readFile(filePath, (readErr, data) => {
      if (readErr) {
        send(res, 500, 'Server error');
        return;
      }
      send(res, 200, data, type, headOnly);
    });
  });
}

function resolvePublicPath(urlPath) {
  let p = decodeURIComponent(urlPath.split('?')[0] || '/');
  if (p === '/' || p === '') p = '/index.html';
  const relative = p.replace(/^\/+/, '');
  if (
    relative.split('/').some((segment) => segment.startsWith('.')) ||
    /^(PRODUCT|DESIGN|ANALYSIS)\.md$/i.test(relative)
  ) {
    return null;
  }
  const resolved = path.resolve(ROOT, relative);
  const rootWithSep = ROOT.endsWith(path.sep) ? ROOT : ROOT + path.sep;
  if (resolved !== ROOT && !resolved.startsWith(rootWithSep)) return null;
  return resolved;
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    res.end();
    return;
  }

  const urlPath = req.url || '/';
  if (urlPath === '/health' || urlPath === '/healthz') {
    send(
      res,
      200,
      JSON.stringify({ ok: true, service: 'rivals', build: BUILD }),
      'application/json',
      req.method === 'HEAD'
    );
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    send(res, 405, 'Method not allowed');
    return;
  }

  const filePath = resolvePublicPath(urlPath);
  if (!filePath) {
    send(res, 403, 'Forbidden');
    return;
  }
  sendFile(res, filePath, req.method === 'HEAD');
});

const allowedOrigins = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)
);

const wss = new WebSocketServer({
  server,
  maxPayload: 16 * 1024,
  verifyClient: ({ origin, req }, done) => {
    if (!origin) {
      done(true);
      return;
    }
    if (allowedOrigins.size > 0) {
      done(allowedOrigins.has(origin), allowedOrigins.has(origin) ? 101 : 403);
      return;
    }
    try {
      const originUrl = new URL(origin);
      const requestHost = String(req.headers.host || '').split(':')[0];
      done(originUrl.hostname === requestHost, originUrl.hostname === requestHost ? 101 : 403);
    } catch {
      done(false, 403);
    }
  },
});

/** @type {Map<string, object>} */
const rooms = new Map();

function codeGen() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 4; i++) c += chars[(Math.random() * chars.length) | 0];
  return c;
}

function sendWs(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function makeToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function pickRandomMap() {
  return MAP_LIST[Math.floor(Math.random() * MAP_LIST.length)] || 'sunset';
}

function pickBalancedTeam(room) {
  let blue = 0;
  let red = 0;
  for (const p of room.players.values()) {
    if (p.team === 'blue') blue++;
    else red++;
  }
  return blue <= red ? 'blue' : 'red';
}

function serializePlayers(room) {
  return [...room.players.values()].map((p) => ({
    id: p.id,
    role: p.role,
    name: p.name,
    team: p.team,
    connected: Boolean(p.ws),
    hp: p.hp,
    alive: p.alive,
    score: p.score,
    frozen: Boolean(p.frozen),
  }));
}

function connectedCount(room) {
  let count = 0;
  for (const p of room.players.values()) if (p.ws) count++;
  return count;
}

function broadcastRoom(room, msg, excludeId = null) {
  for (const p of room.players.values()) {
    if (excludeId && p.id === excludeId) continue;
    sendWs(p.ws, msg);
  }
}

function broadcastRoomUpdate(room) {
  broadcastRoom(room, {
    type: 'room_update',
    code: room.code,
    hostId: room.hostId,
    mode: room.mode,
    map: room.map,
    mapSetting: room.mapSetting,
    maxPlayers: room.maxPlayers,
    state: room.state,
    players: serializePlayers(room),
  });
}

function scoreForPlayer(room, player) {
  if (room.mode === 'teams') {
    const enemyTeam = player.team === 'blue' ? 'red' : 'blue';
    return {
      you: room.teamScore[player.team],
      enemy: room.teamScore[enemyTeam],
    };
  }
  const otherScores = [];
  for (const p of room.players.values()) {
    if (p.id !== player.id) otherScores.push(p.score);
  }
  return {
    you: player.score,
    enemy: otherScores.length ? Math.max(...otherScores) : 0,
  };
}

function computeRoundSpawns(room) {
  const spawns = {};
  if (room.mode === 'teams') {
    const swap = room.round % 2 === 0;
    const blueSlots = swap ? [1, 3, 5] : [0, 2, 4];
    const redSlots = swap ? [0, 2, 4] : [1, 3, 5];
    let bi = 0;
    let ri = 0;
    for (const p of room.players.values()) {
      if (p.team === 'blue') spawns[p.id] = blueSlots[bi++ % blueSlots.length];
      else spawns[p.id] = redSlots[ri++ % redSlots.length];
    }
  } else {
    let i = 0;
    for (const p of room.players.values()) {
      spawns[p.id] = (i + Math.max(0, room.round - 1)) % MAX_PLAYERS;
      i++;
    }
  }
  return spawns;
}

function resetPlayersForRound(room) {
  for (const p of room.players.values()) {
    p.hp = 100;
    p.alive = true;
    p.frozen = false;
    p.events.clear();
    p.fireGate.clear();
  }
}

function resetRoomForMatch(room) {
  room.teamScore.blue = 0;
  room.teamScore.red = 0;
  room.round = 0;
  room.state = 'waiting';
  for (const p of room.players.values()) {
    p.score = 0;
    p.hp = 100;
    p.alive = true;
    p.frozen = false;
    p.events.clear();
    p.fireGate.clear();
  }
}

function deleteRoomIfEmpty(code, room) {
  if (room.players.size === 0) rooms.delete(code);
}

function promoteHostIfNeeded(room, removedId) {
  if (room.hostId !== removedId) return;
  const next = room.players.values().next().value;
  if (!next) {
    room.hostId = null;
    return;
  }
  next.role = 'host';
  room.hostId = next.id;
  if (next.ws) next.ws.role = 'host';
}

function removePlayerPermanently(code, room, playerId) {
  const player = room.players.get(playerId);
  if (!player) return;
  if (player.timer) {
    clearTimeout(player.timer);
    player.timer = null;
  }
  const victimTeam = player.team;
  room.players.delete(playerId);
  if (room.players.size === 0) {
    deleteRoomIfEmpty(code, room);
    return;
  }
  promoteHostIfNeeded(room, playerId);
  broadcastRoom(room, {
    type: 'peer_left',
    playerId,
    remaining: room.players.size,
    hostId: room.hostId,
  });
  broadcastRoomUpdate(room);
  if (room.state === 'playing' && room.players.size >= 2) {
    checkRoundEnd(room, 'LEFT', null, victimTeam);
  }
}

function cleanup(ws, immediate = false) {
  const code = ws.roomCode;
  const playerId = ws.playerId;
  if (!code || !playerId) return;
  const room = rooms.get(code);
  if (!room) return;
  const player = room.players.get(playerId);
  if (!player || player.ws !== ws) return;

  player.ws = null;
  ws.roomCode = null;
  ws.playerId = null;
  ws.role = null;

  if (player.timer) {
    clearTimeout(player.timer);
    player.timer = null;
  }

  if (immediate) {
    removePlayerPermanently(code, room, playerId);
  } else {
    broadcastRoom(
      room,
      {
        type: 'peer_reconnecting',
        playerId,
        connectedCount: connectedCount(room),
      },
      playerId
    );
    broadcastRoomUpdate(room);
    player.timer = setTimeout(() => {
      const current = rooms.get(code);
      if (!current) return;
      const p = current.players.get(playerId);
      if (!p || p.ws) return;
      removePlayerPermanently(code, current, playerId);
    }, RECONNECT_GRACE_MS);
  }
}

function resumeRoom(ws, msg) {
  const code = String(msg.code || '').trim().toUpperCase();
  const token = typeof msg.token === 'string' ? msg.token : '';
  const requestedId = typeof msg.playerId === 'string' ? msg.playerId : null;
  const requestedRole = msg.role === 'host' || msg.role === 'guest' ? msg.role : null;
  const room = rooms.get(code);
  if (!room || !token) {
    sendWs(ws, { type: 'resume_failed' });
    return false;
  }

  let player = null;
  for (const p of room.players.values()) {
    if (p.token !== token || p.ws) continue;
    if (requestedId && p.id !== requestedId) continue;
    if (!requestedId && requestedRole && p.role !== requestedRole) continue;
    player = p;
    break;
  }
  if (!player) {
    sendWs(ws, { type: 'resume_failed' });
    return false;
  }

  if (player.timer) {
    clearTimeout(player.timer);
    player.timer = null;
  }
  player.ws = ws;
  ws.roomCode = code;
  ws.playerId = player.id;
  ws.role = player.role;

  let enemyFrozen = false;
  for (const other of room.players.values()) {
    if (other.id === player.id || !other.frozen) continue;
    if (room.mode !== 'teams' || other.team !== player.team) {
      enemyFrozen = true;
      break;
    }
  }

  sendWs(ws, {
    type: 'resumed',
    code,
    role: player.role,
    playerId: player.id,
    token: player.token,
    round: room.round,
    state: room.state,
    mode: room.mode,
    map: room.map,
    hp: player.hp,
    alive: player.alive,
    score: scoreForPlayer(room, player),
    frozen: {
      self: Boolean(player.frozen),
      enemy: enemyFrozen,
    },
    players: serializePlayers(room),
    peerReady: connectedCount(room) >= 2,
  });

  broadcastRoom(
    room,
    {
      type: 'peer_resumed',
      playerId: player.id,
      players: serializePlayers(room),
    },
    player.id
  );
  broadcastRoomUpdate(room);
  return true;
}

function checkRoundEnd(room, weapon, killerId = null, lastVictimTeam = null) {
  if (room.state !== 'playing') return;

  if (room.mode === 'teams') {
    let blueAlive = 0;
    let redAlive = 0;
    for (const p of room.players.values()) {
      if (!p.alive) continue;
      if (p.team === 'blue') blueAlive++;
      else redAlive++;
    }
    if (blueAlive > 0 && redAlive > 0) return;
    const winnerTeam =
      blueAlive > 0
        ? 'blue'
        : redAlive > 0
          ? 'red'
          : lastVictimTeam === 'blue'
            ? 'red'
            : 'blue';
    room.state = 'round_end';
    for (const p of room.players.values()) p.frozen = false;
    room.teamScore[winnerTeam]++;
    const players = serializePlayers(room);
    for (const p of room.players.values()) {
      sendWs(p.ws, {
        type: 'round_result',
        mode: 'teams',
        winnerTeam,
        winner: p.team === winnerTeam ? 'self' : 'other',
        weapon,
        score: scoreForPlayer(room, p),
        players,
      });
    }
    return;
  }

  // FFA mode
  const alive = [];
  for (const p of room.players.values()) {
    if (p.alive) alive.push(p);
  }
  if (alive.length > 1) return;
  const winner = alive[0] || (killerId ? room.players.get(killerId) : null);
  room.state = 'round_end';
  for (const p of room.players.values()) p.frozen = false;
  if (winner) winner.score++;
  const players = serializePlayers(room);
  for (const p of room.players.values()) {
    sendWs(p.ws, {
      type: 'round_result',
      mode: 'ffa',
      winnerId: winner?.id || null,
      winnerName: winner?.name || 'RIVAL',
      winner: Boolean(winner && p.id === winner.id) ? 'self' : 'other',
      weapon,
      score: scoreForPlayer(room, p),
      players,
    });
  }
}

function pruneEvents(events, now = Date.now()) {
  for (const [id, event] of events) {
    if (event.expiresAt <= now) events.delete(id);
  }
}

function allowCombatAction(player, weaponId, now = Date.now()) {
  const gate = player.fireGate;
  const prev = gate.get(weaponId);
  if (weaponId === 'shotgun') {
    if (prev && now - prev.at <= SHOTGUN_BURST_WINDOW_MS) {
      if (prev.count < SHOTGUN_BURST_MAX) {
        prev.count++;
        return true;
      }
      return false;
    }
    if (prev && now - prev.at < MIN_FIRE_INTERVAL_MS.shotgun) return false;
    gate.set(weaponId, { at: now, count: 1 });
    return true;
  }
  const minInterval = MIN_FIRE_INTERVAL_MS[weaponId] || 50;
  if (prev && now - prev.at < minInterval) return false;
  gate.set(weaponId, { at: now, count: 1 });
  return true;
}

function rememberCombatEvent(player, msg) {
  const events = player.events;
  const now = Date.now();
  pruneEvents(events, now);
  const projectile = msg.type === 'nade';
  events.set(msg.eventId, {
    weaponId: msg.weaponId,
    projectile,
    expiresAt: now + (projectile ? 10_000 : 1500),
    targets: new Set(),
  });
  while (events.size > 128) {
    events.delete(events.keys().next().value);
  }
}

function validateDamageEvent(player, msg, targetId) {
  const events = player.events;
  pruneEvents(events);
  const event = events.get(msg.eventId);
  if (!event || event.weaponId !== msg.weaponId) return false;
  if (player.frozen && !event.projectile) return false;
  if (msg.target === 'self' && !event.projectile) return false;
  if (event.targets.has(targetId)) return false;
  const maxDamage = MAX_EVENT_DAMAGE[msg.weaponId] || 0;
  if (msg.damage > maxDamage + 0.01) return false;
  event.targets.add(targetId);
  if (!event.projectile || event.targets.size >= MAX_PLAYERS) events.delete(msg.eventId);
  return true;
}

function resolveDamageTarget(room, attacker, msg) {
  if (msg.target === 'self') return attacker;
  if (msg.targetId) return room.players.get(msg.targetId) || null;
  if (room.players.size === 2) {
    for (const p of room.players.values()) {
      if (p.id !== attacker.id) return p;
    }
  }
  return null;
}

function applyDamage(room, ws, msg) {
  if (room.state !== 'playing') return;
  const attacker = room.players.get(ws.playerId);
  if (!attacker) return;
  const targetPlayer = resolveDamageTarget(room, attacker, msg);
  if (!targetPlayer || !targetPlayer.alive) return;
  if (
    room.mode === 'teams' &&
    targetPlayer.id !== attacker.id &&
    targetPlayer.team === attacker.team
  ) {
    sendWs(ws, { type: 'error', message: 'Friendly fire disabled' });
    return;
  }
  if (!validateDamageEvent(attacker, msg, targetPlayer.id)) {
    sendWs(ws, { type: 'error', message: 'Rejected damage event' });
    return;
  }

  const damage = Math.min(targetPlayer.hp, msg.damage);
  targetPlayer.hp = Math.max(0, targetPlayer.hp - damage);
  const dead = targetPlayer.hp === 0;
  if (dead) targetPlayer.alive = false;

  const attackerPos = attacker.lastState
    ? {
        x: attacker.lastState.x,
        y: attacker.lastState.y,
        z: attacker.lastState.z,
      }
    : null;

  sendWs(targetPlayer.ws, {
    type: 'damage',
    damage,
    hp: targetPlayer.hp,
    dead,
    head: msg.head,
    weapon: msg.weapon,
    weaponId: msg.weaponId,
    eventId: msg.eventId,
    fromId: attacker.id,
    attackerPos,
  });
  sendWs(ws, {
    type: 'damage_ack',
    damage,
    hp: targetPlayer.hp,
    dead,
    target: msg.target,
    targetId: targetPlayer.id,
    head: msg.head,
    weapon: msg.weapon,
    weaponId: msg.weaponId,
    eventId: msg.eventId,
  });
  if (dead) {
    broadcastRoom(room, {
      type: 'player_killed',
      killerId: attacker.id,
      killerName: attacker.name,
      victimId: targetPlayer.id,
      victimName: targetPlayer.name,
      weapon: msg.weapon,
      killerTeam: attacker.team,
      victimTeam: targetPlayer.team,
    });
    checkRoundEnd(room, msg.weapon, attacker.id, targetPlayer.team);
  }
}

wss.on('connection', (ws) => {
  ws.roomCode = null;
  ws.playerId = null;
  ws.role = null;
  ws.isAlive = true;
  ws.rateWindowAt = Date.now();
  ws.rateCount = 0;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - ws.rateWindowAt >= 1000) {
      ws.rateWindowAt = now;
      ws.rateCount = 0;
    }
    ws.rateCount++;
    if (ws.rateCount > MAX_MESSAGES_PER_SECOND) {
      ws.close(1008, 'Rate limit exceeded');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;

    if (msg.type === 'ping') {
      const ts = Number.isFinite(msg.ts) ? msg.ts : 0;
      sendWs(ws, { type: 'pong', ts });
      return;
    }

    if (msg.type === 'resume') {
      resumeRoom(ws, msg);
      return;
    }

    if (msg.type === 'create') {
      cleanup(ws, true);
      let code;
      do {
        code = codeGen();
      } while (rooms.has(code));
      const token = makeToken();
      const mode = VALID_MODES.has(msg.mode) ? msg.mode : 'teams';
      const mapSetting =
        VALID_MAPS.has(msg.map) || msg.map === 'random' ? msg.map : 'sunset';
      const resolvedMap = mapSetting === 'random' ? pickRandomMap() : mapSetting;
      const hostPlayer = {
        id: 'p1',
        role: 'host',
        name: 'HOST',
        team: 'blue',
        ws,
        token,
        timer: null,
        hp: 100,
        alive: true,
        frozen: false,
        lastState: null,
        score: 0,
        events: new Map(),
        fireGate: new Map(),
      };
      const players = new Map([['p1', hostPlayer]]);
      const room = {
        code,
        hostId: 'p1',
        mode,
        map: resolvedMap,
        mapSetting,
        maxPlayers: MAX_PLAYERS,
        nextPlayerNum: 2,
        players,
        teamScore: { blue: 0, red: 0 },
        round: 0,
        state: 'waiting',
      };
      rooms.set(code, room);
      ws.roomCode = code;
      ws.playerId = 'p1';
      ws.role = 'host';
      sendWs(ws, {
        type: 'room',
        code,
        role: 'host',
        playerId: 'p1',
        token,
        mode: room.mode,
        map: room.map,
        mapSetting: room.mapSetting,
        maxPlayers: MAX_PLAYERS,
        players: serializePlayers(room),
      });
      return;
    }

    if (msg.type === 'join') {
      const code = String(msg.code || '')
        .trim()
        .toUpperCase();
      const room = rooms.get(code);
      if (!room) {
        sendWs(ws, { type: 'error', message: 'Room not found' });
        return;
      }
      if (room.players.size >= MAX_PLAYERS) {
        sendWs(ws, { type: 'error', message: 'Room full' });
        return;
      }
      if (room.state !== 'waiting') {
        sendWs(ws, { type: 'error', message: 'Match already in progress' });
        return;
      }
      if (ws.roomCode === code) {
        sendWs(ws, { type: 'error', message: 'Already in room' });
        return;
      }
      cleanup(ws, true);
      const token = makeToken();
      const num = room.nextPlayerNum++;
      const id = `p${num}`;
      const team = pickBalancedTeam(room);
      const guestPlayer = {
        id,
        role: 'guest',
        name: `P${num}`,
        team,
        ws,
        token,
        timer: null,
        hp: 100,
        alive: true,
        frozen: false,
        lastState: null,
        score: 0,
        events: new Map(),
        fireGate: new Map(),
      };
      room.players.set(id, guestPlayer);
      ws.roomCode = code;
      ws.playerId = id;
      ws.role = 'guest';
      const serialized = serializePlayers(room);
      sendWs(ws, {
        type: 'room',
        code,
        role: 'guest',
        playerId: id,
        token,
        mode: room.mode,
        map: room.map,
        mapSetting: room.mapSetting,
        maxPlayers: MAX_PLAYERS,
        players: serialized,
      });
      broadcastRoomUpdate(room);
      broadcastRoom(room, { type: 'peer_joined', playerId: id, players: serialized });
      return;
    }

    if (msg.type === 'leave') {
      cleanup(ws, true);
      return;
    }

    if (!ws.roomCode || !ws.playerId) return;
    const room = rooms.get(ws.roomCode);
    if (!room) return;
    const player = room.players.get(ws.playerId);
    if (!player) return;

    const out = sanitizeRelayMessage(msg);
    if (!out) {
      sendWs(ws, { type: 'error', message: 'Invalid game packet' });
      return;
    }

    if (out.type === 'room_config') {
      if (ws.playerId !== room.hostId || room.state !== 'waiting') return;
      if (out.mode) room.mode = out.mode;
      if (out.map) {
        room.mapSetting = out.map;
        if (out.map !== 'random') room.map = out.map;
      }
      broadcastRoomUpdate(room);
      return;
    }

    if (out.type === 'match_start' || out.type === 'rematch') {
      if (ws.playerId !== room.hostId) return;
      if (room.players.size < 2) {
        sendWs(ws, { type: 'error', message: 'Need at least 2 players to start' });
        return;
      }
      if (out.mode) room.mode = out.mode;
      if (out.map) {
        room.mapSetting = out.map;
        room.map = out.map;
      } else if (room.mapSetting === 'random') {
        room.map = pickRandomMap();
      }
      resetRoomForMatch(room);
      broadcastRoom(
        room,
        {
          ...out,
          mode: room.mode,
          map: room.map,
          players: serializePlayers(room),
          from: ws.role,
          fromId: ws.playerId,
        },
        ws.playerId
      );
      return;
    }

    if (out.type === 'round_start') {
      if (ws.playerId !== room.hostId) return;
      if (out.map) room.map = out.map;
      else if (room.mapSetting === 'random') room.map = pickRandomMap();
      room.round = out.round;
      room.state = 'playing';
      resetPlayersForRound(room);
      const spawns = computeRoundSpawns(room);
      const players = serializePlayers(room);
      const hostPlayer = room.players.get(room.hostId);
      broadcastRoom(
        room,
        {
          ...out,
          mode: room.mode,
          map: room.map,
          spawns,
          players,
          score: scoreForPlayer(room, hostPlayer),
          from: ws.role,
          fromId: ws.playerId,
        },
        ws.playerId
      );
      sendWs(ws, {
        type: 'round_sync',
        round: room.round,
        mode: room.mode,
        map: room.map,
        spawns,
        players,
      });
      return;
    }

    if (out.type === 'freeze') {
      if (ws.playerId !== room.hostId || room.state !== 'playing' || player.frozen) {
        return;
      }
      const frozenIds = [];
      for (const other of room.players.values()) {
        if (other.id === player.id) continue;
        if (room.mode === 'teams' && other.team === player.team) continue;
        other.frozen = out.frozen;
        frozenIds.push(other.id);
      }
      for (const p of room.players.values()) {
        if (frozenIds.includes(p.id)) {
          sendWs(p.ws, {
            type: 'freeze_state',
            target: 'self',
            frozen: out.frozen,
            frozenIds,
          });
        } else {
          sendWs(p.ws, {
            type: 'freeze_state',
            target: 'other',
            frozen: out.frozen,
            frozenIds,
          });
        }
      }
      return;
    }

    if (out.type === 'damage') {
      applyDamage(room, ws, out);
      return;
    }

    if (out.type === 'state') {
      if (player.frozen) return;
      player.lastState = out;
      const packet = {
        ...out,
        hp: player.hp,
        alive: player.alive,
        from: ws.role,
        fromId: ws.playerId,
      };
      broadcastRoom(room, packet, ws.playerId);
      return;
    }

    if (out.type === 'shot_fx' || out.type === 'melee' || out.type === 'nade') {
      if (player.frozen || !player.alive) return;
      if (!allowCombatAction(player, out.weaponId, now)) return;
      rememberCombatEvent(player, out);
    }

    broadcastRoom(
      room,
      { ...out, from: ws.role, fromId: ws.playerId },
      ws.playerId
    );
  });

  ws.on('close', () => cleanup(ws));
  ws.on('error', () => cleanup(ws));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);
heartbeat.unref();

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  console.log(`RIVALS listening on http://${HOST}:${PORT}`);
  console.log(`ROOT=${ROOT}`);
  console.log(`Health: /health  |  Online rooms via WebSocket (up to ${MAX_PLAYERS} players)`);
});

server.on('error', (err) => {
  console.error('Server error:', err);
  process.exit(1);
});
