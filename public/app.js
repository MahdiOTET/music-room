// Music Room web client: lobby, rooms, local music files, PC sound requests and the UI.
const $ = (id) => document.getElementById(id);
const SESSION_KEY = 'mr_session';
const NAME_KEY = 'mr_name';
const ADMIN_KEY = (roomId) => `mr_admin_${roomId}`;
const AUDIO_EXT = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.oga', '.opus', '.webm']);
const BARS_FPS = 30;

// ---------- helpers ----------
let toastQueue = [];
let toastShowing = false;
let toastTimer = 0;
function toast(text) {
  if (!text) return;
  toastQueue.push(String(text));
  if (toastQueue.length > 4) toastQueue.splice(1, toastQueue.length - 4);
  if (!toastShowing) showNextToast();
}
function showNextToast() {
  const text = toastQueue.shift();
  if (text === undefined) { toastShowing = false; return; }
  toastShowing = true;
  const node = $('toast');
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('show');
    setTimeout(() => { toastShowing = false; showNextToast(); }, 220);
  }, Math.min(6000, Math.max(3500, text.length * 45)));
}
const clock = (s) => {
  const total = Math.max(0, Math.floor(Number(s) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};
const fmtSpan = (ms) => {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec >= 60) return `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, '0')}s`;
  return `${sec}s`;
};
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (children.length) node.append(...children);
  return node;
}
function icon(name, extraClass = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', `icon ${extraClass}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();
function safeStoreGet(key) { try { return localStorage.getItem(key); } catch { return null; } }
function safeStoreSet(key, value) {
  try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* private mode */ }
}
function getOrCreateSession() {
  let value = safeStoreGet(SESSION_KEY);
  if (!value || !/^[a-f0-9]{32,64}$/.test(value)) {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    value = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    safeStoreSet(SESSION_KEY, value);
  }
  return value;
}
const getName = () => (safeStoreGet(NAME_KEY) || '').trim() || 'Guest';
const isPhoneLike = () => {
  try {
    if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '')) return true;
    if (navigator.userAgentData?.mobile) return true;
    return typeof matchMedia === 'function'
      && matchMedia('(pointer: coarse)').matches && matchMedia('(max-width: 960px)').matches;
  } catch { return false; }
};
// File handles (so songs survive a refresh) only work reliably in desktop Chromium.
// Chrome on Android exposes showOpenFilePicker too, but its picker is unreliable for audio
// files and its handle persistence is not dependable, so phones use a normal file input.
const handleCapable = () => !isPhoneLike() && typeof window.showOpenFilePicker === 'function';
const secure = () => window.isSecureContext === true;

// ---------- modal ----------
let modalResolve = null;
let modalKeyHandler = null;
let modalReturnFocus = null;
function showModal({ title, body, actions, dismissable = false, icon: iconName = null }) {
  return new Promise((resolve) => {
    if (modalResolve) { const old = modalResolve; modalResolve = null; old(null); }
    modalResolve = resolve;
    modalReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    $('modal-title').textContent = title || '';
    const lines = Array.isArray(body) ? body : [body];
    $('modal-body').replaceChildren(...lines.filter(Boolean).map((part) => (
      part instanceof Node ? part : el('p', { textContent: String(part) })
    )));
    const list = actions || [{ label: 'OK', value: true, primary: true }];
    $('modal-actions').replaceChildren(...list.map((a) => el('button', {
      type: 'button',
      className: `btn ${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}`.trim(),
      textContent: a.label,
      onclick: () => closeModal(a.value),
    })));
    const mi = $('modal-icon');
    const hasDanger = list.some((a) => a.danger);
    const shownIcon = iconName || (hasDanger ? 'alert' : null);
    mi.hidden = !shownIcon;
    mi.className = `modal-icon ${shownIcon === 'edit' ? 'edit' : ''}`.trim();
    if (shownIcon) mi.querySelector('use').setAttribute('href', shownIcon === 'edit' ? '#i-edit' : '#i-alert');
    $('modal').hidden = false;
    $('modal').dataset.dismissable = dismissable ? '1' : '';
    modalKeyHandler = (e) => {
      if (e.key === 'Escape' && dismissable) { e.preventDefault(); closeModal(null); return; }
      if (e.key !== 'Tab') return;
      const focusables = [...$('modal').querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])')]
        .filter((n) => n.offsetParent !== null);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', modalKeyHandler);
    const primary = $('modal-actions').querySelector('button.primary');
    if (primary) setTimeout(() => { try { primary.focus({ preventScroll: true }); } catch { /* ignore */ } }, 0);
  });
}
function closeModal(value) {
  $('modal').hidden = true;
  if (modalKeyHandler) { document.removeEventListener('keydown', modalKeyHandler); modalKeyHandler = null; }
  const resolve = modalResolve;
  modalResolve = null;
  if (resolve) resolve(value);
  const back = modalReturnFocus;
  modalReturnFocus = null;
  if (back && typeof back.focus === 'function') { try { back.focus({ preventScroll: true }); } catch { /* ignore */ } }
}
$('modal').addEventListener('click', (e) => {
  if (e.target === $('modal') && $('modal').dataset.dismissable === '1') closeModal(null);
});
function confirmModal({ title, body, confirmLabel, danger = true, cancelLabel = 'Cancel' }) {
  return showModal({
    title, body, dismissable: true,
    actions: [
      { label: cancelLabel, value: false },
      { label: confirmLabel, value: true, primary: true, danger },
    ],
  }).then((v) => v === true);
}
function showPromptModal({ title, label, value = '', maxLength = 40, placeholder = '', saveLabel = 'Save' }) {
  const input = el('input', { type: 'text', value, maxLength, placeholder, autocomplete: 'off', spellcheck: false });
  input.setAttribute('aria-label', label || title);
  const err = el('p', { className: 'modal-error' });
  const field = label ? el('label', {}, label, input) : input;
  const promise = showModal({
    title, body: [field, err], icon: 'edit', dismissable: true,
    actions: [{ label: 'Cancel', value: null }, { label: saveLabel, value: 'save', primary: true }],
  });
  const saveBtn = $('modal-actions').lastElementChild;
  saveBtn.addEventListener('click', (e) => {
    if (!input.value.trim()) {
      e.stopPropagation();
      e.preventDefault();
      err.textContent = 'Please enter a name.';
      input.focus();
    }
  }, true);
  input.addEventListener('input', () => { if (err.textContent) err.textContent = ''; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); saveBtn.click(); }
  });
  setTimeout(() => { try { input.focus(); input.select(); } catch { /* ignore */ } }, 20);
  return promise.then((choice) => {
    if (choice !== 'save') return null;
    const next = input.value.trim();
    return next || null;
  });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    ta.setAttribute('readonly', '');
    document.body.append(ta); ta.focus(); ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch { return false; }
}
function showCopyFallback(title, url) {
  const input = el('input', { type: 'text', readOnly: true, value: url });
  input.setAttribute('aria-label', 'Link to copy');
  input.addEventListener('focus', () => { try { input.select(); } catch { /* ignore */ } });
  showModal({
    title: title || 'Copy link',
    body: [el('p', { textContent: 'Long-press or select the link below to copy it:' }), input],
    actions: [{ label: 'Done', value: 'ok', primary: true }],
    dismissable: true,
  });
  setTimeout(() => { try { input.focus(); input.select(); } catch { /* ignore */ } }, 30);
}

// ---------- global state ----------
let view = 'lobby'; // which screen is showing: 'lobby' or 'room'
let inRoom = false; // still connected to a room (even while the lobby/menu screen is open)
let roomId = null;
let session = getOrCreateSession();
let adminCode = null;
let ws = null; // room WebSocket
let lobbyWs = null; // lobby/menu WebSocket
let leaveRequested = false;
let replaced = false;
let roomGone = false;
let allowUnload = false;
let wsRetries = 0;
let reconnectTimer = null;
let lobbyRetries = 0;
let state = null;
let serverOffset = 0;
let stateReceivedAt = 0;
let lastRenderSignature = '';
let isAdmin = false;
let info = null;
let adminLink = '';
let seeking = false;
let captureStartedAt = 0;
let ownerBlockedTrackId = null;
let warnedNoHandles = false;
let queueQuery = '';
let panelTab = 'queue';
let dragReorder = null;
let pendingHandleFocus = null;
let currentPalette = null;
let paletteKey = '';
let paletteToken = 0;
let activeBgLayer = 1;

let lobbyRooms = [];
let lobbyServerNow = Date.now();
let lobbyReceivedAt = Date.now();

let myFiles = new Map(); // trackId -> { file, handle? }
let myHandles = new Map(); // trackId -> FileSystemFileHandle
let savedHandleIds = new Set();
let pendingRestoreIds = new Set();
let idbRoomLoad = Promise.resolve();
function removeLocalTrack(id) {
  myFiles.delete(id);
  myHandles.delete(id);
  savedHandleIds.delete(id);
  pendingRestoreIds.delete(id);
  idbDeleteHandle(id);
}

// ---------- WebSocket helpers ----------
function send(msg) {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(msg)); return true; } catch { /* closed */ }
  }
  return false;
}
function sendBinary(buf) {
  if (ws && ws.readyState === 1) {
    try { ws.send(buf); return true; } catch { /* closed */ }
  }
  return false;
}
function isStreamActive() {
  if (!state) return false;
  if (state.playback.mode === 'pcsound') return !!state.pcStream;
  return state.playback.status === 'playing' && !!state.playback.streamReady;
}
function ownedTracks(s) {
  return [...(s.playlist || []), ...(s.suggestions || [])].filter((t) => t.mine);
}

// ---------- browser capabilities ----------
function checkBrowserSupport() {
  let text = '';
  if (!secure()) {
    text = 'This page is not secure, so audio cannot play. Open the https:// address of the server.';
  } else if (typeof window.AudioDecoder !== 'function') {
    text = 'This browser cannot play the room audio. Use an up-to-date Chrome, Edge, Firefox or Safari.';
  } else if (typeof window.AudioEncoder !== 'function') {
    text = 'You can listen in this browser, but adding songs and sharing PC sound need a recent Chrome, Edge, Firefox or Safari.';
  }
  $('browser-warning').textContent = text;
  $('browser-warning').hidden = !text;
}

