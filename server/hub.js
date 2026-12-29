// Rooms and the lobby. Everything lives in memory; each room is also saved as JSON on disk.
const crypto = require('crypto');

const cleanText = (value, max = 120) =>
  String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const cleanName = (value, fallback) => cleanText(value, 40) || fallback;
const isSession = (value) => typeof value === 'string' && /^[a-f0-9]{32,64}$/.test(value);
const validTrackId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value);
const newToken = (bytes = 24) => crypto.randomBytes(bytes).toString('hex');
const shuffledIds = (ids) => {
  const out = [...ids];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
};
const REPEAT_MODES = ['off', 'all', 'one'];

const DEFAULT_TIMERS = {
  sweepMs: 500,
  awayMs: 30 * 60 * 1000,
  emptyRoomMs: 60 * 60 * 1000,
  requestMs: 5 * 60 * 1000,
  grantMs: 2 * 60 * 1000,
  startTimeoutMs: 10000,
  prepareMs: 30000,
  stallMs: 6000,
  blackoutGraceMs: 2500,
};

const trackFromRaw = (raw) => {
  if (!raw || !validTrackId(raw.id)) return null;
  const cover = typeof raw.cover === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw.cover) && raw.cover.length < 600000
    ? raw.cover : null;
  const duration = Number(raw.duration);
  return {
    id: raw.id,
    title: cleanText(raw.title, 200) || 'Untitled',
    artist: cleanText(raw.artist, 200),
    album: cleanText(raw.album, 200),
    duration: Number.isFinite(duration) && duration > 0 ? Math.min(duration, 24 * 3600) : 0,
    cover,
  };
};

const savedTrack = (raw) => {
  const t = trackFromRaw(raw);
  if (!t) return null;
  t.ownerSessionId = isSession(raw.ownerSessionId) ? raw.ownerSessionId : '';
  t.addedAt = Number(raw.addedAt) || Date.now();
  t.available = false;
  return t;
};

const stripAvailable = ({ available, ...rest }) => rest;
const sendJSON = (ws, msg) => {
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(msg)); } catch { /* closed while sending */ }
  }
};

class Room {
  constructor(hub, data) {
    this.hub = hub;
    this.timers = hub.timers;
    this.id = data.id;
    this.name = cleanName(data.name, 'Music Room');
    this.adminCode = typeof data.adminCode === 'string' && data.adminCode.length >= 16 ? data.adminCode : newToken(16);
    this.adminSessionId = isSession(data.adminSessionId) ? data.adminSessionId : null;
    this.createdAt = Number(data.createdAt) || Date.now();
    this.mode = ['host', 'suggest', 'all'].includes(data.mode) ? data.mode : 'host';
    this.deleted = false;

    const now = Date.now();
    this.members = new Map();
    for (const m of Array.isArray(data.members) ? data.members : []) {
      if (!m || !isSession(m.sessionId)) continue;
      this.members.set(m.sessionId, {
        sessionId: m.sessionId, name: cleanName(m.name, 'Guest'),
        connected: false, ws: null, awaySince: now, joinedAt: Number(m.joinedAt) || now,
      });
    }

    const seen = new Set();
    this.playlist = [];
    for (const raw of Array.isArray(data.playlist) ? data.playlist : []) {
      const t = savedTrack(raw);
      if (t && !seen.has(t.id)) { seen.add(t.id); this.playlist.push(t); }
    }
    this.suggestions = [];
    for (const raw of Array.isArray(data.suggestions) ? data.suggestions : []) {
      const t = savedTrack(raw);
      if (t && !seen.has(t.id)) { seen.add(t.id); this.suggestions.push(t); }
    }

    const saved = data.playback && typeof data.playback === 'object' ? data.playback : {};
    let status = ['idle', 'playing', 'paused'].includes(saved.status) ? saved.status : 'idle';
    if (status === 'playing') status = 'paused'; // never auto-start after a restart
    let currentTrackId = typeof saved.currentTrackId === 'string' ? saved.currentTrackId : null;
    if (!this.playlist.some((t) => t.id === currentTrackId)) { currentTrackId = null; status = 'idle'; }
    this.playback = {
      mode: 'playlist', status,
      currentTrackId: status === 'idle' ? null : currentTrackId,
      position: status === 'idle' ? 0 : Math.max(0, Number(saved.position) || 0),
      positionAt: 0,
      shuffle: saved.shuffle === true,
      repeat: REPEAT_MODES.includes(saved.repeat) ? saved.repeat : 'off',
    };
    this.shuffleOrder = Array.isArray(saved.shuffleOrder)
      ? saved.shuffleOrder.filter((id) => typeof id === 'string')
      : [];
    if (this.playback.shuffle) this.ensureShuffleOrder();

    this.pcStream = null;
    this.pcResume = null;
    this.adminRequest = null;
    this.handoverRequest = null;
    this.grants = new Map();
    this.blackout = null;
    this.startDeadline = 0;
    this.streamReady = false;
    this.lastPacketAt = 0;
    this.lastConfig = null;
    // A loaded room has nobody in it, so its empty timer starts now.
    this.emptySince = now;
  }

  serialize() {
    const pos = this.playback.mode === 'playlist' ? this.currentPosition() : this.playback.position;
    return {
      v: 1, id: this.id, name: this.name, adminCode: this.adminCode, adminSessionId: this.adminSessionId,
      createdAt: this.createdAt, mode: this.mode,
      members: [...this.members.values()].map((m) => ({ sessionId: m.sessionId, name: m.name, joinedAt: m.joinedAt })),
      playlist: this.playlist.map(stripAvailable),
      suggestions: this.suggestions.map(stripAvailable),
      playback: {
        status: this.playback.status, mode: this.playback.mode, currentTrackId: this.playback.currentTrackId, position: pos,
        shuffle: this.playback.shuffle, repeat: this.playback.repeat,
        shuffleOrder: this.playback.shuffle ? [...this.ensureShuffleOrder()] : [],
      },
      emptySince: this.emptySince,
    };
  }

  // ---------- lookups ----------
  memberName(session) { return this.members.get(session)?.name || 'Someone'; }
  connectedMembers() { return [...this.members.values()].filter((m) => m.connected && m.ws); }
  memberWs(session) { const m = this.members.get(session); return m?.connected ? m.ws : null; }
  currentTrack() { return this.playlist.find((t) => t.id === this.playback.currentTrackId) || null; }
  send(session, msg) { sendJSON(this.memberWs(session), msg); }
  notice(session, text) {
    if (session === 'all' || session == null) this.broadcast({ type: 'notice', text });
    else this.send(session, { type: 'notice', text });
  }
  broadcast(msg) {
    const text = JSON.stringify(msg);
    for (const m of this.members.values()) {
      if (m.connected && m.ws?.readyState === 1) {
        try { m.ws.send(text); } catch { /* closed while sending */ }
      }
    }
  }
  broadcastBinary(buffer) {
    for (const m of this.members.values()) {
      if (m.connected && m.ws?.readyState === 1) {
        try { m.ws.send(buffer, { binary: true }); } catch { /* closed while sending */ }
      }
    }
  }

  currentPosition() {
    const track = this.currentTrack();
    const duration = track?.duration || 0;
    let pos = this.playback.position;
    if (this.playback.mode === 'playlist' && this.playback.status === 'playing' && this.playback.positionAt) {
      pos += (Date.now() - this.playback.positionAt) / 1000;
    }
    if (duration > 0) pos = Math.min(pos, duration);
    return Math.max(0, pos);
  }

