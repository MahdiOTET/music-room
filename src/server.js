// Room server: WebSocket messages and audio fan-out, file uploads and LAN discovery.
const http = require('http');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const DISCOVERY_PORT = 41234;
const ROOM_PORT = 41235;
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.opus', '.webm']);
const MAX_FILE = 150 * 1024 * 1024;
const MAX_UPLOADS_TOTAL = 2 * 1024 * 1024 * 1024;
const MAX_PEERS = 32;

const cleanName = (value, fallback) =>
  String(value || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) || fallback;

function broadcastAddresses() {
  const out = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal) continue;
      const ip = i.address.split('.').map(Number);
      const mask = i.netmask.split('.').map(Number);
      out.add(ip.map((b, n) => (b | (~mask[n] & 255))).join('.'));
    }
  }
  return [...out];
}

function localAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
}

// Web pages in a normal browser must not be able to talk to the room.
const fromWebPage = (req) => /^https?:/i.test(req.headers.origin || '');

async function createRoom({ name, hostName, onUsers, uploadDir, onPeerJoin, onPeerLeave, onUpload }) {
  const roomName = cleanName(name, 'Music Room');
  const peers = new Map(); // id -> { ws, name, token }
  let mode = 'host';
  let uploaded = 0;

  fs.mkdirSync(uploadDir, { recursive: true });

  const host = cleanName(hostName, 'Host');
  // Two people called "Guest" become "Guest" and "Guest 2".
  const uniqueName = (wanted) => {
    const taken = new Set([host, ...[...peers.values()].map((p) => p.name)]);
    let result = wanted;
    for (let n = 2; taken.has(result); n++) result = `${wanted} ${n}`;
    return result;
  };
  // Everyone gets the same list, with their own entry marked.
  const users = (selfId) => [
    { name: host, host: true, you: selfId === null },
    ...[...peers].map(([id, p]) => ({ name: p.name, host: false, you: id === selfId })),
  ];
  const sendUsers = () => {
    for (const [id, { ws }] of peers) if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'users', users: users(id) }));
    onUsers(users(null));
  };

  const server = http.createServer((req, res) => {
    const reply = (code, text) => {
      res.writeHead(code, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'x-token, content-type',
        'Content-Type': 'text/plain',
      });
      res.end(text);
    };
    if (fromWebPage(req)) return reply(403, 'Not allowed');
    if (req.method === 'OPTIONS') return reply(204, '');
    const url = new URL(req.url, 'http://room');
    if (req.method !== 'POST' || url.pathname !== '/upload') return reply(404, 'Not found');

    const peer = [...peers.values()].find((p) => p.token === req.headers['x-token']);
    if (!peer) return reply(401, 'Join the room first');
    if (mode === 'host') return reply(403, 'Only the host can add songs');

    const original = path.basename(url.searchParams.get('name') || '');
    const ext = path.extname(original).toLowerCase();
    if (!AUDIO_EXT.has(ext)) return reply(415, 'That file type is not supported');
    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_FILE || uploaded + declared > MAX_UPLOADS_TOTAL) return reply(413, 'File is too large');

    const file = path.join(uploadDir, crypto.randomUUID() + ext);
    const out = fs.createWriteStream(file);
    let size = 0;
    let failed = false;
    const fail = (code, text) => {
      if (failed) return;
      failed = true;
      req.unpipe(out);
      out.destroy();
      fs.rm(file, { force: true }, () => {});
      reply(code, text);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_FILE) fail(413, 'File is too large');
    });
    req.on('aborted', () => fail(400, 'Upload stopped'));
    out.on('error', () => fail(500, 'Could not save the file'));
    out.on('finish', () => {
      if (failed) return;
      uploaded += size;
      onUpload({ file, title: path.basename(original, path.extname(original)), from: peer.name });
      reply(200, 'ok');
    });
    req.pipe(out);
  });

  const wss = new WebSocketServer({ server, maxPayload: 256 * 1024, verifyClient: ({ req }) => !fromWebPage(req) });
  wss.on('connection', (ws) => {
    const id = crypto.randomUUID();
    let joined = false;
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => {});
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!joined) {
        if (msg?.type !== 'join' || peers.size >= MAX_PEERS) return ws.close();
        joined = true;
        const peer = { ws, name: uniqueName(cleanName(msg.name, 'Guest')), token: crypto.randomBytes(24).toString('hex') };
        peers.set(id, peer);
        ws.send(JSON.stringify({ type: 'welcome', room: roomName, token: peer.token }));
        onPeerJoin({ id, name: peer.name });
        sendUsers();
      }
    });
    ws.on('close', () => { if (peers.delete(id)) { onPeerLeave({ id }); sendUsers(); } });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 5000);

  const listen = (port) => new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, '0.0.0.0', () => { server.off('error', onError); resolve(server.address().port); });
  });
  wss.on('error', () => {}); // ws re-emits server errors; listen() handles them
  const port = await listen(ROOM_PORT).catch(() => listen(0));

  const beacon = dgram.createSocket('udp4');
  const roomId = crypto.randomUUID();
  let beaconTimer;
  beacon.on('error', () => {});
  beacon.bind(0, () => {
    beacon.setBroadcast(true);
    const announce = () => {
      const msg = Buffer.from(JSON.stringify({ app: 'music-room', id: roomId, name: roomName, port, listeners: peers.size }));
      for (const address of broadcastAddresses()) beacon.send(msg, DISCOVERY_PORT, address, () => {});
    };
    announce();
    beaconTimer = setInterval(announce, 1000);
  });

  return {
    name: roomName,
    port,
    addresses: localAddresses(),
    users: () => users(null),
    setMode(next) { if (['host', 'suggest', 'all'].includes(next)) mode = next; },
    send(id, msg) {
      const ws = peers.get(id)?.ws;
      if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
    },
    broadcast(msg) {
      const text = JSON.stringify(msg);
      for (const { ws } of peers.values()) if (ws.readyState === 1) ws.send(text);
    },
    // One encoded audio packet for every listener; the host encodes it once.
    broadcastBinary(buffer) {
      for (const { ws } of peers.values()) if (ws.readyState === 1) ws.send(buffer, { binary: true });
    },
    close() {
      clearInterval(heartbeat);
      clearInterval(beaconTimer);
      beacon.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

// Listen for room announcements and report the live list.
function watchRooms(onChange) {
  const rooms = new Map();
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let last = '';
  const publish = () => {
    for (const [id, room] of rooms) if (Date.now() - room.seen > 3500) rooms.delete(id);
    const list = [...rooms.values()].map(({ seen, ...room }) => room);
    const text = JSON.stringify(list);
    if (text !== last) { last = text; onChange(list); }
  };
  socket.on('error', () => {});
  socket.on('message', (raw, from) => {
    try {
      const m = JSON.parse(raw);
      if (m.app !== 'music-room' || !Number.isInteger(m.port)) return;
      rooms.set(String(m.id), {
        id: String(m.id), name: cleanName(m.name, 'Music Room'),
        address: from.address, port: m.port, listeners: Number(m.listeners) || 0, seen: Date.now(),
      });
      publish();
    } catch { /* not ours */ }
  });
  socket.bind(DISCOVERY_PORT);
  const timer = setInterval(publish, 1000);
  return {
    current: () => [...rooms.values()].map(({ seen, ...room }) => room),
    close() { clearInterval(timer); socket.close(); },
  };
}

module.exports = { createRoom, watchRooms, AUDIO_EXT };