// ---------- lobby ----------
async function loadInfo() {
  if (info) return info;
  try {
    const res = await fetch('/api/info');
    info = await res.json();
  } catch {
    info = { urls: [], addresses: [], localUrl: `${location.origin}/` };
  }
  if (!Array.isArray(info.urls)) info.urls = [];
  return info;
}
function lanBases() {
  const urls = (info?.urls || []).filter(Boolean).map((u) => u.replace(/\/+$/, ''));
  if (urls.length) return urls;
  return [location.origin];
}
function renderServerShare() {
  const urls = info?.urls || [];
  const box = $('share-server');
  if (!urls.length) { box.hidden = true; return; }
  box.hidden = false;
  $('server-urls').replaceChildren(...urls.map((url) => el('button', {
    textContent: url, title: `Copy ${url}`,
    onclick: async () => { const ok = await copyText(url); if (ok) toast(`Copied ${url}`); else showCopyFallback('Copy server link', url); },
  })));
  const qr = $('server-qr');
  qr.src = `/api/qr.svg?text=${encodeURIComponent(urls[0])}`;
  qr.hidden = false;
}
function roomIsCurrent(r) {
  return inRoom && r.id === roomId;
}
async function openRoomTarget(id, name) {
  if (inRoom && id === roomId) { returnToRoom(); return; }
  if (inRoom) {
    const ok = await confirmModal({
      title: `Leave ${state?.room?.name || 'this room'}?`,
      body: [`Opening "${name}" will leave your current room. Your songs will stop being available while you are away.`],
      confirmLabel: 'Leave and open',
    });
    if (!ok) return;
    allowUnload = true;
  }
  location.href = `/r/${id}`;
}
async function openAddressTarget(url) {
  if (inRoom) {
    const ok = await confirmModal({
      title: `Leave ${state?.room?.name || 'this room'}?`,
      body: ['Opening another server will leave your current room. Your songs will stop being available while you are away.'],
      confirmLabel: 'Leave and open',
    });
    if (!ok) return;
    allowUnload = true;
  }
  location.href = url;
}
function renderLobby() {
  // While in a room, the active-room card above already represents it; list only other rooms.
  const rooms = inRoom ? lobbyRooms.filter((r) => !roomIsCurrent(r)) : lobbyRooms;
  $('open-rooms-lede').textContent = inRoom ? 'Other rooms on this network running Music Room' : 'Rooms on this network running Music Room';
  $('no-rooms').hidden = rooms.length > 0;
  $('no-rooms').textContent = inRoom
    ? 'No other open rooms right now. Create one below, or open the address another person shares.'
    : 'No open rooms yet. Create one, or open the address another person shares.';
  $('rooms').replaceChildren(...rooms.map((r) => {
    const li = el('li', { className: 'room-row' });
    li.append(el('div', { className: 'room-avatar', 'aria-hidden': 'true', textContent: initial(r.name) }));
    const label = el('button', {
      type: 'button', className: 'label', title: `Join ${r.name}`,
      onclick: () => openRoomTarget(r.id, r.name),
    });
    label.append(el('span', { className: 'room-name', textContent: r.name }));
    const bits = [`${r.online} online`, `${r.tracks} ${r.tracks === 1 ? 'song' : 'songs'}`];
    if (r.streaming === 'pc') bits.push('PC sound live');
    else if (r.streaming === 'playlist') bits.push('Playing');
    else if (r.status === 'paused') bits.push('Paused');
    const meta = el('span', { className: 'room-meta' });
    if (r.streaming === 'playlist' || r.status === 'playing') meta.append(el('span', { className: 'live-dot', 'aria-hidden': 'true' }));
    meta.append(bits.join(' · '));
    if (r.online === 0) {
      const localDeadline = lobbyReceivedAt + ((r.closesAt || (r.emptySince + 3600000)) - lobbyServerNow);
      const span = el('span', { className: 'countdown' });
      span.dataset.deadline = String(localDeadline);
      meta.append(' · empty, closes in ', span);
    }
    label.append(meta);
    const btn = el('button', {
      type: 'button', className: 'join-btn', textContent: 'Join',
      onclick: () => openRoomTarget(r.id, r.name),
    });
    li.append(label, btn);
    return li;
  }));
  if (inRoom) renderActiveRoom();
}
function closeLobbySocket() {
  if (!lobbyWs) return;
  const sock = lobbyWs;
  lobbyWs = null;
  try { sock.close(); } catch { /* ignore */ }
}
function connectLobby() {
  if (view !== 'lobby') return;
  if (lobbyWs && lobbyWs.readyState <= 1) return;
  let sock;
  try { sock = new WebSocket(`wss://${location.host}/ws`); } catch { return; }
  lobbyWs = sock;
  sock.onopen = () => { lobbyRetries = 0; try { sock.send(JSON.stringify({ type: 'lobby' })); } catch { /* closed */ } };
  sock.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'lobby') {
      lobbyRooms = Array.isArray(msg.rooms) ? msg.rooms : [];
      lobbyServerNow = Number(msg.serverNow) || Date.now();
      lobbyReceivedAt = Date.now();
      renderLobby();
    } else if (msg.type === 'room-created') {
      if (msg.session) { session = msg.session; safeStoreSet(SESSION_KEY, session); }
      safeStoreSet(ADMIN_KEY(msg.roomId), msg.adminCode);
      allowUnload = true;
      location.href = `/r/${msg.roomId}`;
    } else if (msg.type === 'error') {
      toast(msg.message || 'Could not create the room.');
      $('create').disabled = false;
      if (inRoom) allowUnload = false;
    }
  };
  sock.onclose = () => {
    if (view !== 'lobby' || lobbyWs !== sock) return;
    lobbyWs = null;
    lobbyRetries++;
    setTimeout(connectLobby, Math.min(1000 * lobbyRetries, 4000));
  };
  sock.onerror = () => {};
}
function addressToUrl(value) {
  let v = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*(:\d{1,5})?$/.test(v)) return null;
  if (!v.includes(':')) v += ':41235';
  return `https://${v}/`;
}
function renderMenuChrome() {
  const active = inRoom && !!state;
  $('active-room-card').hidden = !active;
  $('other-room-note').hidden = !inRoom;
  const name = state?.room?.name || 'your room';
  if (inRoom) {
    $('lobby-heading').textContent = 'Find a room, or start your own';
    $('lobby-sub').textContent = `You're still connected to ${name} — the music keeps playing while you browse.`;
  } else {
    $('lobby-heading').textContent = 'Find a room, or start your own';
    $('lobby-sub').textContent = 'Listen together on your network. No app to install — everyone joins from a browser.';
  }
  renderActiveRoom();
}
function renderActiveRoom() {
  if (!inRoom || !state) {
    $('active-room-card').hidden = true;
    return;
  }
  const s = state;
  const pc = s.playback.mode === 'pcsound';
  const cur = pc ? null : (s.playlist.find((t) => t.id === s.playback.currentTrackId) || null);
  const playing = pc ? !!s.pcStream : s.playback.status === 'playing';
  let trackLine;
  if (pc) trackLine = s.pcStream ? `PC sound live from ${s.pcStream.streamerName}` : 'PC sound';
  else if (cur) trackLine = `${cur.title}${cur.artist ? ` · ${cur.artist}` : ''}`;
  else trackLine = 'Nothing playing yet';
  const host = s.users.find((u) => u.isAdmin)?.name;
  const metaBits = [`${s.users.length} ${s.users.length === 1 ? 'listener' : 'listeners'}`];
  if (host) metaBits.push(`Host: ${host}`);

  const activeCover = $('active-cover');
  activeCover.replaceChildren();
  if (cur?.cover) activeCover.append(el('img', { src: cur.cover, alt: '' }));
  $('active-room-name').textContent = s.room.name;
  const meta = $('active-room-meta');
  meta.replaceChildren();
  if (playing) {
    const eq = el('span', { className: 'eq', 'aria-hidden': 'true' });
    eq.append(el('b'), el('b'), el('b'));
    meta.append(eq);
  }
  meta.append(el('b', { textContent: trackLine }), document.createTextNode(` · ${metaBits.join(' · ')}`));
  $('active-room-card').hidden = false;
}
function showLobbyScreen({ push = false } = {}) {
  if (!inRoom) return;
  view = 'lobby';
  if (push) history.pushState({ menu: true }, '', '/');
  $('start').hidden = false;
  $('stage').hidden = true;
  $('share-popover').hidden = true;
  $('share-btn').setAttribute('aria-expanded', 'false');
  closeSettingsPopover();
  $('clear-menu').hidden = true;
  $('clear-menu-btn')?.setAttribute('aria-expanded', 'false');
  $('my-name').value = getName();
  renderMenuChrome();
  renderLobby();
  connectLobby();
  applyCurrentTheme();
}
function openMenu() {
  if (!inRoom) return;
  showLobbyScreen({ push: true });
  window.scrollTo(0, 0);
}
function showRoomScreen({ push = false } = {}) {
  if (!inRoom) return;
  view = 'room';
  if (push) history.pushState(null, '', `/r/${roomId}`);
  else if (location.pathname !== `/r/${roomId}`) history.replaceState(null, '', `/r/${roomId}`);
  closeLobbySocket();
  $('start').hidden = true;
  $('stage').hidden = false;
  $('share-popover').hidden = true;
  if (state) {
    lastRenderSignature = '';
    renderState(state);
  }
  applyCurrentTheme();
  updateSoundBanner();
  syncBars();
}
function returnToRoom() {
  showRoomScreen({ push: true });
  window.scrollTo(0, 0);
}
async function enterLobby() {
  view = 'lobby';
  inRoom = false;
  roomId = null;
  $('start').hidden = false;
  $('stage').hidden = true;
  $('my-name').value = getName();
  renderMenuChrome();
  checkBrowserSupport();
  loadInfo().then(renderServerShare);
  connectLobby();
  applyCurrentTheme();
}

// ---------- room: connection ----------
function connectRoom() {
  if (!inRoom || leaveRequested || replaced || roomGone) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  let sock;
  try { sock = new WebSocket(`wss://${location.host}/ws`); } catch { scheduleReconnect(); return; }
  ws = sock;
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => {
    wsRetries = 0;
    send({ type: 'join', roomId, name: getName(), session, adminCode: adminCode || undefined });
  };
  sock.onmessage = (e) => {
    if (sock !== ws) return;
    if (typeof e.data === 'string') {
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      handleRoomMessage(msg);
    } else if (e.data instanceof ArrayBuffer) {
      MRAudio.playPacket(e.data);
    } else if (e.data && e.data.buffer) {
      MRAudio.playPacket(e.data.buffer);
    }
  };
  sock.onclose = () => {
    if (sock !== ws) return;
    ws = null;
    if (!inRoom || leaveRequested || replaced || roomGone) return;
    MRAudio.handleStreamStop();
    scheduleReconnect();
  };
  sock.onerror = () => {};
}
function scheduleReconnect() {
  if (reconnectTimer || !inRoom || leaveRequested || replaced || roomGone) return;
  wsRetries++;
  if (wsRetries > 12) {
    $('subtitle').textContent = 'Connection lost.';
    toast('The room cannot be reached any more.');
    return;
  }
  $('subtitle').textContent = 'Connection lost. Trying again…';
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connectRoom(); }, Math.min(1000 + wsRetries * 400, 3000));
}

function handleRoomMessage(msg) {
  switch (msg.type) {
    case 'welcome':
      if (msg.session) { session = msg.session; safeStoreSet(SESSION_KEY, session); }
      if (msg.name) safeStoreSet(NAME_KEY, msg.name);
      $('subtitle').textContent = 'Connected';
      applyState(msg.snapshot);
      restoreOwned();
      break;
    case 'admin-secret':
      if (msg.adminCode) {
        adminCode = msg.adminCode;
        safeStoreSet(ADMIN_KEY(roomId), adminCode);
        if (state) renderState(state);
      }
      break;
    case 'state':
      applyState(msg);
      break;
    case 'audio-config':
      MRAudio.handleAudioConfig(msg);
      syncBars();
      break;
    case 'stream-stop':
      MRAudio.handleStreamStop();
      if (ownerBlockedTrackId) { ownerBlockedTrackId = null; closeModal('stopped'); }
      syncBars();
      break;
    case 'you-are-up':
      ownerBlockedTrackId = null;
      MRAudio.handleYouAreUp(msg);
      break;
    case 'source-seek':
      MRAudio.handleSourceSeek(msg);
      break;
    case 'request':
      break; // the state message shows the request with its buttons
    case 'request-sent':
      toast('Request sent. Waiting for an answer…');
      break;
    case 'request-accepted':
      onRequestAccepted(msg);
      break;
    case 'request-cancelled':
      toast('Request cancelled.');
      break;
    case 'request-busy':
    case 'error':
      toast(msg.message || 'That did not work.');
      break;
    case 'stream-denied':
      toast(msg.message || 'Sharing was not allowed.');
      if (MRAudio.isCapturing()) MRAudio.stopCapture(false);
      MRAudio.stopOwnerPlayback();
      break;
    case 'stream-cut':
      onStreamCut(msg.reason);
      break;
    case 'notice':
      toast(msg.text || '');
      break;
    case 'tracks-pending':
      toast('Sent to the host for approval.');
      break;
    case 'suggestion-approved':
      toast('The host added your song.');
      break;
    case 'owned-removed':
      if (state) applyState(state);
      break;
    case 'track-unusable':
      if (msg.id) {
        removeLocalTrack(msg.id);
        if (state) { lastRenderSignature = ''; renderState(state); }
      }
      break;
    case 'replaced':
      replaced = true;
      try { ws?.close(); } catch { /* ignore */ }
      MRAudio.stopEverything();
      showRoomClosedModal('This room is open in another tab.', 'Back to rooms', '/');
      break;
    case 'room-not-found':
      roomGone = true;
      try { ws?.close(); } catch { /* ignore */ }
      MRAudio.stopEverything();
      showRoomClosedModal(msg.message || 'This room no longer exists.', 'Back to rooms', '/');
      break;
    default:
      break;
  }
}
function showRoomClosedModal(text, label, target) {
  if (ownerBlockedTrackId) { ownerBlockedTrackId = null; }
  showModal({ title: 'Music Room', body: [text], actions: [{ label, value: 'ok', primary: true }] }).then(() => { location.href = target; });
}

