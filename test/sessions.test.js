import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SessionStore, SESSION_TTL_MS } from '../src/sessions.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sessions-'));
}

test('session survives a restart (new store, same data dir)', () => {
  const dir = tempDir();
  const first = new SessionStore(dir, { adminPassword: 'pw-one' });
  const token = first.create();
  assert.ok(first.validate(token));

  // Simulate a server restart.
  const restarted = new SessionStore(dir, { adminPassword: 'pw-one' });
  assert.ok(restarted.validate(token));
  assert.equal(restarted.validate('not-a-real-token'), false);
  assert.equal(restarted.validate(''), false);
  assert.equal(restarted.validate(undefined), false);
});

test('only token hashes are stored at rest, file is mode 600', () => {
  const dir = tempDir();
  const store = new SessionStore(dir, { adminPassword: 'pw-one' });
  const token = store.create();
  const raw = fs.readFileSync(path.join(dir, 'sessions.json'), 'utf8');
  assert.ok(!raw.includes(token), 'raw token must not be on disk');
  assert.equal(fs.statSync(path.join(dir, 'sessions.json')).mode & 0o777, 0o600);
});

test('logout invalidates the session, also after restart', () => {
  const dir = tempDir();
  const store = new SessionStore(dir, { adminPassword: 'pw-one' });
  const token = store.create();
  store.destroy(token);
  assert.equal(store.validate(token), false);
  const restarted = new SessionStore(dir, { adminPassword: 'pw-one' });
  assert.equal(restarted.validate(token), false);
});

test('expired sessions are rejected and pruned', () => {
  const dir = tempDir();
  let now = 1_000_000;
  const store = new SessionStore(dir, {
    adminPassword: 'pw-one', ttlMs: 60_000, now: () => now,
  });
  const token = store.create();
  assert.ok(store.validate(token));
  now += 61_000; // past the TTL
  assert.equal(store.validate(token), false);
  const restarted = new SessionStore(dir, {
    adminPassword: 'pw-one', ttlMs: 60_000, now: () => now,
  });
  assert.equal(restarted.validate(token), false);
  assert.deepEqual(restarted.sessions, {});
});

test('changing the admin password invalidates old sessions', () => {
  const dir = tempDir();
  const store = new SessionStore(dir, { adminPassword: 'old-password' });
  const token = store.create();
  const afterChange = new SessionStore(dir, { adminPassword: 'new-password' });
  assert.equal(afterChange.validate(token), false);
});

test('default TTL is 30 days', () => {
  assert.equal(SESSION_TTL_MS, 30 * 24 * 3600 * 1000);
});
