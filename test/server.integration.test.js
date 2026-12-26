'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const WebSocket = require('ws');

const port = 21000 + (process.pid % 10000);
let serverProcess;

function waitForMessage(ws, predicate, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      const message = JSON.parse(String(raw));
      if (!predicate(message)) return;
      cleanup();
      resolve(message);
    };
    const cleanup = () => {
      clearTimeout(timeout);
      ws.off('message', onMessage);
    };
    ws.on('message', onMessage);
  });
}

async function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(ws, 'open');
  return ws;
}

test.before(async () => {
  serverProcess = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Server did not start')), 3000);
    serverProcess.stdout.on('data', (chunk) => {
      if (!String(chunk).includes('RIVALS listening')) return;
      clearTimeout(timeout);
      resolve();
    });
    serverProcess.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited early with ${code}`));
    });
  });
});

test.after(async () => {
  if (!serverProcess || serverProcess.exitCode !== null) return;
  serverProcess.kill('SIGTERM');
  await once(serverProcess, 'exit');
});

test('serves ES modules with a browser-compatible MIME type', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/js/touch-math.mjs`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /^text\/javascript/);
  assert.match(await response.text(), /export function clampStick/);
});

test('development design records are not public assets', async () => {
  for (const path of ['/.impeccable/menu-direction.md', '/PRODUCT.md', '/DESIGN.md', '/.git/config']) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    assert.equal(response.status, 403);
  }
});

test('server owns health, death and score', async () => {
  const host = await connect();
  const guest = await connect();

  const pongPromise = waitForMessage(host, (message) => message.type === 'pong');
  host.send('null');
  host.send(JSON.stringify({ type: 'ping', ts: 123 }));
  assert.equal((await pongPromise).ts, 123);

  const roomPromise = waitForMessage(host, (message) => message.type === 'room');
  host.send(JSON.stringify({ type: 'create' }));
  const room = await roomPromise;
  assert.match(room.code, /^[A-Z0-9]{4}$/);
  assert.equal(room.role, 'host');

  const guestRoomPromise = waitForMessage(guest, (message) => message.type === 'room');
  guest.send(JSON.stringify({ type: 'join', code: room.code }));
  await guestRoomPromise;

  const matchPromise = waitForMessage(guest, (message) => message.type === 'match_start');
  host.send(JSON.stringify({ type: 'match_start' }));
  await matchPromise;

  const roundPromise = waitForMessage(guest, (message) => message.type === 'round_start');
  host.send(JSON.stringify({ type: 'round_start', round: 1 }));
  await roundPromise;

  const firstDamage = waitForMessage(guest, (message) => message.type === 'damage');
  host.send(
    JSON.stringify({
      type: 'shot_fx',
      origin: { x: 0, y: 1, z: 0 },
      muzzle: { x: 0.2, y: 1, z: -0.5 },
      dir: { x: 0, y: 0, z: -1 },
      stopDist: 12,
      color: 0xef4444,
      weaponId: 'ar',
      eventId: 'shot-1',
      impact: true,
    })
  );
  host.send(
    JSON.stringify({
      type: 'damage',
      damage: 12,
      target: 'other',
      head: false,
      weapon: 'ASSAULT RIFLE',
      weaponId: 'ar',
      eventId: 'shot-1',
    })
  );
  assert.equal((await firstDamage).hp, 88);

  const hostResult = waitForMessage(host, (message) => message.type === 'round_result');
  const guestResult = waitForMessage(guest, (message) => message.type === 'round_result');
  host.send(
    JSON.stringify({
      type: 'nade',
      pos: { x: 0, y: 1, z: 0 },
      vel: { x: 0, y: 0, z: -32 },
      damage: 100,
      splash: 7,
      fuse: 4,
      gravity: 0,
      radius: 0.18,
      color: 0xf97316,
      eventId: 'rocket-2',
      impact: true,
      kind: 'rocket',
      weapon: 'RPG',
      weaponId: 'rpg',
    })
  );
  host.send(
    JSON.stringify({
      type: 'damage',
      damage: 100,
      target: 'other',
      head: true,
      weapon: 'RPG',
      weaponId: 'rpg',
      eventId: 'rocket-2',
    })
  );

  assert.deepEqual((await hostResult).score, { you: 1, enemy: 0 });
  assert.deepEqual((await guestResult).score, { you: 0, enemy: 1 });

  host.send(JSON.stringify({ type: 'leave' }));
  guest.send(JSON.stringify({ type: 'leave' }));
  host.close();
  guest.close();
});