// ---------- room: state ----------
// Everything visible in the room except the moving playback position. Position-only updates
// (once a second while a song plays) then do not rebuild the DOM.
function stateSignature(s) {
  const track = (t) => [t.id, t.title, t.artist, t.duration, t.available, t.mine, t.ownerName, t.canRemove,
    t.id === s.playback.currentTrackId ? (t.cover || '') : ''];
  return JSON.stringify({
    room: s.room, you: s.you, adminOnline: s.adminOnline, users: s.users,
    playlist: s.playlist.map(track), suggestions: s.suggestions.map(track),
    playback: {
      mode: s.playback.mode, status: s.playback.status, currentTrackId: s.playback.currentTrackId,
      duration: s.playback.duration, streamReady: s.playback.streamReady,
      wasPlayingBeforePc: s.playback.wasPlayingBeforePc,
      shuffle: s.playback.shuffle, repeat: s.playback.repeat,
      pcId: s.pcStream?.streamerSessionId,
    },
    pcStream: s.pcStream, requests: s.requests, emptySince: s.emptySince,
  });
}

function applyState(s) {
  if (!s || s.type !== 'state') return;
  const previous = state;
  if (previous) {
    const covers = new Map();
    for (const t of [...(previous.playlist || []), ...(previous.suggestions || [])]) covers.set(t.id, t.cover);
    for (const t of [...(s.playlist || []), ...(s.suggestions || [])]) {
      if (t.cover === undefined) t.cover = covers.has(t.id) ? covers.get(t.id) : null;
    }
  }
  state = s;
  serverOffset = Date.now() - (Number(s.serverNow) || Date.now());
  stateReceivedAt = performance.now();
  if (s.room?.id) roomId = s.room.id;
  if (s.you?.name && s.you.name !== getName()) {
    safeStoreSet(NAME_KEY, s.you.name);
    $('my-name').value = s.you.name;
  }
  const adminNow = !!s.you?.isAdmin;
  if (adminNow !== isAdmin) {
    isAdmin = adminNow;
    if (!isAdmin) {
      adminCode = null;
      safeStoreSet(ADMIN_KEY(roomId), null);
    }
  }
  pruneLocal(ownedTracks(s));
  if (MRAudio.isCapturing()) {
    const meStreaming = s.playback.mode === 'pcsound' && s.pcStream?.streamerSessionId === session;
    const settled = captureStartedAt && Date.now() - captureStartedAt > 2500;
    if (settled && (s.playback.mode !== 'pcsound' || !meStreaming)) MRAudio.stopCapture(false);
  }
  const signature = stateSignature(s);
  if (signature !== lastRenderSignature) {
    lastRenderSignature = signature;
    renderState(s);
  } else {
    updateTimeline();
    updateCountdowns();
    updateSoundBanner();
  }
  syncBars();
}

function showArt(art) {
  const ok = typeof art === 'string' && art.startsWith('data:image/');
  $('art').hidden = !ok;
  $('art-fallback').hidden = ok;
  if (ok) { if ($('art').getAttribute('src') !== art) $('art').src = art; }
  else $('art').removeAttribute('src');
}

// ---------- cover-art driven background ----------
function rgbMix(a, b, t) {
  return {
    r: Math.round(a.r + (b.r - a.r) * t),
    g: Math.round(a.g + (b.g - a.g) * t),
    b: Math.round(a.b + (b.b - a.b) * t),
  };
}
function rgbString(c, alpha = 1) {
  return alpha >= 1 ? `rgb(${c.r}, ${c.g}, ${c.b})` : `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`;
}
function makePalette(dominant, secondary, accent) {
  const dark = { r: 9, g: 8, b: 17 };
  return {
    dominant, secondary, accent,
    base: rgbMix(dominant, dark, 0.80),
    baseTop: rgbMix(dominant, { r: 24, g: 16, b: 46 }, 0.76),
    artGlow: rgbString(accent, 0.58),
    artGlow2: rgbString(secondary, 0.48),
  };
}
const DEFAULT_PALETTE = makePalette({ r: 255, g: 110, b: 150 }, { r: 140, g: 80, b: 220 }, { r: 255, g: 150, b: 100 });
const paletteCache = new Map();
function paletteBackground(p, soft) {
  const k = soft ? 0.55 : 1;
  const base = soft ? rgbMix(p.base, darkBase(), 0.5) : p.base;
  const baseTop = soft ? rgbMix(p.baseTop, darkBase(), 0.45) : p.baseTop;
  return [
    `radial-gradient(62% 76% at 16% 46%, ${rgbString(p.accent, 0.34 * k)}, transparent 64%)`,
    `radial-gradient(56% 66% at 82% 10%, ${rgbString(p.secondary, 0.28 * k)}, transparent 66%)`,
    `radial-gradient(52% 60% at 58% 98%, ${rgbString(p.dominant, 0.2 * k)}, transparent 70%)`,
    `linear-gradient(155deg, ${rgbString(baseTop)} 0%, ${rgbString(base)} 46%, ${rgbString(rgbMix(base, darkBase(), 0.55))} 100%)`,
  ].join(', ');
}
function darkBase() { return { r: 8, g: 7, b: 15 }; }
function applyTheme(palette = DEFAULT_PALETTE) {
  currentPalette = palette;
  const soft = view !== 'room';
  const a = $('bg-a');
  const b = $('bg-b');
  const next = activeBgLayer === 0 ? b : a;
  const prev = activeBgLayer === 0 ? a : b;
  next.style.background = paletteBackground(palette, soft);
  next.classList.add('on');
  prev.classList.remove('on');
  activeBgLayer = activeBgLayer === 0 ? 1 : 0;
  document.documentElement.style.setProperty('--art-glow', palette.artGlow);
  document.documentElement.style.setProperty('--art-glow-2', palette.artGlow2);
}
function applyCurrentTheme() {
  applyTheme(currentPalette || DEFAULT_PALETTE);
}
function extractPaletteFromImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const size = 36;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        const bins = new Map();
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 180) continue;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          const max = Math.max(r, g, b) / 255;
          const min = Math.min(r, g, b) / 255;
          const l = (max + min) / 2;
          if (l < 0.07 || l > 0.94) continue;
          const d = max - min;
          if (d < 0.04) continue;
          const s = d / (1 - Math.abs(2 * l - 1));
          if (s < 0.1) continue;
          const rr = r / 255, gg = g / 255, bb = b / 255;
          let h;
          if (max === rr) h = ((gg - bb) / d) % 6;
          else if (max === gg) h = (bb - rr) / d + 2;
          else h = (rr - gg) / d + 4;
          h = (h * 60 + 360) % 360;
          const bin = Math.floor(h / 30) % 12;
          const w = s * (1 - Math.abs(l - 0.55) * 1.3) + 0.03;
          const cur = bins.get(bin) || { w: 0, r: 0, g: 0, b: 0, sat: 0 };
          cur.w += w; cur.r += r * w; cur.g += g * w; cur.b += b * w; cur.sat += s * w;
          bins.set(bin, cur);
        }
        const list = [...bins.values()].map((c) => ({
          w: c.w,
          sat: c.sat / c.w,
          color: { r: Math.round(c.r / c.w), g: Math.round(c.g / c.w), b: Math.round(c.b / c.w) },
        })).sort((x, y) => y.w - x.w);
        if (!list.length) { resolve(null); return; }
        const dominant = list[0].color;
        const secondary = list[1]?.color || dominant;
        const accent = [...list].sort((x, y) => y.sat - x.sat)[0].color;
        resolve(makePalette(dominant, secondary, accent));
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
function paletteKeyFor(track) {
  if (!track) return 'default';
  if (!track.cover) return `${track.id}:none`;
  return `${track.id}:${track.cover.length}:${track.cover.slice(-40)}`;
}
function applyTrackPalette(track) {
  const key = paletteKeyFor(track);
  if (key === paletteKey) { applyCurrentTheme(); return; }
  paletteKey = key;
  const token = ++paletteToken;
  if (!track || !track.cover) { applyTheme(DEFAULT_PALETTE); return; }
  if (paletteCache.has(key)) { applyTheme(paletteCache.get(key) || DEFAULT_PALETTE); return; }
  applyTheme(currentPalette || DEFAULT_PALETTE);
  extractPaletteFromImage(track.cover).then((palette) => {
    paletteCache.set(key, palette || DEFAULT_PALETTE);
    if (token !== paletteToken || paletteKey !== key) return;
    applyTheme(palette || DEFAULT_PALETTE);
  }).catch(() => {});
}

function renderShare() {
  if (view !== 'room' || !roomId) return;
  const bases = lanBases();
  const links = bases.map((base) => `${base}/r/${roomId}`);
  const shareButtons = [];
  if (links.length && typeof navigator.share === 'function') {
    shareButtons.push(el('button', {
      className: 'share-native',
      type: 'button',
      textContent: 'Share…',
      title: 'Share this room link',
      onclick: async () => {
        try {
          await navigator.share({
            title: state?.room?.name ? `${state.room.name} · Music Room` : 'Music Room',
            url: links[0],
          });
        } catch (err) {
          if (err?.name !== 'AbortError') toast('Could not open the share sheet.');
        }
      },
    }));
  }
  $('share').replaceChildren(...shareButtons, ...links.map((url) => el('button', {
    textContent: links.length > 1 ? `Copy room link · ${new URL(url).host.split(':')[0]}` : 'Copy room link',
    title: `Copy ${url}`,
    onclick: async () => {
      const ok = await copyText(url);
      if (ok) toast('Room link copied.');
      else showCopyFallback('Copy room link', url);
    },
  })));
  const qr = $('room-qr');
  if (links.length) {
    $('share-extra').hidden = false;
    qr.src = `/api/qr.svg?text=${encodeURIComponent(links[0])}`;
    qr.hidden = false;
  } else {
    $('share-extra').hidden = true;
  }
}
function renderAdminLink() {
  if (!isAdmin || !adminCode) { $('admin-link-box').hidden = true; return; }
  const base = lanBases()[0];
  adminLink = `${base}/r/${roomId}?admin=${encodeURIComponent(adminCode)}`;
  $('admin-link-box').hidden = false;
}
function openSettingsPopover() {
  if (!state) return;
  renderHostSettings(state);
  $('settings-popover').hidden = false;
  $('settings-btn').setAttribute('aria-expanded', 'true');
  hideSharePopover();
}
function closeSettingsPopover() {
  const pop = $('settings-popover');
  if (!pop) return;
  pop.hidden = true;
  $('settings-btn')?.setAttribute('aria-expanded', 'false');
}
function announce(text) {
  const node = $('sr-live');
  if (!node) return;
  node.textContent = '';
  setTimeout(() => { node.textContent = text; }, 25);
}

