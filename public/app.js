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
const handleCapable = () => typeof window.showOpenFilePicker === 'function';
const secure = () => window.isSecureContext === true;

// ---------- modal ----------
let modalResolve = null;
function showModal({ title, body, actions, dismissable = false }) {
  return new Promise((resolve) => {
    if (modalResolve) { const old = modalResolve; modalResolve = null; old(null); }
    modalResolve = resolve;
    $('modal-title').textContent = title || '';
    const lines = Array.isArray(body) ? body : [body];
    $('modal-body').replaceChildren(...lines.filter(Boolean).map((text) => el('p', { textContent: text })));
    const list = actions || [{ label: 'OK', value: true, primary: true }];
    $('modal-actions').replaceChildren(...list.map((a) => el('button', {
      className: `${a.primary ? 'primary' : ''} ${a.danger ? 'danger' : ''}`.trim(),
      textContent: a.label,
      onclick: () => closeModal(a.value),
    })));
    $('modal').hidden = false;
    $('modal').dataset.dismissable = dismissable ? '1' : '';
  });
}
function closeModal(value) {
  $('modal').hidden = true;
  if (modalResolve) { const resolve = modalResolve; modalResolve = null; resolve(value); }
}
$('modal').addEventListener('click', (e) => {
  if (e.target === $('modal') && $('modal').dataset.dismissable === '1') closeModal(null);
});

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback below */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta); ta.select();
    const ok = document.execCommand('copy'); ta.remove(); return ok;
  } catch { return false; }
}

// ---------- global state ----------
let view = 'lobby';
let roomId = null;
let session = getOrCreateSession();
let adminCode = null;
let ws = null;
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
    onclick: async () => { const ok = await copyText(url); toast(ok ? `Copied ${url}` : url); },
  })));
  const qr = $('server-qr');
  qr.src = `/api/qr.svg?text=${encodeURIComponent(urls[0])}`;
  qr.hidden = false;
}
function renderLobby() {
  const rooms = lobbyRooms;
  $('no-rooms').hidden = rooms.length > 0;
  $('rooms').replaceChildren(...rooms.map((r) => {
    const li = el('li');
    const label = el('button', {
      className: 'label', title: `Join ${r.name}`,
      onclick: () => { location.href = `/r/${r.id}`; },
    });
    label.append(el('span', { className: 'room-name', textContent: r.name }));
    const bits = [`${r.online} online`, `${r.tracks} ${r.tracks === 1 ? 'song' : 'songs'}`];
    if (r.streaming === 'pc') bits.push('PC sound live');
    else if (r.streaming === 'playlist') bits.push('Playing');
    else if (r.status === 'paused') bits.push('Paused');
    const meta = el('span', { className: 'room-meta', textContent: bits.join(' · ') });
    if (r.online === 0) {
      const localDeadline = lobbyReceivedAt + ((r.closesAt || (r.emptySince + 3600000)) - lobbyServerNow);
      const span = el('span', { className: 'room-meta countdown' });
      span.dataset.deadline = String(localDeadline);
      meta.append(' · empty, closes in ', span);
    }
    label.append(meta);
    li.append(label, el('button', { textContent: 'Join', onclick: () => { location.href = `/r/${r.id}`; } }));
    return li;
  }));
}
function connectLobby() {
  if (view !== 'lobby') return;
  let sock;
  try { sock = new WebSocket(`wss://${location.host}/ws`); } catch { return; }
  ws = sock;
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
      location.href = `/r/${msg.roomId}`;
    } else if (msg.type === 'error') {
      toast(msg.message || 'Could not create the room.');
      $('create').disabled = false;
    }
  };
  sock.onclose = () => {
    if (view !== 'lobby' || ws !== sock) return;
    ws = null;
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
async function enterLobby() {
  view = 'lobby';
  roomId = null;
  $('start').hidden = false;
  $('stage').hidden = true;
  $('my-name').value = getName();
  checkBrowserSupport();
  loadInfo().then(renderServerShare);
  connectLobby();
}

// ---------- room: connection ----------
function connectRoom() {
  if (view !== 'room' || leaveRequested || replaced || roomGone) return;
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
    if (view !== 'room' || leaveRequested || replaced || roomGone) return;
    MRAudio.handleStreamStop();
    scheduleReconnect();
  };
  sock.onerror = () => {};
}
function scheduleReconnect() {
  if (reconnectTimer || view !== 'room' || leaveRequested || replaced || roomGone) return;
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
  if (ok) $('art').src = art;
  else $('art').removeAttribute('src');
}

