const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_e, data) => fn(data));

contextBridge.exposeInMainWorld('room', {
  platform: process.platform,
  hostStart: (opts) => ipcRenderer.invoke('host:start', opts),
  hostStop: () => ipcRenderer.invoke('host:stop'),
  setMode: (mode) => ipcRenderer.send('host:mode', mode),
  onWindowHidden: on('window:hidden'),
  send: (id, msg) => ipcRenderer.send('host:send', id, msg),
  broadcast: (msg) => ipcRenderer.send('host:broadcast', msg),
  sendAudio: (packet) => ipcRenderer.send('audio:packet', packet),
  copy: (text) => ipcRenderer.invoke('clipboard:write', text),
  pickFiles: () => ipcRenderer.invoke('files:pick'),
  addFiles: (files) => ipcRenderer.invoke('files:add', [...files].map((f) => webUtils.getPathForFile(f))),
  readTrack: (id) => ipcRenderer.invoke('files:read', id),
  watchRooms: () => ipcRenderer.invoke('rooms:watch'),
  captureStart: () => ipcRenderer.invoke('capture:start'),
  captureStop: () => ipcRenderer.invoke('capture:stop'),
  onPeerJoin: on('peer:join'),
  onPeerLeave: on('peer:leave'),
  onPeerUpload: on('peer:upload'),
  onRooms: on('rooms'),
  onUsers: on('users'),
  onCaptureData: on('capture:data'),
  onCaptureEnded: on('capture:ended'),
});