async function promptRenameSelf() {
  if (!state) return;
  const cur = state.you?.name || getName();
  const next = await showPromptModal({ title: 'Change your name', label: 'Your name', value: cur, saveLabel: 'Save name' });
  if (!next || next === cur) return;
  send({ type: 'rename-self', name: next });
}
async function promptRenameRoom() {
  if (!isAdmin || !state) return;
  const cur = state.room.name;
  const next = await showPromptModal({ title: 'Rename the room', label: 'Room name', value: cur, saveLabel: 'Save name' });
  if (!next || next === cur) return;
  send({ type: 'rename-room', name: next });
}
function renderUsers(s) {
  $('users-title').textContent = `In the room (${s.users.length})`;
  $('tab-members-count').textContent = String(s.users.length);
  $('users').replaceChildren(...s.users.map((u) => {
    const inner = [
      el('span', { className: 'avatar', 'aria-hidden': 'true', textContent: initial(u.name) }),
      el('span', { className: 'u-name', textContent: u.name }),
    ];
    if (u.isAdmin) {
      inner.push(el('span', { className: 'u-tag', 'aria-hidden': 'true', textContent: 'Host' }));
      inner.push(el('span', { className: 'sr-only', textContent: '(host)' }));
    }
    if (u.you) {
      inner.push(el('span', { className: 'sr-only', textContent: '(you)' }));
      inner.push(icon('edit', 'pencil'));
    }
    if (u.streamingPc) {
      inner.push(el('span', { className: 'u-tag', 'aria-hidden': 'true', textContent: 'Sharing PC' }));
      inner.push(el('span', { className: 'sr-only', textContent: '(sharing PC)' }));
    }
    const cls = `user-chip ${u.you ? 'you' : ''}`.trim();
    const node = u.you
      ? el('button', {
        type: 'button', className: cls, title: 'Change your name',
        onclick: promptRenameSelf,
      }, ...inner)
      : el('span', { className: cls }, ...inner);
    return el('li', {}, node);
  }));
}

function clearQueueSearch() {
  queueQuery = '';
  $('queue-search').value = '';
  if (state) renderQueue(state);
  try { $('queue-search').focus(); } catch { /* ignore */ }
}
function setPanelTab(tab, { focus = false } = {}) {
  panelTab = tab === 'members' ? 'members' : 'queue';
  const isQueue = panelTab === 'queue';
  $('tab-queue').classList.toggle('on', isQueue);
  $('tab-members').classList.toggle('on', !isQueue);
  $('tab-queue').setAttribute('aria-selected', String(isQueue));
  $('tab-members').setAttribute('aria-selected', String(!isQueue));
  $('tab-queue').tabIndex = isQueue ? 0 : -1;
  $('tab-members').tabIndex = isQueue ? -1 : 0;
  $('panel-queue').hidden = !isQueue;
  $('panel-members').hidden = isQueue;
  if (focus) $(isQueue ? 'tab-queue' : 'tab-members').focus();
}
function onPanelTabKey(e) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  let next = panelTab === 'queue' ? 'members' : 'queue';
  if (e.key === 'Home') next = 'queue';
  else if (e.key === 'End') next = 'members';
  setPanelTab(next, { focus: true });
}
function renderQueueTools(s) {
  const mine = ownedTracks(s);
  const showHost = isAdmin;
  $('host-tools').hidden = !(showHost || mine.length > 0);
  const clearWrap = $('clear-menu-btn').closest('.menu-wrap');
  clearWrap.hidden = !showHost;
  if (!showHost) { $('clear-menu').hidden = true; $('clear-menu-btn').setAttribute('aria-expanded', 'false'); }
  $('remove-mine-btn').hidden = mine.length === 0;
  $('remove-mine-btn').title = `Remove ${mine.length} of your ${mine.length === 1 ? 'song' : 'songs'} from the room`;
}
function clearDropMarkers() {
  for (const row of document.querySelectorAll('#queue .qrow')) row.classList.remove('drop-before', 'drop-after');
}
function onReorderMove(e) {
  const d = dragReorder;
  if (!d) return;
  if (!d.active) {
    if (Math.abs(e.clientY - d.startY) < 4) return;
    d.active = true;
    d.li.classList.add('dragging');
  }
  const queue = $('queue');
  const qr = queue.getBoundingClientRect();
  const queueScrolls = queue.scrollHeight > queue.clientHeight + 1 && getComputedStyle(queue).overflowY !== 'visible';
  if (queueScrolls) {
    if (e.clientY < qr.top + 38) queue.scrollTop -= 12;
    else if (e.clientY > qr.bottom - 38) queue.scrollTop += 12;
  } else {
    // Phones lay the queue out on the page itself, so drag near the screen edge scrolls the page.
    if (e.clientY < 72) window.scrollBy(0, -14);
    else if (e.clientY > window.innerHeight - 72) window.scrollBy(0, 14);
  }
  const rows = [...queue.querySelectorAll('.qrow')];
  let target = null;
  let before = true;
  for (const row of rows) {
    if (row === d.li) continue;
    const r = row.getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) { target = row; before = true; break; }
    target = row;
    before = false;
  }
  clearDropMarkers();
  if (!target) { d.toIdx = d.fromIdx; return; }
  const targetIdx = state.playlist.findIndex((x) => x.id === target.dataset.id);
  if (targetIdx < 0) { d.toIdx = d.fromIdx; return; }
  const slot = before ? targetIdx : targetIdx + 1;
  const finalIdx = d.fromIdx < slot ? slot - 1 : slot;
  const clamped = Math.max(0, Math.min(state.playlist.length - 1, finalIdx));
  if (clamped === d.fromIdx) { d.toIdx = d.fromIdx; return; }
  d.toIdx = clamped;
  target.classList.add(before ? 'drop-before' : 'drop-after');
}
function onReorderEnd() {
  const d = dragReorder;
  if (!d) return;
  dragReorder = null;
  d.handle.removeEventListener('pointermove', onReorderMove);
  d.handle.removeEventListener('pointerup', onReorderEnd);
  d.handle.removeEventListener('pointercancel', onReorderEnd);
  clearDropMarkers();
  d.li.classList.remove('dragging');
  if (!d.active || d.toIdx === d.fromIdx) return;
  const track = state?.playlist.find((x) => x.id === d.id);
  pendingHandleFocus = d.id;
  announce(`${track?.title || 'Song'} moved to position ${d.toIdx + 1} of ${state.playlist.length}.`);
  send({ type: 'move-track', id: d.id, toIndex: d.toIdx });
}
function startReorder(e, id, li, handle) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (!state || queueQuery.trim()) return;
  const fromIdx = state.playlist.findIndex((x) => x.id === id);
  if (fromIdx < 0 || state.playlist.length < 2) return;
  e.preventDefault();
  e.stopPropagation();
  dragReorder = { id, fromIdx, toIdx: fromIdx, li, handle, startY: e.clientY, active: false };
  try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  handle.addEventListener('pointermove', onReorderMove);
  handle.addEventListener('pointerup', onReorderEnd);
  handle.addEventListener('pointercancel', onReorderEnd);
}
function renderQueue(s) {
  const curId = s.playback?.currentTrackId;
  $('queue-title').textContent = s.playback.mode === 'pcsound'
    ? 'Playlist paused'
    : (s.playback.status === 'paused' ? 'Queue (paused)' : 'Queue');
  const q = queueQuery.trim().toLowerCase();
  const all = s.playlist;
  $('tab-queue-count').textContent = all.length ? String(all.length) : '';
  const shown = q ? all.filter((t) => [t.title, t.artist, t.album, t.ownerName].some((v) => String(v || '').toLowerCase().includes(q))) : all;
  const totalDur = all.reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
  const durText = totalDur > 0
    ? ` · ${totalDur >= 3600 ? `${Math.floor(totalDur / 3600)}h ${Math.round((totalDur % 3600) / 60)}m` : `${Math.round(totalDur / 60)} min`}`
    : '';
  $('queue-count').textContent = q
    ? `${shown.length} of ${all.length} ${all.length === 1 ? 'song' : 'songs'}`
    : `${all.length} ${all.length === 1 ? 'song' : 'songs'}${durText}${s.playback.status === 'paused' && all.length ? ' · Paused' : ''}`;
  $('queue-search-clear').hidden = !q;

  $('queue').replaceChildren(...shown.map((t) => {
    const isCurrent = t.id === curId;
    const li = el('li', {
      className: ['qrow', isCurrent ? 'current' : '', t.available ? '' : 'unavailable', t.mine ? 'you-own' : ''].filter(Boolean).join(' '),
    });
    li.dataset.id = t.id;
    if (isAdmin) {
      const canReorder = !q && all.length > 1;
      const handle = el('span', {
        className: `drag-handle ${canReorder ? '' : 'disabled'}`.trim(),
        role: 'button',
        tabIndex: canReorder ? 0 : -1,
        'aria-label': `Reorder ${t.title}`,
        title: canReorder ? 'Drag to reorder, or use arrow keys' : 'Clear search to reorder',
      });
      handle.dataset.reorderId = t.id;
      handle.append(icon('grip'));
      if (canReorder) {
        handle.addEventListener('pointerdown', (e) => startReorder(e, t.id, li, handle));
        handle.addEventListener('keydown', (e) => {
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
          e.preventDefault();
          const idx = state.playlist.findIndex((x) => x.id === t.id);
          const to = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
          if (to < 0 || to >= state.playlist.length) return;
          pendingHandleFocus = t.id;
          announce(`${t.title} moved to position ${to + 1} of ${state.playlist.length}.`);
          send({ type: 'move-track', id: t.id, toIndex: to });
        });
      }
      li.append(handle);
    }
    const cover = el('div', { className: 'qcover', 'aria-hidden': 'true' });
    if (t.cover) cover.append(el('img', { src: t.cover, alt: '' }));
    li.append(cover);

    const main = el('div', { className: 'qmain' });
    const titleRow = el('div', { className: 'qtitle' });
    const tip = `${t.title}${t.artist ? ` — ${t.artist}` : ''} · added by ${t.ownerName}${t.available ? '' : ' · unavailable: the owner is away or has not restored the file'}`;
    if (isAdmin) {
      titleRow.append(el('button', {
        type: 'button', className: 'label', textContent: t.title, title: tip, disabled: !t.available,
        onclick: () => send({ type: 'play-track', id: t.id }),
      }));
    } else {
      titleRow.append(el('span', { className: 'label', textContent: t.title, title: tip }));
    }
    if (!t.available) titleRow.append(el('span', { className: 'unavail', textContent: 'Unavailable' }));
    main.append(titleRow);
    const sub = [t.artist || '', `Added by ${t.ownerName}${t.mine ? ' (you)' : ''}`].filter(Boolean).join(' · ');
    main.append(el('div', { className: 'qsub', textContent: sub, title: sub }));
    li.append(main);

    const meta = el('div', { className: 'qmeta' });
    if (isCurrent && s.playback.mode === 'playlist' && s.playback.status === 'playing') {
      const bars = el('span', { className: 'playing-bars', 'aria-hidden': 'true' });
      bars.append(el('b'), el('b'), el('b'));
      meta.append(bars);
    }
    if (t.duration) meta.append(el('span', { textContent: clock(t.duration) }));
    li.append(meta);

    if (t.canRemove) {
      const actions = el('div', { className: 'row-actions' });
      actions.append(el('button', {
        type: 'button', title: `Remove ${t.title}`, ariaLabel: `Remove ${t.title}`,
        onclick: () => send({ type: 'remove-track', id: t.id }),
      }, icon('trash')));
      li.append(actions);
    }
    return li;
  }));

  const empty = $('queue-empty');
  if (!shown.length) {
    empty.hidden = false;
    if (q && all.length) {
      empty.replaceChildren(
        document.createTextNode(`No songs match "${queueQuery.trim()}". `),
        el('button', { type: 'button', className: 'clear-search-link', textContent: 'Clear search', onclick: clearQueueSearch }),
      );
    } else {
      empty.textContent = 'Nothing in the playlist yet.';
    }
  } else {
    empty.hidden = true;
    empty.replaceChildren();
  }
  if (isAdmin) {
    const unavailable = all.filter((t) => !t.available).length;
    $('clear-unavailable-count').textContent = unavailable ? String(unavailable) : '';
    $('clear-unavailable').disabled = unavailable === 0;
    $('clear-playlist').disabled = all.length === 0;
  }
  renderQueueTools(s);
  if (pendingHandleFocus) {
    const id = pendingHandleFocus;
    pendingHandleFocus = null;
    const handle = [...$('queue').querySelectorAll('.drag-handle')].find((h) => h.dataset.reorderId === id);
    if (handle) { try { handle.focus({ preventScroll: true }); } catch { /* ignore */ } }
  }
  if (inRoom && view === 'lobby') renderActiveRoom();
}