test('a disconnected player can resume the same room during the grace period', async () => {
  const host = await connect();
  const guest = await connect();

  const roomPromise = waitForMessage(host, (message) => message.type === 'room');
  host.send(JSON.stringify({ type: 'create' }));
  const room = await roomPromise;

  const guestRoomPromise = waitForMessage(guest, (message) => message.type === 'room');
  guest.send(JSON.stringify({ type: 'join', code: room.code }));
  await guestRoomPromise;

  const reconnecting = waitForMessage(
    guest,
    (message) => message.type === 'peer_reconnecting'
  );
  host.terminate();
  await reconnecting;

  const resumedHost = await connect();
  const resumedPromise = waitForMessage(
    resumedHost,
    (message) => message.type === 'resumed'
  );
  const peerResumedPromise = waitForMessage(
    guest,
    (message) => message.type === 'peer_resumed'
  );
  resumedHost.send(
    JSON.stringify({
      type: 'resume',
      code: room.code,
      role: room.role,
      token: room.token,
    })
  );

  const resumed = await resumedPromise;
  assert.equal(resumed.code, room.code);
  assert.equal(resumed.role, 'host');
  await peerResumedPromise;

  resumedHost.send(JSON.stringify({ type: 'leave' }));
  guest.send(JSON.stringify({ type: 'leave' }));
  resumedHost.close();
  guest.close();
});

