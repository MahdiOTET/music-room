const api = window.room;
const $ = (id) => document.getElementById(id);
const LISTENER_BUFFER_MS = 120; // every listener buffers the same amount, so they stay together

let role = null; // 'host' | 'guest'
let ctx, bus, analyser, outStream, speakerDelay, speakerGain;

// ---------- small helpers ----------
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('show'), 4000);
}
const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// Opus defaults to mono voice quality; ask for stereo music quality.
function musicSdp(sdp) {
  const pt = sdp.match(/a=rtpmap:(\d+) opus\/48000/i)?.[1];
  if (!pt) return sdp;
  return sdp.replace(new RegExp(`(a=fmtp:${pt} [^\r\n]*)`), '$1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000');
}

// ---------- shared screen ----------
function showStage(as, name, subtitle) {
  role = as;
  $('start').hidden = true;
  $('stage').hidden = false;
  $('title-room').textContent = name;
  $('subtitle').textContent = subtitle;
  const host = as === 'host';
  $('sources').hidden = !host;
  $('transport').hidden = !host;
  $('host-settings').hidden = !host;
  $('seek').disabled = !host;
  $('leave').textContent = host ? 'Close room' : 'Leave';
}

// One button per address: click to copy it and send it to friends.
function showAddresses(list) {
  $('share').replaceChildren(...list.map((address) => el('button', {
    textContent: `${address}  ·  Copy`,
    ariaLabel: `Copy room address ${address}`,
    onclick: async () => { await api.copy(address); toast(`Copied ${address}`); },
  })));
}

function showUsers(list) {
  $('users-title').textContent = `In the room (${list.length})`;
  $('users').replaceChildren(...list.map((u) => el('li', {
    className: u.you ? 'you' : '',
    textContent: [u.name, u.host && '(host)', u.you && '(you)'].filter(Boolean).join(' '),
  })));
}

function showTrack(track, source) {
  const pc = source === 'pc';
  $('stage').classList.toggle('pc', pc);
  $('track').textContent = pc ? 'Live from the host PC' : track?.title || 'Nothing playing yet';
  $('artist').textContent = pc ? 'Sharing system sound' : track?.artist || '';
  // Each song gets its own background colour.
  let hash = 35;
  if (track) for (const c of track.title) hash = (hash * 31 + c.charCodeAt(0)) % 360;
  document.documentElement.style.setProperty('--glow', `hsl(${250 + (hash % 100)} 50% 24%)`);
}

function showArt(art) {
  const ok = typeof art === 'string' && art.startsWith('data:image/');
  $('art').hidden = !ok;
  $('art-fallback').hidden = ok;
  if (ok) $('art').src = art;
}

function showTime(position, duration) {
  $('elapsed').textContent = clock(position || 0);
  $('total').textContent = clock(duration || 0);
  $('seek').value = duration ? Math.round((position / duration) * 1000) : 0;
}

// Visualizer bars driven by the real audio.
function drawBars() {
  requestAnimationFrame(drawBars);
  const canvas = $('bars');
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  const data = new Uint8Array(analyser ? analyser.frequencyBinCount : 0);
  analyser?.getByteFrequencyData(data);
  const count = 32, step = w / count;
  const colors = g.createLinearGradient(0, 0, w, 0);
  colors.addColorStop(0, '#ff9d5c'); colors.addColorStop(0.5, '#ec5ca0'); colors.addColorStop(1, '#a580f2');
  g.strokeStyle = colors;
  g.lineWidth = Math.min(12, step * 0.55);
  g.lineCap = 'round';
  g.beginPath();
  for (let i = 0; i < count; i++) {
    // logarithmic spread so bass does not take over
    const bin = Math.floor(2 ** ((i / count) * Math.log2(data.length || 2)));
    const level = (data[bin] || 0) / 255;
    const bar = Math.max(2, level * level * (h - 16));
    const x = step * (i + 0.5);
    g.moveTo(x, (h - bar) / 2);
    g.lineTo(x, (h + bar) / 2);
  }
  g.stroke();
}

function setupAudio() {
  ctx ||= new AudioContext({ sampleRate: 48000 });
  analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  ctx.resume();
}

// =====================================================================
// Host
// =====================================================================
const player = new Audio();
const peers = new Map(); // id -> { pc, name, candidates }
let queue = [], pending = [], current = -1, source = 'playlist', mode = 'host';
let capture = null; // { stop() }