  streamIsActive() {
    return (this.playback.mode === 'pcsound' && !!this.pcStream)
      || (this.playback.mode === 'playlist' && this.playback.status === 'playing' && this.streamReady);
  }

  sendCurrentConfig(session) {
    if (this.lastConfig && this.streamIsActive()) this.send(session, this.lastConfig);
  }

  adminClaimable(now = Date.now()) {
    const admin = this.members.get(this.adminSessionId);
    if (!admin) return true;
    if (admin.connected) return false;
    return !!admin.awaySince && now - admin.awaySince >= this.timers.awayMs;
  }

  snapshot(self, { covers = true } = {}) {
    const now = Date.now();
    const selfAdmin = self === this.adminSessionId;
    const current = this.currentTrack();
    const pc = this.pcStream;
    const adminMember = this.members.get(this.adminSessionId);
    const mapTrack = (t) => {
      const out = {
        id: t.id, title: t.title, artist: t.artist, album: t.album, duration: t.duration,
        ownerSessionId: t.ownerSessionId, ownerName: this.memberName(t.ownerSessionId),
        available: !!t.available, mine: t.ownerSessionId === self, addedAt: t.addedAt,
        canRemove: selfAdmin || t.ownerSessionId === self,
      };
      if (covers) out.cover = t.cover;
      return out;
    };
    const publicReq = (r) => (r ? {
      id: r.id, kind: r.kind, fromSessionId: r.fromSessionId, fromName: this.memberName(r.fromSessionId),
      targetSessionId: r.targetSessionId, targetName: this.memberName(r.targetSessionId),
      createdAt: r.createdAt, expiresAt: r.expiresAt, mine: r.fromSessionId === self, forMe: r.targetSessionId === self,
    } : null);
    return {
      type: 'state',
      room: { id: this.id, name: this.name, mode: this.mode, createdAt: this.createdAt },
      you: {
        session: self, name: this.memberName(self), isAdmin: selfAdmin,
        adminClaimable: !selfAdmin && this.adminClaimable(now),
      },
      adminOnline: !!adminMember?.connected,
      mode: this.mode,
      users: this.connectedMembers().map((m) => ({
        sessionId: m.sessionId, name: m.name, isAdmin: m.sessionId === this.adminSessionId,
        you: m.sessionId === self, streamingPc: pc?.streamerSessionId === m.sessionId,
      })),
      playlist: this.playlist.map(mapTrack),
      suggestions: this.suggestions.filter((t) => selfAdmin || t.ownerSessionId === self).map(mapTrack),
      playback: {
        mode: this.playback.mode, status: this.playback.status,
        currentTrackId: this.playback.currentTrackId,
        position: this.playback.mode === 'pcsound' ? this.playback.position : this.currentPosition(),
        duration: current?.duration || 0,
        streamReady: this.streamReady,
        wasPlayingBeforePc: this.pcResume?.wasPlaying ?? false,
        shuffle: this.playback.shuffle,
        repeat: this.playback.repeat,
      },
      pcStream: pc ? { streamerSessionId: pc.streamerSessionId, streamerName: this.memberName(pc.streamerSessionId), startedAt: pc.startedAt } : null,
      requests: { admin: publicReq(this.adminRequest), handover: publicReq(this.handoverRequest) },
      emptySince: this.emptySince,
      serverNow: now,
    };
  }

  broadcastState({ covers = true, save = true } = {}) {
    if (this.deleted) return;
    for (const m of this.members.values()) {
      if (m.connected && m.ws?.readyState === 1) sendJSON(m.ws, this.snapshot(m.sessionId, { covers }));
    }
    if (save) {
      this.hub.store.save(this);
      this.hub.updateLobby();
    }
  }

  // ---------- sessions ----------
  attach(ws, { session, name, adminCode }) {
    const wanted = cleanName(name, 'Guest');
    let m = this.members.get(session);
    if (!m) {
      m = { sessionId: session, name: wanted, connected: false, ws: null, awaySince: null, joinedAt: Date.now() };
      this.members.set(session, m);
    } else if (wanted) {
      m.name = wanted;
    }
    if (m.ws && m.ws !== ws) {
      sendJSON(m.ws, { type: 'replaced' });
      try { m.ws.close(4001, 'opened somewhere else'); } catch { /* already closed */ }
    }
    m.connected = true;
    m.ws = ws;
    m.awaySince = null;
    m.cleaned = false;
    if (this.adminSessionId === session) {
      sendJSON(ws, { type: 'admin-secret', adminCode: this.adminCode });
    } else if (adminCode && adminCode === this.adminCode) {
      this.transferAdmin(session, 'recovery', { silent: true });
    }
    this.emptySince = null;
    sendJSON(ws, { type: 'welcome', roomId: this.id, session, name: m.name, snapshot: this.snapshot(session) });
    if (this.lastConfig && this.streamIsActive()) sendJSON(ws, this.lastConfig);
    this.broadcastState();
    return m;
  }

  detach(ws, session) {
    const m = this.members.get(session);
    if (!m || m.ws !== ws) return;
    m.connected = false;
    m.ws = null;
    m.awaySince = Date.now();
    let owned = 0;
    for (const t of [...this.playlist, ...this.suggestions]) {
      if (t.ownerSessionId === session) { if (t.available) owned++; t.available = false; }
    }
    if (this.playback.mode === 'playlist' && this.playback.currentTrackId) {
      const cur = this.currentTrack();
      if (cur && cur.ownerSessionId === session && this.playback.status === 'playing') {
        const pos = this.currentPosition();
        this.broadcast({ type: 'stream-stop', reason: 'owner-left' });
        this.streamReady = false;
        this.startDeadline = 0;
        this.lastPacketAt = 0;
        this.playback.status = 'paused';
        this.playback.position = pos;
        this.playback.positionAt = 0;
        this.blackout = { trackId: cur.id, position: pos, until: Date.now() + this.timers.blackoutGraceMs };
        this.lastConfig = null;
      }
    }
    if (this.pcStream && this.pcStream.streamerSessionId === session) this.endPcSound('disconnected');
    if (this.adminRequest && this.adminRequest.fromSessionId === session) this.adminRequest = null;
    if (this.handoverRequest && this.handoverRequest.fromSessionId === session) this.handoverRequest = null;
    this.grants.delete(session);
    if (![...this.members.values()].some((x) => x.connected)) this.emptySince = Date.now();
    this.broadcast({
      type: 'notice',
      text: owned ? `${m.name} left. Their songs are unavailable until they return.` : `${m.name} left.`,
    });
    this.broadcastState();
  }

  transferAdmin(session, why, { silent = false } = {}) {
    const previous = this.adminSessionId;
    if (this.adminRequest) {
      this.notice(this.adminRequest.fromSessionId, 'The host changed, so your request was cancelled.');
      this.adminRequest = null;
    }
    for (const [sid, g] of [...this.grants]) {
      if (g.kind === 'approved') {
        this.grants.delete(sid);
        this.notice(sid, 'The host changed, so your approval expired.');
      }
    }
    this.adminSessionId = session;
    this.adminCode = newToken(16);
    this.send(session, { type: 'admin-secret', adminCode: this.adminCode });
    if (!silent && previous !== session) this.notice('all', `${this.memberName(session)} is now the host.`);
  }

