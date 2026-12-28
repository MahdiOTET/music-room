const { app, BrowserWindow, ipcMain, dialog, session, desktopCapturer, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createRoom, watchRooms, AUDIO_EXT } = require('./server');

// LAN only: use real local IPs for WebRTC, and let audio start without a click.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Rooms are on the local network, so never route them through a system proxy.
app.commandLine.appendSwitch('no-proxy-server');

let win;
let room = null;
let watcher = null;
let recorder = null;
let uploadDir = null;
const tracks = new Map(); // id -> file path. The page only ever sees ids.

const emit = (channel, data) => { if (win && !win.isDestroyed()) win.webContents.send(channel, data); };

async function describe(file, fallbackTitle) {
  const id = crypto.randomUUID();
  tracks.set(id, file);
  const track = { id, title: fallbackTitle || path.basename(file, path.extname(file)), artist: '', duration: 0, art: null };
  try {
    const { parseFile } = await import('music-metadata');
    const meta = await parseFile(file, { duration: true });
    track.title = meta.common.title || track.title;
    track.artist = meta.common.artist || '';
    track.duration = meta.format.duration || 0;
    const pic = meta.common.picture?.[0];
    if (pic && /^image\/(jpeg|png|webp)$/.test(pic.format) && pic.data.length < 8e6) {
      track.art = `data:${pic.format};base64,${Buffer.from(pic.data).toString('base64')}`;
    }
  } catch { /* no readable tags: keep the file name */ }
  return track;
}

const describeAll = (files) => Promise.all(
  files.filter((f) => AUDIO_EXT.has(path.extname(f).toLowerCase())).map((f) => describe(f)),
);

function stopRecorder() {
  if (recorder) { recorder.kill(); recorder = null; }
}

function closeRoom() {
  stopRecorder();
  room?.close();
  room = null;
  tracks.clear();
  if (uploadDir) fs.rmSync(uploadDir, { recursive: true, force: true });
  uploadDir = null;
}

ipcMain.handle('host:start', async (_e, { name, hostName }) => {
  closeRoom();
  uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-room-'));
  room = await createRoom({
    name,
    hostName,
    uploadDir,
    onUsers: (list) => emit('users', list),
    onPeerJoin: (p) => emit('peer:join', p),
    onPeerLeave: (p) => emit('peer:leave', p),
    onUpload: async ({ file, title, from }) => emit('peer:upload', { ...(await describe(file, title)), from }),
  });
  return { name: room.name, port: room.port, addresses: room.addresses, users: room.users() };
});
ipcMain.handle('host:stop', () => closeRoom());
ipcMain.on('host:mode', (_e, mode) => room?.setMode(mode));
ipcMain.on('host:send', (_e, id, msg) => room?.send(id, msg));
ipcMain.on('host:broadcast', (_e, msg) => room?.broadcast(msg));
ipcMain.on('audio:packet', (_e, packet) => { if (room && packet) room.broadcastBinary(Buffer.from(packet)); });

ipcMain.handle('clipboard:write', (_e, text) => clipboard.writeText(String(text).slice(0, 100)));

ipcMain.handle('files:pick', async () => {
  const result = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Music', extensions: [...AUDIO_EXT].map((e) => e.slice(1)) }],
  });
  return describeAll(result.filePaths);
});
ipcMain.handle('files:add', (_e, files) => describeAll(files));
ipcMain.handle('files:read', (_e, id) => fs.promises.readFile(tracks.get(id)));

ipcMain.handle('rooms:watch', () => {
  watcher ||= watchRooms((list) => emit('rooms', list));
  return watcher.current();
});

// Linux: record what the speakers are playing (PulseAudio, or PipeWire's Pulse layer).
ipcMain.handle('capture:start', () => new Promise((resolve, reject) => {
  stopRecorder();
  const child = spawn('parec', [
    '--device=@DEFAULT_MONITOR@', '--format=s16le', '--rate=48000', '--channels=2', '--latency-msec=30',
  ]);
  recorder = child;
  child.on('error', () => reject(new Error('Install pulseaudio-utils to share PC sound on Linux.')));
  child.on('spawn', () => resolve());
  child.stdout.on('data', (chunk) => emit('capture:data', chunk));
  child.on('exit', () => { if (recorder === child) { recorder = null; emit('capture:ended'); } });
}));
ipcMain.handle('capture:stop', () => stopRecorder());

function createWindow() {
  win = new BrowserWindow({
    width: 1000, height: 700, minWidth: 860, minHeight: 620,
    title: 'Music Room', icon: path.join(__dirname, 'icon.png'), backgroundColor: '#0c0a14', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  // document.hidden does not change when the window is minimized on Windows, so tell the page directly.
  const sendHidden = () => emit('window:hidden', win.isMinimized() || !win.isVisible());
  for (const event of ['minimize', 'restore', 'hide', 'show']) win.on(event, sendHidden);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Allow the page to reload itself (used when leaving a room), nothing else.
  win.webContents.on('will-navigate', (e, url) => { if (url !== win.webContents.getURL()) e.preventDefault(); });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(() => {
  // Windows and macOS: system sound comes from Chromium's loopback capture.
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer.getSources({ types: ['screen'] })
      .then((sources) => callback({ video: sources[0], audio: 'loopback' }))
      .catch(() => callback({}));
  });
  createWindow();
  app.on('activate', () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});

app.on('window-all-closed', () => { closeRoom(); app.quit(); });
app.on('before-quit', () => closeRoom());