function renderSuggestions(s) {
  const show = isAdmin && s.suggestions.length > 0;
  $('pending-box').hidden = !show;
  if (!show) { $('pending').replaceChildren(); return; }
  $('pending').replaceChildren(...s.suggestions.map((t) => {
    const li = el('li', { className: t.available ? '' : 'unavailable' });
    li.append(el('span', { className: 'label', textContent: `${t.title} · ${t.ownerName}`, title: t.title }));
    li.append(el('button', { type: 'button', textContent: 'Add', onclick: () => send({ type: 'approve-suggestion', id: t.id }) }));
    li.append(el('button', {
      type: 'button', textContent: 'Decline', ariaLabel: `Decline ${t.title}`, title: `Decline ${t.title}`,
      onclick: () => send({ type: 'decline-suggestion', id: t.id }),
    }));
    return li;
  }));
}

function renderRequestBox(s) {
  const box = $('request-box');
  const reqs = [s.requests?.admin, s.requests?.handover].filter(Boolean).filter((r) => r.forMe || r.mine);
  if (!reqs.length) { box.hidden = true; box.replaceChildren(); return; }
  const r = reqs[0];
  box.hidden = false;
  let title;
  let text;
  const actions = [];
  if (r.forMe) {
    title = r.kind === 'pcsound' ? `${r.fromName} wants to share PC sound` : `${r.fromName} asks to take over the PC sound stream`;
    text = r.kind === 'pcsound'
      ? 'Approving switches the room from the playlist to their PC sound.'
      : 'If you accept, they can take over when they start sharing. Your stream keeps playing until then.';
    actions.push(el('button', { type: 'button', className: 'btn sm primary', textContent: 'Accept', onclick: () => send({ type: 'respond-request', id: r.id, accept: true }) }));
    actions.push(el('button', { type: 'button', className: 'btn sm', textContent: 'Decline', onclick: () => send({ type: 'respond-request', id: r.id, accept: false }) }));
  } else {
    title = `Waiting for ${r.targetName}…`;
    text = r.kind === 'pcsound'
      ? 'The host needs to approve your PC sound.'
      : 'They can accept your handover request within 5 minutes.';
    actions.push(el('button', { type: 'button', className: 'btn sm', textContent: 'Cancel request', onclick: () => send({ type: 'cancel-request', id: r.id }) }));
  }
  const cd = el('span', { className: 'muted small countdown' });
  cd.dataset.expires = String(r.expiresAt);
  box.replaceChildren(el('div', { className: 'request-title', textContent: title }), el('p', { className: 'small', textContent: text }), el('div', { className: 'row wrap' }, ...actions, cd));
}

function renderAddBox(s) {
  const canAdd = isAdmin || s.room.mode === 'all' || s.room.mode === 'suggest';
  const enc = MRAudio.canEncode() && secure();
  $('add').hidden = !canAdd;
  $('add').disabled = !enc;
  $('add').textContent = (s.room.mode === 'suggest' && !isAdmin) ? 'Suggest songs' : 'Add songs';
  $('add').title = enc ? '' : 'This browser cannot encode audio. Use a recent Chrome, Edge, Firefox or Safari over https.';
  const note = $('add-note');
  let noteText = '';
  if (!secure()) noteText = 'Open the https:// address to add songs and play audio.';
  else if (typeof window.AudioDecoder !== 'function') noteText = 'This browser cannot play the room audio.';
  else if (!enc) noteText = "This browser can't share songs (it needs a recent Chrome, Edge, Firefox or Safari). You can still listen.";
  else if (!canAdd) noteText = 'Only the host can add songs.';
  else if (s.room.mode === 'suggest' && !isAdmin && s.suggestions.length) noteText = 'Your suggestion is waiting for the host.';
  note.textContent = noteText;
  note.hidden = !noteText;
  $('refresh-note').hidden = !(!handleCapable() && canAdd);
  $('refresh-note').textContent = 'This browser can\'t restore local files after a refresh. On a computer, Chrome or Edge can.';

  const owned = ownedTracks(s);
  const pending = owned.filter((t) => pendingRestoreIds.has(t.id) && !myFiles.has(t.id));
  $('restore-box').hidden = pending.length === 0;
  if (pending.length) {
    $('restore-text').textContent = `This browser needs your permission to use ${pending.length === 1 ? 'your song' : `${pending.length} of your songs`} again after the refresh.`;
  }
  const missing = owned.filter((t) => !t.available && !myFiles.has(t.id) && !pendingRestoreIds.has(t.id));
  const lost = $('lost-box');
  if (missing.length) {
    lost.hidden = false;
    lost.textContent = handleCapable()
      ? `${missing.length} of your songs can't be played until you add the ${missing.length === 1 ? 'file' : 'files'} again.`
      : `${missing.length} of your songs can't be played after the refresh. This browser can't restore local files — on a computer use Chrome or Edge if you want your songs to survive a refresh, or add the files again.`;
  } else {
    lost.hidden = true;
  }
}

function renderHostSettings(s) {
  const canClaim = !isAdmin && !!s.you?.adminClaimable;
  const canSettings = isAdmin || canClaim;
  $('settings-btn').hidden = !canSettings;
  if (!canSettings) closeSettingsPopover();
  $('mode').closest('label').hidden = !isAdmin;
  $('mode').disabled = !isAdmin;
  $('mode').value = s.room.mode;
  $('admin-link-box').hidden = !(isAdmin && adminCode);
  if (isAdmin && adminCode) renderAdminLink();
  $('claim-admin').hidden = !canClaim;
}

function renderState(s) {
  $('title-room').textContent = s.room.name;
  $('edit-room').hidden = !isAdmin;
  document.title = `${s.room.name} · Music Room`;
  if ($('subtitle').textContent !== 'Connected') $('subtitle').textContent = 'Connected';
  const host = s.users.find((u) => u.isAdmin)?.name;
  const summary = [`${s.users.length} ${s.users.length === 1 ? 'listener' : 'listeners'}`];
  if (host) summary.push(`Host: ${host}`);
  $('room-summary').textContent = summary.join(' · ');

  const pc = s.playback.mode === 'pcsound';
  const playing = s.playback.status === 'playing';
  $('now').classList.toggle('pc', pc);
  $('stage').classList.toggle('pc', pc);
  $('stage').classList.toggle('playing', !pc && playing);
  const current = s.playlist.find((t) => t.id === s.playback.currentTrackId) || null;
  if (pc) {
    $('live-label').hidden = false;
    $('live-label').textContent = 'PC sound live';
    $('now-state').textContent = '';
    const name = s.pcStream?.streamerName || 'someone';
    $('track').textContent = `Live from ${name}'s PC`;
    const iAmStreaming = s.pcStream?.streamerSessionId === session;
    $('artist').textContent = iAmStreaming ? 'Sharing your PC sound' : 'Sharing system sound';
    $('owner').textContent = iAmStreaming
      ? 'Only audio is shared · room playback is muted here to prevent echo'
      : 'Only audio is shared';
    showArt(null);
  } else {
    $('live-label').hidden = true;
    if (current) {
      $('track').textContent = current.title || 'Untitled';
      $('artist').textContent = current.artist || '';
      $('owner').textContent = `Added by ${current.ownerName}${current.mine ? ' (you)' : ''}${current.available ? '' : ' · unavailable right now'}`;
      $('now-state').textContent = playing ? 'Now playing' : (s.playback.status === 'paused' ? 'Paused' : '');
      showArt(current.cover);
    } else {
      $('track').textContent = 'Nothing playing yet';
      $('artist').textContent = '';
      $('owner').textContent = '';
      $('now-state').textContent = '';
      showArt(null);
    }
  }
  applyTrackPalette(pc ? null : current);

  $('transport').hidden = !(isAdmin && !pc);
  document.querySelector('.controls')?.classList.toggle('no-transport', $('transport').hidden);
  const playBtn = $('play');
  const playLabel = playing ? 'Pause' : 'Play';
  if (playBtn.dataset.label !== playLabel) {
    playBtn.dataset.label = playLabel;
    playBtn.replaceChildren(icon(playing ? 'pause' : 'play'), document.createTextNode(playLabel));
    playBtn.title = playLabel;
    playBtn.setAttribute('aria-label', playLabel);
  }
  const seek = $('seek');
  seek.disabled = !(isAdmin && !pc && current && current.available);
  seek.closest('#timeline').classList.toggle('pc', pc);
  $('total').textContent = clock(s.playback.duration || current?.duration || 0);

  const shuffleOn = !!s.playback.shuffle;
  $('shuffle').classList.toggle('on', shuffleOn);
  $('shuffle').setAttribute('aria-pressed', String(shuffleOn));
  $('shuffle').title = shuffleOn ? 'Shuffle: on' : 'Shuffle: off';
  const repeat = s.playback.repeat || 'off';
  const repeatLabel = repeat === 'all' ? 'all songs' : repeat === 'one' ? 'one song' : 'off';
  $('repeat').classList.toggle('on', repeat !== 'off');
  $('repeat').setAttribute('aria-pressed', String(repeat !== 'off'));
  $('repeat').title = `Repeat: ${repeatLabel}`;
  $('repeat').setAttribute('aria-label', `Repeat: ${repeatLabel}`);
  $('repeat-badge').textContent = repeat === 'all' ? 'All' : repeat === 'one' ? '1' : '';
  const flags = [];
  if (shuffleOn) flags.push('Shuffle on');
  if (repeat === 'all') flags.push('Repeat all');
  else if (repeat === 'one') flags.push('Repeat one');
  $('playback-flags').replaceChildren(...flags.map((text) => el('span', { className: 'flag on', textContent: text })));

  const myStreaming = pc && s.pcStream?.streamerSessionId === session;
  const canCapture = MRAudio.canCapture() && secure();
  $('pc-btn').hidden = myStreaming;
  $('pc-btn').disabled = false;
  $('pc-btn').classList.toggle('unsupported', !canCapture);
  $('pc-btn-label').textContent = pc ? 'Ask to take over PC sound' : 'Share PC sound';
  $('pc-btn').title = canCapture ? '' : 'PC sound sharing needs Chrome or Edge on a computer';
  $('stop-pc-btn').hidden = !myStreaming;
  $('cut-pc-btn').hidden = !(isAdmin && pc && !myStreaming);
  $('cut-pc-btn').textContent = pc && s.pcStream ? `Stop ${s.pcStream.streamerName}'s PC sound` : 'Stop PC sound';

  renderUsers(s);
  renderQueue(s);
  renderSuggestions(s);
  renderRequestBox(s);
  renderAddBox(s);
  renderHostSettings(s);
  renderShare();
  updateSoundBanner();
  updateTimeline();
  updateCountdowns();
  if (view === 'lobby' && inRoom) {
    renderMenuChrome();
    applyCurrentTheme();
  }
}

