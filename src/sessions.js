import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Persistent admin login sessions, stored in data/sessions.json
// (gitignored, mode 600, never shipped). Only SHA-256 hashes of the
// session tokens are kept at rest, with an expiry timestamp each, so
// a leaked file cannot be replayed as a cookie. Sessions survive a
// server restart; logout deletes the entry. If the admin password
// changes, every old session is invalidated on next boot.

export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000; // 30 days

const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

export class SessionStore {
  constructor(dataDir, { adminPassword = '', ttlMs = SESSION_TTL_MS, now = () => Date.now() } = {}) {
    this.file = path.join(dataDir, 'sessions.json');
    this.ttlMs = ttlMs;
    this.now = now;
    this.passwordFingerprint = hash(adminPassword);
    fs.mkdirSync(dataDir, { recursive: true });
    this.sessions = this.#load();
    this.#prune();
  }

  #load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      // Password changed since these sessions were issued -> drop them all.
      if (parsed?.passwordFingerprint !== this.passwordFingerprint) return {};
      if (parsed && parsed.sessions && typeof parsed.sessions === 'object') {
        return parsed.sessions;
      }
    } catch { /* first run */ }
    return {};
  }

  #save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      passwordFingerprint: this.passwordFingerprint,
      sessions: this.sessions,
    }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
  }

  #prune() {
    const now = this.now();
    let changed = false;
    for (const [tokenHash, expiresAt] of Object.entries(this.sessions)) {
      if (!Number.isFinite(expiresAt) || expiresAt <= now) {
        delete this.sessions[tokenHash];
        changed = true;
      }
    }
    if (changed) this.#save();
    return changed;
  }

  /** Create a session; returns the raw token for the cookie. */
  create() {
    this.#prune();
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions[hash(token)] = this.now() + this.ttlMs;
    this.#save();
    return token;
  }

  validate(token) {
    if (!token) return false;
    const expiresAt = this.sessions[hash(token)];
    if (!expiresAt) return false;
    if (expiresAt <= this.now()) {
      delete this.sessions[hash(token)];
      this.#save();
      return false;
    }
    return true;
  }

  destroy(token) {
    if (!token) return;
    if (delete this.sessions[hash(token)]) this.#save();
  }
}
