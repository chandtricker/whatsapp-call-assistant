import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class ReminderStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'reminders.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.reminders = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  // Keep history (done/failed) for the Reminders page, capped at the
  // newest 100 finished reminders so the file cannot grow forever.
  #pruneHistory(limit = 100) {
    const finished = this.reminders
      .filter((r) => r.status !== 'pending')
      .sort((a, b) => new Date(b.completedAt || b.dueAt) - new Date(a.completedAt || a.dueAt));
    if (finished.length <= limit) return;
    const drop = new Set(finished.slice(limit).map((r) => r.id));
    this.reminders = this.reminders.filter((r) => !drop.has(r.id));
  }

  #save() {
    this.#pruneHistory();
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.reminders, null, 2));
    fs.renameSync(tmp, this.file);
  }

  list() {
    return [...this.reminders].sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
  }

  add({ targetNumber, text, dueAt, type, source = 'dashboard' }) {
    const reminder = {
      id: crypto.randomUUID(),
      targetNumber,
      text,
      dueAt: new Date(dueAt).toISOString(),
      type,
      source,
      status: 'pending',
      result: null,
      createdAt: new Date().toISOString(),
      completedAt: null,
    };
    this.reminders.push(reminder);
    this.#save();
    return reminder;
  }

  update(id, patch) {
    const r = this.reminders.find((x) => x.id === id);
    if (!r) return null;
    Object.assign(r, patch);
    this.#save();
    return r;
  }

  remove(id) {
    const before = this.reminders.length;
    this.reminders = this.reminders.filter((x) => x.id !== id);
    if (this.reminders.length !== before) this.#save();
    return this.reminders.length !== before;
  }
}
