// Music Room server: HTTPS website, lobby and room WebSocket hub, and the audio relay.
const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { getTls, lanAddresses } = require('./tls');
const { Store } = require('./store');
const { Hub, DEFAULT_TIMERS } = require('./hub');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};
const CSP = [
  "default-src 'self'",
  "script-src 'self' blob:",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self' wss:",
  "frame-ancestors 'none'",
].join('; ');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port') out.port = Number(argv[++i]);
    else if (argv[i] === '--data') out.dataDir = argv[++i];
  }
  return out;
}

function publicFile(pathname) {
  if (pathname === '/' || pathname === '/index.html') return 'index.html';
  if (/^\/r\/[a-f0-9]{6,24}\/?$/.test(pathname)) return 'index.html';
  if (pathname === '/style.css' || pathname === '/app.js' || pathname === '/audio.js' || pathname === '/pcm-tap.js' || pathname === '/icon.png') return pathname.slice(1);
  if (pathname === '/vendor/music-metadata.js') return 'vendor/music-metadata.js';
  return null;
}

async function startServer(options = {}) {
  const args = options.args || parseArgs(process.argv.slice(2));
  const env = process.env;
  const port = Number(options.port ?? args.port ?? env.PORT ?? 41235);
  const dataDir = path.resolve(options.dataDir || args.data || env.MUSIC_ROOM_DATA || path.join(ROOT, 'data'));
  const timers = { ...DEFAULT_TIMERS };
  const envTimers = {
    MUSIC_ROOM_AWAY_MS: 'awayMs', MUSIC_ROOM_EMPTY_MS: 'emptyRoomMs', MUSIC_ROOM_REQUEST_MS: 'requestMs',
    MUSIC_ROOM_GRANT_MS: 'grantMs', MUSIC_ROOM_START_TIMEOUT_MS: 'startTimeoutMs',
    MUSIC_ROOM_STALL_MS: 'stallMs', MUSIC_ROOM_GRACE_MS: 'blackoutGraceMs', MUSIC_ROOM_SWEEP_MS: 'sweepMs',
  };
  for (const [key, name] of Object.entries(envTimers)) {
    if (env[key] && Number.isFinite(Number(env[key]))) timers[name] = Number(env[key]);
  }
  Object.assign(timers, options.timers || {});

  fs.mkdirSync(dataDir, { recursive: true });
  const tls = options.tls || await getTls(dataDir, { quiet: options.quiet });
  const store = new Store(dataDir);
  const hub = new Hub({ dataDir, store, timers });
  hub.load();

  let listeningPort = port;
  const info = () => {
    const ips = [...new Set([...lanAddresses(), ...(options.addresses || [])])];
    const urls = ips.map((ip) => `https://${ip}:${listeningPort}/`);
    return { port: listeningPort, addresses: ips, urls, localUrl: `https://localhost:${listeningPort}/` };
  };

  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const headers = {
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
    };
    try {
      const url = new URL(req.url, 'https://local');
      const pathname = decodeURIComponent(url.pathname);
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...headers, 'Content-Type': 'text/plain' });
        res.end('Method not allowed');
        return;
      }
      if (pathname === '/api/info') {
        res.writeHead(200, { ...headers, 'Content-Type': MIME['.json'] });
        res.end(JSON.stringify(info()));
        return;
      }
      if (pathname === '/api/qr.svg') {
        const text = String(url.searchParams.get('text') || '');
        if (!text || text.length > 400 || !/^https?:\/\//.test(text)) {
          res.writeHead(400, { ...headers, 'Content-Type': 'text/plain' });
          res.end('Bad QR text');
          return;
        }
        QRCode.toString(text, { type: 'svg', margin: 1, width: 220, errorCorrectionLevel: 'M' })
          .then((svg) => {
            res.writeHead(200, { ...headers, 'Content-Type': MIME['.svg'] });
            res.end(svg);
          })
          .catch(() => { res.writeHead(500, { ...headers, 'Content-Type': 'text/plain' }); res.end('QR error'); });
        return;
      }
      const file = publicFile(pathname);
      if (!file) {
        res.writeHead(404, { ...headers, 'Content-Type': 'text/plain' });
        res.end('Not found');
        return;
      }
      const full = path.join(PUBLIC, file);
      const body = fs.readFileSync(full);
      res.writeHead(200, { ...headers, 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (err) {
      res.writeHead(500, { ...headers, 'Content-Type': 'text/plain' });
      res.end('Server error');
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'https://local').pathname; } catch { /* bad URL */ }
    if (pathname !== '/ws') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  function handleMessage(ws, msg) {
    const ctx = ws._ctx;
    if (!ctx.kind) {
      if (msg.type === 'lobby') {
        ctx.kind = 'lobby';
        hub.subscribeLobby(ws);
      } else if (msg.type === 'create-room') {
        hub.createFromLobby(ws, msg);
      } else if (msg.type === 'join') {
        hub.joinRoom(ws, msg);
      }
      return;
    }
    if (ctx.kind === 'lobby') {
      if (msg.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
      else if (msg.type === 'create-room') hub.createFromLobby(ws, msg);
      return;
    }
    const room = ctx.room;
    if (!room || room.deleted) return;
    const session = ctx.session;
    switch (msg.type) {
      case 'restore': room.restore(session, msg.trackIds); break;
      case 'add-tracks': room.addTracks(session, msg.tracks); break;
      case 'remove-track': room.removeItem(session, msg.id); break;
      case 'approve-suggestion': room.approveSuggestion(session, msg.id); break;
      case 'decline-suggestion': room.declineSuggestion(session, msg.id); break;
      case 'set-mode': room.setMode(session, msg.mode); break;
      case 'rename-room': room.renameRoom(session, msg.name); break;
      case 'rename-self': room.renameSelf(session, msg.name); break;
      case 'set-shuffle': room.setShuffle(session, msg.enabled); break;
      case 'set-repeat': room.setRepeat(session, msg.mode); break;
      case 'move-track': room.moveTrack(session, msg.id, msg.toIndex); break;
      case 'clear-playlist': room.clearPlaylist(session); break;
      case 'clear-unavailable': room.clearUnavailable(session); break;
      case 'remove-my-tracks': room.removeMyTracks(session); break;
      case 'play': room.play(session); break;
      case 'pause': room.pause(session); break;
      case 'next': room.next(session); break;
      case 'prev': room.prev(session); break;
      case 'seek': room.seek(session, msg.position); break;
      case 'play-track': room.playTrack(session, msg.id); break;
      case 'claim-admin': room.claimAdmin(session); break;
      case 'owner-preparing': room.ownerPreparing(session, msg); break;
      case 'progress': room.progress(session, msg); break;
      case 'track-ended': room.trackEnded(session, msg); break;
      case 'track-failed': room.trackFailed(session, msg); break;
      case 'owner-skip': room.ownerSkip(session, msg); break;
      case 'cancel-grant': room.dropGrant(session); break;
      case 'audio-start': room.audioStart(session, msg); break;
      case 'need-config': room.sendCurrentConfig(session); break;
      case 'request-pcsound': room.requestPcSound(session); break;
      case 'respond-request': room.respondRequest(session, msg); break;
      case 'cancel-request': room.cancelRequest(session, msg); break;
      case 'stop-pcsound': room.stopPcSound(session); break;
      case 'cut-stream': room.cutStream(session); break;
      default: break;
    }
  }

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws._ctx = { kind: null, room: null, session: null };
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});
    ws.on('message', (data, isBinary) => {
      const ctx = ws._ctx;
      if (isBinary) {
        if (ctx.kind === 'room' && ctx.room && !ctx.room.deleted) ctx.room.binary(ctx.session, Buffer.from(data));
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      try { handleMessage(ws, msg); } catch (err) { console.warn('message error', msg.type, err); }
    });
    ws.on('close', () => {
      const ctx = ws._ctx;
      if (ctx.kind === 'lobby') hub.unsubscribeLobby(ws);
      else if (ctx.kind === 'room' && ctx.room && !ctx.room.deleted) ctx.room.detach(ws, ctx.session);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { try { ws.terminate(); } catch { /* ignore */ } continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 5000);
  if (heartbeat.unref) heartbeat.unref();

  const listen = (wanted) => new Promise((resolve, reject) => {
    const onError = (err) => { server.off('listening', onListening); reject(err); };
    const onListening = () => { server.off('error', onError); resolve(server.address().port); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(wanted, '0.0.0.0');
  });
  let actualPort;
  try {
    actualPort = await listen(port);
  } catch (err) {
    if (err.code === 'EADDRINUSE' && options.port == null) {
      actualPort = await listen(0);
      if (!options.quiet) console.log(`Port ${port} is busy, using ${actualPort} instead.`);
    } else throw err;
  }

  listeningPort = actualPort;
  hub.startSweeper();

  const close = async () => {
    clearInterval(heartbeat);
    hub.shutdown();
    for (const ws of wss.clients) { try { ws.terminate(); } catch { /* ignore */ } }
    wss.close();
    await new Promise((resolve) => {
      server.close(() => resolve());
      try { server.closeAllConnections?.(); } catch { /* ignore */ }
    });
  };

  return {
    port: actualPort, dataDir, hub, store, server, close, info,
  };
}

function openBrowser(url) {
  try {
    let child;
    if (process.platform === 'win32') child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    else if (process.platform === 'darwin') child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    else child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch { /* the printed address still works */ }
}

if (require.main === module) {
  startServer().then((app) => {
    const info = app.info();
    console.log('');
    console.log('Music Room is running.');
    console.log(`  On this computer:  ${info.localUrl}`);
    for (const url of info.urls) console.log(`  On your network:   ${url}`);
    if (!info.urls.length) console.log('  No network connection found yet.');
    console.log('');
    console.log('The first time a browser opens this https:// address, it shows a certificate warning.');
    console.log('Choose "Advanced" and "Proceed" once. Only audio is ever shared, never stored.');
    console.log(`  Data folder: ${app.dataDir}`);
    console.log('Press Ctrl+C to stop the server.');
    console.log('');
    if (process.env.MUSIC_ROOM_OPEN === '1') openBrowser(info.localUrl);
    const stop = async () => { await app.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }).catch((err) => {
    console.error('Could not start Music Room:', err.message);
    process.exit(1);
  });
}

module.exports = { startServer };