async function createRoom() {
  $('create').disabled = true;
  try {
    const info = await api.hostStart({ name: $('room-name').value, hostName: $('my-name').value });
    setupAudio();
    bus = ctx.createGain();
    const dest = ctx.createMediaStreamDestination();
    outStream = dest.stream;
    bus.connect(dest);
    bus.connect(analyser);

    // Playlist audio goes to listeners, and (delayed, to stay in step) to these speakers.
    speakerDelay = ctx.createDelay(1);
    speakerGain = ctx.createGain();
    const media = ctx.createMediaElementSource(player);
    media.connect(bus);
    media.connect(speakerDelay).connect(speakerGain).connect(ctx.destination);
    applyDelay();

    // Home network addresses first, ahead of VPN or virtual adapters.
    const addresses = [...info.addresses].sort((x, y) => y.startsWith('192.168.') - x.startsWith('192.168.'));
    const where = addresses.length
      ? 'Share the address so others can join'
      : 'No network found. Connect to Wi-Fi or a cable so others can join.';
    showStage('host', info.name, where);
    showAddresses(addresses.map((ip) => `${ip}:${info.port}`));
    showUsers(info.users);
    renderHost();
  } catch (err) {
    toast(`Could not create the room. ${err.message}`);
  }
  $('create').disabled = false;
}

function applyDelay() {
  const ms = Number($('delay').value);
  $('delay-value').textContent = `${ms} ms`;
  if (speakerDelay) speakerDelay.delayTime.value = ms / 1000;
}

const currentTrack = () => queue[current] || null;

function hostState() {
  const t = currentTrack();
  return {
    type: 'state', source, mode,
    playing: source === 'pc' ? !!capture : !player.paused,
    track: t && { id: t.id, title: t.title, artist: t.artist },
    position: player.currentTime || 0,
    duration: player.duration || t?.duration || 0,
    queue: queue.map((q, i) => ({ title: q.title, current: i === current })),
    listeners: peers.size,
  };
}

const publish = () => api.broadcast(hostState());

function renderHost() {
  const t = currentTrack();
  showTrack(t, source);
  showArt(t?.art);
  $('play').textContent = player.paused ? 'Play' : 'Pause';
  for (const id of ['play', 'prev', 'next']) $(id).disabled = source === 'pc' || !queue.length;
  $('src-playlist').setAttribute('aria-pressed', source === 'playlist');
  $('src-pc').setAttribute('aria-pressed', source === 'pc');
  $('queue-title').textContent = source === 'pc' ? 'Playlist is paused' : 'Queue';

  $('queue').replaceChildren(...queue.map((q, i) => el('li', { className: i === current ? 'current' : '' },
    el('button', { className: 'label', textContent: q.title, onclick: () => playAt(i) }),
    el('span', { className: 'muted', textContent: q.duration ? clock(q.duration) : '' }),
    el('button', { textContent: '✕', ariaLabel: `Remove ${q.title}`, onclick: () => removeAt(i) }),
  )));

  $('pending-box').hidden = !pending.length;
  $('pending').replaceChildren(...pending.map((p) => el('li', {},
    el('span', { className: 'label', textContent: `${p.title} · ${p.from}` }),
    el('button', { textContent: 'Add', onclick: () => { pending = pending.filter((x) => x !== p); addTracks([p]); } }),
    el('button', { textContent: '✕', ariaLabel: `Decline ${p.title}`, onclick: () => { pending = pending.filter((x) => x !== p); renderHost(); } }),
  )));
  publish();
}

let playRequest = 0;
async function playAt(index) {
  if (!queue[index]) return;
  if (source === 'pc') await usePlaylist();
  current = index;
  const request = ++playRequest;
  const track = queue[index];
  try {
    const bytes = await api.readTrack(track.id);
    if (request !== playRequest) return; // a newer choice won
    URL.revokeObjectURL(player.src);
    player.src = URL.createObjectURL(new Blob([bytes]));
    await player.play();
  } catch {
    if (request === playRequest) toast(`Could not play "${track.title}".`);
  }
  if (track.art) api.broadcast({ type: 'art', art: track.art });
  else api.broadcast({ type: 'art', art: null });
  renderHost();
}

