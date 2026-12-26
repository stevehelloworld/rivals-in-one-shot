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
  assert.deepEqual(await hostFreezeAck, { type: 'freeze_state', target: 'other', frozen: true });
  assert.deepEqual(await guestFreezeMsg, { type: 'freeze_state', target: 'self', frozen: true });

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
  const hostGotState = waitForMessage(host, (m) => m.type === 'state');
  guest.send(JSON.stringify({ type: 'state', x: 1, y: 0, z: 2, yaw: 0, slot: 0 }));
  await hostGotState;
  host.off('message', collect);
  assert.equal(hostReceived.some((m) => m.type === 'freeze_state'), false);
  assert.equal(hostReceived.some((m) => m.type === 'shot_fx'), false);
  assert.equal(hostReceived.some((m) => m.type === 'damage'), false);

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
  assert.deepEqual(await hostUnfreezeAck, { type: 'freeze_state', target: 'other', frozen: false });
  assert.deepEqual(await guestUnfreezeMsg, { type: 'freeze_state', target: 'self', frozen: false });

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
  assert.deepEqual(await hostRefreezeAck, { type: 'freeze_state', target: 'other', frozen: true });
  assert.deepEqual(await guestRefreezeMsg, { type: 'freeze_state', target: 'self', frozen: true });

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