// ---------- restore / handles ----------
function openIdb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('no indexedDB')); return; }
    const req = indexedDB.open('music-room-files', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('handles')) req.result.createObjectStore('handles');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('indexedDB error'));
  });
}
async function idbPutHandle(trackId, handle) {
  try {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readwrite');
      tx.objectStore('handles').put({ roomId, trackId, handle }, `${roomId}:${trackId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    db.close();
  } catch { /* handle persistence is best effort */ }
}
async function idbDeleteHandle(trackId) {
  try {
    const db = await openIdb();
    await new Promise((resolve) => {
      const tx = db.transaction('handles', 'readwrite');
      tx.objectStore('handles').delete(`${roomId}:${trackId}`);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
    db.close();
  } catch { /* ignore */ }
}
async function loadHandles() {
  if (!handleCapable() || !window.indexedDB) return;
  try {
    const db = await openIdb();
    await new Promise((resolve) => {
      const tx = db.transaction('handles', 'readonly');
      const store = tx.objectStore('handles');
      const range = IDBKeyRange.bound(`${roomId}:`, `${roomId}:\uffff`);
      const req = store.openCursor(range);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const value = cursor.value;
        if (value && value.roomId === roomId && value.handle && typeof value.trackId === 'string') {
          myHandles.set(value.trackId, value.handle);
        }
        cursor.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    });
    db.close();
  } catch { /* ignore */ }
}
function pruneLocal(owned) {
  const ownedIds = new Set(owned.map((t) => t.id));
  for (const id of [...myFiles.keys()]) {
    if (!ownedIds.has(id)) myFiles.delete(id);
  }
  for (const id of [...myHandles.keys()]) {
    if (!ownedIds.has(id)) {
      myHandles.delete(id);
      savedHandleIds.delete(id);
      pendingRestoreIds.delete(id);
      idbDeleteHandle(id);
    }
  }
  for (const id of [...pendingRestoreIds]) if (!ownedIds.has(id)) pendingRestoreIds.delete(id);
}

async function restoreOwned() {
  if (!state) return;
  const owned = ownedTracks(state);
  if (!owned.length) { pendingRestoreIds.clear(); renderState(state); return; }
  const toRestore = [];
  const pending = new Set();
  for (const t of owned) {
    if (myFiles.has(t.id)) { toRestore.push(t.id); continue; }
    const handle = myHandles.get(t.id);
    if (!handle) continue;
    let permission = 'prompt';
    try { permission = await handle.queryPermission({ mode: 'read' }); } catch { permission = 'prompt'; }
    if (permission === 'granted') {
      try {
        const file = await handle.getFile();
        myFiles.set(t.id, { file, handle });
        savedHandleIds.add(t.id);
        toRestore.push(t.id);
      } catch { /* file moved or deleted */ }
    } else if (permission === 'prompt' && typeof handle.requestPermission === 'function') {
      pending.add(t.id);
    }
  }
  pendingRestoreIds = pending;
  if (toRestore.length) send({ type: 'restore', trackIds: [...myFiles.keys()] });
  renderState(state);
}

let restoring = false;
async function restoreWithPermission() {
  if (restoring) return;
  restoring = true;
  try {
    const ids = [...pendingRestoreIds];
    const restored = [];
    for (const id of ids) {
      const handle = myHandles.get(id);
      if (!handle) { pendingRestoreIds.delete(id); continue; }
      let permission = 'denied';
      try { permission = await handle.requestPermission({ mode: 'read' }); } catch { permission = 'denied'; }
      if (permission === 'granted') {
        try {
          const file = await handle.getFile();
          myFiles.set(id, { file, handle });
          savedHandleIds.add(id);
          restored.push(id);
          pendingRestoreIds.delete(id);
        } catch { /* ignore broken handle */ }
      } else if (permission === 'prompt') {
        break; // Chrome wants a fresh click before asking again
      }
    }
    if (restored.length) send({ type: 'restore', trackIds: [...myFiles.keys()] });
    if (restored.length) toast(`Restored ${restored.length} ${restored.length === 1 ? 'song' : 'songs'}.`);
    if (state) renderState(state);
  } finally {
    restoring = false;
  }
}

// ---------- adding local files ----------
async function shrinkCover(data, format) {
  try {
    const blob = new Blob([data], { type: format.replace(/^image\//, 'image/').split(';')[0] });
    const bitmap = await createImageBitmap(blob);
    const max = 320;
    const scale = Math.min(1, max / Math.max(bitmap.width || 1, bitmap.height || 1));
    const w = Math.max(1, Math.round((bitmap.width || max) * scale));
    const h = Math.max(1, Math.round((bitmap.height || max) * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const g = canvas.getContext('2d');
    g.fillStyle = '#1c1030';
    g.fillRect(0, 0, w, h);
    g.drawImage(bitmap, 0, 0, w, h);
    if (bitmap.close) bitmap.close();
    const url = canvas.toDataURL('image/jpeg', 0.8);
    return url.length < 600000 ? url : null;
  } catch { return null; }
}
async function describeFile(file, id) {
  const base = file.name.replace(/\.[^.]+$/, '') || 'Untitled';
  const raw = { id, title: base, artist: '', album: '', duration: 0, cover: null };
  try {
    const meta = await window.MusicMetadata.parseBlob(file, { duration: true });
    if (meta?.common?.title) raw.title = String(meta.common.title).slice(0, 200);
    if (meta?.common?.artist) raw.artist = String(meta.common.artist).slice(0, 200);
    if (meta?.common?.album) raw.album = String(meta.common.album).slice(0, 200);
    if (meta?.format?.duration) raw.duration = Number(meta.format.duration) || 0;
    const pic = meta?.common?.picture?.[0];
    if (pic?.data && /^image\/(jpeg|png|webp)/i.test(pic.format || '') && pic.data.length < 8e6) {
      raw.cover = await shrinkCover(pic.data, pic.format);
    }
  } catch { /* keep the filename as the title */ }
  return raw;
}

function canAddNow() {
  if (!state) return false;
  return isAdmin || state.room.mode === 'all' || state.room.mode === 'suggest';
}

async function addLocalFiles(entries) {
  if (!entries.length) return;
  if (!state) return;
  if (!canAddNow()) { toast('Only the host can add songs.'); return; }
  if (!MRAudio.canEncode() || !secure()) {
    toast("This browser can't share songs. Use a recent Chrome, Edge, Firefox or Safari over https.");
    return;
  }
  if (!handleCapable() && !warnedNoHandles) {
    warnedNoHandles = true;
    toast('Songs won\'t survive a refresh here. On a computer, use Chrome or Edge.');
  }
  const tracks = [];
  for (const entry of entries) {
    if (!entry?.file) continue;
    const id = (crypto.randomUUID ? crypto.randomUUID() : `t-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    myFiles.set(id, { file: entry.file, handle: entry.handle || null });
    if (entry.handle) {
      myHandles.set(id, entry.handle);
      savedHandleIds.add(id);
      idbPutHandle(id, entry.handle);
    }
    tracks.push(await describeFile(entry.file, id));
  }
  if (!tracks.length) return;
  if (state) renderState(state);
  // A few at a time so a batch with large covers always fits in one WebSocket message.
  for (let i = 0; i < tracks.length; i += 10) send({ type: 'add-tracks', tracks: tracks.slice(i, i + 10) });
}

// Runs synchronously inside the tap so the file picker opens reliably on phones.
function pickFiles() {
  if (!canAddNow()) { toast('Only the host can add songs.'); return; }
  if (!secure() || typeof window.AudioEncoder !== 'function') {
    toast("This browser can't share songs. Use a recent Chrome, Edge, Firefox or Safari over https.");
    return;
  }
  if (!MRAudio.canEncode()) MRAudio.retryWorklet();
  if (handleCapable()) { openDesktopPicker(); return; }
  $('file-input').click();
}

async function openDesktopPicker() {
  let handles = null;
  try {
    handles = await window.showOpenFilePicker({
      multiple: true,
      types: [{
        description: 'Music',
        accept: {
          'audio/mpeg': ['.mp3'], 'audio/mp4': ['.m4a', '.aac'], 'audio/flac': ['.flac'],
          'audio/wav': ['.wav'], 'audio/ogg': ['.ogg', '.oga', '.opus'], 'audio/webm': ['.webm'],
        },
      }],
    });
  } catch (err) {
    if (err?.name === 'AbortError') return;
    try { handles = await window.showOpenFilePicker({ multiple: true }); } catch (err2) {
      if (err2?.name === 'AbortError') return;
      $('file-input').click();
      return;
    }
  }
  const entries = [];
  for (const handle of handles || []) {
    try {
      if (handle.kind !== 'file') continue;
      const file = await handle.getFile();
      entries.push({ file, handle });
    } catch { /* skip unreadable pick */ }
  }
  await addLocalFiles(entries);
}

async function handleInputFiles(fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return;
  if (!MRAudio.canEncode()) await MRAudio.retryWorklet();
  const entries = files.map((file) => ({ file, handle: null }));
  await addLocalFiles(entries);
}

async function handleDrop(event) {
  if (view !== 'room') return;
  const items = [...(event.dataTransfer?.items || [])].filter((it) => it.kind === 'file');
  if (!items.length) return;
  const files = items.map((it) => it.getAsFile());
  const handlePromises = items.map((it) => (typeof it.getAsFileSystemHandle === 'function'
    ? it.getAsFileSystemHandle().catch(() => null) : Promise.resolve(null)));
  const handles = await Promise.all(handlePromises);
  const entries = [];
  for (let i = 0; i < items.length; i++) {
    const handle = handles[i] && handles[i].kind === 'file' ? handles[i] : null;
    let file = files[i];
    if (handle) {
      try { file = await handle.getFile(); } catch { file = null; }
    }
    if (file) entries.push({ file, handle });
  }
  await addLocalFiles(entries);
}

// ---------- unlock sound & owner prompts ----------
// Never lock this behind a single in-flight flag: on Android a resume() started by an
// early gesture can stay pending, and the tap on "Click to turn on sound" must be able
// to call resume() again itself. MRAudio.unlock() is idempotent.
async function tryUnlock() {
  let ok = false;
  try { ok = await MRAudio.unlock(); } catch { ok = false; }
  if (ok) {
    if (state && isStreamActive() && !MRAudio.streamActive()) send({ type: 'need-config' });
    if (ownerBlockedTrackId && !MRAudio.hasPendingOwner()) {
      ownerBlockedTrackId = null;
      closeModal('started');
    }
  }
  updateSoundBanner();
  return ok;
}
function updateSoundBanner() {
  if (view !== 'room') { $('sound-banner').hidden = true; return; }
  $('sound-banner').hidden = MRAudio.isUnlocked();
}
function handleFirstGesture() {
  if (view === 'room' && !MRAudio.isUnlocked()) tryUnlock();
}
function showOwnerBlocked(trackId) {
  ownerBlockedTrackId = trackId;
  showModal({
    title: 'Your song is up',
    body: [
      'This browser is waiting for a click before it can play your song to the room.',
      'Click "Play my song" to start it. Keep this tab open while it plays.',
    ],
    actions: [
      { label: 'Play my song', value: 'play', primary: true },
      { label: 'Skip this song', value: 'skip' },
    ],
  }).then(async (choice) => {
    const track = ownerBlockedTrackId;
    ownerBlockedTrackId = null;
    if (choice === 'play') {
      await tryUnlock();
      if (MRAudio.hasPendingOwner()) await MRAudio.startPendingOwner();
    } else if (choice === 'skip' && track) {
      send({ type: 'owner-skip', trackId: track });
    }
  });
}

// ---------- PC sound ----------
async function beginPcCapture(hadGrant) {
  await tryUnlock();
  try {
    await MRAudio.startPcCapture();
    captureStartedAt = Date.now();
  } catch (err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) {
      toast('PC sound sharing was cancelled.');
      if (hadGrant) send({ type: 'cancel-grant' });
      return;
    }
    const detail = err?.message || 'Could not capture PC sound.';
    showModal({
      title: 'PC sound was not shared',
      body: [
        detail,
        'In Chrome or Edge choose Entire screen and turn on "Share system audio" (or choose a tab and turn on its audio). Firefox and Safari may only offer tab audio. Nothing was sent to the room.',
      ],
      actions: [{ label: 'OK', value: 'ok', primary: true }],
    });
    if (hadGrant) send({ type: 'cancel-grant' });
  }
}
function choosePcSource(approved) {
  showModal({
    title: 'Share PC sound',
    body: [
      "Only your PC's sound is sent to the room — the screen is never shared.",
      'Your browser will ask for a screen or tab because that is the only way it can capture PC sound. Choose Entire screen and turn on "Share system audio" (or choose a tab and turn on its audio). The video is never read, drawn or sent anywhere.',
      "While you share, this tab mutes the room's playback so your stream doesn't echo back into your PC sound. Don't open the room in another tab or browser on this PC at the same time.",
      approved ? 'Pick a source within 2 minutes. Nothing changes until your sound starts.' : 'The room switches to your PC sound as soon as it starts.',
    ],
    actions: [{ label: 'Choose what to share', value: 'go', primary: true }, { label: 'Cancel', value: 'cancel' }],
  }).then((choice) => {
    if (choice === 'go') beginPcCapture(approved);
    else if (approved) send({ type: 'cancel-grant' });
  });
}
function onRequestAccepted(msg) {
  const kind = msg.kind;
  if (kind !== 'pcsound' && kind !== 'handover') return;
  showModal({
    title: kind === 'handover' ? 'Handover accepted' : 'The host approved',
    body: [
      "Only your PC's sound is sent to the room — the screen is never shared.",
      'Your browser will ask for a screen or tab because that is the only way it can capture PC sound. Choose Entire screen and turn on "Share system audio" (or choose a tab and turn on its audio). The video is never read, drawn or sent anywhere.',
      "While you share, this tab mutes the room's playback so your stream doesn't echo back into your PC sound. Don't open the room in another tab or browser on this PC at the same time.",
      kind === 'handover'
        ? 'The current stream keeps playing until your sound starts. Pick a source within 2 minutes.'
        : 'Pick a source within 2 minutes; the playlist resumes if you do not.',
    ],
    actions: [{ label: 'Choose what to share', value: 'go', primary: true }, { label: 'Cancel', value: 'cancel' }],
  }).then((choice) => {
    if (choice === 'go') beginPcCapture(true);
    else if (choice === 'cancel') send({ type: 'cancel-grant' });
  });
}
function onStreamCut(reason) {
  MRAudio.stopCapture(false);
  captureStartedAt = 0;
  if (reason === 'host') toast('The host stopped your PC sound stream.');
  else if (reason === 'handover') toast('Your PC sound stream was handed over.');
}