test('freeze state syncs between peers, blocks frozen actions, reports on resume, and clears on round_start', async () => {
  const host = await connect();
  const guest = await connect();

  const roomPromise = waitForMessage(host, (message) => message.type === 'room');
  host.send(JSON.stringify({ type: 'create' }));
  const room = await roomPromise;

  const guestRoomPromise = waitForMessage(guest, (message) => message.type === 'room');
  guest.send(JSON.stringify({ type: 'join', code: room.code }));
  const guestRoom = await guestRoomPromise;

  const matchPromise = waitForMessage(guest, (message) => message.type === 'match_start');
  host.send(JSON.stringify({ type: 'match_start' }));
  await matchPromise;

  const roundPromise = waitForMessage(guest, (message) => message.type === 'round_start');
  host.send(JSON.stringify({ type: 'round_start', round: 1 }));
  await roundPromise;

  // Host freezes guest
  const hostFreezeAck = waitForMessage(host, (m) => m.type === 'freeze_state');
  const guestFreezeMsg = waitForMessage(guest, (m) => m.type === 'freeze_state');
  host.send(JSON.stringify({ type: 'freeze', frozen: true }));
  assert.deepEqual(await hostFreezeAck, { type: 'freeze_state', target: 'other', frozen: true, frozenIds: ['p2'] });
  assert.deepEqual(await guestFreezeMsg, { type: 'freeze_state', target: 'self', frozen: true, frozenIds: ['p2'] });

  // Frozen guest cannot counter-freeze or shoot; verify host receives neither before a following valid state packet
  guest.send(JSON.stringify({ type: 'freeze', frozen: true }));
  guest.send(
    JSON.stringify({
      type: 'shot_fx',
      origin: { x: 0, y: 1, z: 0 },
      muzzle: { x: 0.2, y: 1, z: -0.5 },
      dir: { x: 0, y: 0, z: -1 },
      stopDist: 10,
      color: 0xef4444,
      weaponId: 'ar',
      eventId: 'frozen-shot',
      impact: true,
    })
  );
  guest.send(
    JSON.stringify({
      type: 'damage',
      damage: 12,
      target: 'other',
      head: false,
      weapon: 'ASSAULT RIFLE',
      weaponId: 'ar',
      eventId: 'frozen-shot',
    })
  );
  const hostReceived = [];
  const collect = (raw) => hostReceived.push(JSON.parse(String(raw)));
  host.on('message', collect);
  const guestPong = waitForMessage(guest, (m) => m.type === 'pong' && m.ts === 777);
  guest.send(JSON.stringify({ type: 'state', x: 1, y: 0, z: 2, yaw: 0, slot: 0 }));
  guest.send(JSON.stringify({ type: 'ping', ts: 777 }));
  await guestPong;
  // Also wait one server tick via host ping so any relayed packets flush
  const hostPong = waitForMessage(host, (m) => m.type === 'pong' && m.ts === 778);
  host.send(JSON.stringify({ type: 'ping', ts: 778 }));
  await hostPong;
  host.off('message', collect);
  assert.equal(hostReceived.some((m) => m.type === 'freeze_state'), false);
  assert.equal(hostReceived.some((m) => m.type === 'shot_fx'), false);
  assert.equal(hostReceived.some((m) => m.type === 'damage'), false);
  assert.equal(hostReceived.some((m) => m.type === 'state'), false);

  // Resume reports current frozen state for the reconnecting guest
  const reconnecting = waitForMessage(host, (m) => m.type === 'peer_reconnecting');
  guest.terminate();
  await reconnecting;

  const resumedGuest = await connect();
  const resumedPromise = waitForMessage(resumedGuest, (m) => m.type === 'resumed');
  resumedGuest.send(
    JSON.stringify({
      type: 'resume',
      code: guestRoom.code,
      role: guestRoom.role,
      token: guestRoom.token,
    })
  );
  const resumed = await resumedPromise;
  assert.deepEqual(resumed.frozen, { self: true, enemy: false });

  // Host can still damage frozen guest
  const guestDamage = waitForMessage(resumedGuest, (m) => m.type === 'damage');
  host.send(
    JSON.stringify({
      type: 'shot_fx',
      origin: { x: 0, y: 1, z: 0 },
      muzzle: { x: 0.2, y: 1, z: -0.5 },
      dir: { x: 0, y: 0, z: -1 },
      stopDist: 10,
      color: 0xef4444,
      weaponId: 'ar',
      eventId: 'host-hit',
      impact: true,
    })
  );
  host.send(
    JSON.stringify({
      type: 'damage',
      damage: 12,
      target: 'other',
      head: false,
      weapon: 'ASSAULT RIFLE',
      weaponId: 'ar',
      eventId: 'host-hit',
    })
  );
  assert.equal((await guestDamage).hp, 88);

  // Host unfreezes guest; guest can shoot again and freeze host
  const hostUnfreezeAck = waitForMessage(host, (m) => m.type === 'freeze_state');
  const guestUnfreezeMsg = waitForMessage(resumedGuest, (m) => m.type === 'freeze_state');
  host.send(JSON.stringify({ type: 'freeze', frozen: false }));
  assert.deepEqual(await hostUnfreezeAck, { type: 'freeze_state', target: 'other', frozen: false, frozenIds: ['p2'] });
  assert.deepEqual(await guestUnfreezeMsg, { type: 'freeze_state', target: 'self', frozen: false, frozenIds: ['p2'] });

  const hostDamagedByGuest = waitForMessage(host, (m) => m.type === 'damage');
  resumedGuest.send(
    JSON.stringify({
      type: 'shot_fx',
      origin: { x: 0, y: 1, z: 0 },
      muzzle: { x: 0.2, y: 1, z: -0.5 },
      dir: { x: 0, y: 0, z: -1 },
      stopDist: 10,
      color: 0xef4444,
      weaponId: 'ar',
      eventId: 'guest-shot',
      impact: true,
    })
  );
  resumedGuest.send(
    JSON.stringify({
      type: 'damage',
      damage: 12,
      target: 'other',
      head: false,
      weapon: 'ASSAULT RIFLE',
      weaponId: 'ar',
      eventId: 'guest-shot',
    })
  );
  assert.equal((await hostDamagedByGuest).hp, 88);

  // Unfrozen guest still cannot freeze host (host-only)
  const hostAfterGuestFreeze = [];
  const collectHostAfter = (raw) => hostAfterGuestFreeze.push(JSON.parse(String(raw)));
  const guestAfterGuestFreeze = [];
  const collectGuestAfter = (raw) => guestAfterGuestFreeze.push(JSON.parse(String(raw)));
  host.on('message', collectHostAfter);
  resumedGuest.on('message', collectGuestAfter);
  resumedGuest.send(JSON.stringify({ type: 'freeze', frozen: true }));
  const hostGotStateAfter = waitForMessage(host, (m) => m.type === 'state');
  resumedGuest.send(JSON.stringify({ type: 'state', x: 2, y: 0, z: 3, yaw: 0, slot: 0 }));
  await hostGotStateAfter;
  host.off('message', collectHostAfter);
  resumedGuest.off('message', collectGuestAfter);
  assert.equal(hostAfterGuestFreeze.some((m) => m.type === 'freeze_state'), false);
  assert.equal(guestAfterGuestFreeze.some((m) => m.type === 'freeze_state'), false);

  // Host freezes guest again, then new round clears freeze state so guest can shoot
  const hostRefreezeAck = waitForMessage(host, (m) => m.type === 'freeze_state');
  const guestRefreezeMsg = waitForMessage(resumedGuest, (m) => m.type === 'freeze_state');
  host.send(JSON.stringify({ type: 'freeze', frozen: true }));
  assert.deepEqual(await hostRefreezeAck, { type: 'freeze_state', target: 'other', frozen: true, frozenIds: ['p2'] });
  assert.deepEqual(await guestRefreezeMsg, { type: 'freeze_state', target: 'self', frozen: true, frozenIds: ['p2'] });

  const round2Promise = waitForMessage(resumedGuest, (m) => m.type === 'round_start');
  host.send(JSON.stringify({ type: 'round_start', round: 2 }));
  await round2Promise;

  const hostGotGuestShot = waitForMessage(host, (m) => m.type === 'shot_fx');
  resumedGuest.send(
    JSON.stringify({
      type: 'shot_fx',
      origin: { x: 0, y: 1, z: 0 },
      muzzle: { x: 0.2, y: 1, z: -0.5 },
      dir: { x: 0, y: 0, z: -1 },
      stopDist: 10,
      color: 0xef4444,
      weaponId: 'ar',
      eventId: 'round2-guest-shot',
      impact: true,
    })
  );
  assert.equal((await hostGotGuestShot).eventId, 'round2-guest-shot');

  host.send(JSON.stringify({ type: 'leave' }));
  resumedGuest.send(JSON.stringify({ type: 'leave' }));
  host.close();
  resumedGuest.close();
});