function removeAt(index) {
  queue.splice(index, 1);
  if (index < current) current--;
  else if (index === current) {
    current = -1;
    playRequest++;
    player.pause();
    player.removeAttribute('src');
    player.load();
    api.broadcast({ type: 'art', art: null });
    if (queue[index]) return playAt(index);
  }
  renderHost();
}

async function addTracks(list) {
  if (!list.length) return;
  const first = queue.length;
  queue.push(...list);
  if (current < 0 && source === 'playlist') await playAt(first);
  else renderHost();
}

// ---- PC sound ----
async function captureLinux() {
  const worklet = `
    registerProcessor('pcm', class extends AudioWorkletProcessor {
      constructor() {
        super(); this.chunks = []; this.offset = 0; this.size = 0;
        this.port.onmessage = ({ data }) => {
          this.chunks.push(data); this.size += data.length;
          // drop old audio if we ever fall more than 200 ms behind
          while (this.size - this.offset > 19200) { const c = this.chunks.shift(); this.size -= c.length; this.offset = 0; }
        };
      }
      process(_in, [out]) {
        for (let i = 0; i < out[0].length; i++) {
          const c = this.chunks[0];
          if (!c) { out[0][i] = out[1][i] = 0; continue; }
          out[0][i] = c[this.offset] / 32768; out[1][i] = c[this.offset + 1] / 32768;
          this.offset += 2;
          if (this.offset >= c.length) { this.chunks.shift(); this.size -= c.length; this.offset = 0; }
        }
        return true;
      }
    });`;
  const url = URL.createObjectURL(new Blob([worklet], { type: 'text/javascript' }));
  captureLinux.loaded ||= ctx.audioWorklet.addModule(url);
  await captureLinux.loaded;
  const node = new AudioWorkletNode(ctx, 'pcm', { numberOfInputs: 0, outputChannelCount: [2] });
  node.connect(bus);
  let rest = new Uint8Array(0);
  captureLinux.feed = (chunk) => {
    const all = new Uint8Array(rest.length + chunk.length);
    all.set(rest); all.set(chunk, rest.length);
    const usable = all.length - (all.length % 4); // whole stereo frames only
    rest = all.slice(usable);
    node.port.postMessage(new Int16Array(all.slice(0, usable).buffer));
  };
  await api.captureStart();
  return { stop() { captureLinux.feed = null; node.disconnect(); api.captureStop(); } };
}

async function captureDesktop() {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
  });
  stream.getVideoTracks().forEach((t) => t.stop());
  const track = stream.getAudioTracks()[0];
  if (!track || track.readyState === 'ended') {
    throw new Error(api.platform === 'darwin'
      ? 'Allow "System Audio Recording" for Music Room in System Settings, then try again.'
      : 'This system did not provide its sound.');
  }
  const node = ctx.createMediaStreamSource(new MediaStream([track]));
  node.connect(bus);
  track.onended = () => usePlaylist();
  return { stop() { track.onended = null; node.disconnect(); track.stop(); } };
}

let startingCapture = false;
async function usePcSound() {
  if (source === 'pc' || startingCapture) return;
  startingCapture = true;
  player.pause();
  try {
    capture = await (api.platform === 'linux' ? captureLinux() : captureDesktop());
    source = 'pc';
  } catch (err) {
    toast(`Could not share PC sound. ${err.message}`);
  }
  startingCapture = false;
  renderHost();
}

async function usePlaylist() {
  capture?.stop();
  capture = null;
  source = 'playlist';
  renderHost();
}

// ---- listeners ----
async function addPeer({ id, name }) {
  const pc = new RTCPeerConnection();
  const peer = { pc, name, candidates: [] };
  peers.set(id, peer);
  outStream.getTracks().forEach((t) => pc.addTrack(t, outStream));
  pc.onicecandidate = (e) => e.candidate && api.send(id, { type: 'signal', data: { candidate: e.candidate.toJSON() } });
  const offer = await pc.createOffer();
  await pc.setLocalDescription({ type: 'offer', sdp: musicSdp(offer.sdp) });
  api.send(id, { type: 'signal', data: { sdp: pc.localDescription.toJSON() } });
  api.send(id, { type: 'art', art: currentTrack()?.art || null });
  renderHost();
}