function onPcButton() {
  if (!MRAudio.canCapture() || !secure()) {
    showModal({
      title: 'Share PC sound from a computer',
      body: [
        'Sharing PC sound needs Chrome or Edge on a computer over the https:// address. Phones and other browsers cannot capture system sound.',
        "You can still listen here, add songs, and approve or stop someone else's PC sound.",
      ],
      actions: [{ label: 'OK', value: 'ok', primary: true }],
    });
    return;
  }
  if (!state) return;
  const s = state;
  if (s.playback.mode === 'pcsound' && s.pcStream) {
    if (s.pcStream.streamerSessionId === session) return;
    const name = s.pcStream.streamerName;
    showModal({
      title: 'Someone is already sharing PC sound',
      body: [
        `${name} is streaming PC sound right now.`,
        `Send ${name} a handover request? If they accept, you can choose what to share and your sound takes over. Their stream keeps playing until yours starts.`,
      ],
      actions: [{ label: 'Send handover request', value: 'send', primary: true }, { label: 'Cancel', value: 'cancel' }],
    }).then((res) => { if (res === 'send') send({ type: 'request-pcsound' }); });
    return;
  }
  if (isAdmin) { choosePcSource(false); return; }
  showModal({
    title: 'Share PC sound?',
    body: [
      'This asks the host to switch the room from the playlist to your PC sound.',
      "Only your PC's sound is sent. If the host approves, your browser will ask for a screen or tab only so it can capture that sound; the video is never read or sent.",
    ],
    actions: [{ label: 'Send request to host', value: 'send', primary: true }, { label: 'Cancel', value: 'cancel' }],
  }).then((res) => { if (res === 'send') send({ type: 'request-pcsound' }); });
}
function onStopPcButton() {
  if (MRAudio.isCapturing()) { MRAudio.stopCapture(true); captureStartedAt = 0; }
  else send({ type: 'stop-pcsound' });
}
function onCutPcButton() {
  if (!state?.pcStream) return;
  const st = state.pcStream;
  if (st.streamerSessionId === session) { onStopPcButton(); return; }
  showModal({
    title: 'Stop the PC sound stream?',
    body: [`${st.streamerName} is sharing PC sound. Stopping it returns the room to the playlist.`],
    actions: [{ label: 'Stop stream', value: 'stop', primary: true, danger: true }, { label: 'Cancel', value: 'cancel' }],
  }).then((choice) => { if (choice === 'stop') send({ type: 'cut-stream' }); });
}

// ---------- visuals (sound bars) ----------
let barsRaf = 0;
let barsRunning = false;
let barsLast = 0;
let barsDrawn = false;
let barData = null;
const BARS_FPS_MIN_MS = 1000 / BARS_FPS - 1;

function barsShouldRun() {
  if (view !== 'room' || !state || document.hidden) return false;
  if (!MRAudio.isUnlocked()) return false;
  return state.playback.mode === 'pcsound' && !!state.pcStream;
}
function clearBars() {
  const canvas = $('bars');
  if (!barsDrawn || !canvas.width || !canvas.height) return;
  canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
  barsDrawn = false;
}
function drawBars(now) {
  barsRaf = 0;
  if (!barsShouldRun()) { barsRunning = false; clearBars(); return; }
  barsRaf = requestAnimationFrame(drawBars);
  if (now - barsLast < BARS_FPS_MIN_MS) return;
  barsLast = now;
  const analyser = MRAudio.getAnalyser();
  const canvas = $('bars');
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h || !analyser) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  if (!barData || barData.length !== analyser.frequencyBinCount) barData = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(barData);
  const count = 32;
  const step = w / count;
  const colors = g.createLinearGradient(0, 0, w, 0);
  colors.addColorStop(0, '#ff9d5c'); colors.addColorStop(0.5, '#ec5ca0'); colors.addColorStop(1, '#a580f2');
  g.strokeStyle = colors;
  g.lineWidth = Math.min(12, step * 0.55);
  g.lineCap = 'round';
  g.beginPath();
  for (let i = 0; i < count; i++) {
    const bin = Math.floor(2 ** ((i / count) * Math.log2(barData.length || 2)));
    const level = (barData[bin] || 0) / 255;
    const bar = Math.max(2, level * level * (h - 16));
    const x = step * (i + 0.5);
    g.moveTo(x, (h - bar) / 2);
    g.lineTo(x, (h + bar) / 2);
  }
  g.stroke();
  barsDrawn = true;
}
function syncBars() {
  if (barsShouldRun()) {
    if (!barsRunning) {
      barsRunning = true;
      barsLast = 0;
      if (!barsRaf) barsRaf = requestAnimationFrame(drawBars);
    }
  } else {
    barsRunning = false;
    if (barsRaf) { cancelAnimationFrame(barsRaf); barsRaf = 0; }
    clearBars();
  }
}

// ---------- timeline & countdowns ----------
function estimatedPosition() {
  if (!state) return 0;
  const p = state.playback;
  let pos = Number(p.position) || 0;
  if (p.mode === 'playlist' && p.status === 'playing') pos += Math.max(0, (performance.now() - stateReceivedAt) / 1000);
  const dur = Number(p.duration) || 0;
  if (dur > 0) pos = Math.min(pos, dur);
  return Math.max(0, pos);
}
function updateTimeline() {
  if (!state) return;
  const p = state.playback;
  const current = state.playlist.find((t) => t.id === p.currentTrackId);
  const total = p.duration || current?.duration || 0;
  const pos = estimatedPosition();
  $('total').textContent = clock(total);
  $('elapsed').textContent = clock(pos);
  if (!seeking && total > 0 && p.mode === 'playlist') {
    $('seek').value = String(Math.round(Math.min(1, pos / total) * 1000));
  }
}
function updateCountdowns() {
  const nodes = document.querySelectorAll('.countdown');
  if (!nodes.length) return;
  const now = Date.now();
  for (const node of nodes) {
    let deadline;
    if (node.dataset.deadline) deadline = Number(node.dataset.deadline);
    else if (node.dataset.expires) deadline = now + (Number(node.dataset.expires) - (now - serverOffset));
    if (!Number.isFinite(deadline)) continue;
    node.textContent = fmtSpan(deadline - now);
  }
}
function tick() {
  updateSoundBanner();
  updateCountdowns();
  if (view === 'room' && state) updateTimeline();
  syncBars();
}