test('6-player room enforces cap, balances teams, blocks friendly fire, freezes enemy team and state packets, and supports FFA & host migration', async () => {
  const clients = [];
  for (let i = 0; i < 7; i++) clients.push(await connect());
  const [p1, p2, p3, p4, p5, p6, p7] = clients;

  const roomP = waitForMessage(p1, (m) => m.type === 'room');
  p1.send(JSON.stringify({ type: 'create', mode: 'teams', map: 'dock' }));
  const room = await roomP;
  assert.equal(room.maxPlayers, 6);
  assert.equal(room.map, 'dock');

  // Join 5 more players (total 6)
  const joined = [room];
  for (const c of [p2, p3, p4, p5, p6]) {
    const rp = waitForMessage(c, (m) => m.type === 'room');
    c.send(JSON.stringify({ type: 'join', code: room.code }));
    joined.push(await rp);
  }
  const blueCount = joined[joined.length - 1].players.filter((p) => p.team === 'blue').length;
  const redCount = joined[joined.length - 1].players.filter((p) => p.team === 'red').length;
  assert.equal(blueCount, 3);
  assert.equal(redCount, 3);

  // 7th player rejected as Room full
  const fullErr = waitForMessage(p7, (m) => m.type === 'error');
  p7.send(JSON.stringify({ type: 'join', code: room.code }));
  assert.equal((await fullErr).message, 'Room full');

  // Room config updates mode/map for everyone
  const p2Config = waitForMessage(p2, (m) => m.type === 'room_update' && m.map === 'foundry');
  p1.send(JSON.stringify({ type: 'room_config', mode: 'teams', map: 'foundry' }));
  await p2Config;

  // Start team match & round 1
  const p2Match = waitForMessage(p2, (m) => m.type === 'match_start');
  p1.send(JSON.stringify({ type: 'match_start', mode: 'teams', map: 'foundry' }));
  await p2Match;

  const p2Round = waitForMessage(p2, (m) => m.type === 'round_start');
  const p1Sync = waitForMessage(p1, (m) => m.type === 'round_sync');
  p1.send(JSON.stringify({ type: 'round_start', round: 1, map: 'foundry' }));
  const r2 = await p2Round;
  const r1 = await p1Sync;
  assert.equal(Object.keys(r1.spawns).length, 6);
  assert.equal(r2.map, 'foundry');

  // Friendly fire between blue p1 and blue p3 is rejected
  const blueMate = r1.players.find((p) => p.id !== 'p1' && p.team === 'blue');
  const redEnemies = r1.players.filter((p) => p.team === 'red');
  const ffErr = waitForMessage(p1, (m) => m.type === 'error');
  p1.send(JSON.stringify({ type: 'damage', damage: 10, target: 'other', targetId: blueMate.id, head: false, weapon: 'ASSAULT RIFLE', weaponId: 'ar', eventId: 'ff-1' }));
  assert.equal((await ffErr).message, 'Friendly fire disabled');

  // Host freezes ONLY enemy (red) team; blue teammate receives target: 'other'
  const blueClient = clients[Number(blueMate.id.slice(1)) - 1];
  const redClient = clients[Number(redEnemies[0].id.slice(1)) - 1];
  const blueFreeze = waitForMessage(blueClient, (m) => m.type === 'freeze_state');
  const redFreeze = waitForMessage(redClient, (m) => m.type === 'freeze_state');
  p1.send(JSON.stringify({ type: 'freeze', frozen: true }));
  assert.equal((await blueFreeze).target, 'other');
  assert.equal((await redFreeze).target, 'self');
  assert.equal((await redFreeze).frozenIds.length, 3);

  // Frozen red player's state packet is blocked on server
  const p1Seen = [];
  const rec = (raw) => p1Seen.push(JSON.parse(String(raw)));
  p1.on('message', rec);
  redClient.send(JSON.stringify({ type: 'state', x: 9, y: 0, z: 9, yaw: 0, slot: 0 }));
  const blueStateSeen = waitForMessage(p1, (m) => m.type === 'state' && m.fromId === blueMate.id);
  blueClient.send(JSON.stringify({ type: 'state', x: 2, y: 0, z: 2, yaw: 0, slot: 0 }));
  await blueStateSeen;
  p1.off('message', rec);
  assert.equal(p1Seen.some((m) => m.type === 'state' && m.fromId === redEnemies[0].id), false);

  // Unfreeze red team so we can test fire-rate & elimination
  const redUnfreeze = waitForMessage(redClient, (m) => m.type === 'freeze_state');
  p1.send(JSON.stringify({ type: 'freeze', frozen: false }));
  await redUnfreeze;

  // Eliminating 2 red players with one RPG splash does NOT end the round while 1 red remains
  const eid = 'kill-red-splash';
  p1.send(JSON.stringify({ type: 'nade', pos: { x: 0, y: 1, z: 0 }, vel: { x: 0, y: 0, z: -20 }, damage: 100, splash: 7, fuse: 3, gravity: 0, radius: 0.18, color: 0xf97316, eventId: eid, impact: true, kind: 'rocket', weapon: 'RPG', weaponId: 'rpg' }));
  for (let i = 0; i < 2; i++) {
    const killedP = waitForMessage(p1, (m) => m.type === 'player_killed' && m.victimId === redEnemies[i].id);
    p1.send(JSON.stringify({ type: 'damage', damage: 100, target: 'other', targetId: redEnemies[i].id, head: false, weapon: 'RPG', weaponId: 'rpg', eventId: eid }));
    await killedP;
  }
  // Wait briefly via a state ping to confirm round still alive, then kill last red -> round_result
  const roundEndP = waitForMessage(p1, (m) => m.type === 'round_result');
  p1.send(JSON.stringify({ type: 'shot_fx', origin: { x: 0, y: 1, z: 0 }, muzzle: { x: 0, y: 1, z: 0 }, dir: { x: 0, y: 0, z: -1 }, stopDist: 10, color: 0xffffff, weaponId: 'sniper', eventId: 'kill-red-last', impact: true }));
  p1.send(JSON.stringify({ type: 'damage', damage: 100, target: 'other', targetId: redEnemies[2].id, head: true, weapon: 'LONGSHOT SNIPER', weaponId: 'sniper', eventId: 'kill-red-last' }));
  const teamRoundRes = await roundEndP;
  assert.equal(teamRoundRes.winnerTeam, 'blue');
  assert.deepEqual(teamRoundRes.score, { you: 1, enemy: 0 });

  // Host migration: p1 leaves -> p2 becomes host
  const migrated = waitForMessage(p2, (m) => m.type === 'peer_left');
  p1.send(JSON.stringify({ type: 'leave' }));
  assert.equal((await migrated).hostId, 'p2');

  for (const c of clients) {
    try { c.send(JSON.stringify({ type: 'leave' })); } catch {}
    c.close();
  }
});