async function peerSignal({ id, data }) {
  const peer = peers.get(id);
  if (!peer || !data) return;
  try {
    if (data.sdp) {
      await peer.pc.setRemoteDescription(data.sdp);
      for (const c of peer.candidates.splice(0)) await peer.pc.addIceCandidate(c);
    } else if (data.candidate) {
      if (peer.pc.remoteDescription) await peer.pc.addIceCandidate(data.candidate);
      else peer.candidates.push(data.candidate);
    }
  } catch (err) { console.warn('signal', err); }
}

api.onPeerJoin(addPeer);
api.onPeerLeave(({ id }) => { peers.get(id)?.pc.close(); peers.delete(id); renderHost(); });
api.onPeerSignal(peerSignal);
api.onPeerUpload((track) => {
  if (mode === 'all') addTracks([track]);
  else if (mode === 'suggest') { pending.push(track); renderHost(); }
});
api.onCaptureData((chunk) => captureLinux.feed?.(chunk));
api.onCaptureEnded(() => { if (source === 'pc') { toast('PC sound stopped. Check that your sound system is running.'); usePlaylist(); } });

player.onended = () => { if (queue[current + 1]) playAt(current + 1); else renderHost(); };
player.onplay = player.onpause = player.onloadedmetadata = () => role === 'host' && renderHost();
player.ontimeupdate = () => role === 'host' && showTime(player.currentTime, player.duration);
setInterval(() => role === 'host' && publish(), 1000);

// =====================================================================
// Listener
// =====================================================================
let socket, pc, token, baseUrl, remoteCandidates = [], retries = 0;
const speaker = new Audio();

function join(hostPort, roomName) {
  setupAudio();
  baseUrl = `http://${hostPort}`;
  retries = 0;
  showStage('guest', roomName || 'Connecting…', `Joining ${hostPort}`);
  showAddresses([hostPort]);
  showTrack(null, 'playlist');
  showArt(null);
  connect(hostPort);
}

function connect(hostPort) {
  try { socket = new WebSocket(`ws://${hostPort}`); } catch { toast('That address is not valid.'); return leave(); }
  const mine = socket;
  socket.onopen = () => socket.send(JSON.stringify({ type: 'join', name: $('my-name').value }));
  // messages are handled one at a time so signalling stays in order
  let chain = Promise.resolve();
  socket.onmessage = (e) => { chain = chain.then(() => guestMessage(JSON.parse(e.data))).catch((err) => console.warn(err)); };
  socket.onclose = () => {
    if (socket !== mine || role !== 'guest') return;
    pc?.close(); pc = null;
    if (++retries > 5) { toast('The room is closed or cannot be reached.'); return leave(); }
    $('subtitle').textContent = 'Connection lost. Trying again…';
    setTimeout(() => { if (socket === mine && role === 'guest') connect(hostPort); }, 1500);
  };
}

async function guestMessage(msg) {
  if (role !== 'guest') return;
  if (msg.type === 'welcome') {
    token = msg.token; retries = 0;
    $('title-room').textContent = msg.room;
    $('subtitle').textContent = 'Connected';
  } else if (msg.type === 'signal') {
    if (msg.data.sdp) await answer(msg.data.sdp);
    else if (msg.data.candidate) {
      if (pc?.remoteDescription) await pc.addIceCandidate(msg.data.candidate);
      else remoteCandidates.push(msg.data.candidate);
    }
  } else if (msg.type === 'users') {
    showUsers(msg.users);
  } else if (msg.type === 'art') {
    showArt(msg.art);
  } else if (msg.type === 'state') {
    showTrack(msg.track, msg.source);
    showTime(msg.position, msg.duration);
    $('add').hidden = msg.mode === 'host';
    $('add').textContent = msg.mode === 'suggest' ? 'Suggest songs' : 'Add songs';
    $('queue-title').textContent = msg.source === 'pc' ? 'Playlist is paused' : 'Queue';
    $('queue').replaceChildren(...msg.queue.map((q) => el('li', { className: q.current ? 'current' : '' },
      el('span', { className: 'label', textContent: q.title }))));
  }
}

