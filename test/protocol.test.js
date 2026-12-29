const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { startServer } = require('../server/index.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const S = (n) => n.repeat(48).slice(0, 48); // hex sessions
const DESC = 'T3B1c0hlYWQAAggAAID//gF1c3Rlcg=='; // any base64 19 bytes-ish

class Client {
  constructor(ws) {
    this.ws = ws; this.msgs = []; this.binaries = []; this.waiters = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) { this.binaries.push(Buffer.from(data)); }
      else {
        let m; try { m = JSON.parse(data.toString()); } catch { return; }
        this.msgs.push(m);
      }
      this.waiters = this.waiters.filter((w) => {
        for (let i = w.from; i < this.msgs.length; i++) {
          if (w.pred(this.msgs[i], i)) { w.resolve(this.msgs[i]); return false; }
        }
        return true;
      });
    });
    ws.on('close', () => { this.closed = true; });
    ws.on('error', () => {});
  }
  send(o) { this.ws.send(JSON.stringify(o)); }
  sendBin(b) { this.ws.send(Buffer.from(b), { binary: true }); }
  waitMsg(pred, { from = 0, timeout = 3000 } = {}) {
    const callStack = new Error().stack.split('\n').slice(2, 6).join('\n');
    for (let i = from; i < this.msgs.length; i++) if (pred(this.msgs[i], i)) return Promise.resolve(this.msgs[i]);
    return new Promise((resolve, reject) => {
      const w = { pred, from, resolve };
      this.waiters.push(w);
      setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`timeout waiting for message; last=${JSON.stringify(this.msgs.slice(-2))}\nCALL:\n${callStack}`));
      }, timeout);
    });
  }
  state(cond = () => true, opts = {}) {
    for (let i = this.msgs.length - 1; i >= (opts.from || 0); i--) {
      const m = this.msgs[i];
      if (m.type === 'state') {
        if (cond(m)) return Promise.resolve(m);
        break;
      }
    }
    return this.waitMsg((m) => m.type === 'state' && cond(m), { ...opts, from: this.msgs.length });
  }
  cursor() { return this.msgs.length; }
  close() { try { this.ws.close(); } catch {} }
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws`, { rejectUnauthorized: false });
    ws.once('open', () => resolve(new Client(ws)));
    ws.once('error', reject);
  });
}
async function createRoom(port, { name = 'Alice', roomName = 'Test Room', session = S('a') } = {}) {
  const c = await connect(port);
  c.send({ type: 'lobby' });
  await c.waitMsg((m) => m.type === 'lobby');
  c.send({ type: 'create-room', name, roomName, session });
  const created = await c.waitMsg((m) => m.type === 'room-created');
  c.close();
  return created;
}
async function join(port, roomId, session, name, adminCode) {
  const c = await connect(port);
  c.send({ type: 'join', roomId, session, name, adminCode });
  const welcome = await c.waitMsg((m) => m.type === 'welcome' || m.type === 'room-not-found');
  if (welcome.type !== 'welcome') throw new Error('room not found');
  return { c, welcome };
}
function binaryPacket(seq = 1, payloadLen = 20) {
  const b = Buffer.alloc(12 + payloadLen);
  b.writeUInt32LE(seq, 0); b.writeDoubleLE(seq * 20, 4);
  for (let i = 12; i < b.length; i++) b[i] = i;
  return b;
}
function mkTrack(id, extra = {}) {
  return { id, title: `Song ${id}`, artist: 'Artist', album: '', duration: 30, cover: null, ...extra };
}
async function waitUntil(fn, timeout = 3000, interval = 20) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitUntil timeout');
    await sleep(interval);
  }
}

let failed = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try { await fn(); console.log(`PASS ${name} (${Date.now() - t0}ms)`); }
  catch (e) { failed++; console.log(`FAIL ${name}: ${e.stack || e.message}`); }
}
const apps = [];
async function makeApp(timers = {}, dataDir) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'mr-test-'));
  const app = await startServer({ port: 0, dataDir: dir, quiet: true, timers });
  apps.push(app);
  return app;
}

(async () => {
  // ---- 1. lobby, roles, playback, relay ----
  await test('lobby create, join, admin roles, modes, add/approve, relay and transport', async () => {
    const app = await makeApp();
    const created = await createRoom(app.port, { session: S('1'), name: 'Alice' });
    assert.ok(/^[a-f0-9]{8}$/.test(created.roomId));
    const lobby = await connect(app.port);
    lobby.send({ type: 'lobby' });
    const list = await lobby.waitMsg((m) => m.type === 'lobby' && m.rooms.length === 1);
    assert.equal(list.rooms[0].name, 'Test Room');
    assert.equal(list.rooms[0].online, 0);

    const { c: A } = await join(app.port, created.roomId, S('1'), 'Alice', created.adminCode);
    assert.ok(A.msgs.some((m) => m.type === 'admin-secret' && m.adminCode === created.adminCode));
    const afterA = await A.state((m) => m.users.length === 1);
    assert.equal(afterA.you.isAdmin, true);
    const lobby2 = await lobby.waitMsg((m) => m.type === 'lobby' && m.rooms[0].online === 1);
    assert.equal(lobby2.rooms[0].online, 1);

    const { c: B } = await join(app.port, created.roomId, S('2'), 'Bob');
    await A.state((m) => m.users.length === 2);
    const sB = await B.state((m) => m.users.length === 2);
    assert.equal(sB.you.isAdmin, false);
    assert.equal(sB.adminOnline, true);

    // host-only: Bob cannot add
    const curB = B.cursor();
    B.send({ type: 'add-tracks', tracks: [mkTrack('bob-track-1')] });
    const err = await B.waitMsg((m) => m.type === 'error', { from: curB });
    assert.match(err.message, /host/i);

    // Alice adds a track; it auto starts
    const curA = A.cursor();
    A.send({ type: 'add-tracks', tracks: [mkTrack('alice-track-1')] });
    const upA = await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'alice-track-1', { from: curA });
    assert.equal(upA.position, 0);
    const playing = await B.state((m) => m.playback.status === 'playing' && m.playback.currentTrackId === 'alice-track-1');
    assert.equal(playing.playback.streamReady, false);

    // audio-start from Alice is broadcast; Bob's binary is ignored until he owns a track; Alice's packets relay
    B.binaries.length = 0; A.binaries.length = 0;
    A.send({ type: 'audio-start', source: 'file', trackId: 'alice-track-1', description: DESC, sampleRate: 48000, channels: 2 });
    const cfg = await B.waitMsg((m) => m.type === 'audio-config' && m.source === 'file' && m.trackId === 'alice-track-1');
    assert.equal(cfg.description, DESC);
    await A.state((m) => m.playback.streamReady === true);
    B.sendBin(binaryPacket(1));
    const p1 = binaryPacket(2);
    A.sendBin(p1);
    await waitUntil(() => B.binaries.some((b) => b.equals(p1)));
    await waitUntil(() => A.binaries.some((b) => b.equals(p1)));
    assert.ok(!A.binaries.some((b) => b.length === 32 && b.readUInt32LE(0) === 1 && b[12] === 12));
    // late joiner gets audio-config
    const { c: C } = await join(app.port, created.roomId, S('3'), 'Cara');
    await C.waitMsg((m) => m.type === 'audio-config' && m.trackId === 'alice-track-1');

    // progress updates position; non-admin transport ignored
    const before = A.cursor();
    A.send({ type: 'progress', trackId: 'alice-track-1', position: 5.5, duration: 30 });
    await B.state((m) => Math.abs(m.playback.position - 5.5) < 0.6 && m.playback.status === 'playing');
    B.send({ type: 'pause' });
    await sleep(80);
    assert.equal((await A.state()).playback.status, 'playing');
    // admin pause
    let stopSeen = false;
    const stopP = B.waitMsg((m) => m.type === 'stream-stop' && m.reason === 'pause');
    A.send({ type: 'pause' });
    await stopP;
    const paused = await B.state((m) => m.playback.status === 'paused');
    assert.ok(paused.playback.position >= 5.5);
    // resume yields you-are-up at stored position
    const curA2 = A.cursor();
    A.send({ type: 'play' });
    const up2 = await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'alice-track-1', { from: curA2 });
    assert.ok(up2.position >= 5.5);
    await B.state((m) => m.playback.status === 'playing');

    // modes + suggestions
    A.send({ type: 'set-mode', mode: 'suggest' });
    await B.state((m) => m.room.mode === 'suggest');
    B.send({ type: 'add-tracks', tracks: [mkTrack('bob-track-2')] });
    const sA = await A.state((m) => m.suggestions.length === 1 && m.suggestions[0].id === 'bob-track-2');
    assert.equal(sA.playlist.filter((t) => t.id === 'bob-track-2').length, 0);
    assert.equal(sA.you.isAdmin, true);
    B.send({ type: 'add-tracks', tracks: [mkTrack('bob-track-3')] });
    await A.state((m) => m.suggestions.length === 2);
    const sB2 = await B.state((m) => m.suggestions.some((t) => t.id === 'bob-track-3'));
    assert.ok(sB2.suggestions.every((t) => t.mine));
    // only admin approves
    B.send({ type: 'approve-suggestion', id: 'bob-track-2' });
    await sleep(80);
    assert.equal((await A.state()).playlist.filter((t) => t.id === 'bob-track-2').length, 0);
    A.send({ type: 'approve-suggestion', id: 'bob-track-2' });
    await B.state((m) => m.playlist.some((t) => t.id === 'bob-track-2' && t.mine && t.available));
    A.send({ type: 'decline-suggestion', id: 'bob-track-3' });
    const declined = await B.waitMsg((m) => m.type === 'owned-removed' && m.ids.includes('bob-track-3'));
    assert.ok(declined);
    await B.state((m) => !m.suggestions.some((t) => t.id === 'bob-track-3'));

    // mode all: Bob adds directly; playlist owned by Bob
    A.send({ type: 'set-mode', mode: 'all' });
    await B.state((m) => m.room.mode === 'all');
    B.send({ type: 'add-tracks', tracks: [mkTrack('bob-track-4')] });
    const withBob = await A.state((m) => m.playlist.length === 3);
    const t4 = withBob.playlist.find((t) => t.id === 'bob-track-4');
    assert.equal(t4.ownerSessionId, S('2'));
    assert.equal(t4.available, true);

    // seek (admin) reaches owner
    A.send({ type: 'play-track', id: 'bob-track-2' });
    const upBob = await B.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'bob-track-2');
    A.send({ type: 'seek', position: 7 });
    const seekMsg = await B.waitMsg((m) => m.type === 'source-seek' && m.trackId === 'bob-track-2' && m.position === 7);
    assert.ok(seekMsg);
    await A.state((m) => m.playback.currentTrackId === 'bob-track-2');

    // removing by non-owner non-admin ignored; owner can remove own (not current bob-track-4)
    B.send({ type: 'remove-track', id: 'alice-track-1' });
    await sleep(80);
    assert.ok((await A.state()).playlist.some((t) => t.id === 'alice-track-1'));
    A.send({ type: 'remove-track', id: 'alice-track-1' });
    await B.state((m) => !m.playlist.some((t) => t.id === 'alice-track-1'));

    lobby.close(); A.close(); B.close(); C.close();
    await app.close();
  });

  // ---- 2. owner leaving, blackout grace, away cleanup ----
  await test('owner away marks unavailable, restores, blackout advances, 30-min cleanup removes songs', async () => {
    const app = await makeApp({ awayMs: 1200, blackoutGraceMs: 250, sweepMs: 60, startTimeoutMs: 5000 });
    const created = await createRoom(app.port, { session: S('4'), name: 'Admin' });
    const { c: A } = await join(app.port, created.roomId, S('4'), 'Admin', created.adminCode);
    await A.state((m) => m.users.length === 1);
    A.send({ type: 'set-mode', mode: 'all' });
    await A.state((m) => m.room.mode === 'all');
    const { c: B } = await join(app.port, created.roomId, S('5'), 'Owner');
    await A.state((m) => m.users.length === 2);
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-A-01', { duration: 30 })] });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-A-01');
    A.send({ type: 'audio-start', source: 'file', trackId: 'track-A-01', description: DESC });
    await B.state((m) => m.playback.streamReady && m.playback.status === 'playing');
    B.send({ type: 'add-tracks', tracks: [mkTrack('track-B-01', { duration: 30 })] });
    await A.state((m) => m.playlist.some((t) => t.id === 'track-B-01' && t.available));
    // start Bob's track by admin
    A.send({ type: 'progress', trackId: 'track-A-01', position: 4, duration: 30 });
    A.send({ type: 'play-track', id: 'track-B-01' });
    await B.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-B-01');
    B.send({ type: 'audio-start', source: 'file', trackId: 'track-B-01', description: DESC });
    await A.state((m) => m.playback.currentTrackId === 'track-B-01' && m.playback.streamReady);
    B.send({ type: 'progress', trackId: 'track-B-01', position: 2, duration: 30 });
    const saved = await A.state((m) => Math.abs(m.playback.position - 2) < 0.5);
    const cursorA = A.cursor();
    // Owner leaves mid-song
    B.close();
    const left = await A.waitMsg((m) => m.type === 'notice' && /Owner left/.test(m.text), { from: cursorA, timeout: 2000 });
    assert.match(left.text, /unavailable/i);
    const paused = await A.state((m) => m.playback.status === 'paused' && m.playback.currentTrackId === 'track-B-01', { from: cursorA });
    assert.equal(paused.playlist.find((t) => t.id === 'track-B-01').available, false);
    assert.ok(paused.playback.position >= 2);
    // after grace, no other track -> idle; t-B1 still in playlist
    const idle = await A.state((m) => m.playback.status === 'idle' && !m.playback.currentTrackId, { timeout: 2000 });
    assert.ok(idle.playlist.some((t) => t.id === 'track-B-01' && !t.available));

    // Owner returns with restore -> available again
    const { c: B2 } = await join(app.port, created.roomId, S('5'), 'Owner');
    B2.send({ type: 'restore', trackIds: ['track-B-01'] });
    await A.state((m) => m.playlist.some((t) => t.id === 'track-B-01' && t.available));

    // Quick reconnect within grace resumes the same song
    A.send({ type: 'play-track', id: 'track-B-01' });
    await B2.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-B-01');
    B2.send({ type: 'audio-start', source: 'file', trackId: 'track-B-01', description: DESC });
    await A.state((m) => m.playback.status === 'playing' && m.playback.streamReady);
    B2.send({ type: 'progress', trackId: 'track-B-01', position: 3, duration: 30 });
    await A.state((m) => Math.abs(m.playback.position - 3) < 0.6);
    const curA = A.cursor(); B2.close(); B2.close();
    // reconnect immediately (within 250ms grace) and restore
    const { c: B3 } = await join(app.port, created.roomId, S('5'), 'Owner');
    B3.send({ type: 'restore', trackIds: ['track-B-01'] });
    const up = await B3.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-B-01', { from: 0, timeout: 2000 });
    assert.ok(up.position >= 2.5);
    B3.send({ type: 'audio-start', source: 'file', trackId: 'track-B-01', description: DESC });
    const resumed = await A.state((m) => m.playback.status === 'playing' && m.playback.currentTrackId === 'track-B-01' && m.playback.streamReady, { from: curA, timeout: 2000 });
    assert.ok(resumed);

    // Owner leaves and stays away: after awayMs, song removed and notice shown
    const curClean = A.cursor();
    B3.close();
    const cleaned = await A.waitMsg((m) => m.type === 'notice' && /away for 30 minutes/.test(m.text), { from: curClean, timeout: 3000 });
    assert.match(cleaned.text, /Removed 1 song/);
    const after = await A.state((m) => !m.playlist.some((t) => t.id === 'track-B-01'), { timeout: 2000 });
    assert.equal(after.users.length, 1);

    // owner-only track cleanup for admin? admin stays.
    A.close();
    await app.close();
  });

  // ---- 3. empty room deletion and cancellation on join, persistence/restart ----
  await test('empty room deleted after timer; joining cancels it; restart loads paused room and restores', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-test-'));
    const app = await makeApp({ emptyRoomMs: 450, awayMs: 4000, sweepMs: 50 }, dir);
    const created = await createRoom(app.port, { session: S('6'), name: 'Host' });
    const { c: A } = await join(app.port, created.roomId, S('6'), 'Host', created.adminCode);
    await A.state((m) => m.users.length === 1);
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-one-1', { duration: 40 })] });
    await A.waitMsg((m) => m.type === 'you-are-up');
    A.send({ type: 'audio-start', source: 'file', trackId: 'track-one-1', description: DESC });
    await A.state((m) => m.playback.streamReady);
    A.send({ type: 'progress', trackId: 'track-one-1', position: 6, duration: 40 });
    await A.state((m) => Math.abs(m.playback.position - 6) < 0.5);
    A.close();

    // Lobby shows the empty room and its closing time
    const lobby = await connect(app.port);
    lobby.send({ type: 'lobby' });
    const l1 = await lobby.waitMsg((m) => m.type === 'lobby' && m.rooms.length === 1 && m.rooms[0].online === 0);
    assert.ok(l1.rooms[0].closesAt > l1.serverNow);
    // join before expiry cancels the timer
    await sleep(150);
    const { c: A2 } = await join(app.port, created.roomId, S('6'), 'Host', created.adminCode);
    await sleep(400); // past original empty deadline
    const still = await lobby.waitMsg((m) => m.type === 'lobby' && m.rooms.length === 1 && m.rooms[0].online === 1);
    assert.ok(still);
    A2.close();
    // now it expires (empty timer 450ms)
    const gone = await lobby.waitMsg((m) => m.type === 'lobby' && m.rooms.length === 0, { timeout: 3000, from: lobby.cursor() });
    assert.ok(gone);
    assert.ok(!fs.existsSync(path.join(dir, 'rooms', `${created.roomId}.json`)));
    const late = await connect(app.port);
    late.send({ type: 'join', roomId: created.roomId, session: S('7'), name: 'Late' });
    const nf = await late.waitMsg((m) => m.type === 'room-not-found');
    assert.match(nf.message, /no longer exists/);
    late.close(); lobby.close();

    // Persistence across restart
    const created2 = await createRoom(app.port, { session: S('8'), name: 'Host2', roomName: 'Keep Me' });
    const { c: H } = await join(app.port, created2.roomId, S('8'), 'Host2', created2.adminCode);
    await H.state((m) => m.users.length === 1);
    H.send({ type: 'set-mode', mode: 'all' });
    await H.state((m) => m.room.mode === 'all');
    H.send({ type: 'add-tracks', tracks: [mkTrack('keep-song-1', { duration: 50 })] });
    await H.waitMsg((m) => m.type === 'you-are-up');
    H.send({ type: 'audio-start', source: 'file', trackId: 'keep-song-1', description: DESC });
    await H.state((m) => m.playback.streamReady);
    H.send({ type: 'progress', trackId: 'keep-song-1', position: 9, duration: 50 });
    await H.state((m) => Math.abs(m.playback.position - 9) < 0.6);
    H.close();
    await app.close();
    // let the first room be deleted before restart? It was empty since A2 closed; close app flushed; second room saved.
    const app2 = await makeApp({ emptyRoomMs: 60000, awayMs: 60000, sweepMs: 80 }, dir);
    const { c: H2 } = await join(app2.port, created2.roomId, S('8'), 'Host2', created2.adminCode);
    const restored = await H2.state((m) => m.playlist.length === 1);
    assert.equal(restored.you.isAdmin, true);
    assert.equal(restored.playlist[0].id, 'keep-song-1');
    assert.equal(restored.playlist[0].available, false);
    assert.equal(restored.playback.status, 'paused');
    assert.equal(restored.playback.currentTrackId, 'keep-song-1');
    assert.ok(restored.playback.position >= 8.5);
    assert.equal(restored.room.mode, 'all');
    H2.send({ type: 'restore', trackIds: ['keep-song-1'] });
    await H2.state((m) => m.playlist[0].available === true);
    const cur = H2.cursor();
    H2.send({ type: 'play' });
    const up = await H2.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'keep-song-1', { from: cur });
    assert.ok(up.position >= 8.5);
    H2.close();
    await app2.close();
  });

  // ---- 4. multi-room roles and admin recovery ----
  await test('multi-room same server: roles per room, recovery code moves admin, claim after away', async () => {
    const app = await makeApp({ awayMs: 300, sweepMs: 50, emptyRoomMs: 60000 });
    const r1 = await createRoom(app.port, { session: S('a'), name: 'Alice', roomName: 'Room One' });
    const r2 = await createRoom(app.port, { session: S('b'), name: 'Bob', roomName: 'Room Two' });
    const { c: A1 } = await join(app.port, r1.roomId, S('a'), 'Alice', r1.adminCode);
    const { c: A2 } = await join(app.port, r2.roomId, S('a'), 'Alice');
    const { c: B1 } = await join(app.port, r1.roomId, S('b'), 'Bob');
    const { c: B2 } = await join(app.port, r2.roomId, S('b'), 'Bob', r2.adminCode);
    const a1 = await A1.state((m) => m.users.length === 2);
    const a2 = await A2.state((m) => m.users.length === 2);
    assert.equal(a1.you.isAdmin, true);
    assert.equal(a2.you.isAdmin, false);
    assert.equal((await B1.state((m) => m.users.length === 2)).you.isAdmin, false);
    assert.equal((await B2.state((m) => m.users.length === 2)).you.isAdmin, true);
    // each room has its own playlist and mode
    A1.send({ type: 'add-tracks', tracks: [mkTrack('room1-song')] });
    await B1.state((m) => m.playlist.length === 1);
    assert.equal((await B2.state()).playlist.length, 0);
    A1.send({ type: 'set-mode', mode: 'all' });
    await B1.state((m) => m.room.mode === 'all');
    assert.equal((await B2.state()).room.mode, 'host');

    // Recovery link: Alice opens room 2 with Bob's admin code -> Alice becomes host there, Bob drops to member
    const { c: A2b } = await join(app.port, r2.roomId, S('a'), 'Alice', r2.adminCode);
    const b2after = await B2.state((m) => m.you.isAdmin === false);
    assert.equal(b2after.you.isAdmin, false);
    const a2after = await A2b.state((m) => m.you.isAdmin === true);
    assert.ok(a2after);
    const secret = await A2b.waitMsg((m) => m.type === 'admin-secret');
    assert.notEqual(secret.adminCode, r2.adminCode);
    // old recovery code no longer works; room 1 unaffected
    const { c: C2 } = await join(app.port, r2.roomId, S('c'), 'Cara', r2.adminCode);
    assert.equal((await C2.state((m) => m.users.length === 3 && m.you.session === S('c'))).you.isAdmin, false);
    assert.equal((await A1.state()).you.isAdmin, true);

    // Claim host after the host is away for awayMs
    A1.close();
    await B1.state((m) => m.you.adminClaimable === false);
    await sleep(400);
    await waitUntil(async () => (await B1.state()).you.adminClaimable === true);
    const curB = B1.cursor();
    B1.send({ type: 'claim-admin' });
    const claimed = await B1.waitMsg((m) => m.type === 'admin-secret', { from: curB });
    assert.ok(claimed.adminCode && claimed.adminCode !== r1.adminCode);
    await B1.state((m) => m.you.isAdmin === true);
    // Old host returns with old code: no longer host
    const { c: A1back } = await join(app.port, r1.roomId, S('a'), 'Alice', r1.adminCode);
    assert.equal((await A1back.state((m) => m.users.length === 2 && m.you.session === S('a'))).you.isAdmin, false);

    A2.close(); A2b.close(); B1.close(); B2.close(); C2.close(); A1back.close();
    await app.close();
  });

  // ---- 5. PC sound requests, approvals, handover, cut, expiry ----
  await test('PC sound: request/approve, media switch, handover without admin, admin cut resumes playlist, expiry', async () => {
    const app = await makeApp({ requestMs: 1500, grantMs: 1500, sweepMs: 40, startTimeoutMs: 5000 });
    const created = await createRoom(app.port, { session: S('d'), name: 'Host', roomName: 'PC Room' });
    const { c: A } = await join(app.port, created.roomId, S('d'), 'Host', created.adminCode);
    await A.state((m) => m.users.length === 1);
    A.send({ type: 'set-mode', mode: 'all' });
    await A.state((m) => m.room.mode === 'all');
    const { c: B } = await join(app.port, created.roomId, S('e'), 'Bob');
    const { c: C } = await join(app.port, created.roomId, S('f'), 'Cara');
    await A.state((m) => m.users.length === 3);
    // Playlist playing with A's track
    A.send({ type: 'add-tracks', tracks: [mkTrack('host-song', { duration: 60 })] });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'host-song');
    A.send({ type: 'audio-start', source: 'file', trackId: 'host-song', description: DESC });
    await B.state((m) => m.playback.streamReady);
    A.send({ type: 'progress', trackId: 'host-song', position: 10, duration: 60 });
    await B.state((m) => Math.abs(m.playback.position - 10) < 0.6);

    // Non-admin cannot start PC sound without approval
    B.send({ type: 'audio-start', source: 'pcsound', description: DESC });
    const denied = await B.waitMsg((m) => m.type === 'stream-denied');
    assert.match(denied.message, /not approved/i);
    assert.equal((await A.state()).playback.mode, 'playlist');

    // B asks admin; C asking while pending gets request-busy
    B.send({ type: 'request-pcsound' });
    const reqA = await A.state((m) => m.requests.admin && m.requests.admin.forMe && m.requests.admin.fromName === 'Bob');
    assert.ok(reqA);
    await B.state((m) => m.requests.admin && m.requests.admin.mine && !m.requests.admin.forMe);
    const curC = C.cursor();
    C.send({ type: 'request-pcsound' });
    const busy = await C.waitMsg((m) => m.type === 'request-busy', { from: curC });
    assert.match(busy.message, /already asked/i);
    // Admin accepts -> B gets request-accepted, old stream keeps playing
    const curB = B.cursor();
    A.send({ type: 'respond-request', id: reqA.requests.admin.id, accept: true });
    const accepted = await B.waitMsg((m) => m.type === 'request-accepted' && m.kind === 'pcsound', { from: curB });
    assert.ok(accepted.expiresAt > Date.now());
    assert.equal((await A.state()).playback.mode, 'playlist');
    // B sends pcsound audio-start -> room switches; playlist paused at ~10s
    B.send({ type: 'audio-start', source: 'pcsound', description: DESC });
    const pc = await C.waitMsg((m) => m.type === 'audio-config' && m.source === 'pcsound');
    assert.equal(pc.description, DESC);
    const pcState = await C.state((m) => m.playback.mode === 'pcsound' && m.pcStream && m.pcStream.streamerName === 'Bob');
    assert.ok(pcState.playback.position >= 9.5, `paused at ${pcState.playback.position}`);
    assert.equal(pcState.playback.status, 'paused');
    // B packets relay, A's file packets ignored
    C.binaries.length = 0; A.binaries.length = 0;
    const bp = binaryPacket(5); B.sendBin(bp);
    await waitUntil(() => C.binaries.some((b) => b.equals(bp)));
    await waitUntil(() => A.binaries.some((b) => b.equals(bp)));
    A.sendBin(binaryPacket(9));
    await sleep(80);
    assert.ok(!C.binaries.some((b) => b.length === 32 && b.readUInt32LE(0) === 9 && b.readDoubleLE(4) === 180));

    // C wants to stream too -> handover request goes to B (streamer), not admin
    const curC2 = C.cursor();
    C.send({ type: 'request-pcsound' });
    const hoB = await B.state((m) => m.requests.handover && m.requests.handover.forMe && m.requests.handover.fromName === 'Cara');
    assert.equal(hoB.requests.admin, null);
    await C.state((m) => m.requests.handover && m.requests.handover.mine);
    // Admin approval not needed; admin responding to handover is ignored
    A.send({ type: 'respond-request', id: hoB.requests.handover.id, accept: true });
    await sleep(60);
    assert.equal((await B.state((m) => m.playback.mode === 'pcsound')).pcStream.streamerName, 'Bob');
    // B declines first request: C notified, nothing changes
    const curC3 = C.cursor();
    B.send({ type: 'respond-request', id: hoB.requests.handover.id, accept: false });
    const declined = await C.waitMsg((m) => m.type === 'notice' && /declined your request/.test(m.text), { from: curC3 });
    assert.match(declined.text, /Bob declined/);
    // C asks again, B accepts; old stream still running until C starts sending
    const curC4 = C.cursor();
    C.send({ type: 'request-pcsound' });
    const hoB2 = await B.state((m) => m.requests.handover && m.requests.handover.forMe && m.requests.handover.id !== hoB.requests.handover.id);
    B.send({ type: 'respond-request', id: hoB2.requests.handover.id, accept: true }); // only B (streamer) can accept
    const acceptC = await C.waitMsg((m) => m.type === 'request-accepted' && m.kind === 'handover', { from: curC4 });
    assert.ok(acceptC.expiresAt > Date.now());
    assert.equal((await A.state((m) => m.playback.mode === 'pcsound')).pcStream.streamerName, 'Bob');
    const curB2 = B.cursor();
    // C sends audio-start -> handover
    C.send({ type: 'audio-start', source: 'pcsound', description: DESC });
    const cutB = await B.waitMsg((m) => m.type === 'stream-cut' && m.reason === 'handover', { from: curB2 });
    assert.ok(cutB);
    const pc2 = await A.state((m) => m.pcStream && m.pcStream.streamerName === 'Cara');
    assert.equal(pc2.playback.mode, 'pcsound');
    assert.ok(pc2.playback.position >= 9.5);
    C.binaries.length = 0; A.binaries.length = 0;
    const cp = binaryPacket(7); C.sendBin(cp);
    await waitUntil(() => A.binaries.some((b) => b.equals(cp)));
    B.sendBin(binaryPacket(8));
    await sleep(80);
    assert.ok(!A.binaries.some((b) => b.length === 32 && b.readDoubleLE(4) === 160));

    // Admin cuts C's stream -> C notified, playlist resumes from paused position with A's song
    const curC5 = C.cursor(); const curA5 = A.cursor();
    A.send({ type: 'cut-stream' });
    const cutC = await C.waitMsg((m) => m.type === 'stream-cut' && m.reason === 'host', { from: curC5 });
    assert.ok(cutC);
    const upA = await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'host-song', { from: curA5 });
    assert.ok(upA.position >= 9.3, `resumed at ${upA.position}`);
    const back = await B.state((m) => m.playback.mode === 'playlist' && m.playback.status === 'playing' && m.playback.currentTrackId === 'host-song');
    assert.equal(back.pcStream, null);

    // Admin can start PC sound directly without a request; streamer can stop and playlist resumes
    A.send({ type: 'audio-start', source: 'pcsound', description: DESC });
    const direct = await B.state((m) => m.playback.mode === 'pcsound' && m.pcStream.streamerName === 'Host');
    assert.equal(direct.requests.admin, null);
    await B.state((m) => m.playback.mode === 'pcsound' && m.pcStream && m.pcStream.streamerName === 'Host');
    const curB3 = B.cursor(); const curA6 = A.cursor();
    A.send({ type: 'stop-pcsound' });
    await B.state((m) => m.playback.mode === 'playlist' && m.playback.status === 'playing', { from: curB3 });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'host-song', { from: curA6 });

    // Request expiry when admin does not answer (admin is there, just ignores)
    A.send({ type: 'audio-start', source: 'pcsound', description: DESC }); // admin streaming; need playlist for request to host
    await B.state((m) => m.playback.mode === 'pcsound');
    A.send({ type: 'stop-pcsound' });
    await B.state((m) => m.playback.mode === 'playlist');
    await A.waitMsg((m) => m.type === 'you-are-up');
    // drain old notices
    const curC6 = C.cursor();
    C.send({ type: 'request-pcsound' });
    await A.state((m) => m.requests.admin && m.requests.admin.fromName === 'Cara');
    const expired = await C.waitMsg((m) => m.type === 'notice' && /didn't respond — your request expired/.test(m.text), { from: curC6, timeout: 3000 });
    assert.ok(expired);
    await A.state((m) => m.requests.admin === null);

    // Grant expiry: admin accepts but requester never starts
    C.send({ type: 'request-pcsound' });
    const reqA2 = await A.state((m) => m.requests.admin && m.requests.admin.fromName === 'Cara');
    const curC7 = C.cursor();
    A.send({ type: 'respond-request', id: reqA2.requests.admin.id, accept: true });
    await C.waitMsg((m) => m.type === 'request-accepted' && m.kind === 'pcsound', { from: curC7 });
    const expiredGrant = await C.waitMsg((m) => m.type === 'notice' && /approval expired/.test(m.text), { from: curC7, timeout: 3000 });
    assert.ok(expiredGrant);
    C.send({ type: 'audio-start', source: 'pcsound', description: DESC });
    const denied2 = await C.waitMsg((m) => m.type === 'stream-denied', { from: curC7 });
    assert.match(denied2.message, /not approved/i);

    A.close(); B.close(); C.close();
    await app.close();
  });

  // ---- 6. 32 listeners fan-out ----
  await test('32 listeners receive config and audio packets', async () => {
    const app = await makeApp();
    const created = await createRoom(app.port, { session: S('9'), name: 'Host', roomName: 'Fanout' });
    const { c: A } = await join(app.port, created.roomId, S('9'), 'Host', created.adminCode);
    await A.state((m) => m.users.length === 1);
    A.send({ type: 'add-tracks', tracks: [mkTrack('fan-song', { duration: 60 })] });
    await A.waitMsg((m) => m.type === 'you-are-up');
    A.send({ type: 'audio-start', source: 'file', trackId: 'fan-song', description: DESC });
    const listeners = [];
    for (let i = 0; i < 31; i++) {
      const sess = (i + 16).toString(16).padStart(2, '0').repeat(24).slice(0, 48);
      const { c } = await join(app.port, created.roomId, sess, `L${i}`);
      await c.waitMsg((m) => m.type === 'audio-config' && m.trackId === 'fan-song');
      listeners.push(c);
    }
    await A.state((m) => m.users.length === 32);
    for (let n = 1; n <= 10; n++) A.sendBin(binaryPacket(n));
    await waitUntil(() => listeners.every((c) => c.binaries.length === 10), 3000);
    const states = await Promise.all(listeners.map((c) => c.state((m) => m.users.length === 32)));
    assert.ok(states.every((s) => s.users.length === 32));
    A.close(); listeners.forEach((c) => c.close());
    await app.close();
  });

  // ---- 6b. rename room & members ----
  await test('rename room and members: permissions, validation, owner names and persistence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-rename-'));
    const app = await makeApp({}, dir);
    const created = await createRoom(app.port, { session: S('1'), name: 'Alice', roomName: 'Old Room' });
    const { c: A } = await join(app.port, created.roomId, S('1'), 'Alice', created.adminCode);
    const { c: B } = await join(app.port, created.roomId, S('2'), 'Bob');
    await A.state((m) => m.users.length === 2);

    // Only the host can rename the room.
    B.send({ type: 'rename-room', name: 'Hacked' });
    await sleep(80);
    assert.equal((await A.state()).room.name, 'Old Room');
    const lobby = await connect(app.port);
    lobby.send({ type: 'lobby' });
    await lobby.waitMsg((m) => m.type === 'lobby');

    A.send({ type: 'rename-room', name: '  New Room  ' });
    const renamed = await B.state((m) => m.room.name === 'New Room');
    assert.equal(renamed.room.name, 'New Room');
    await lobby.waitMsg((m) => m.type === 'lobby' && m.rooms[0].name === 'New Room');

    // Empty room name is rejected with an error.
    const curErr = A.cursor();
    A.send({ type: 'rename-room', name: '   ' });
    const err = await A.waitMsg((m) => m.type === 'error', { from: curErr });
    assert.match(err.message, /empty/i);
    assert.equal((await A.state()).room.name, 'New Room');

    // Anyone can rename themselves; track owner names update.
    B.send({ type: 'rename-self', name: 'Bobby' });
    await A.state((m) => m.users.some((u) => u.name === 'Bobby'));
    await B.state((m) => m.you.name === 'Bobby');
    A.send({ type: 'set-mode', mode: 'all' });
    await B.state((m) => m.room.mode === 'all');
    B.send({ type: 'add-tracks', tracks: [mkTrack('bobby-track')] });
    await A.state((m) => m.playlist.some((t) => t.id === 'bobby-track' && t.ownerName === 'Bobby'));
    A.send({ type: 'rename-self', name: 'Alicia' });
    await B.state((m) => m.users.some((u) => u.name === 'Alicia'));
    const curEmpty = B.cursor();
    B.send({ type: 'rename-self', name: '' });
    const err2 = await B.waitMsg((m) => m.type === 'error', { from: curEmpty });
    assert.match(err2.message, /empty/i);

    // Names persist across a server restart.
    await sleep(200);
    await app.close();
    const app2 = await makeApp({}, dir);
    const { c: A2, welcome } = await join(app2.port, created.roomId, S('1'), 'Alicia', created.adminCode);
    assert.equal(welcome.snapshot.room.name, 'New Room');
    assert.ok(welcome.snapshot.users.some((u) => u.name === 'Alicia'));
    const { c: B2 } = await join(app2.port, created.roomId, S('2'), 'Bobby');
    await A2.state((m) => m.playlist.some((t) => t.id === 'bobby-track' && t.ownerName === 'Bobby'));
    A2.close(); B2.close(); lobby.close();
    await app2.close();
  });

  // ---- 6c. shuffle, repeat, reorder ----
  await test('shuffle, repeat modes, reorder and persistence of playback options', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-shuffle-'));
    const app = await makeApp({}, dir);
    const created = await createRoom(app.port, { session: S('1'), name: 'Alice', roomName: 'Shuffle Room' });
    const { c: A } = await join(app.port, created.roomId, S('1'), 'Alice', created.adminCode);
    const { c: B } = await join(app.port, created.roomId, S('2'), 'Bob');
    await A.state((m) => m.users.length === 2);
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-t1'), mkTrack('track-t2'), mkTrack('track-t3'), mkTrack('track-t4')] });
    const started = await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-t1');
    assert.ok(started);
    await B.state((m) => m.playlist.length === 4 && m.playback.currentTrackId === 'track-t1' && m.playback.status === 'playing');

    const playToEnd = async (trackId) => {
      const from = B.cursor();
      A.send({ type: 'track-ended', trackId });
      return from;
    };
    // Repeat off: ends after the last track.
    let from = await playToEnd('track-t1');
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t2', { from });
    from = await playToEnd('track-t2');
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t3', { from });
    from = await playToEnd('track-t3');
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t4', { from });
    from = await playToEnd('track-t4');
    await B.waitMsg((m) => m.type === 'state' && m.playback.status === 'idle' && !m.playback.currentTrackId, { from });

    // Repeat one: natural end replays the same track; manual next still advances.
    B.send({ type: 'set-repeat', mode: 'one' });
    await sleep(60);
    assert.equal((await A.state()).playback.repeat, 'off');
    A.send({ type: 'set-repeat', mode: 'one' });
    await B.state((m) => m.playback.repeat === 'one');
    from = A.cursor();
    A.send({ type: 'play-track', id: 'track-t1' });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-t1', { from });
    await B.state((m) => m.playback.status === 'playing' && m.playback.currentTrackId === 'track-t1');
    from = A.cursor();
    A.send({ type: 'track-ended', trackId: 'track-t1' });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-t1' && m.position === 0, { from });
    await B.state((m) => m.playback.status === 'playing' && m.playback.currentTrackId === 'track-t1');
    from = B.cursor();
    A.send({ type: 'next' });
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t2', { from });

    // Repeat all: last track wraps to the first.
    A.send({ type: 'set-repeat', mode: 'all' });
    await B.state((m) => m.playback.repeat === 'all');
    from = A.cursor();
    A.send({ type: 'play-track', id: 'track-t4' });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-t4', { from });
    await B.state((m) => m.playback.currentTrackId === 'track-t4' && m.playback.status === 'playing');
    from = B.cursor();
    A.send({ type: 'track-ended', trackId: 'track-t4' });
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t1' && m.playback.status === 'playing', { from });
    from = B.cursor();
    A.send({ type: 'prev' });
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t4', { from }); // wrapped backwards

    // Shuffle: visits every track once in a random order, then stops with repeat off.
    A.send({ type: 'set-repeat', mode: 'off' });
    await B.state((m) => m.playback.repeat === 'off');
    A.send({ type: 'set-shuffle', enabled: true });
    await B.state((m) => m.playback.shuffle === true);
    from = A.cursor();
    A.send({ type: 'play-track', id: 'track-t1' });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-t1', { from });
    const seen = ['track-t1'];
    for (let i = 0; i < 3; i++) {
      from = B.cursor();
      A.send({ type: 'next' });
      const st = await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId !== seen[seen.length - 1] && m.playback.status === 'playing', { from });
      seen.push(st.playback.currentTrackId);
    }
    assert.deepEqual([...seen].sort(), ['track-t1', 'track-t2', 'track-t3', 'track-t4']);
    // A new track added while shuffled is included.
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-t5')] });
    await B.state((m) => m.playlist.length === 5);
    from = B.cursor();
    A.send({ type: 'next' });
    await B.waitMsg((m) => m.type === 'state' && m.playback.currentTrackId === 'track-t5' && m.playback.status === 'playing', { from });
    from = B.cursor();
    A.send({ type: 'next' });
    await B.waitMsg((m) => m.type === 'state' && m.playback.status === 'idle', { from });
    // Shuffle off restores playlist order; reorder works for host only.
    A.send({ type: 'set-shuffle', enabled: false });
    await B.state((m) => m.playback.shuffle === false);
    from = B.cursor();
    B.send({ type: 'move-track', id: 'track-t4', toIndex: 0 });
    await sleep(60);
    assert.deepEqual((await A.state()).playlist.map((t) => t.id), ['track-t1', 'track-t2', 'track-t3', 'track-t4', 'track-t5']);
    A.send({ type: 'move-track', id: 'track-t4', toIndex: 0 });
    await B.waitMsg((m) => m.type === 'state' && m.playlist[0].id === 'track-t4', { from });

    // Shuffle off accepts a new track and toggles. Persist options across restart.
    A.send({ type: 'set-shuffle', enabled: true });
    await B.state((m) => m.playback.shuffle === true);
    A.send({ type: 'set-repeat', mode: 'all' });
    await B.state((m) => m.playback.repeat === 'all');
    from = A.cursor();
    A.send({ type: 'play-track', id: 'track-t4' });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-t4', { from });
    await B.state((m) => m.playback.status === 'playing' && m.playback.currentTrackId === 'track-t4');
    await sleep(200);
    A.close(); B.close();
    await app.close();
    const app2 = await makeApp({}, dir);
    const { c: A2, welcome } = await join(app2.port, created.roomId, S('1'), 'Alice', created.adminCode);
    assert.equal(welcome.snapshot.playback.shuffle, true);
    assert.equal(welcome.snapshot.playback.repeat, 'all');
    assert.equal(welcome.snapshot.playback.status, 'paused');
    assert.deepEqual(welcome.snapshot.playlist.map((t) => t.id), ['track-t4', 'track-t1', 'track-t2', 'track-t3', 'track-t5']);
    A2.close();
    await app2.close();
  });

  // ---- 6d. clear playlist, clear unavailable, remove my songs ----
  await test('clear playlist, clear unavailable and remove my songs', async () => {
    const app = await makeApp({ blackoutGraceMs: 60000 });
    const created = await createRoom(app.port, { session: S('1'), name: 'Alice', roomName: 'Clear Room' });
    const { c: A } = await join(app.port, created.roomId, S('1'), 'Alice', created.adminCode);
    const { c: B } = await join(app.port, created.roomId, S('2'), 'Bob');
    await A.state((m) => m.users.length === 2);
    A.send({ type: 'set-mode', mode: 'all' });
    await B.state((m) => m.room.mode === 'all');

    A.send({ type: 'add-tracks', tracks: [mkTrack('track-a1'), mkTrack('track-a2')] });
    await B.state((m) => m.playlist.length === 2 && m.playback.currentTrackId === 'track-a1');
    B.send({ type: 'add-tracks', tracks: [mkTrack('track-b1'), mkTrack('track-b2')] });
    await A.state((m) => m.playlist.length === 4);
    // Non-admin cannot clear or remove others' songs.
    B.send({ type: 'clear-playlist' });
    B.send({ type: 'clear-unavailable' });
    await sleep(80);
    assert.equal((await A.state()).playlist.length, 4);

    // Bob leaves -> his songs become unavailable; Alice clears them.
    B.close();
    await A.state((m) => m.playlist.find((t) => t.id === 'track-b1')?.available === false && m.playlist.find((t) => t.id === 'track-b2')?.available === false);
    A.send({ type: 'clear-unavailable' });
    const clearedUnavail = await A.state((m) => m.playlist.length === 2 && m.playlist.every((t) => t.id === 'track-a1' || t.id === 'track-a2'));
    assert.equal(clearedUnavail.playback.currentTrackId, 'track-a1');
    assert.equal(clearedUnavail.playback.status, 'playing');

    // Clear unavailable while the current track is in blackout -> cancels it and goes idle.
    const { c: B2 } = await join(app.port, created.roomId, S('2'), 'Bob');
    await A.state((m) => m.users.length === 2);
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-a3')] });
    await A.state((m) => m.playlist.some((t) => t.id === 'track-a3'));
    // Make a3 current then have Bob own a track that becomes current.
    const fromA = A.cursor();
    A.send({ type: 'play-track', id: 'track-a3' });
    await A.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-a3', { from: fromA });
    A.send({ type: 'restore', trackIds: ['track-a1', 'track-a2', 'track-a3'] });
    // Bob adds b3 and Alice plays it; Bob leaves -> blackout paused state.
    B2.send({ type: 'add-tracks', tracks: [mkTrack('track-b3')] });
    await A.state((m) => m.playlist.some((t) => t.id === 'track-b3' && t.available));
    const fromB3 = B2.cursor();
    A.send({ type: 'play-track', id: 'track-b3' });
    await B2.waitMsg((m) => m.type === 'you-are-up' && m.trackId === 'track-b3', { from: fromB3 });
    B2.close();
    await A.state((m) => m.playback.status === 'paused' && m.playback.currentTrackId === 'track-b3');
    const cur = A.cursor();
    A.send({ type: 'clear-unavailable' });
    const idle = await A.waitMsg((m) => m.type === 'state' && m.playback.status === 'idle' && !m.playback.currentTrackId, { from: cur });
    assert.ok(!idle.playlist.some((t) => t.id === 'track-b3'));

    // Remove my songs: removes only the caller's playlist and suggested songs, advances if needed.
    A.send({ type: 'clear-playlist' });
    await A.state((m) => m.playlist.length === 0 && m.playback.status === 'idle');
    const { c: B3 } = await join(app.port, created.roomId, S('2'), 'Bob');
    await A.state((m) => m.users.length === 2);
    B3.send({ type: 'add-tracks', tracks: [mkTrack('track-b4')] });
    await A.state((m) => m.playlist.length === 1 && m.playback.currentTrackId === 'track-b4');
    const restoredA = A.cursor();
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-a4')] });
    await A.state((m) => m.playlist.length === 2);
    A.send({ type: 'set-mode', mode: 'suggest' });
    await B3.state((m) => m.room.mode === 'suggest');
    B3.send({ type: 'add-tracks', tracks: [mkTrack('track-b5')] });
    await A.state((m) => m.suggestions.length === 1);
    A.send({ type: 'set-mode', mode: 'all' });
    await B3.state((m) => m.room.mode === 'all');
    const curRem = A.cursor();
    B3.send({ type: 'remove-my-tracks' });
    const afterMine = await A.waitMsg((m) => m.type === 'state' && !m.playlist.some((t) => t.id === 'track-b4') && m.suggestions.length === 0, { from: curRem });
    assert.deepEqual(afterMine.playlist.map((t) => t.id), ['track-a4']);
    assert.equal(afterMine.playback.currentTrackId, 'track-a4');
    assert.equal(afterMine.playback.status, 'playing');

    // Clearing the playlist stops playback and emits stream-stop.
    const curClear = A.cursor();
    A.send({ type: 'clear-playlist' });
    const empty = await A.waitMsg((m) => m.type === 'state' && m.playlist.length === 0, { from: curClear });
    assert.equal(empty.playback.status, 'idle');
    assert.equal(empty.playback.currentTrackId, null);
    assert.ok(A.msgs.slice(curClear).some((m) => m.type === 'stream-stop' && m.reason === 'cleared'));

    A.close(); B3.close();
    await app.close();
  });

  // ---- 6e. clear playlist while PC sound is live ----
  await test('clear playlist keeps PC sound live', async () => {
    const app = await makeApp();
    const created = await createRoom(app.port, { session: S('1'), name: 'Alice', roomName: 'PC Clear' });
    const { c: A } = await join(app.port, created.roomId, S('1'), 'Alice', created.adminCode);
    await A.state((m) => m.users.length === 1);
    A.send({ type: 'add-tracks', tracks: [mkTrack('track-p1')] });
    await A.waitMsg((m) => m.type === 'you-are-up');
    A.send({ type: 'audio-start', source: 'pcsound', description: DESC, sampleRate: 48000, channels: 2 });
    await A.state((m) => m.playback.mode === 'pcsound' && !!m.pcStream);
    const cur = A.cursor();
    A.send({ type: 'clear-playlist' });
    const st = await A.waitMsg((m) => m.type === 'state' && m.playlist.length === 0, { from: cur });
    assert.equal(st.playback.mode, 'pcsound');
    assert.ok(st.pcStream);
    const cur2 = A.cursor();
    A.send({ type: 'stop-pcsound' });
    const back = await A.waitMsg((m) => m.type === 'state' && m.playback.mode === 'playlist', { from: cur2 });
    assert.equal(back.playback.status, 'idle');
    A.close();
    await app.close();
  });

  // ---- 7. static files, info, QR ----
  await test('HTTPS static pages and API endpoints', async () => {
    const app = await makeApp();
    const https = require('https');
    const get = (p) => new Promise((resolve, reject) => {
      https.get({ host: '127.0.0.1', port: app.port, path: p, rejectUnauthorized: false }, (res) => {
        let body = ''; res.on('data', (d) => (body += d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }).on('error', reject);
    });
    const root = await get('/');
    assert.equal(root.status, 200);
    assert.match(root.headers['content-type'], /text\/html/);
    assert.match(root.headers['content-security-policy'], /wss:/);
    assert.match(root.body, /Music Room/);
    const roomPath = await get('/r/abcdef12');
    assert.equal(roomPath.status, 200);
    assert.match(roomPath.body, /\/style.css/);
    const js = await get('/app.js'); assert.equal(js.status, 200); assert.match(js.headers['content-type'], /javascript/);
    const css = await get('/style.css'); assert.equal(css.status, 200);
    const vendor = await get('/vendor/music-metadata.js'); assert.equal(vendor.status, 200);
    const info = await get('/api/info'); assert.equal(info.status, 200); assert.ok(JSON.parse(info.body).port === app.port);
    const qr = await get('/api/qr.svg?text=' + encodeURIComponent(`https://192.168.1.2:${app.port}/r/abcdef12`));
    assert.equal(qr.status, 200); assert.match(qr.headers['content-type'], /svg/); assert.match(qr.body, /<svg/);
    const missing = await get('/nope'); assert.equal(missing.status, 404);
    const badQr = await get('/api/qr.svg?text=not-a-url'); assert.equal(badQr.status, 400);
    await app.close();
  });

  console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
  for (const app of apps) { try { await app.close(); } catch {} }
  process.exit(failed ? 1 : 0);
})();
