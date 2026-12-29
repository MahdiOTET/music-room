// Small JSON-per-room store. Every room lives in data/rooms/<id>.json.
const fs = require('fs');
const path = require('path');

class Store {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'rooms');
    fs.mkdirSync(this.dir, { recursive: true });
    this.timers = new Map();
    this.pending = new Map();
  }

  file(id) { return path.join(this.dir, `${id}.json`); }

  loadAll() {
    const out = [];
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return out; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const data = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf8'));
        if (data && typeof data.id === 'string') out.push(data);
      } catch { /* skip a damaged file */ }
    }
    return out;
  }

  save(room) {
    if (room.deleted) return;
    this.pending.set(room.id, room.serialize());
    if (this.timers.has(room.id)) return;
    const timer = setTimeout(() => {
      this.timers.delete(room.id);
      const data = this.pending.get(room.id);
      if (!data) return;
      this.writeNow(room.id, data);
    }, 120);
    if (timer.unref) timer.unref();
    this.timers.set(room.id, timer);
  }

  writeNow(id, data) {
    this.pending.delete(id);
    try {
      const file = this.file(id);
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn('Could not save room', id, err.message);
    }
  }

  flush(id) {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    const data = this.pending.get(id);
    if (data) this.writeNow(id, data);
  }

  flushAll(rooms) {
    for (const room of rooms) {
      if (room.deleted) continue;
      this.pending.set(room.id, room.serialize());
      this.flush(room.id);
    }
  }

  delete(id) {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    this.pending.delete(id);
    try { fs.rmSync(this.file(id), { force: true }); } catch { /* ignore */ }
  }
}

module.exports = { Store };