async function answer(sdp) {
  pc?.close();
  pc = new RTCPeerConnection();
  const mine = socket;
  pc.onicecandidate = (e) => e.candidate && mine.readyState === 1 &&
    mine.send(JSON.stringify({ type: 'signal', data: { candidate: e.candidate.toJSON() } }));
  pc.ontrack = (e) => {
    e.receiver.jitterBufferTarget = LISTENER_BUFFER_MS;
    speaker.srcObject = e.streams[0];
    speaker.play().catch(() => toast('Click anywhere to start the sound.'));
    analyser.disconnect();
    ctx.createMediaStreamSource(e.streams[0]).connect(analyser);
  };
  await pc.setRemoteDescription(sdp);
  for (const c of remoteCandidates.splice(0)) await pc.addIceCandidate(c);
  const reply = await pc.createAnswer();
  await pc.setLocalDescription({ type: 'answer', sdp: musicSdp(reply.sdp) });
  mine.send(JSON.stringify({ type: 'signal', data: { sdp: pc.localDescription.toJSON() } }));
}

async function upload(files) {
  for (const file of files) {
    $('subtitle').textContent = `Sending ${file.name}…`;
    try {
      const res = await fetch(`${baseUrl}/upload?name=${encodeURIComponent(file.name)}`, {
        method: 'POST', headers: { 'x-token': token }, body: file,
      });
      toast(res.ok ? `Sent "${file.name}"` : await res.text());
    } catch {
      toast(`Could not send "${file.name}".`);
    }
  }
  $('subtitle').textContent = 'Connected';
}

// =====================================================================
// Controls
// =====================================================================
async function leave() {
  const was = role;
  role = null;
  if (was === 'host') await api.hostStop();
  socket?.close(); socket = null;
  location.reload(); // simplest way to reset audio and connections
}

function addressToJoin(text) {
  const value = text.trim().replace(/^\w+:\/\//, '').replace(/\/+$/, '');
  if (!/^[\w.-]+(:\d{1,5})?$/.test(value)) return null;
  return value.includes(':') ? value : `${value}:41235`;
}

$('create').onclick = createRoom;
$('leave').onclick = leave;
$('manual').onsubmit = (e) => {
  e.preventDefault();
  const target = addressToJoin($('address').value);
  if (target) join(target); else toast('Type an address like 192.168.1.20');
};
$('play').onclick = () => {
  if (current < 0) return playAt(0);
  if (player.paused) player.play(); else player.pause();
};
$('next').onclick = () => playAt(current + 1);
$('prev').onclick = () => { if (player.currentTime > 4 || current <= 0) player.currentTime = 0; else playAt(current - 1); };
$('seek').oninput = () => { if (role === 'host' && player.duration) player.currentTime = ($('seek').value / 1000) * player.duration; };
$('volume').oninput = () => {
  const v = $('volume').value / 100;
  if (role === 'host') speakerGain.gain.value = v; // only this computer, not the listeners
  else speaker.volume = v;
};
$('delay').oninput = applyDelay;
$('mode').onchange = () => { mode = $('mode').value; api.setMode(mode); publish(); };
$('src-playlist').onclick = usePlaylist;
$('src-pc').onclick = usePcSound;
$('add').onclick = async () => { if (role === 'host') addTracks(await api.pickFiles()); else $('upload').click(); };
$('upload').onchange = async () => { await upload([...$('upload').files]); $('upload').value = ''; };

document.addEventListener('dragover', (e) => { e.preventDefault(); if (role) document.body.classList.add('dragging'); });
document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  document.body.classList.remove('dragging');
  const files = [...e.dataTransfer.files];
  if (role === 'host') addTracks(await api.addFiles(files));
  else if (role === 'guest' && !$('add').hidden) upload(files);
});
document.addEventListener('click', () => { if (role === 'guest' && speaker.srcObject && speaker.paused) speaker.play(); });

function showRooms(list) {
  $('searching').hidden = list.length > 0;
  $('rooms').replaceChildren(...list.map((r) => el('li', {},
    el('span', { className: 'label', textContent: `${r.name} · ${r.listeners} listening` }),
    el('button', { textContent: 'Join', onclick: () => join(`${r.address}:${r.port}`, r.name) }),
  )));
}
api.onUsers(showUsers);
// Remember the name between rooms.
try { $('my-name').value = localStorage.getItem('name') || $('my-name').value; } catch { /* no storage */ }
$('my-name').onchange = () => { try { localStorage.setItem('name', $('my-name').value); } catch { /* no storage */ } };
api.onRooms(showRooms);
api.watchRooms().then(showRooms);
drawBars();