// ---------- room setup & events ----------
function hideSharePopover() {
  $('share-popover').hidden = true;
  $('share-btn').setAttribute('aria-expanded', 'false');
}
function closeClearMenu() {
  $('clear-menu').hidden = true;
  $('clear-menu-btn').setAttribute('aria-expanded', 'false');
}
let roomEventsBound = false;
function bindRoomEvents() {
  if (roomEventsBound) return;
  roomEventsBound = true;
  $('leave').onclick = leaveRoom;
  $('menu-btn').onclick = openMenu;
  $('return-room-btn').onclick = returnToRoom;
  $('edit-room').onclick = promptRenameRoom;
  $('share-btn').onclick = (e) => {
    e.stopPropagation();
    const pop = $('share-popover');
    const open = pop.hidden;
    pop.hidden = !open;
    $('share-btn').setAttribute('aria-expanded', String(open));
    if (open) { closeSettingsPopover(); renderShare(); }
  };
  $('settings-btn').onclick = (e) => {
    e.stopPropagation();
    const pop = $('settings-popover');
    if (pop.hidden) openSettingsPopover(); else closeSettingsPopover();
  };
  $('settings-close').onclick = closeSettingsPopover;
  document.addEventListener('pointerdown', (e) => {
    if (!$('share-popover').hidden && !e.target.closest('#share-popover') && !e.target.closest('#share-btn')) hideSharePopover();
    if (!$('settings-popover').hidden && !e.target.closest('#settings-popover') && !e.target.closest('#settings-btn')) closeSettingsPopover();
    if (!$('clear-menu').hidden && !e.target.closest('.menu-wrap')) closeClearMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    hideSharePopover();
    closeSettingsPopover();
    closeClearMenu();
  });
  $('tab-queue').onclick = () => setPanelTab('queue');
  $('tab-members').onclick = () => setPanelTab('members');
  $('tab-queue').addEventListener('keydown', onPanelTabKey);
  $('tab-members').addEventListener('keydown', onPanelTabKey);
  $('play').onclick = () => {
    if (!state || !isAdmin) return;
    send({ type: state.playback.status === 'playing' ? 'pause' : 'play' });
  };
  $('shuffle').onclick = () => {
    if (!state || !isAdmin) return;
    send({ type: 'set-shuffle', enabled: !state.playback.shuffle });
  };
  $('repeat').onclick = () => {
    if (!state || !isAdmin) return;
    const cur = state.playback.repeat || 'off';
    const next = cur === 'off' ? 'all' : cur === 'all' ? 'one' : 'off';
    send({ type: 'set-repeat', mode: next });
  };
  $('next').onclick = () => send({ type: 'next' });
  $('prev').onclick = () => send({ type: 'prev' });
  $('pc-btn').onclick = onPcButton;
  $('stop-pc-btn').onclick = onStopPcButton;
  $('cut-pc-btn').onclick = onCutPcButton;
  $('add').onclick = pickFiles;
  $('file-input').onchange = async () => {
    const files = [...$('file-input').files];
    $('file-input').value = '';
    await handleInputFiles(files);
  };
  $('restore-btn').onclick = restoreWithPermission;
  $('mode').onchange = () => send({ type: 'set-mode', mode: $('mode').value });
  $('claim-admin').onclick = () => send({ type: 'claim-admin' });
  $('copy-admin-link').onclick = async () => {
    if (!adminLink) return;
    const ok = await copyText(adminLink);
    if (ok) toast('Host recovery link copied.');
    else showCopyFallback('Copy recovery link', adminLink);
  };
  $('queue-search').addEventListener('input', () => {
    queueQuery = $('queue-search').value || '';
    if (state) renderQueue(state);
  });
  $('queue-search-clear').onclick = clearQueueSearch;
  $('clear-menu-btn').onclick = (e) => {
    e.stopPropagation();
    const menu = $('clear-menu');
    const open = menu.hidden;
    menu.hidden = !open;
    menu.classList.remove('up');
    $('clear-menu-btn').setAttribute('aria-expanded', String(open));
    if (open) {
      // Open upward when the button sits near the bottom of the screen so the options stay visible.
      const r = menu.getBoundingClientRect();
      const btn = $('clear-menu-btn').getBoundingClientRect();
      if (r.bottom > window.innerHeight - 8 && btn.top > r.height + 14) menu.classList.add('up');
    }
  };
  $('clear-unavailable').onclick = async () => {
    closeClearMenu();
    if (!state || !isAdmin) return;
    const n = state.playlist.filter((t) => !t.available).length;
    if (!n) return;
    const ok = await confirmModal({
      title: 'Clear unavailable songs?',
      body: [`Remove ${n} unavailable ${n === 1 ? 'song' : 'songs'} from the playlist? Their owners will have to add the files again when they return.`],
      confirmLabel: 'Clear unavailable',
    });
    if (ok) send({ type: 'clear-unavailable' });
  };
  $('clear-playlist').onclick = async () => {
    closeClearMenu();
    if (!state || !isAdmin) return;
    const n = state.playlist.length;
    if (!n) return;
    const ok = await confirmModal({
      title: 'Clear the playlist?',
      body: [`This removes all ${n} ${n === 1 ? 'song' : 'songs'} for everyone and stops playback. Owners keep their files on their own devices, but you'll need to add songs again.`],
      confirmLabel: 'Clear playlist',
    });
    if (ok) send({ type: 'clear-playlist' });
  };
  $('remove-mine-btn').onclick = async () => {
    if (!state) return;
    const mine = ownedTracks(state);
    if (!mine.length) return;
    const n = mine.length;
    const ok = await confirmModal({
      title: 'Remove your songs?',
      body: [`Remove ${n === 1 ? 'your song' : `${n} of your songs`} from the room? The ${n === 1 ? 'file stays' : 'files stay'} on this device, and you can add ${n === 1 ? 'it' : 'them'} again.`],
      confirmLabel: n === 1 ? 'Remove song' : 'Remove my songs',
    });
    if (ok) send({ type: 'remove-my-tracks' });
  };
  $('volume').oninput = () => {
    const v = Number($('volume').value) / 100;
    MRAudio.setVolume(v);
    safeStoreSet('mr_volume', $('volume').value);
  };
  $('unlock-btn').onclick = (e) => { e.stopPropagation(); tryUnlock(); };
  const seek = $('seek');
  seek.addEventListener('pointerdown', () => { seeking = true; });
  seek.addEventListener('keydown', () => { seeking = true; });
  seek.addEventListener('input', () => {
    if (state?.playback?.duration) $('elapsed').textContent = clock((Number(seek.value) / 1000) * state.playback.duration);
  });
  seek.addEventListener('change', () => {
    seeking = false;
    if (!state || !isAdmin || state.playback.mode !== 'playlist') return;
    const dur = state.playback.duration || state.playlist.find((t) => t.id === state.playback.currentTrackId)?.duration || 0;
    if (dur > 0) send({ type: 'seek', position: (Number(seek.value) / 1000) * dur });
  });
  window.addEventListener('pointerup', () => { seeking = false; });
  window.addEventListener('beforeunload', (e) => {
    if (allowUnload || !inRoom || !state) return;
    const unsaved = ownedTracks(state).some((t) => myFiles.has(t.id) && !savedHandleIds.has(t.id));
    if (unsaved) { e.preventDefault(); e.returnValue = ''; }
  });
}
function doLeaveRoom() {
  allowUnload = true;
  leaveRequested = true;
  inRoom = false;
  MRAudio.stopEverything();
  closeLobbySocket();
  try { ws?.close(); } catch { /* ignore */ }
  location.href = '/';
}
function leaveRoom() {
  const unsaved = state ? ownedTracks(state).filter((t) => myFiles.has(t.id) && !savedHandleIds.has(t.id)) : [];
  const roomName = state?.room?.name || 'this room';
  let body;
  if (unsaved.length) {
    body = handleCapable()
      ? [`Leaving ${roomName} stops ${unsaved.length === 1 ? 'your song' : `${unsaved.length} of your songs`} from being available.`, 'You can come back within 30 minutes and restore the files.']
      : [`Leaving ${roomName} stops ${unsaved.length === 1 ? 'your song' : `${unsaved.length} of your songs`} from being available, and this browser can't restore local files afterwards.`, 'On a computer, Chrome or Edge can keep your songs across leaving and coming back; otherwise add the files again when you return.'];
  } else {
    body = [`You will leave ${roomName}. Your songs will stop being available while you are away; you can return within 30 minutes.`];
  }
  showModal({
    title: 'Leave the room?',
    body,
    dismissable: true,
    actions: [{ label: 'Leave', value: 'leave', primary: true, danger: true }, { label: 'Stay', value: 'stay' }],
  }).then((choice) => { if (choice === 'leave') doLeaveRoom(); });
}

async function enterRoom(id) {
  view = 'room';
  inRoom = true;
  roomId = id;
  leaveRequested = false;
  replaced = false;
  roomGone = false;
  allowUnload = false;
  state = null;
  lastRenderSignature = '';
  isAdmin = false;
  adminLink = '';
  queueQuery = '';
  panelTab = 'queue';
  dragReorder = null;
  pendingHandleFocus = null;
  myFiles = new Map();
  myHandles = new Map();
  savedHandleIds = new Set();
  pendingRestoreIds = new Set();
  closeLobbySocket();
  $('start').hidden = true;
  $('stage').hidden = false;
  $('sound-banner').hidden = false;
  $('subtitle').textContent = 'Connecting…';
  $('share-popover').hidden = true;
  $('share-btn').setAttribute('aria-expanded', 'false');
  $('settings-popover').hidden = true;
  $('settings-btn').setAttribute('aria-expanded', 'false');
  $('clear-menu').hidden = true;
  $('clear-menu-btn').setAttribute('aria-expanded', 'false');
  $('queue-search').value = '';
  setPanelTab('queue');
  $('edit-room').hidden = true;
  paletteKey = '';
  paletteToken++;
  applyTheme(DEFAULT_PALETTE);

  const query = new URLSearchParams(location.search);
  if (query.has('admin')) {
    const fromLink = query.get('admin');
    if (fromLink) { adminCode = fromLink; safeStoreSet(ADMIN_KEY(id), fromLink); }
    history.replaceState(null, '', location.pathname);
  } else {
    adminCode = safeStoreGet(ADMIN_KEY(id));
  }

  bindRoomEvents();
  const savedVolume = safeStoreGet('mr_volume');
  if (savedVolume !== null && savedVolume !== '') {
    const volume = Number(savedVolume);
    if (Number.isFinite(volume) && volume >= 0 && volume <= 100) $('volume').value = String(volume);
  }
  MRAudio.setVolume(Number($('volume').value) / 100);

  await MRAudio.init({
    sendJson: send,
    sendBinary,
    getFile: async (trackId) => {
      const entry = myFiles.get(trackId);
      if (!entry) return null;
      if (entry.file) return entry.file;
      if (entry.handle) {
        try { const file = await entry.handle.getFile(); entry.file = file; return file; } catch { return null; }
      }
      return null;
    },
    isStreamActive,
    onOwnerBlocked: (trackId) => showOwnerBlocked(trackId),
    onCaptureEnded: () => { captureStartedAt = 0; toast('PC sound stopped.'); },
    onUnlocked: () => { updateSoundBanner(); },
    onAudioStateChange: () => {
      updateSoundBanner();
      syncBars();
      if (state && view === 'room') renderState(state);
    },
  });
  // Apply the slider again now that the audio graph exists (the saved value may be 0).
  MRAudio.setVolume(Number($('volume').value) / 100);
  checkBrowserSupport();
  if (!$('browser-warning').hidden) toast($('browser-warning').textContent);

  idbRoomLoad = loadHandles();
  await idbRoomLoad;
  loadInfo().then(renderShare);
  connectRoom();
  // Some browsers allow audio right away if the server was already visited; try without a click.
  MRAudio.unlock().then(() => { updateSoundBanner(); if (state && isStreamActive() && !MRAudio.streamActive()) send({ type: 'need-config' }); });
  updateSoundBanner();
}

// ---------- boot ----------
async function boot() {
  const savedName = safeStoreGet(NAME_KEY);
  if (savedName) $('my-name').value = savedName;
  $('my-name').addEventListener('input', () => safeStoreSet(NAME_KEY, $('my-name').value.trim() || 'Guest'));

  $('create').onclick = async () => {
    const roomName = $('room-name').value.trim() || 'Music Room';
    const name = $('my-name').value.trim() || 'Guest';
    if (inRoom) {
      const ok = await confirmModal({
        title: `Leave ${state?.room?.name || 'this room'}?`,
        body: [`Creating "${roomName}" will leave your current room. Your songs will stop being available while you are away.`],
        confirmLabel: 'Leave and create',
      });
      if (!ok) return;
      allowUnload = true;
    }
    const sock = lobbyWs;
    if (!sock || sock.readyState !== 1) {
      toast('Not connected yet. Try again in a moment.');
      allowUnload = false;
      return;
    }
    safeStoreSet(NAME_KEY, name);
    $('create').disabled = true;
    try {
      sock.send(JSON.stringify({ type: 'create-room', name, roomName, session }));
    } catch {
      $('create').disabled = false;
      if (inRoom) allowUnload = false;
    }
  };
  $('manual').onsubmit = async (e) => {
    e.preventDefault();
    const url = addressToUrl($('address').value);
    if (url) await openAddressTarget(url);
    else toast('Type an address like 192.168.1.20 or 192.168.1.20:41235');
  };
  window.addEventListener('popstate', () => {
    if (!inRoom) return;
    if (/^\/r\//.test(location.pathname)) {
      if (view !== 'room') showRoomScreen({ push: false });
    } else if (view !== 'lobby') {
      showLobbyScreen({ push: false });
    }
  });
  document.addEventListener('dragover', (e) => {
    if (view !== 'room') return;
    e.preventDefault();
    document.body.classList.add('dragging');
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) document.body.classList.remove('dragging');
  });
  document.addEventListener('drop', async (e) => {
    if (view !== 'room') return;
    e.preventDefault();
    document.body.classList.remove('dragging');
    await handleDrop(e);
  });
  document.addEventListener('visibilitychange', () => {
    syncBars();
    if (document.visibilityState === 'visible' && view === 'room') {
      // Android suspends audio while the phone is locked or the tab is hidden; resume it.
      tryUnlock();
    }
  });
  window.addEventListener('pageshow', () => {
    if (view === 'room') tryUnlock();
  });
  document.addEventListener('pointerdown', handleFirstGesture, true);
  document.addEventListener('click', handleFirstGesture, true);
  document.addEventListener('keydown', handleFirstGesture, true);

  setInterval(tick, 250);
  const match = location.pathname.match(/^\/r\/([a-f0-9]{6,24})\/?$/);
  if (match) await enterRoom(match[1]);
  else await enterLobby();
}

// Read by tests and handy in DevTools.
function audioStats() { return MRAudio.stats(); }
window.audioStats = audioStats;
window.__mr = {
  get state() { return state; },
  get view() { return view; },
  get inRoom() { return inRoom; },
  get roomId() { return roomId; },
  get session() { return session; },
  get admin() { return isAdmin; },
  get wsReady() { return (!!ws && ws.readyState === 1) || (!!lobbyWs && lobbyWs.readyState === 1); },
  get roomWsReady() { return !!ws && ws.readyState === 1; },
  send,
  MRAudio,
  extractPaletteFromImage,
  applyTheme,
};

boot();
