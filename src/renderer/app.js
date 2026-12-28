const api = window.room;
const $ = (id) => document.getElementById(id);
const LISTENER_BUFFER_MS = 50; // small jitter buffer; every listener buffers the same, so they stay together
const OPUS_BITRATE = 128000;
const AUDIO_HEADER_BYTES = 12; // sequence number (u32) + capture time in ms (f64)
const BARS_FPS = 30;

let role = null; // 'host' | 'guest'
let ctx, bus, analyser, speakerDelay, speakerGain;
let listenerState = null; // last room state a listener received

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

const toBase64 = (bytes) => {
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text);
};
const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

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
  syncBars();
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

// Visualizer bars driven by the real audio. They are only drawn while music is playing
// in a visible window, at most 30 frames per second.
let barsRaf = 0, barsRunning = false, barsLast = 0, barsDrawn = false, barData = null, windowMinimized = false;

function barsShouldRun() {
  if (!role || windowMinimized || document.hidden) return false;
  return role === 'host' ? hostPlaying() : !!listenerState?.playing;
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
  if (now - barsLast < 1000 / BARS_FPS - 1) return; // skip alternate frames on a 60 Hz display
  barsLast = now;
  const canvas = $('bars');
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  if (!barData || barData.length !== (analyser ? analyser.frequencyBinCount : 0)) {
    barData = new Uint8Array(analyser ? analyser.frequencyBinCount : 0);
  }
  analyser?.getByteFrequencyData(barData);
  const count = 32, step = w / count;
  const colors = g.createLinearGradient(0, 0, w, 0);
  colors.addColorStop(0, '#ff9d5c'); colors.addColorStop(0.5, '#ec5ca0'); colors.addColorStop(1, '#a580f2');
  g.strokeStyle = colors;
  g.lineWidth = Math.min(12, step * 0.55);
  g.lineCap = 'round';
  g.beginPath();
  for (let i = 0; i < count; i++) {
    // logarithmic spread so bass does not take over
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

document.addEventListener('visibilitychange', syncBars);

function setupAudio() {
  ctx ||= new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
  analyser = ctx.createAnalyser();
  analyser.fftSize = 2048;
  ctx.resume();
}

// =====================================================================
// Host
// =====================================================================
const player = new Audio();
let queue = [], pending = [], current = -1, source = 'playlist', mode = 'host';
let capture = null; // { stop() }

async function createRoom() {
  $('create').disabled = true;
  try {
    const info = await api.hostStart({ name: $('room-name').value, hostName: $('my-name').value });
    setupAudio();
    bus = ctx.createGain();
    bus.connect(analyser);

    // The encoder reads the room's mix from this tap; it encodes once for every listener.
    const tap = ctx.createMediaStreamDestination();
    bus.connect(tap);
    startPcmPump(tap.stream.getAudioTracks()[0]);

    // Playlist audio also goes (delayed, to stay in step with listeners) to these speakers.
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

function hostPlaying() {
  return source === 'pc' ? !!capture : !player.paused && !player.ended && !!player.src;
}

// ---- one Opus encoder for everyone ----
// The mix (playlist or PC sound) arrives as 20 ms stereo frames; one WebCodecs encoder turns it
// into Opus at 128 kbps. The room server sends those packets to every listener over WebSocket.
let encoder = null, encoderSeq = 0, encoderDescription = null;
let listeners = 0; // people in the room besides the host

async function startPcmPump(track) {
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
  for (;;) {
    let result;
    try { result = await reader.read(); } catch { return; }
    if (result.done) return;
    const audio = result.value;
    if (encoder && encoder.state === 'configured') encoder.encode(audio);
    audio.close();
  }
}

function opusHead() {
  // Fallback OpusHead for stereo 48 kHz (pre-skip 312 samples) if the encoder gives no description.
  const head = new Uint8Array(19);
  head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0);
  head[9] = 2;
  head[10] = 0x38; head[11] = 0x01;
  head[12] = 0x80; head[13] = 0xbb;
  return head;
}

function audioConfig() {
  return { type: 'audio-config', description: toBase64(encoderDescription || opusHead()), sampleRate: 48000, channels: 2 };
}

function startEncoder() {
  if (encoder || !bus) return;
  encoderSeq = 0;
  encoderDescription = null;
  encoder = new AudioEncoder({
    output: (chunk, meta) => {
      const desc = meta?.decoderConfig?.description;
      if (desc) {
        const bytes = desc instanceof ArrayBuffer ? new Uint8Array(desc) : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
        const changed = !encoderDescription || bytes.length !== encoderDescription.length || bytes.some((b, i) => b !== encoderDescription[i]);
        if (changed) {
          encoderDescription = bytes.slice();
          api.broadcast(audioConfig()); // listeners can only decode after they know the Opus header
        }
      }
      if (!encoderDescription) return;
      const payload = new Uint8Array(chunk.byteLength);
      chunk.copyTo(payload);
      const packet = new Uint8Array(AUDIO_HEADER_BYTES + payload.length);
      const view = new DataView(packet.buffer);
      view.setUint32(0, encoderSeq++, true);
      view.setFloat64(4, chunk.timestamp / 1000, true);
      packet.set(payload, AUDIO_HEADER_BYTES);
      api.sendAudio(packet);
    },
    error: (err) => console.warn('audio encoder', err),
  });
  encoder.configure({
    codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: OPUS_BITRATE,
    opus: { frameDuration: 20000, complexity: 5 },
  });
}

function stopEncoder() {
  if (!encoder) return;
  try { encoder.close(); } catch { /* already closed */ }
  encoder = null;
}

function syncEncoder() {
  // Encoding only makes sense while someone is listening.
  if (role === 'host' && listeners > 0 && hostPlaying()) startEncoder(); else stopEncoder();
  syncBars();
}

const currentTrack = () => queue[current] || null;

function hostState() {
  const t = currentTrack();
  return {
    type: 'state', source, mode,
    playing: hostPlaying(),
    track: t && { id: t.id, title: t.title, artist: t.artist },
    position: player.currentTime || 0,
    duration: player.duration || t?.duration || 0,
    queue: queue.map((q, i) => ({ title: q.title, current: i === current })),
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
  syncBars();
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
  syncEncoder();
  renderHost();
}

async function usePlaylist() {
  capture?.stop();
  capture = null;
  source = 'playlist';
  syncEncoder();
  renderHost();
}

// ---- peers ----
api.onPeerJoin(({ id }) => {
  // A listener that joins mid-song needs the Opus header before it can decode packets.
  if (encoder) api.send(id, audioConfig());
  renderHost();
});
api.onPeerLeave(() => renderHost());
api.onPeerUpload((track) => {
  if (mode === 'all') addTracks([track]);
  else if (mode === 'suggest') { pending.push(track); renderHost(); }
});
api.onCaptureData((chunk) => captureLinux.feed?.(chunk));
api.onCaptureEnded(() => { if (source === 'pc') { toast('PC sound stopped. Check that your sound system is running.'); usePlaylist(); } });

player.onended = () => {
  syncEncoder();
  if (queue[current + 1]) playAt(current + 1); else renderHost();
};
player.onplay = player.onpause = () => { if (role === 'host') { syncEncoder(); renderHost(); } };
player.onloadedmetadata = () => role === 'host' && renderHost();
player.ontimeupdate = () => role === 'host' && showTime(player.currentTime, player.duration);
setInterval(() => role === 'host' && publish(), 1000);

// =====================================================================
// Listener
// =====================================================================
let socket, token, baseUrl, retries = 0;
let listenerGain = null, decoder = null, playHead = 0;
let bufferMs = LISTENER_BUFFER_MS, goodBlocks = 0; // the buffer grows after a stall and settles back to the minimum
const BUFFER_MAX_MS = 150;
const scheduled = new Set(); // AudioBufferSourceNodes waiting to play or playing
const rx = { packets: 0, decoded: 0, played: 0, underruns: 0, flushes: 0, dropped: 0, decodeErrors: 0, configs: 0 };

function join(hostPort, roomName) {
  setupAudio();
  baseUrl = `http://${hostPort}`;
  retries = 0;
  listenerState = null;
  showStage('guest', roomName || 'Connecting…', `Joining ${hostPort}`);
  showAddresses([hostPort]);
  showTrack(null, 'playlist');
  showArt(null);
  connect(hostPort);
}

function connect(hostPort) {
  try { socket = new WebSocket(`ws://${hostPort}`); } catch { toast('That address is not valid.'); return leave(); }
  const mine = socket;
  socket.binaryType = 'arraybuffer';
  socket.onopen = () => socket.send(JSON.stringify({ type: 'join', name: $('my-name').value }));
  // JSON messages are handled one at a time in order; binary audio packets go straight to the decoder.
  let chain = Promise.resolve();
  socket.onmessage = (e) => {
    if (typeof e.data !== 'string') { if (role === 'guest') playPacket(e.data); return; }
    chain = chain.then(() => guestMessage(JSON.parse(e.data))).catch((err) => console.warn(err));
  };
  socket.onclose = () => {
    if (socket !== mine || role !== 'guest') return;
    resetPlayback();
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
  } else if (msg.type === 'audio-config') {
    configureDecoder(msg);
  } else if (msg.type === 'users') {
    showUsers(msg.users);
  } else if (msg.type === 'art') {
    showArt(msg.art);
  } else if (msg.type === 'state') {
    const wasPlaying = listenerState?.playing;
    listenerState = msg;
    showTrack(msg.track, msg.source);
    showTime(msg.position, msg.duration);
    $('add').hidden = msg.mode === 'host';
    $('add').textContent = msg.mode === 'suggest' ? 'Suggest songs' : 'Add songs';
    $('queue-title').textContent = msg.source === 'pc' ? 'Playlist is paused' : 'Queue';
    $('queue').replaceChildren(...msg.queue.map((q) => el('li', { className: q.current ? 'current' : '' },
      el('span', { className: 'label', textContent: q.title }))));
    if (!msg.playing && wasPlaying) resetPlayback();
    syncBars();
  }
}

// ---- audio playback: decode the host's Opus packets and play them on a schedule ----
function listenerGainNode() {
  if (!listenerGain) {
    listenerGain = ctx.createGain();
    listenerGain.gain.value = $('volume').value / 100;
    listenerGain.connect(ctx.destination);
  }
  return listenerGain;
}

function stopScheduled() {
  for (const node of scheduled) { try { node.stop(); } catch { /* not started yet */ } }
  scheduled.clear();
  playHead = 0;
}

function resetPlayback() {
  if (decoder) { try { decoder.close(); } catch { /* already closed */ } decoder = null; }
  stopScheduled();
  bufferMs = LISTENER_BUFFER_MS;
  goodBlocks = 0;
  rx.flushes++;
}

function configureDecoder(msg) {
  if (!ctx || !msg?.description) return;
  rx.configs++;
  resetPlayback();
  decoder = new AudioDecoder({
    output: (audio) => onDecoded(audio),
    error: (err) => { rx.decodeErrors++; console.warn('audio decoder', err); },
  });
  decoder.configure({
    codec: 'opus', sampleRate: msg.sampleRate || 48000, numberOfChannels: msg.channels || 2,
    description: fromBase64(msg.description),
  });
  playHead = 0;
}

function onDecoded(audio) {
  rx.decoded++;
  const channels = audio.numberOfChannels, frames = audio.numberOfFrames;
  const block = new AudioBuffer({ length: frames, numberOfChannels: channels, sampleRate: audio.sampleRate });
  try {
    for (let c = 0; c < channels; c++) {
      const plane = new Float32Array(frames);
      audio.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
      block.copyToChannel(plane, c);
    }
  } catch (err) {
    rx.decodeErrors++;
    console.warn('audio decode', err);
  }
  audio.close();
  scheduleBlock(block);
}

function scheduleBlock(block) {
  const now = ctx.currentTime;
  const lead = bufferMs / 1000;
  if (playHead < now + 0.004) {
    // First block, or we fell behind: start a fresh buffer just ahead of the speakers.
    if (playHead) {
      rx.underruns++;
      bufferMs = Math.min(BUFFER_MAX_MS, bufferMs + 10); // a stall happened: allow a little more room
      goodBlocks = 0;
    }
    playHead = now + bufferMs / 1000;
  } else if (playHead > now + lead + 0.3) {
    playHead = now + lead; // never let latency build up after a stall
  }
  const node = ctx.createBufferSource();
  node.buffer = block;
  node.connect(listenerGainNode());
  node.connect(analyser);
  const at = playHead;
  try { node.start(at); } catch { return; }
  scheduled.add(node);
  node.onended = () => scheduled.delete(node);
  playHead += block.duration;
  rx.played++;
  // After a minute of clean playback, give back the extra buffer 5 ms at a time, down to LISTENER_BUFFER_MS.
  if (++goodBlocks >= 3000) {
    goodBlocks = 0;
    if (bufferMs > LISTENER_BUFFER_MS) {
      bufferMs -= 5;
      playHead = Math.max(now + 0.02, playHead - 0.005);
    }
  }
}

function playPacket(buffer) {
  rx.packets++;
  if (!decoder || decoder.state !== 'configured' || buffer.byteLength <= AUDIO_HEADER_BYTES) { rx.dropped++; return; }
  const view = new DataView(buffer);
  const timestamp = view.getFloat64(4, true); // milliseconds, from the encoder
  const payload = new Uint8Array(buffer, AUDIO_HEADER_BYTES);
  try {
    decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(timestamp * 1000), data: payload }));
  } catch (err) {
    rx.decodeErrors++;
  }
}

// Read by the evaluation scripts (and handy in DevTools).
function audioStats() {
  if (role === 'host') return { role, encoding: !!encoder, encoded: encoderSeq, playing: hostPlaying(), bufferMs: LISTENER_BUFFER_MS };
  return {
    role, ...rx, queued: scheduled.size, bufferMs,
    decoder: decoder?.state || 'none', ctxState: ctx?.state || 'none', baseLatency: ctx?.baseLatency ?? null,
  };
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
  else if (listenerGain) listenerGain.gain.value = v;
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
document.addEventListener('click', () => { if (role === 'guest' && ctx?.state === 'suspended') ctx.resume(); });

function showRooms(list) {
  $('searching').hidden = list.length > 0;
  $('rooms').replaceChildren(...list.map((r) => el('li', {},
    el('span', { className: 'label', textContent: `${r.name} · ${r.listeners} listening` }),
    el('button', { textContent: 'Join', onclick: () => join(`${r.address}:${r.port}`, r.name) }),
  )));
}
api.onUsers((list) => {
  showUsers(list);
  const others = Math.max(0, list.length - 1);
  if (others !== listeners) { listeners = others; syncEncoder(); }
});
// Remember the name between rooms.
try { $('my-name').value = localStorage.getItem('name') || $('my-name').value; } catch { /* no storage */ }
$('my-name').onchange = () => { try { localStorage.setItem('name', $('my-name').value); } catch { /* no storage */ } };
api.onRooms(showRooms);
api.watchRooms().then(showRooms);
api.onWindowHidden((hidden) => { windowMinimized = hidden; syncBars(); });
syncBars();