  claimAdmin(session) {
    if (session === this.adminSessionId) return;
    const m = this.members.get(session);
    if (!m?.connected) return;
    const admin = this.members.get(this.adminSessionId);
    if (admin?.connected) { sendJSON(m.ws, { type: 'error', message: 'The host is still in the room.' }); return; }
    if (!this.adminClaimable()) {
      sendJSON(m.ws, { type: 'error', message: 'The host must be away for 30 minutes before someone can take over.' });
      return;
    }
    this.transferAdmin(session, 'claim');
    this.broadcastState();
  }

  // ---------- adding and restoring songs ----------
  restore(session, ids) {
    const m = this.members.get(session);
    if (!m?.connected) return;
    const have = new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === 'string').slice(0, 2000) : []);
    let changed = false;
    for (const t of [...this.playlist, ...this.suggestions]) {
      if (t.ownerSessionId !== session) continue;
      const available = have.has(t.id);
      if (t.available !== available) { t.available = available; changed = true; }
    }
    if (this.blackout && have.has(this.blackout.trackId) && Date.now() < this.blackout.until) {
      const track = this.playlist.find((t) => t.id === this.blackout.trackId);
      if (track?.available && this.playback.currentTrackId === track.id) {
        const pos = this.blackout.position;
        this.blackout = null;
        this.startTrack(track.id, pos);
        return;
      }
    }
    if (changed) this.broadcastState();
  }

  addTracks(session, rawTracks) {
    const m = this.members.get(session);
    if (!m?.connected || !Array.isArray(rawTracks)) return;
    const isAdmin = session === this.adminSessionId;
    if (this.mode === 'host' && !isAdmin) {
      sendJSON(m.ws, { type: 'error', message: 'Only the host can add songs.' });
      return;
    }
    const listed = [...this.playlist, ...this.suggestions];
    const ids = new Set(listed.map((t) => t.id));
    const toSuggestions = this.mode === 'suggest' && !isAdmin;
    const added = [];
    for (const raw of rawTracks.slice(0, 100)) {
      const t = trackFromRaw(raw);
      if (!t || ids.has(t.id)) continue;
      if (toSuggestions ? this.suggestions.length >= 100 : this.playlist.length >= 500) break;
      ids.add(t.id);
      added.push({
        ...t, ownerSessionId: session, addedAt: Date.now(), available: true,
      });
    }
    if (!added.length) return;
    if (toSuggestions) {
      this.suggestions.push(...added);
      this.notice(this.adminSessionId, `${m.name} suggested ${added.length === 1 ? `"${added[0].title}"` : `${added.length} songs`}.`);
      sendJSON(m.ws, { type: 'tracks-pending', ids: added.map((t) => t.id) });
    } else {
      this.playlist.push(...added);
      for (const t of added) this.addToShuffleOrder(t.id);
      const first = added[0];
      if (this.playback.mode === 'playlist' && this.playback.status === 'idle' && !this.playback.currentTrackId && first.available) {
        if (this.playback.shuffle) this.resetShuffleTo(first.id);
        this.startTrack(first.id, 0);
        return;
      }
    }
    this.broadcastState();
  }

  approveSuggestion(session, id) {
    if (session !== this.adminSessionId) return;
    const idx = this.suggestions.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const [t] = this.suggestions.splice(idx, 1);
    if (this.playlist.some((x) => x.id === t.id)) return;
    this.playlist.push(t);
    this.addToShuffleOrder(t.id);
    this.send(t.ownerSessionId, { type: 'suggestion-approved', id: t.id });
    if (this.playback.mode === 'playlist' && this.playback.status === 'idle' && !this.playback.currentTrackId && t.available) {
      if (this.playback.shuffle) this.resetShuffleTo(t.id);
      this.startTrack(t.id, 0);
      return;
    }
    this.broadcastState();
  }

  declineSuggestion(session, id) {
    if (session !== this.adminSessionId) return;
    const idx = this.suggestions.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const [t] = this.suggestions.splice(idx, 1);
    this.notice(t.ownerSessionId, `${this.memberName(session)} declined your suggestion "${t.title}".`);
    this.send(t.ownerSessionId, { type: 'owned-removed', ids: [t.id] });
    this.broadcastState();
  }

  removeItem(session, id) {
    const m = this.members.get(session);
    if (!m?.connected) return;
    const isAdmin = session === this.adminSessionId;
    let idx = this.playlist.findIndex((t) => t.id === id);
    if (idx >= 0) {
      const t = this.playlist[idx];
      if (!isAdmin && t.ownerSessionId !== session) return;
      const removingCurrent = this.playback.currentTrackId === id;
      const wasPlaying = removingCurrent && this.playback.mode === 'playlist' && this.playback.status === 'playing';
      const next = wasPlaying ? this.pickNext(id, { wrap: this.playback.repeat === 'all', excludeIds: [id] }) : null;
      this.playlist.splice(idx, 1);
      this.shuffleOrder = this.shuffleOrder.filter((x) => x !== id);
      if (removingCurrent) {
        if (this.blackout?.trackId === id) this.blackout = null;
        if (wasPlaying) {
          this.streamReady = false;
          this.startDeadline = 0;
          this.lastPacketAt = 0;
          this.lastConfig = null;
          this.broadcast({ type: 'stream-stop', reason: 'removed' });
          if (next) { this.startTrack(next.id, 0); return; }
          this.goIdle();
          return;
        }
        this.playback.currentTrackId = null;
        this.playback.status = 'idle';
        this.playback.position = 0;
        this.playback.positionAt = 0;
      }
      this.broadcastState();
      return;
    }
    idx = this.suggestions.findIndex((t) => t.id === id);
    if (idx >= 0) {
      const t = this.suggestions[idx];
      if (!isAdmin && t.ownerSessionId !== session) return;
      this.suggestions.splice(idx, 1);
      this.broadcastState();
    }
  }

  setMode(session, mode) {
    if (session !== this.adminSessionId || !['host', 'suggest', 'all'].includes(mode)) return;
    if (this.mode === mode) return;
    this.mode = mode;
    const labels = { host: 'only the host can add songs', suggest: 'members can suggest songs', all: 'everyone can add songs' };
    this.notice('all', `${this.memberName(session)} changed the room: ${labels[mode]}.`);
    this.broadcastState();
  }

  renameRoom(session, name) {
    if (session !== this.adminSessionId) return;
    const next = cleanText(name, 40);
    if (!next) { this.send(session, { type: 'error', message: 'Room name cannot be empty.' }); return; }
    if (next === this.name) return;
    const old = this.name;
    this.name = next;
    this.notice('all', `${this.memberName(session)} renamed the room from "${old}" to "${next}".`);
    this.broadcastState();
  }

  renameSelf(session, name) {
    const m = this.members.get(session);
    if (!m?.connected) return;
    const next = cleanText(name, 40);
    if (!next) { sendJSON(m.ws, { type: 'error', message: 'Your name cannot be empty.' }); return; }
    if (next === m.name) return;
    const old = m.name;
    m.name = next;
    this.notice('all', `${old} is now known as ${next}.`);
    this.broadcastState();
  }

  // ---------- playlist order: shuffle & repeat ----------
  ensureShuffleOrder() {
    const ids = new Set(this.playlist.map((t) => t.id));
    const next = this.shuffleOrder.filter((id) => ids.has(id));
    const have = new Set(next);
    const missing = [];
    for (const t of this.playlist) if (!have.has(t.id)) missing.push(t.id);
    if (missing.length) next.push(...shuffledIds(missing));
    this.shuffleOrder = next;
    return next;
  }

  effectiveOrder() {
    if (!this.playback.shuffle) return this.playlist;
    const byId = new Map(this.playlist.map((t) => [t.id, t]));
    return this.ensureShuffleOrder().map((id) => byId.get(id)).filter(Boolean);
  }

  addToShuffleOrder(id) {
    if (!this.playback.shuffle) return;
    this.ensureShuffleOrder();
    const existing = this.shuffleOrder.indexOf(id);
    if (existing >= 0) this.shuffleOrder.splice(existing, 1);
    const cur = this.shuffleOrder.indexOf(this.playback.currentTrackId);
    const at = cur < 0
      ? Math.floor(Math.random() * (this.shuffleOrder.length + 1))
      : cur + 1 + Math.floor(Math.random() * (this.shuffleOrder.length - cur));
    this.shuffleOrder.splice(at, 0, id);
  }

  reshuffleCycle() {
    this.shuffleOrder = shuffledIds(this.playlist.map((t) => t.id));
  }

  resetShuffleTo(trackId) {
    if (!this.playback.shuffle) return;
    this.shuffleOrder = shuffledIds(this.playlist.map((t) => t.id));
    const i = this.shuffleOrder.indexOf(trackId);
    if (i > 0) {
      const [id] = this.shuffleOrder.splice(i, 1);
      this.shuffleOrder.unshift(id);
    }
  }

  pickNext(currentId, { wrap = false, excludeIds = null } = {}) {
    const skip = excludeIds instanceof Set ? excludeIds : new Set(excludeIds ? [excludeIds] : []);
    const ok = (t) => !!t && t.available && !skip.has(t.id);
    const order = this.effectiveOrder();
    const idx = order.findIndex((t) => t.id === currentId);
    for (let i = idx + 1; i < order.length; i++) if (ok(order[i])) return order[i];
    if (!wrap) return null;
    if (this.playback.shuffle && idx >= 0) {
      this.reshuffleCycle();
      const fresh = this.effectiveOrder();
      for (const t of fresh) if (ok(t) && t.id !== currentId) return t;
      const same = fresh.find((t) => t.id === currentId);
      if (same && ok(same)) return same;
      return null;
    }
    for (let i = 0; i < Math.max(0, idx); i++) if (ok(order[i])) return order[i];
    if (idx === -1) for (const t of order) if (ok(t)) return t;
    if (idx >= 0 && ok(order[idx])) return order[idx];
    return null;
  }

  pickPrev(currentId, { wrap = false } = {}) {
    const ok = (t) => !!t && t.available;
    const order = this.effectiveOrder();
    const idx = order.findIndex((t) => t.id === currentId);
    for (let i = idx - 1; i >= 0; i--) if (ok(order[i])) return order[i];
    if (wrap) for (let i = order.length - 1; i > idx; i--) if (ok(order[i])) return order[i];
    return null;
  }

  setShuffle(session, enabled) {
    if (session !== this.adminSessionId) return;
    const next = !!enabled;
    if (this.playback.shuffle === next) return;
    this.playback.shuffle = next;
    if (next) {
      this.resetShuffleTo(this.playback.currentTrackId);
    } else {
      this.shuffleOrder = [];
    }
    this.notice('all', `Host turned shuffle ${next ? 'on' : 'off'}.`);
    this.broadcastState();
  }

  setRepeat(session, mode) {
    if (session !== this.adminSessionId || !REPEAT_MODES.includes(mode)) return;
    if (this.playback.repeat === mode) return;
    this.playback.repeat = mode;
    const labels = { off: 'off', all: 'repeat all', one: 'repeat one song' };
    this.notice('all', `Host set playback to ${labels[mode]}.`);
    this.broadcastState();
  }

  moveTrack(session, id, toIndex) {
    if (session !== this.adminSessionId) return;
    const from = this.playlist.findIndex((t) => t.id === id);
    const target = Number(toIndex);
    if (from < 0 || !Number.isInteger(target)) return;
    const to = Math.max(0, Math.min(this.playlist.length - 1, target));
    if (to === from) return;
    const [track] = this.playlist.splice(from, 1);
    this.playlist.splice(to, 0, track);
    if (this.playback.shuffle) this.ensureShuffleOrder();
    this.broadcastState();
  }

  clearPlaylist(session) {
    if (session !== this.adminSessionId) return;
    const count = this.playlist.length;
    if (!count) return;
    const ids = new Set(this.playlist.map((t) => t.id));
    const hadCurrent = ids.has(this.playback.currentTrackId);
    let wasPlaying = false;
    this.playlist = [];
    this.shuffleOrder = [];
    if (this.blackout && ids.has(this.blackout.trackId)) this.blackout = null;
    if (this.playback.mode === 'playlist') {
      wasPlaying = this.playback.status === 'playing';
      this.streamReady = false;
      this.startDeadline = 0;
      this.lastPacketAt = 0;
      this.lastConfig = null;
      this.playback.status = 'idle';
      this.playback.currentTrackId = null;
      this.playback.position = 0;
      this.playback.positionAt = 0;
      if (wasPlaying) this.broadcast({ type: 'stream-stop', reason: 'cleared' });
    } else if (hadCurrent) {
      this.playback.currentTrackId = null;
      this.playback.status = 'idle';
      this.playback.position = 0;
      this.playback.positionAt = 0;
    }
    this.notice('all', `Host cleared the playlist${count ? ` (${count} ${count === 1 ? 'song' : 'songs'})` : ''}.`);
    this.broadcastState();
  }

  clearUnavailable(session) {
    if (session !== this.adminSessionId) return;
    const removed = new Set(this.playlist.filter((t) => !t.available).map((t) => t.id));
    if (!removed.size) return;
    const curId = this.playback.currentTrackId;
    const removingCurrent = removed.has(curId);
    const wasPlaying = removingCurrent && this.playback.mode === 'playlist' && this.playback.status === 'playing';
    let next = null;
    if (wasPlaying) next = this.pickNext(curId, { wrap: this.playback.repeat === 'all', excludeIds: removed });
    this.playlist = this.playlist.filter((t) => !removed.has(t.id));
    this.shuffleOrder = this.shuffleOrder.filter((id) => !removed.has(id));
    if (this.blackout && removed.has(this.blackout.trackId)) this.blackout = null;
    const count = removed.size;
    this.notice('all', `Host removed ${count} unavailable ${count === 1 ? 'song' : 'songs'} from the playlist.`);
    if (removingCurrent && this.playback.mode === 'playlist') {
      if (wasPlaying) {
        this.streamReady = false;
        this.startDeadline = 0;
        this.lastPacketAt = 0;
        this.lastConfig = null;
        this.broadcast({ type: 'stream-stop', reason: 'cleared' });
        if (next) { this.startTrack(next.id, 0); return; }
      }
      this.goIdle();
      return;
    }
    if (removingCurrent) {
      this.playback.currentTrackId = null;
      this.playback.position = 0;
      this.playback.positionAt = 0;
      this.playback.status = 'idle';
    }
    this.broadcastState();
  }

  removeMyTracks(session) {
    const m = this.members.get(session);
    if (!m?.connected) return;
    const ids = new Set([...this.playlist, ...this.suggestions].filter((t) => t.ownerSessionId === session).map((t) => t.id));
    if (!ids.size) return;
    const curId = this.playback.currentTrackId;
    const removingCurrent = this.playback.mode === 'playlist' && ids.has(curId);
    const wasPlaying = removingCurrent && this.playback.status === 'playing';
    let next = null;
    if (wasPlaying) next = this.pickNext(curId, { wrap: this.playback.repeat === 'all', excludeIds: ids });
    this.playlist = this.playlist.filter((t) => !ids.has(t.id));
    this.suggestions = this.suggestions.filter((t) => !ids.has(t.id));
    this.shuffleOrder = this.shuffleOrder.filter((id) => !ids.has(id));
    if (this.blackout && ids.has(this.blackout.trackId)) this.blackout = null;
    const count = ids.size;
    this.notice('all', `${m.name} removed ${count === 1 ? 'their song' : `${count} of their songs`}.`);
    if (removingCurrent) {
      if (wasPlaying) {
        this.streamReady = false;
        this.startDeadline = 0;
        this.lastPacketAt = 0;
        this.lastConfig = null;
        this.broadcast({ type: 'stream-stop', reason: 'cleared' });
        if (next) { this.startTrack(next.id, 0); return; }
      }
      this.goIdle();
      return;
    }
    this.broadcastState();
  }

  // ---------- playlist playback ----------
  startTrack(trackId, position = 0) {
    const track = this.playlist.find((t) => t.id === trackId);
    if (!track || !track.available || this.playback.mode !== 'playlist') return false;
    const owner = this.members.get(track.ownerSessionId);
    if (!owner?.connected || !owner.ws) return false;
    this.broadcast({ type: 'stream-stop', reason: 'switch' });
    this.lastConfig = null;
    this.blackout = null;
    this.streamReady = false;
    this.lastPacketAt = 0;
    this.playback.mode = 'playlist';
    this.playback.status = 'playing';
    this.playback.currentTrackId = trackId;
    const dur = track.duration || 0;
    let pos = Math.max(0, Number(position) || 0);
    if (dur > 0) pos = Math.min(pos, Math.max(0, dur - 0.05));
    this.playback.position = pos;
    this.playback.positionAt = Date.now();
    this.startDeadline = Date.now() + this.timers.startTimeoutMs;
    sendJSON(owner.ws, { type: 'you-are-up', trackId, position: pos, duration: dur });
    this.broadcastState();
    return true;
  }

  goIdle() {
    this.lastConfig = null;
    this.streamReady = false;
    this.startDeadline = 0;
    this.lastPacketAt = 0;
    this.blackout = null;
    this.playback.mode = 'playlist';
    this.playback.status = 'idle';
    this.playback.currentTrackId = null;
    this.playback.position = 0;
    this.playback.positionAt = 0;
    this.broadcastState();
  }

  play(session) {
    if (session !== this.adminSessionId || this.playback.mode !== 'playlist' || this.playback.status === 'playing') return;
    const cur = this.currentTrack();
    if (cur && cur.available) { this.startTrack(cur.id, this.playback.position); return; }
    const next = this.pickNext(cur ? cur.id : null, { wrap: this.playback.repeat === 'all' });
    if (next) this.startTrack(next.id, 0);
    else this.broadcastState();
  }

  pause(session) {
    if (session !== this.adminSessionId || this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
    const pos = this.currentPosition();
    this.playback.position = pos;
    this.playback.positionAt = 0;
    this.playback.status = 'paused';
    this.streamReady = false;
    this.startDeadline = 0;
    this.lastPacketAt = 0;
    this.broadcast({ type: 'stream-stop', reason: 'pause' });
    this.lastConfig = null;
    this.broadcastState();
  }

  next(session) {
    if (session !== this.adminSessionId || this.playback.mode !== 'playlist') return;
    const next = this.pickNext(this.playback.currentTrackId, { wrap: this.playback.repeat === 'all' });
    if (next) { this.startTrack(next.id, 0); return; }
    if (this.playback.status === 'playing') this.broadcast({ type: 'stream-stop', reason: 'end' });
    this.goIdle();
  }

  prev(session) {
    if (session !== this.adminSessionId || this.playback.mode !== 'playlist') return;
    const cur = this.currentTrack();
    if (cur && this.playback.status === 'playing' && this.currentPosition() > 4) {
      this.seekTo(0);
      return;
    }
    const previous = this.pickPrev(this.playback.currentTrackId, { wrap: this.playback.repeat === 'all' });
    if (previous) { this.startTrack(previous.id, 0); return; }
    if (cur?.available) this.startTrack(cur.id, 0);
  }

  seek(session, value) {
    if (session !== this.adminSessionId || this.playback.mode !== 'playlist') return;
    const pos = Number(value);
    if (!Number.isFinite(pos) || pos < 0) return;
    this.seekTo(pos);
  }

  seekTo(pos) {
    const track = this.currentTrack();
    if (!track?.available) return;
    let target = Math.max(0, pos);
    if (track.duration > 0) target = Math.min(target, track.duration);
    this.playback.position = target;
    if (this.playback.status === 'playing') {
      this.playback.positionAt = Date.now();
      this.send(track.ownerSessionId, { type: 'source-seek', trackId: track.id, position: target });
    } else {
      this.playback.positionAt = 0;
    }
    this.broadcastState();
  }

  playTrack(session, id) {
    if (session !== this.adminSessionId) return;
    const track = this.playlist.find((t) => t.id === id);
    if (!track || !track.available) return;
    if (this.playback.mode === 'pcsound') this.endPcSound('host');
    if (this.playback.shuffle) this.resetShuffleTo(id);
    this.startTrack(id, 0);
  }

  // ---------- messages from owners / streamers ----------
  ownerPreparing(session, msg) {
    if (this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
    const track = this.currentTrack();
    if (track && track.ownerSessionId === session && track.id === msg.trackId) {
      this.startDeadline = Date.now() + this.timers.prepareMs;
    }
  }

  progress(session, msg) {
    if (this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
    const track = this.currentTrack();
    if (!track || track.ownerSessionId !== session || msg.trackId !== track.id) return;
    const pos = Number(msg.position);
    if (!Number.isFinite(pos) || pos < 0) return;
    this.playback.position = Math.min(pos, track.duration > 0 ? track.duration : pos);
    this.playback.positionAt = Date.now();
    const dur = Number(msg.duration);
    if (Number.isFinite(dur) && dur > 0 && !track.duration) track.duration = Math.min(dur, 24 * 3600);
    // Position updates happen every second: leave covers out and skip rewriting the state file.
    this.broadcastState({ covers: false, save: false });
  }

  trackEnded(session, msg) {
    if (this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
    const track = this.currentTrack();
    if (!track || track.ownerSessionId !== session || msg.trackId !== track.id) return;
    this.streamReady = false;
    this.startDeadline = 0;
    this.lastPacketAt = 0;
    if (this.playback.repeat === 'one' && track.available) { this.startTrack(track.id, 0); return; }
    const next = this.pickNext(track.id, { wrap: this.playback.repeat === 'all' });
    if (next) { this.startTrack(next.id, 0); return; }
    // Let listeners drain the last buffered packets instead of stopping them abruptly.
    this.goIdle();
  }

  trackFailed(session, msg) {
    if (this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
    const track = this.currentTrack();
    if (!track || track.ownerSessionId !== session || msg.trackId !== track.id) return;
    track.available = false;
    const why = cleanText(msg.reason, 120);
    this.send(session, { type: 'track-unusable', id: track.id, reason: why });
    this.notice('all', `Could not play "${track.title}"${why ? `: ${why}` : ''}.`);
    this.broadcast({ type: 'stream-stop', reason: 'failed' });
    this.streamReady = false;
    this.startDeadline = 0;
    this.lastPacketAt = 0;
    const next = this.pickNext(track.id, { wrap: this.playback.repeat === 'all' });
    if (next) this.startTrack(next.id, 0);
    else this.goIdle();
  }

  ownerSkip(session, msg) {
    if (this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
    const track = this.currentTrack();
    if (!track || track.ownerSessionId !== session || msg.trackId !== track.id) return;
    this.notice('all', `${this.memberName(session)} skipped "${track.title}".`);
    this.broadcast({ type: 'stream-stop', reason: 'owner-skip' });
    this.lastConfig = null;
    this.streamReady = false;
    this.startDeadline = 0;
    const next = this.pickNext(track.id, { wrap: this.playback.repeat === 'all', excludeIds: [track.id] });
    if (next) this.startTrack(next.id, 0);
    else this.goIdle();
  }

  dropGrant(session) {
    this.grants.delete(session);
  }

  audioStart(session, msg) {
    const m = this.members.get(session);
    if (!m?.connected) return;
    const description = typeof msg.description === 'string' ? msg.description : '';
    if (!description || description.length > 4096 || !/^[A-Za-z0-9+/=]+$/.test(description)) {
      sendJSON(m.ws, { type: 'stream-denied', message: 'Invalid audio header.' });
      return;
    }
    const base = { type: 'audio-config', source: msg.source, description, sampleRate: 48000, channels: 2 };
    if (msg.source === 'file') {
      if (this.playback.mode !== 'playlist' || this.playback.status !== 'playing') return;
      const track = this.currentTrack();
      if (!track || track.ownerSessionId !== session || track.id !== msg.trackId || !track.available) {
        sendJSON(m.ws, { type: 'stream-denied', message: 'That song is not up right now.' });
        return;
      }
      base.trackId = track.id;
      this.lastConfig = base;
      this.streamReady = true;
      this.startDeadline = 0;
      this.lastPacketAt = Date.now();
      this.broadcast(base);
      this.broadcastState();
      return;
    }
    if (msg.source === 'pcsound') {
      this.pcAudioStart(session, base, m);
    }
  }

  binary(session, buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length <= 12 || buffer.length > 8192) return;
    let allowed = false;
    if (this.playback.mode === 'playlist' && this.playback.status === 'playing' && this.streamReady) {
      const track = this.currentTrack();
      allowed = !!track && track.available && track.ownerSessionId === session;
    } else if (this.playback.mode === 'pcsound' && this.pcStream) {
      allowed = this.pcStream.streamerSessionId === session;
    }
    if (!allowed) return;
    this.lastPacketAt = Date.now();
    this.broadcastBinary(buffer);
  }

  // ---------- PC sound: requests, handover, cutting ----------
  clearRequests(reason) {
    for (const req of [this.adminRequest, this.handoverRequest]) {
      if (req) this.notice(req.fromSessionId, reason);
    }
    this.adminRequest = null;
    this.handoverRequest = null;
  }

  requestPcSound(session) {
    const m = this.members.get(session);
    if (!m?.connected) return;
    const now = Date.now();
    if (this.playback.mode === 'pcsound' && this.pcStream) {
      if (session === this.pcStream.streamerSessionId) {
        sendJSON(m.ws, { type: 'error', message: 'You are already sharing PC sound.' });
        return;
      }
      if (this.handoverRequest) {
        sendJSON(m.ws, { type: 'request-busy', message: 'A handover request is already waiting for an answer.' });
        return;
      }
      const targetId = this.pcStream.streamerSessionId;
      const req = {
        id: newToken(6), kind: 'handover', fromSessionId: session, targetSessionId: targetId,
        createdAt: now, expiresAt: now + this.timers.requestMs,
      };
      this.handoverRequest = req;
      const pub = this.snapshot(session).requests.handover;
      sendJSON(this.members.get(targetId)?.ws, { type: 'request', request: this.snapshot(targetId).requests.handover });
      sendJSON(m.ws, { type: 'request-sent', request: pub });
      this.broadcastState();
      return;
    }
    if (this.playback.mode === 'playlist') {
      if (session === this.adminSessionId) {
        // The host does not need to ask themselves; the client starts capturing directly.
        sendJSON(m.ws, { type: 'stream-denied', message: 'Choose what to share to start.' });
        return;
      }
      if (this.adminRequest) {
        sendJSON(m.ws, { type: 'request-busy', message: 'Someone else already asked the host. Please wait a moment.' });
        return;
      }
      const targetId = this.adminSessionId;
      const req = {
        id: newToken(6), kind: 'pcsound', fromSessionId: session, targetSessionId: targetId,
        createdAt: now, expiresAt: now + this.timers.requestMs,
      };
      this.adminRequest = req;
      sendJSON(this.members.get(targetId)?.ws, { type: 'request', request: this.snapshot(targetId).requests.admin });
      sendJSON(m.ws, { type: 'request-sent', request: this.snapshot(session).requests.admin });
      this.broadcastState();
    }
  }

  respondRequest(session, msg) {
    const req = [this.adminRequest, this.handoverRequest].find((r) => r && r.id === msg.id);
    const m = this.members.get(session);
    if (!m?.connected) return;
    if (!req) { sendJSON(m.ws, { type: 'error', message: 'This request is no longer active.' }); return; }
    if (session !== req.targetSessionId) return;
    const now = Date.now();
    const requester = this.members.get(req.fromSessionId);
    const requesterName = this.memberName(req.fromSessionId);
    const targetName = this.memberName(session);
    const clear = () => {
      if (this.adminRequest === req) this.adminRequest = null;
      if (this.handoverRequest === req) this.handoverRequest = null;
    };
    if (req.expiresAt <= now) {
      clear();
      this.notice(req.fromSessionId, `${targetName} didn't respond — your request expired.`);
      this.broadcastState();
      return;
    }
    if (!msg.accept) {
      clear();
      this.notice(req.fromSessionId, `${targetName} declined your request.`);
      this.broadcast({ type: 'notice', text: `${targetName} declined ${requesterName}'s PC sound request.` });
      this.broadcastState();
      return;
    }
    if (req.kind === 'pcsound') {
      clear();
      if (this.playback.mode !== 'playlist') {
        this.notice(req.fromSessionId, 'The room changed before your request was answered.');
        this.broadcastState();
        return;
      }
      const expiresAt = now + this.timers.grantMs;
      this.grants.set(req.fromSessionId, { kind: 'approved', expiresAt });
      if (requester?.connected) sendJSON(requester.ws, { type: 'request-accepted', kind: 'pcsound', expiresAt });
      this.broadcast({ type: 'notice', text: `Host approved ${requesterName}'s PC sound request.` });
    } else {
      clear();
      if (this.playback.mode !== 'pcsound' || !this.pcStream || this.pcStream.streamerSessionId !== session) {
        this.notice(req.fromSessionId, 'The PC sound stream ended before your request was answered.');
        this.broadcastState();
        return;
      }
      const expiresAt = now + this.timers.grantMs;
      this.grants.set(req.fromSessionId, { kind: 'handover', fromSessionId: session, expiresAt });
      if (requester?.connected) sendJSON(requester.ws, { type: 'request-accepted', kind: 'handover', expiresAt });
      this.broadcast({ type: 'notice', text: `${targetName} accepted ${requesterName}'s handover request. Waiting for ${requesterName} to start sharing…` });
    }
    this.broadcastState();
  }

  cancelRequest(session, msg) {
    const req = [this.adminRequest, this.handoverRequest].find((r) => r && r.id === msg.id && r.fromSessionId === session);
    if (!req) return;
    if (this.adminRequest === req) this.adminRequest = null;
    if (this.handoverRequest === req) this.handoverRequest = null;
    this.send(session, { type: 'request-cancelled', id: req.id });
    this.broadcastState();
  }

  pcAudioStart(session, config, m) {
    if (this.playback.mode === 'playlist') {
      const isAdmin = session === this.adminSessionId;
      const grant = this.grants.get(session);
      const allowed = isAdmin || (grant && grant.kind === 'approved' && grant.expiresAt > Date.now());
      if (!allowed) {
        sendJSON(m.ws, { type: 'stream-denied', message: isAdmin ? 'Could not start PC sound.' : 'The host has not approved sharing PC sound.' });
        return;
      }
      if (grant) this.grants.delete(session);
      this.beginPcSound(session, config);
      return;
    }
    if (this.playback.mode === 'pcsound' && this.pcStream) {
      if (session === this.pcStream.streamerSessionId) { this.broadcast(config); return; }
      const grant = this.grants.get(session);
      if (grant && grant.kind === 'handover' && grant.expiresAt > Date.now() && grant.fromSessionId === this.pcStream.streamerSessionId) {
        this.grants.delete(session);
        const oldId = this.pcStream.streamerSessionId;
        const oldName = this.memberName(oldId);
        sendJSON(this.memberWs(oldId), { type: 'stream-cut', reason: 'handover' });
        this.pcStream = { streamerSessionId: session, startedAt: Date.now(), active: true };
        this.adminRequest = null;
        this.handoverRequest = null;
        this.streamReady = true;
        this.lastPacketAt = Date.now();
        this.lastConfig = config;
        this.broadcast({ type: 'notice', text: `${m.name} took over the PC sound stream from ${oldName}.` });
        this.broadcast(config);
        this.broadcastState();
        return;
      }
      sendJSON(m.ws, { type: 'stream-denied', message: 'Someone else is sharing PC sound. Ask them to hand over or stop first.' });
    }
  }

  beginPcSound(session, config) {
    const prevStatus = this.playback.status;
    const wasPlaying = prevStatus === 'playing';
    const pos = this.currentPosition();
    const cur = this.currentTrack();
    if (wasPlaying) this.broadcast({ type: 'stream-stop', reason: 'pc' });
    this.blackout = null;
    this.startDeadline = 0;
    this.lastPacketAt = 0;
    this.playback.position = pos;
    this.playback.positionAt = 0;
    if (cur) {
      this.playback.status = 'paused';
    } else {
      this.playback.currentTrackId = null;
      this.playback.status = 'idle';
      this.playback.position = 0;
    }
    this.pcResume = { wasPlaying, prevStatus };
    this.playback.mode = 'pcsound';
    this.pcStream = { streamerSessionId: session, startedAt: Date.now(), active: true };
    this.clearRequests(`${this.memberName(session)} started sharing PC sound, so your request was cancelled.`);
    for (const [sid, g] of [...this.grants]) {
      this.grants.delete(sid);
      if (sid !== session) this.notice(sid, 'PC sound started before you did, so your permission expired.');
    }
    this.streamReady = true;
    this.lastPacketAt = Date.now();
    this.lastConfig = config;
    this.notice('all', `${this.memberName(session)} is sharing PC sound.`);
    this.broadcast(config);
    this.broadcastState();
  }

  endPcSound(reason) {
    if (this.playback.mode !== 'pcsound' || !this.pcStream) return;
    const old = this.pcStream;
    const oldId = old.streamerSessionId;
    const oldName = this.memberName(oldId);
    const resume = this.pcResume || { wasPlaying: false, prevStatus: 'idle' };
    this.pcStream = null;
    this.pcResume = null;
    this.playback.mode = 'playlist';
    this.streamReady = false;
    this.startDeadline = 0;
    this.lastPacketAt = 0;
    this.lastConfig = null;
    this.broadcast({ type: 'stream-stop', reason: 'pc-end' });
    if (reason === 'host' || reason === 'handover') {
      sendJSON(this.memberWs(oldId), { type: 'stream-cut', reason });
    }
    const pending = this.handoverRequest;
    this.handoverRequest = null;
    this.adminRequest = null;
    if (pending) this.notice(pending.fromSessionId, `${oldName}'s PC sound stream ended before the handover happened.`);
    for (const [sid, g] of [...this.grants]) {
      if (g.kind === 'handover') {
        this.notice(sid, 'The PC sound stream ended before the handover finished.');
        this.grants.delete(sid);
      }
    }
    const messages = {
      host: `Host stopped ${oldName}'s PC sound stream.`,
      stopped: `${oldName} stopped sharing PC sound.`,
      disconnected: `${oldName} disconnected. PC sound stopped.`,
    };
    if (messages[reason]) this.notice('all', messages[reason]);
    this.resumePlaylist(resume);
  }

  resumePlaylist(resume) {
    const cur = this.currentTrack();
    if (resume.wasPlaying) {
      if (cur && cur.available) { this.startTrack(cur.id, this.playback.position); return; }
      const next = this.pickNext(cur ? cur.id : null, { wrap: this.playback.repeat === 'all' });
      if (next) { this.startTrack(next.id, 0); return; }
      this.goIdle();
      return;
    }
    if (resume.prevStatus === 'paused' && cur) {
      this.playback.status = 'paused';
      this.playback.positionAt = 0;
      this.broadcastState();
      return;
    }
    this.playback.status = 'idle';
    this.playback.currentTrackId = null;
    this.playback.position = 0;
    this.playback.positionAt = 0;
    this.broadcastState();
  }

  cutStream(session) {
    if (session !== this.adminSessionId) return;
    if (this.playback.mode === 'pcsound' && this.pcStream) this.endPcSound('host');
  }

  stopPcSound(session) {
    if (this.playback.mode === 'pcsound' && this.pcStream?.streamerSessionId === session) this.endPcSound('stopped');
  }

  // ---------- periodic cleanup ----------
  sweep(now = Date.now()) {
    if (this.deleted) return;

    // Owners away for too long lose their songs.
    for (const m of [...this.members.values()]) {
      if (m.cleaned || m.connected || !m.awaySince || now - m.awaySince < this.timers.awayMs) continue;
      const wasAdmin = m.sessionId === this.adminSessionId;
      let removed = 0;
      for (let i = this.suggestions.length - 1; i >= 0; i--) {
        if (this.suggestions[i].ownerSessionId === m.sessionId) { this.suggestions.splice(i, 1); removed++; }
      }
      for (let i = this.playlist.length - 1; i >= 0; i--) {
        const t = this.playlist[i];
        if (t.ownerSessionId !== m.sessionId) continue;
        this.playlist.splice(i, 1);
        this.shuffleOrder = this.shuffleOrder.filter((id) => id !== t.id);
        removed++;
        if (this.playback.currentTrackId === t.id) {
          if (this.blackout?.trackId === t.id) this.blackout = null;
          this.playback.currentTrackId = null;
          this.playback.position = 0;
          this.playback.positionAt = 0;
          if (this.playback.mode === 'playlist') this.playback.status = 'idle';
        }
      }
      m.cleaned = true;
      if (removed) {
        this.notice('all', `${m.name} was away for 30 minutes. Removed ${removed} ${removed === 1 ? 'song' : 'songs'} they added.`);
      }
      if (!wasAdmin) this.members.delete(m.sessionId);
      // For the host this one update makes the "Claim host" button appear (or removes the songs).
      if (wasAdmin || removed) this.broadcastState();
    }

    // A track whose owner left mid-song gets a short grace period to come back.
    if (this.blackout && now >= this.blackout.until) {
      const { trackId } = this.blackout;
      this.blackout = null;
      if (this.playback.mode === 'playlist' && this.playback.currentTrackId === trackId) {
        const next = this.pickNext(trackId, { wrap: this.playback.repeat === 'all' });
        if (next) this.startTrack(next.id, 0);
        else this.goIdle();
      }
    }

    // The owner's browser never started sending audio.
    if (this.playback.mode === 'playlist' && this.playback.status === 'playing' && !this.streamReady && this.startDeadline && now > this.startDeadline) {
      const track = this.currentTrack();
      if (track) {
        this.notice('all', `${this.memberName(track.ownerSessionId)}'s browser did not start "${track.title}". Skipping it for now.`);
        this.broadcast({ type: 'stream-stop', reason: 'start-timeout' });
        this.startDeadline = 0;
        const next = this.pickNext(track.id, { wrap: this.playback.repeat === 'all', excludeIds: [track.id] });
        if (next) this.startTrack(next.id, 0);
        else this.goIdle();
      }
    }

    // The stream stopped sending packets unexpectedly.
    if (this.playback.mode === 'playlist' && this.playback.status === 'playing' && this.streamReady && this.lastPacketAt && now - this.lastPacketAt > this.timers.stallMs) {
      const track = this.currentTrack();
      if (track) this.notice('all', `${this.memberName(track.ownerSessionId)}'s audio stopped sending.`);
      this.broadcast({ type: 'stream-stop', reason: 'stall' });
      this.streamReady = false;
      this.startDeadline = 0;
      this.lastPacketAt = 0;
      const next = track ? this.pickNext(track.id, { wrap: this.playback.repeat === 'all', excludeIds: [track.id] }) : null;
      if (next) this.startTrack(next.id, 0);
      else this.goIdle();
    }

    // Requests expire after five minutes without an answer.
    let changed = false;
    if (this.adminRequest && this.adminRequest.expiresAt <= now) {
      const req = this.adminRequest;
      this.adminRequest = null;
      this.notice(req.fromSessionId, `${this.memberName(req.targetSessionId)} didn't respond — your request expired.`);
      changed = true;
    }
    if (this.handoverRequest && this.handoverRequest.expiresAt <= now) {
      const req = this.handoverRequest;
      this.handoverRequest = null;
      this.notice(req.fromSessionId, `${this.memberName(req.targetSessionId)} didn't respond — your request expired.`);
      changed = true;
    }
    for (const [sid, g] of [...this.grants]) {
      if (g.expiresAt <= now) {
        this.grants.delete(sid);
        this.notice(sid, g.kind === 'handover' ? 'The handover offer expired.' : 'The approval expired before you started sharing.');
      }
    }
    if (changed) this.broadcastState();

    // Delete a room after it has been empty for an hour.
    if (this.connectedMembers().length === 0 && this.emptySince && now - this.emptySince >= this.timers.emptyRoomMs) {
      this.hub.deleteRoom(this.id, 'empty');
    }
  }
}

class Hub {
  constructor({ dataDir, store, timers = {} }) {
    this.store = store;
    this.timers = { ...DEFAULT_TIMERS, ...timers };
    this.rooms = new Map();
    this.lobbySockets = new Set();
    this.sweepTimer = null;
    this.closed = false;
  }

  load() {
    for (const data of this.store.loadAll()) {
      if (!data.id || !/^[a-f0-9]{6,24}$/.test(data.id)) continue;
      const room = new Room(this, data);
      room.emptySince = Date.now();
      room.createStatus = 'loaded';
      this.rooms.set(room.id, room);
    }
  }

  startSweeper() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      for (const room of [...this.rooms.values()]) {
        try { room.sweep(); } catch (err) { console.warn('room sweep', err); }
      }
    }, this.timers.sweepMs);
    if (this.sweepTimer.unref) this.sweepTimer.unref();
  }

  createRoom({ name, session, adminCode }) {
    const id = newToken(4); // 8 hex characters
    const room = new Room(this, {
      id,
      name: cleanName(name, 'Music Room'),
      adminSessionId: session,
      adminCode: adminCode || newToken(16),
      createdAt: Date.now(),
      mode: 'host',
    });
    this.rooms.set(id, room);
    room.broadcastState();
    return room;
  }

  deleteRoom(id, reason = 'empty') {
    const room = this.rooms.get(id);
    if (!room) return;
    room.deleted = true;
    room.pcStream = null;
    this.store.delete(id);
    this.rooms.delete(id);
    this.updateLobby();
  }

  lobbyList() {
    const now = Date.now();
    return [...this.rooms.values()].filter((r) => !r.deleted).map((r) => {
      const online = r.connectedMembers().length;
      return {
        id: r.id, name: r.name, createdAt: r.createdAt,
        online, users: online,
        tracks: r.playlist.length,
        mode: r.mode,
        status: r.playback.status,
        streaming: r.mode === 'pcsound' ? 'pc' : r.playback.status === 'playing' ? 'playlist' : null,
        emptySince: online === 0 ? r.emptySince : null,
        closesAt: online === 0 && r.emptySince ? r.emptySince + this.timers.emptyRoomMs : null,
        adminOnline: !!r.members.get(r.adminSessionId)?.connected,
        serverNow: now,
      };
    }).sort((a, b) => b.createdAt - a.createdAt);
  }

  updateLobby() {
    if (this.closed) return;
    const msg = JSON.stringify({ type: 'lobby', rooms: this.lobbyList(), serverNow: Date.now() });
    for (const ws of this.lobbySockets) {
      if (ws.readyState === 1) { try { ws.send(msg); } catch { /* closed */ } }
    }
  }

  subscribeLobby(ws) {
    this.lobbySockets.add(ws);
    sendJSON(ws, { type: 'lobby', rooms: this.lobbyList(), serverNow: Date.now() });
  }

  unsubscribeLobby(ws) { this.lobbySockets.delete(ws); }

  createFromLobby(ws, msg) {
    const session = isSession(msg.session) ? msg.session : newToken(24);
    const room = this.createRoom({ name: msg.roomName, session });
    const m = room.members.get(session); // may not exist yet; the creator joins on the room page
    if (m) m.name = cleanName(msg.name, 'Guest');
    sendJSON(ws, {
      type: 'room-created', roomId: room.id, adminCode: room.adminCode, session,
      name: cleanName(msg.name, 'Guest'),
    });
  }

  joinRoom(ws, msg) {
    const room = this.rooms.get(typeof msg.roomId === 'string' ? msg.roomId : '');
    const session = isSession(msg.session) ? msg.session : newToken(24);
    if (!room) {
      sendJSON(ws, { type: 'room-not-found', message: 'This room no longer exists.' });
      return false;
    }
    const adminCode = typeof msg.adminCode === 'string' ? msg.adminCode : '';
    const member = room.attach(ws, { session, name: msg.name, adminCode });
    ws._ctx.kind = 'room';
    ws._ctx.room = room;
    ws._ctx.session = session;
    return member;
  }

  shutdown() {
    if (this.closed) return;
    this.closed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    this.store.flushAll([...this.rooms.values()]);
  }
}

module.exports = { Hub, Room, DEFAULT_TIMERS, isSession, newToken };