function renderShare() {
  if (view !== 'room' || !roomId) return;
  const bases = lanBases();
  const links = bases.map((base) => `${base}/r/${roomId}`);
  $('share').replaceChildren(...links.map((url, index) => el('button', {
    textContent: links.length > 1 ? `Copy room link · ${new URL(url).host.split(':')[0]}` : 'Copy room link',
    title: `Copy ${url}`,
    onclick: async () => { const ok = await copyText(url); toast(ok ? 'Room link copied.' : url); },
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
  $('admin-link-note').textContent = `Keep it private: anyone who opens this link becomes the host. ${adminLink.length > 130 ? 'Use the copy button to share it with yourself on another browser.' : adminLink}`;
}

function renderUsers(s) {
  $('users-title').textContent = `In the room (${s.users.length})`;
  $('users').replaceChildren(...s.users.map((u) => el('li', {
    className: u.you ? 'you' : '',
    textContent: [u.name, u.isAdmin ? '(host)' : '', u.you ? '(you)' : '', u.streamingPc ? '(sharing PC)' : ''].filter(Boolean).join(' '),
  })));
}

function renderQueue(s) {
  const curId = s.playback?.currentTrackId;
  $('queue-title').textContent = s.playback.mode === 'pcsound'
    ? 'Playlist paused'
    : (s.playback.status === 'paused' ? 'Queue (paused)' : 'Queue');
  $('queue').replaceChildren(...s.playlist.map((t) => {
    const li = el('li', {
      className: [t.id === curId ? 'current' : '', t.available ? '' : 'unavailable', t.mine ? 'you-own' : ''].filter(Boolean).join(' '),
    });
    const tip = `${t.title}${t.artist ? ` — ${t.artist}` : ''} · added by ${t.ownerName}${t.available ? '' : ' · unavailable: the owner is away or has not restored the file'}`;
    if (isAdmin) {
      li.append(el('button', {
        className: 'label', textContent: t.title, title: tip, disabled: !t.available,
        onclick: () => send({ type: 'play-track', id: t.id }),
      }));
    } else {
      li.append(el('span', { className: 'label', textContent: t.title, title: tip }));
    }
    const meta = [t.duration ? clock(t.duration) : '', t.mine ? 'yours' : t.ownerName].filter(Boolean).join(' · ');
    li.append(el('span', { className: 'meta', textContent: meta }));
    if (t.canRemove) {
      li.append(el('button', {
        textContent: '✕', ariaLabel: `Remove ${t.title}`, title: `Remove ${t.title}`,
        onclick: () => send({ type: 'remove-track', id: t.id }),
      }));
    }
    return li;
  }));
  $('queue-empty').hidden = s.playlist.length > 0;
}

function renderSuggestions(s) {
  const show = isAdmin && s.suggestions.length > 0;
  $('pending-box').hidden = !show;
  if (!show) { $('pending').replaceChildren(); return; }
  $('pending').replaceChildren(...s.suggestions.map((t) => {
    const li = el('li', { className: t.available ? '' : 'unavailable' });
    li.append(el('span', { className: 'label', textContent: `${t.title} · ${t.ownerName}`, title: t.title }));
    li.append(el('button', { textContent: 'Add', onclick: () => send({ type: 'approve-suggestion', id: t.id }) }));
    li.append(el('button', {
      textContent: '✕', ariaLabel: `Decline ${t.title}`, title: `Decline ${t.title}`,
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
    actions.push(el('button', { className: 'primary small-btn', textContent: 'Accept', onclick: () => send({ type: 'respond-request', id: r.id, accept: true }) }));
    actions.push(el('button', { className: 'small-btn', textContent: 'Decline', onclick: () => send({ type: 'respond-request', id: r.id, accept: false }) }));
  } else {
    title = `Waiting for ${r.targetName}…`;
    text = r.kind === 'pcsound'
      ? 'The host needs to approve your PC sound.'
      : 'They can accept your handover request within 5 minutes.';
    actions.push(el('button', { className: 'small-btn', textContent: 'Cancel request', onclick: () => send({ type: 'cancel-request', id: r.id }) }));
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
      : `${missing.length} of your songs can't be played after the refresh. Firefox and Safari can't restore local files — use Chrome or Edge if you want your songs to survive a refresh, or add the files again.`;
  } else {
    lost.hidden = true;
  }
}

function renderHostSettings(s) {
  const canClaim = !isAdmin && !!s.you?.adminClaimable;
  $('host-settings').hidden = !(isAdmin || canClaim);
  $('mode').closest('label').hidden = !isAdmin;
  $('mode').disabled = !isAdmin;
  $('mode').value = s.room.mode;
  $('admin-link-box').hidden = !(isAdmin && adminCode);
  if (isAdmin && adminCode) renderAdminLink();
  $('claim-admin').hidden = !canClaim;
}

function renderState(s) {
  $('title-room').textContent = s.room.name;
  document.title = `${s.room.name} · Music Room`;
  if ($('subtitle').textContent !== 'Connected') $('subtitle').textContent = 'Connected';

  const pc = s.playback.mode === 'pcsound';
  $('now').classList.toggle('pc', pc);
  $('stage').classList.toggle('pc', pc);
  const current = s.playlist.find((t) => t.id === s.playback.currentTrackId) || null;
  if (pc) {
    $('live-label').hidden = false;
    $('live-label').textContent = 'PC sound live';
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
      showArt(current.cover);
    } else {
      $('track').textContent = 'Nothing playing yet';
      $('artist').textContent = '';
      $('owner').textContent = '';
      showArt(null);
    }
  }

  $('transport').hidden = !(isAdmin && !pc);
  $('play').textContent = s.playback.status === 'playing' ? 'Pause' : 'Play';
  const seek = $('seek');
  seek.disabled = !(isAdmin && !pc && current && current.available);
  $('seek').closest('#timeline').classList.toggle('pc', pc);
  $('total').textContent = clock(s.playback.duration || current?.duration || 0);

  const myStreaming = pc && s.pcStream?.streamerSessionId === session;
  const canCapture = MRAudio.canCapture() && secure();
  $('pc-btn').hidden = myStreaming;
  $('pc-btn').disabled = !canCapture;
  $('pc-btn').textContent = pc ? 'Ask to take over PC sound' : 'Share PC sound';
  $('pc-btn').title = canCapture ? '' : 'This browser cannot capture PC sound (use Chrome or Edge on a computer over https).';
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
    toast('Heads up: Firefox and Safari can\'t restore your songs after a refresh. Use Chrome or Edge if you want them to survive a refresh.');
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

async function pickFiles() {
  if (!canAddNow()) { toast('Only the host can add songs.'); return; }
  if (!MRAudio.canEncode() || !secure()) {
    toast("This browser can't share songs. Use a recent Chrome, Edge, Firefox or Safari over https.");
    return;
  }
  if (handleCapable()) {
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
    return;
  }
  $('file-input').click();
}

async function handleInputFiles(fileList) {
  const entries = [...(fileList || [])].map((file) => ({ file, handle: null }));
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
let unlocking = false;
async function tryUnlock() {
  if (unlocking) return MRAudio.isUnlocked();
  unlocking = true;
  let ok = false;
  try { ok = await MRAudio.unlock(); } finally { unlocking = false; }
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
  if (view === 'room' && !MRAudio.isUnlocked() && !unlocking) tryUnlock();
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
    toast('This browser cannot capture PC sound. Use Chrome or Edge on a computer over the https:// address.');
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
  if (state.playback.mode === 'pcsound') return !!state.pcStream;
  return state.playback.status === 'playing';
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
  $('play').textContent = p.status === 'playing' ? 'Pause' : 'Play';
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
let roomEventsBound = false;
function bindRoomEvents() {
  if (roomEventsBound) return;
  roomEventsBound = true;
  $('leave').onclick = leaveRoom;
  $('play').onclick = () => {
    if (!state || !isAdmin) return;
    send({ type: state.playback.status === 'playing' ? 'pause' : 'play' });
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
    toast(ok ? 'Host recovery link copied.' : adminLink);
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
    if (allowUnload || view !== 'room' || !state) return;
    const unsaved = ownedTracks(state).some((t) => myFiles.has(t.id) && !savedHandleIds.has(t.id));
    if (unsaved) { e.preventDefault(); e.returnValue = ''; }
  });
}
function doLeaveRoom() {
  allowUnload = true;
  leaveRequested = true;
  MRAudio.stopEverything();
  try { ws?.close(); } catch { /* ignore */ }
  location.href = '/';
}
function leaveRoom() {
  const unsaved = state ? ownedTracks(state).filter((t) => myFiles.has(t.id) && !savedHandleIds.has(t.id)) : [];
  if (!unsaved.length) { doLeaveRoom(); return; }
  const body = handleCapable()
    ? [`${unsaved.length === 1 ? 'Your song' : `${unsaved.length} of your songs`} will stop being available when you leave.`, 'You can come back within 30 minutes and restore the files.']
    : [`${unsaved.length === 1 ? 'Your song' : `${unsaved.length} of your songs`} will stop being available when you leave, and this browser can't restore local files afterwards.`, 'Use Chrome or Edge if you want your songs to survive leaving and coming back, or add the files again when you return.'];
  showModal({
    title: 'Leave the room?',
    body,
    actions: [{ label: 'Leave', value: 'leave', primary: true, danger: true }, { label: 'Stay', value: 'stay' }],
  }).then((choice) => { if (choice === 'leave') doLeaveRoom(); });
}

async function enterRoom(id) {
  view = 'room';
  roomId = id;
  leaveRequested = false;
  replaced = false;
  roomGone = false;
  allowUnload = false;
  state = null;
  lastRenderSignature = '';
  isAdmin = false;
  adminLink = '';
  myFiles = new Map();
  myHandles = new Map();
  savedHandleIds = new Set();
  pendingRestoreIds = new Set();
  $('start').hidden = true;
  $('stage').hidden = false;
  $('sound-banner').hidden = false;
  $('subtitle').textContent = 'Connecting…';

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

  $('create').onclick = () => {
    if (!ws || ws.readyState !== 1) { toast('Not connected yet. Try again in a moment.'); return; }
    const roomName = $('room-name').value.trim() || 'Music Room';
    const name = $('my-name').value.trim() || 'Guest';
    safeStoreSet(NAME_KEY, name);
    $('create').disabled = true;
    if (!send({ type: 'create-room', name, roomName, session })) $('create').disabled = false;
  };
  $('manual').onsubmit = (e) => {
    e.preventDefault();
    const url = addressToUrl($('address').value);
    if (url) location.href = url; else toast('Type an address like 192.168.1.20 or 192.168.1.20:41235');
  };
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
  document.addEventListener('visibilitychange', syncBars);
  document.addEventListener('pointerdown', handleFirstGesture, true);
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
  get roomId() { return roomId; },
  get session() { return session; },
  get admin() { return isAdmin; },
  get wsReady() { return !!ws && ws.readyState === 1; },
  send,
  MRAudio,
};

boot();
