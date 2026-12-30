// Audio for the web client: one Opus encoder for the browser that owns the current song
// (or is sharing PC sound), and a decoder + jitter buffer for everyone listening.
const MRAudio = (() => {
  const HEADER = 12; // sequence number (u32) + capture time in ms (f64)
  const OPUS_BITRATE = 128000;
  const RATE = 48000;
  const FRAMES = 960; // 20 ms at 48 kHz
  const BUFFER_MS = 50;
  const BUFFER_MAX_MS = 150;

  let cb = {};
  let ctx = null;
  let graphPromise = null;
  let graphReady = false;
  let workletOk = false;
  let workletPromise = null;
  let ctxError = null;
  let ctxInterrupted = false;
  let unlocked = false;
  let streamBus = null;
  let silentSink = null;
  let listenerGain = null;
  let analyser = null;
  let tapNode = null;

  let decoder = null;
  let playHead = 0;
  let lastScheduledEnd = 0;
  let bufferMs = BUFFER_MS;
  let goodBlocks = 0;
  const scheduled = new Set();
  const MAX_LEAD_S = 3; // never let a backlog grow beyond this; blocks beyond it are skipped, never overlapped
  const rx = { packets: 0, decoded: 0, played: 0, underruns: 0, flushes: 0, dropped: 0, skipped: 0, overlaps: 0, decodeErrors: 0, configs: 0, maxLeadMs: 0, pcmMsgs: 0, encodeCalls: 0, chunksOut: 0, ctxTime: 0 };
  let lastConfig = null;

  let encoder = null;
  let encoderSeq = 0;
  let encoderDesc = null;
  let encoderSource = null;
  let encoderTrackId = null;
  let encoderStarted = false;
  let pcmFrames = 0;

  let fileAudio = null;
  let fileSource = null;
  let ownerObjectUrl = null;
  let ownerPlayingId = null;
  let pendingOwner = null;
  let progressTimer = null;
  let localVolume = 1;
  let monitorMuted = false; // while sharing PC sound, the room playback is muted locally so it is not captured again
  let pilotGain = null;
  let pilotOsc = null;
  const PILOT_GAIN = 0.0015; // far below hearing at 21 kHz, just enough for the browser to keep the tab awake

  let capture = null;

  const toBase64 = (bytes) => {
    let text = '';
    for (const b of bytes) text += String.fromCharCode(b);
    return btoa(text);
  };
  const fromBase64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

  function sendJson(msg) { try { cb.sendJson?.(msg); } catch { /* socket closed */ } }
  function sendBinary(buf) { try { cb.sendBinary?.(buf); } catch { /* socket closed */ } }

  // Some Android phones reject an AudioContext with a fixed sampleRate (for example while
  // a Bluetooth headset is active). Fall back to the device default rate; the worklet
  // resamples to 48 kHz for the Opus encoder when needed.
  function createAudioContext() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (typeof AC !== 'function') throw new Error('Web Audio is not available');
    try {
      return new AC({ sampleRate: RATE, latencyHint: 'interactive' });
    } catch (err) {
      ctxError = err?.message || String(err);
    }
    try {
      return new AC({ latencyHint: 'interactive' });
    } catch (err) {
      ctxError = err?.message || String(err);
    }
    return new AC();
  }

  function failContext(err) {
    ctxError = err?.message || String(err);
    console.warn('audio init', err);
    if (ctx) {
      try { ctx.close(); } catch { /* ignore */ }
      ctx = null;
    }
  }

  function makeContext() {
    if (ctx) return;
    const c = createAudioContext();
    try {
      ctx = c;
      ctxInterrupted = false;
      c.addEventListener?.('statechange', onCtxStateChange);
      streamBus = ctx.createGain();
      silentSink = ctx.createGain();
      silentSink.gain.value = 0;
      silentSink.connect(ctx.destination);
      listenerGain = ctx.createGain();
      listenerGain.gain.value = monitorMuted ? 0 : localVolume;
      listenerGain.connect(ctx.destination);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.connect(silentSink); // keeps the analyser in the pulled audio graph, at zero volume
      // Browsers slow down audio for hidden tabs that are silent. When the local volume is 0 but
      // this tab is sending a stream, a tiny near-ultrasonic tone keeps it marked as playing audio.
      pilotGain = ctx.createGain();
      pilotGain.gain.value = 0;
      pilotGain.connect(ctx.destination);
      try {
        pilotOsc = ctx.createOscillator();
        pilotOsc.type = 'sine';
        pilotOsc.frequency.value = 21000;
        pilotOsc.connect(pilotGain);
        pilotOsc.start();
      } catch { pilotOsc = null; }
      fileAudio = new Audio();
      fileAudio.preload = 'auto';
      fileSource = ctx.createMediaElementSource(fileAudio);
      fileSource.connect(streamBus);
      fileAudio.addEventListener('ended', () => {
        if (!ownerPlayingId) return;
        const id = ownerPlayingId;
        ownerPlayingId = null;
        stopEncoding();
        sendJson({ type: 'track-ended', trackId: id });
      });
      fileAudio.addEventListener('error', () => {
        if (!ownerPlayingId) return;
        const id = ownerPlayingId;
        ownerPlayingId = null;
        stopEncoding();
        sendJson({ type: 'track-failed', trackId: id, reason: 'the file could not be read' });
      });
      ctxError = null;
    } catch (err) {
      try { c.close(); } catch { /* ignore */ }
      ctx = null;
      throw err;
    }
  }

  function startProgressTimer() {
    if (progressTimer) return;
    progressTimer = setInterval(() => {
      if (!ownerPlayingId || !fileAudio || fileAudio.paused) return;
      sendJson({
        type: 'progress', trackId: ownerPlayingId,
        position: fileAudio.currentTime || 0, duration: fileAudio.duration || 0,
      });
    }, 1000);
  }

  function setupWorklet() {
    if (workletOk) return Promise.resolve(true);
    if (workletPromise) return workletPromise;
    if (!ctx?.audioWorklet) return Promise.resolve(false);
    workletPromise = (async () => {
      try {
        await ctx.audioWorklet.addModule('/pcm-tap.js');
        tapNode = new AudioWorkletNode(ctx, 'pcm-tap', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
          channelCount: 2, channelCountMode: 'explicit',
        });
        streamBus.connect(tapNode);
        tapNode.connect(silentSink);
        tapNode.port.onmessage = onPcm;
        workletOk = true;
      } catch (err) {
        workletOk = false;
        console.warn('audio worklet unavailable', err);
      } finally {
        workletPromise = null;
      }
      cb.onAudioStateChange?.();
      return workletOk;
    })();
    return workletPromise;
  }

  function onCtxStateChange() {
    if (!ctx) return;
    if (ctx.state === 'running') {
      markRunning();
    } else {
      if (unlocked) ctxInterrupted = true;
      cb.onAudioStateChange?.();
    }
  }

  function markRunning() {
    if (!ctx || ctx.state !== 'running') return;
    const first = !unlocked;
    const resumed = ctxInterrupted;
    unlocked = true;
    ctxInterrupted = false;
    if (first) {
      if (lastConfig) configureDecoder(lastConfig);
      else if (cb.isStreamActive?.()) sendJson({ type: 'need-config' });
      cb.onUnlocked?.();
      if (pendingOwner) startPendingOwner();
    } else if (resumed) {
      // Audio was frozen while the phone was locked or the tab was in the background.
      if (lastConfig) configureDecoder(lastConfig);
      else if (cb.isStreamActive?.()) sendJson({ type: 'need-config' });
      cb.onUnlocked?.();
    }
    cb.onAudioStateChange?.();
  }

  async function init(callbacks = cb) {
    cb = callbacks || {};
    if (graphPromise) return graphPromise;
    graphPromise = (async () => {
      if (!ctx) {
        try { makeContext(); } catch (err) { failContext(err); }
      }
      if (ctx) await setupWorklet();
      graphReady = !!ctx;
      startProgressTimer();
      return { canDecode: canDecode(), canEncode: canEncode(), ctxError };
    })();
    try {
      return await graphPromise;
    } finally {
      if (!ctx) graphPromise = null;
    }
  }

  // Call this synchronously from a tap/click handler: ctx.resume() must run inside the
  // user gesture. It never waits for the worklet (that used to delay resume past the
  // gesture on phones) and can be called repeatedly if the browser kept the context
  // suspended; later calls are harmless.
  function unlock() {
    if (!ctx) {
      try {
        makeContext();
        graphReady = true;
        graphPromise = null;
        startProgressTimer();
        setupWorklet();
      } catch (err) {
        failContext(err);
        return Promise.resolve(false);
      }
    }
    let resuming;
    try { resuming = ctx.resume(); } catch { resuming = Promise.resolve(); }
    const finish = () => {
      if (ctx && ctx.state === 'running') { markRunning(); return true; }
      return false;
    };
    const timeout = new Promise((resolve) => {
      setTimeout(() => resolve(!!ctx && ctx.state === 'running'), 1200);
    });
    return Promise.race([
      Promise.resolve(resuming).then(finish, finish),
      timeout.then((running) => { if (running) { markRunning(); return true; } return false; }),
    ]);
  }

  function isUnlocked() { return unlocked && ctx?.state === 'running'; }
  function canDecode() { return typeof window.AudioDecoder === 'function'; }
  function canEncode() { return typeof window.AudioEncoder === 'function' && workletOk && !!ctx; }
  function canCapture() { return typeof navigator.mediaDevices?.getDisplayMedia === 'function'; }
  function getAnalyser() { return analyser; }
  function applyMonitorGain() {
    if (listenerGain) listenerGain.gain.value = monitorMuted ? 0 : localVolume;
  }
  function updatePilot() {
    if (!pilotGain) return;
    const sending = !!encoder && encoder.state === 'configured';
    const silent = localVolume <= 0.0001 || monitorMuted;
    pilotGain.gain.value = sending && silent ? PILOT_GAIN : 0;
  }
  function setVolume(value) {
    localVolume = Math.max(0, Math.min(1, Number(value) || 0));
    applyMonitorGain();
    updatePilot();
  }
  function setMonitorMuted(muted) {
    monitorMuted = !!muted;
    applyMonitorGain();
    updatePilot();
  }
  function streamActive() { return !!lastConfig; }

  // ---------------- listening ----------------
  function listenerGainNode() {
    return listenerGain;
  }

  function stopScheduled() {
    for (const node of scheduled) { try { node.stop(); } catch { /* not started */ } }
    scheduled.clear();
    playHead = 0;
    lastScheduledEnd = 0;
  }

  function resetPlayback() {
    if (decoder) { try { decoder.close(); } catch { /* already closed */ } decoder = null; }
    stopScheduled();
    bufferMs = BUFFER_MS;
    goodBlocks = 0;
    rx.flushes++;
  }

  function configureDecoder(msg) {
    if (!ctx || !msg?.description) return;
    rx.configs++;
    resetPlayback();
    try {
      decoder = new AudioDecoder({
        output: (audio) => onDecoded(audio),
        error: (err) => { rx.decodeErrors++; console.warn('audio decoder', err); },
      });
      decoder.configure({
        codec: 'opus', sampleRate: msg.sampleRate || RATE, numberOfChannels: msg.channels || 2,
        description: fromBase64(msg.description),
      });
    } catch (err) {
      rx.decodeErrors++;
      console.warn('audio decoder configure', err);
      decoder = null;
    }
    playHead = 0;
  }

  function onDecoded(audio) {
    rx.decoded++;
    const channels = audio.numberOfChannels;
    const frames = audio.numberOfFrames;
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
    if (playHead < now + 0.004) {
      if (playHead) {
        rx.underruns++;
        bufferMs = Math.min(BUFFER_MAX_MS, bufferMs + 10);
        goodBlocks = 0;
      }
      playHead = now + bufferMs / 1000;
    } else if (playHead > now + MAX_LEAD_S) {
      // A huge backlog arrived after a long stall. Skipping new blocks keeps latency bounded;
      // moving playHead backwards would overlap audio that is already scheduled.
      rx.skipped++;
      return;
    }
    rx.maxLeadMs = Math.max(rx.maxLeadMs, Math.round((playHead - now) * 1000));
    const node = ctx.createBufferSource();
    node.buffer = block;
    node.connect(listenerGainNode());
    node.connect(analyser);
    const at = playHead;
    try { node.start(at); } catch { return; }
    if (at < lastScheduledEnd - 0.0005) rx.overlaps++;
    lastScheduledEnd = at + block.duration;
    scheduled.add(node);
    node.onended = () => scheduled.delete(node);
    playHead += block.duration;
    rx.played++;
    if (++goodBlocks >= 3000) {
      goodBlocks = 0;
      if (bufferMs > BUFFER_MS) bufferMs -= 5;
    }
  }

  function playPacket(buffer) {
    rx.packets++;
    if (!unlocked || !decoder || decoder.state !== 'configured' || buffer.byteLength <= HEADER) {
      rx.dropped++;
      return;
    }
    const view = new DataView(buffer);
    const timestamp = view.getFloat64(4, true);
    const payload = new Uint8Array(buffer, HEADER);
    try {
      decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(timestamp * 1000), data: payload }));
    } catch {
      rx.decodeErrors++;
    }
  }

  function handleAudioConfig(msg) {
    lastConfig = msg;
    if (unlocked) configureDecoder(msg);
  }

  function handleStreamStop() {
    lastConfig = null;
    resetPlayback();
    stopOwnerPlayback();
  }

  // ---------------- encoding ----------------
  function onPcm(event) {
    const data = event.data;
    rx.pcmMsgs++; rx.ctxTime = ctx ? ctx.currentTime : 0;
    if (!data || !data.data) return;
    if (!encoder || encoder.state !== 'configured') return;
    try {
      const samples = new Float32Array(data.data);
      const audio = new AudioData({
        format: 'f32-planar', sampleRate: RATE, numberOfFrames: FRAMES, numberOfChannels: 2,
        timestamp: Math.round((pcmFrames * 1e6) / RATE), data: samples,
      });
      pcmFrames += FRAMES; rx.encodeCalls++; rx.ctxTime = ctx.currentTime;
      encoder.encode(audio);
      audio.close();
    } catch (err) {
      console.warn('pcm encode', err);
    }
  }

  function onEncoded(chunk, meta) {
    rx.chunksOut++; rx.ctxTime = ctx ? ctx.currentTime : 0;
    const desc = meta?.decoderConfig?.description;
    if (desc) {
      const bytes = desc instanceof ArrayBuffer
        ? new Uint8Array(desc)
        : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
      encoderDesc = bytes.slice();
    }
    if (!encoderDesc) return;
    if (!encoderStarted) {
      encoderStarted = true;
      const msg = {
        type: 'audio-start', source: encoderSource, description: toBase64(encoderDesc),
        sampleRate: RATE, channels: 2,
      };
      if (encoderTrackId) msg.trackId = encoderTrackId;
      sendJson(msg);
    }
    const payload = new Uint8Array(chunk.byteLength);
    chunk.copyTo(payload);
    const packet = new Uint8Array(HEADER + payload.length);
    const view = new DataView(packet.buffer);
    view.setUint32(0, encoderSeq++, true);
    view.setFloat64(4, chunk.timestamp / 1000, true);
    packet.set(payload, HEADER);
    sendBinary(packet);
  }

  function stopEncoding() {
    try { tapNode?.port.postMessage({ on: false }); } catch { /* no worklet */ }
    if (!encoder) return;
    try { encoder.close(); } catch { /* already closed */ }
    encoder = null;
    encoderStarted = false;
    updatePilot();
  }

  function makeEncoder() {
    return new AudioEncoder({
      output: onEncoded,
      error: (err) => console.warn('audio encoder', err),
    });
  }

  function startEncoding(source, trackId) {
    if (!canEncode()) return false;
    stopEncoding();
    encoderSource = source;
    encoderTrackId = trackId || null;
    encoderSeq = 0;
    encoderDesc = null;
    encoderStarted = false;
    pcmFrames = 0;
    try {
      encoder = makeEncoder();
      try {
        encoder.configure({
          codec: 'opus', sampleRate: RATE, numberOfChannels: 2, bitrate: OPUS_BITRATE,
          opus: { frameDuration: 20000, complexity: 5 },
        });
      } catch (cfgErr) {
        // Some browsers reject the Opus tuning options; the plain config is required by the spec.
        try { encoder.close(); } catch { /* ignore */ }
        encoder = makeEncoder();
        encoder.configure({ codec: 'opus', sampleRate: RATE, numberOfChannels: 2, bitrate: OPUS_BITRATE });
      }
      tapNode?.port.postMessage({ on: true });
      updatePilot();
    } catch (err) {
      console.warn('audio encoder start', err);
      try { encoder?.close(); } catch { /* ignore */ }
      encoder = null;
      return false;
    }
    return true;
  }

  // ---------------- owner of the current song ----------------
  function stopOwnerPlayback() {
    pendingOwner = null;
    if (ownerPlayingId) ownerPlayingId = null;
    // A PC-sound capture uses the same encoder; a stream-stop for listeners must not kill it.
    if (encoderSource === 'file' || (!capture && encoder)) stopEncoding();
    if (fileAudio) { try { fileAudio.pause(); } catch { /* ignore */ } }
  }

  async function handleYouAreUp(msg) {
    stopOwnerPlayback();
    pendingOwner = { trackId: msg.trackId, position: Number(msg.position) || 0 };
    sendJson({ type: 'owner-preparing', trackId: msg.trackId });
    if (!unlocked || ctx?.state !== 'running') {
      cb.onOwnerBlocked?.(msg.trackId);
      return;
    }
    await startPendingOwner();
  }

  async function startPendingOwner() {
    const pending = pendingOwner;
    if (!pending) return;
    if (!unlocked || ctx?.state !== 'running') { cb.onOwnerBlocked?.(pending.trackId); return; }
    pendingOwner = null;
    const { trackId, position } = pending;
    let file = null;
    try { file = await cb.getFile?.(trackId); } catch { file = null; }
    if (!file) {
      sendJson({ type: 'track-failed', trackId, reason: 'the file is no longer available in this browser' });
      return;
    }
    try {
      if (ownerObjectUrl) URL.revokeObjectURL(ownerObjectUrl);
      ownerObjectUrl = URL.createObjectURL(file);
      fileAudio.src = ownerObjectUrl;
      ownerPlayingId = trackId;
      if (!startEncoding('file', trackId)) throw new Error('encoding is not available in this browser');
      // Ask to play before awaiting metadata so the request stays inside the user's tap
      // on phones (Android Chrome rejects a play() call that comes after an async wait).
      const playPromise = fileAudio.play();
      if (position > 0) {
        if (fileAudio.readyState < 1) await waitFor(fileAudio, 'loadedmetadata', 10000);
        const maxPos = Math.max(0, (Number.isFinite(fileAudio.duration) ? fileAudio.duration : (Number(file.duration) || 0)) - 0.05);
        try { fileAudio.currentTime = Math.min(position, maxPos); } catch { /* ignore */ }
      }
      await playPromise;
    } catch (err) {
      stopEncoding();
      if (ownerPlayingId === trackId) ownerPlayingId = null;
      if (err?.name === 'NotAllowedError') {
        pendingOwner = pending;
        cb.onOwnerBlocked?.(trackId);
        return;
      }
      sendJson({ type: 'track-failed', trackId, reason: err?.message || 'the file could not be played' });
    }
  }

  function waitFor(target, event, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('the file took too long to open')); }, timeoutMs);
      const ok = () => { cleanup(); resolve(); };
      const bad = () => { cleanup(); reject(new Error('the file could not be read')); };
      const cleanup = () => {
        clearTimeout(timer);
        target.removeEventListener(event, ok);
        target.removeEventListener('error', bad);
      };
      target.addEventListener(event, ok, { once: true });
      target.addEventListener('error', bad, { once: true });
    });
  }

  function handleSourceSeek(msg) {
    if (!ownerPlayingId || msg.trackId !== ownerPlayingId) return;
    try { fileAudio.currentTime = Math.max(0, Number(msg.position) || 0); } catch { /* ignore */ }
  }

  // ---------------- PC sound capture ----------------
  async function startPcCapture() {
    if (!graphPromise) await init(cb);
    if (!navigator.mediaDevices?.getDisplayMedia) {
      throw Object.assign(new Error('This browser cannot share PC sound.'), { code: 'unsupported' });
    }
    if (capture) stopCapture(false);
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
    });
    const audio = stream.getAudioTracks()[0];
    if (!audio) {
      for (const track of stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
      throw Object.assign(new Error('No sound was shared. Choose Entire screen and turn on "Share system audio", or share a tab with its audio.'), { code: 'no-audio' });
    }
    // The video track stays alive only so the browser keeps the system audio flowing.
    // It is never read, drawn or sent anywhere.
    const node = ctx.createMediaStreamSource(new MediaStream([audio]));
    node.connect(streamBus);
    capture = { stream, audio, node };
    audio.addEventListener('ended', onCaptureEnded);
    // Do not play the room's stream back into the PC sound we are capturing, or it loops forever.
    setMonitorMuted(true);
    if (!startEncoding('pcsound', null)) {
      stopCapture(false);
      throw Object.assign(new Error('Encoding is not available in this browser.'), { code: 'unsupported' });
    }
  }

  function onCaptureEnded() {
    const was = stopCapture(true);
    if (was) cb.onCaptureEnded?.();
  }

  function stopCapture(sendStop) {
    if (!capture) return false;
    const was = capture;
    capture = null;
    try { was.audio.removeEventListener('ended', onCaptureEnded); } catch { /* ignore */ }
    try { was.node.disconnect(); } catch { /* ignore */ }
    for (const track of was.stream.getTracks()) { try { track.stop(); } catch { /* ignore */ } }
    stopEncoding();
    setMonitorMuted(false);
    if (sendStop) sendJson({ type: 'stop-pcsound' });
    return true;
  }

  function isCapturing() { return !!capture; }
  function encodingInfo() {
    return { encoding: !!encoder, source: encoderSource, trackId: encoderTrackId, capturing: !!capture, ownerTrack: ownerPlayingId, seq: encoderSeq };
  }

  function stopEverything() {
    stopCapture(false);
    stopOwnerPlayback();
    lastConfig = null;
    resetPlayback();
  }

  function stats() {
    return {
      ...rx, ...encodingInfo(), queued: scheduled.size, bufferMs,
      decoder: decoder?.state || 'none', ctxState: ctx?.state || 'none', unlocked,
      ctxRate: ctx?.sampleRate ?? null, ctxError: ctxError || null,
      baseLatency: ctx?.baseLatency ?? null, canEncode: canEncode(), worklet: workletOk,
      ctxTime: ctx?.currentTime ?? 0, perfNow: Math.round(performance.now()),
      volume: localVolume, monitorMuted, pilotOn: !!pilotGain && pilotGain.gain.value > 0,
      outGain: listenerGain ? listenerGain.gain.value : null,
    };
  }

  return {
    init, unlock, retryWorklet: setupWorklet, isUnlocked, canDecode, canEncode, canCapture, getAnalyser, setVolume, setMonitorMuted,
    isMonitorMuted: () => monitorMuted,
    streamActive, handleAudioConfig, handleStreamStop, playPacket, resetPlayback,
    handleYouAreUp, handleSourceSeek, stopOwnerPlayback, startPendingOwner,
    startPcCapture, stopCapture, isCapturing, stopEverything, stats,
    hasPendingOwner: () => !!pendingOwner,
  };
})();