test('server enforces fire rate while allowing shotgun 6-pellet burst and supports FFA rounds', async () => {
  const p1 = await connect();
  const p2 = await connect();
  const p3 = await connect();

  const roomP = waitForMessage(p1, (m) => m.type === 'room');
  p1.send(JSON.stringify({ type: 'create', mode: 'ffa', map: 'courtyard' }));
  const room = await roomP;
  for (const c of [p2, p3]) {
    const rp = waitForMessage(c, (m) => m.type === 'room');
    c.send(JSON.stringify({ type: 'join', code: room.code }));
    await rp;
  }

  const p2Start = waitForMessage(p2, (m) => m.type === 'match_start');
  p1.send(JSON.stringify({ type: 'match_start', mode: 'ffa', map: 'courtyard' }));
  await p2Start;
  const p2R1 = waitForMessage(p2, (m) => m.type === 'round_start');
  p1.send(JSON.stringify({ type: 'round_start', round: 1, map: 'courtyard' }));
  await p2R1;

  // Shotgun allows 6 pellets in one burst, blocks 7th
  const seenShotgun = [];
  const collectSg = (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === 'shot_fx' && m.weaponId === 'shotgun') seenShotgun.push(m.eventId);
  };
  p2.on('message', collectSg);
  for (let i = 1; i <= 7; i++) {
    p1.send(JSON.stringify({ type: 'shot_fx', origin: { x: 0, y: 1, z: 0 }, muzzle: { x: 0, y: 1, z: 0 }, dir: { x: 0, y: 0, z: -1 }, stopDist: 10, color: 0xffffff, weaponId: 'shotgun', eventId: `sg-${i}`, impact: true }));
  }
  // Rapid AR shots: 1st passes, 2nd immediate rejected
  const arSeen = [];
  const collectAr = (raw) => {
    const m = JSON.parse(String(raw));
    if (m.type === 'shot_fx' && m.weaponId === 'ar') arSeen.push(m.eventId);
  };
  p2.on('message', collectAr);
  p1.send(JSON.stringify({ type: 'shot_fx', origin: { x: 0, y: 1, z: 0 }, muzzle: { x: 0, y: 1, z: 0 }, dir: { x: 0, y: 0, z: -1 }, stopDist: 10, color: 0xffffff, weaponId: 'ar', eventId: 'ar-1', impact: true }));
  p1.send(JSON.stringify({ type: 'shot_fx', origin: { x: 0, y: 1, z: 0 }, muzzle: { x: 0, y: 1, z: 0 }, dir: { x: 0, y: 0, z: -1 }, stopDist: 10, color: 0xffffff, weaponId: 'ar', eventId: 'ar-2', impact: true }));
  const syncState = waitForMessage(p2, (m) => m.type === 'state');
  p1.send(JSON.stringify({ type: 'state', x: 0, y: 0, z: 0, yaw: 0, slot: 0 }));
  await syncState;
  p2.off('message', collectSg);
  p2.off('message', collectAr);
  assert.equal(seenShotgun.length, 6);
  assert.equal(arSeen.length, 1);

  // FFA: p1 eliminates p2 and p3 -> p1 wins round
  const k1 = waitForMessage(p1, (m) => m.type === 'player_killed' && m.victimId === 'p2');
  p1.send(JSON.stringify({ type: 'nade', pos: { x: 0, y: 1, z: 0 }, vel: { x: 0, y: 0, z: -20 }, damage: 100, splash: 7, fuse: 3, gravity: 0, radius: 0.18, color: 0xf97316, eventId: 'ffa-k1', impact: true, kind: 'rocket', weapon: 'RPG', weaponId: 'rpg' }));
  p1.send(JSON.stringify({ type: 'damage', damage: 100, target: 'other', targetId: 'p2', head: false, weapon: 'RPG', weaponId: 'rpg', eventId: 'ffa-k1' }));
  await k1;

  const ffaRes = waitForMessage(p1, (m) => m.type === 'round_result');
  p1.send(JSON.stringify({ type: 'damage', damage: 100, target: 'other', targetId: 'p3', head: false, weapon: 'RPG', weaponId: 'rpg', eventId: 'ffa-k1' }));
  const res = await ffaRes;
  assert.equal(res.mode, 'ffa');
  assert.equal(res.winnerId, 'p1');
  assert.deepEqual(res.score, { you: 1, enemy: 0 });

  for (const c of [p1, p2, p3]) {
    c.send(JSON.stringify({ type: 'leave' }));
    c.close();
  }
});
