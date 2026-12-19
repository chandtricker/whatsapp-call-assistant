import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SettingsStore, PRESET_CATEGORIES, maskApiKey, categoryPrompt, verifyGeminiApiKey,
} from '../src/settings.js';
import { ReminderStore } from '../src/store.js';

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-settings-'));
  return { dir, store: new SettingsStore(dir) };
}

test('presets are seeded and General is active by default', () => {
  const { store } = tempStore();
  const list = store.listCategories();
  assert.equal(list.length, PRESET_CATEGORIES.length);
  assert.equal(store.activeCategory().name, 'General');
  assert.ok(list.find((c) => c.active).name === 'General');
});

test('custom category CRUD + activate, persisted to disk', () => {
  const { dir, store } = tempStore();
  const cat = store.addCategory({ name: 'Cricket', instruction: 'Talk about cricket matches.' });
  assert.equal(cat.preset, false);
  const edited = store.updateCategory(cat.id, { name: 'Cricket Talk' });
  assert.equal(edited.name, 'Cricket Talk');
  store.activateCategory(cat.id);
  assert.equal(store.activeCategory().id, cat.id);
  // Reload from disk: active category survives.
  const reloaded = new SettingsStore(dir);
  assert.equal(reloaded.activeCategory().name, 'Cricket Talk');
  assert.equal(reloaded.deleteCategory(cat.id), true);
  // Deleting the active category falls back to General.
  assert.equal(reloaded.activeCategory().name, 'General');
});

test('preset categories cannot be edited or deleted', () => {
  const { store } = tempStore();
  assert.throws(() => store.updateCategory('preset-study', { name: 'X' }), /Preset/);
  assert.throws(() => store.deleteCategory('preset-study'), /Preset/);
  assert.throws(() => store.addCategory({ name: '', instruction: 'x' }), /name/);
  assert.throws(() => store.addCategory({ name: 'X', instruction: '' }), /how to talk/);
});

test('category prompt carries name + instruction into talking prompts', () => {
  const { store } = tempStore();
  store.activateCategory('preset-health');
  const prompt = store.categoryInstruction();
  assert.match(prompt, /Health & Medicine/);
  assert.match(prompt, /medicine was taken/);
  assert.equal(categoryPrompt(null), '');
});

test('api key: masked status never exposes the full key', () => {
  const { store } = tempStore();
  const fake = 'AIzaFAKEKEY1234567890abcd';
  store.setApiKey(fake, { verified: true });
  const status = store.apiKeyStatus();
  assert.equal(status.saved, true);
  assert.equal(status.source, 'saved');
  assert.equal(status.masked, '••••••••abcd');
  assert.ok(!JSON.stringify(status).includes(fake));
  assert.equal(store.getGeminiApiKey(), fake);
  const removed = store.removeApiKey();
  assert.equal(removed.saved, false);
  assert.equal(maskApiKey(''), null);
});

test('verifyGeminiApiKey maps Google responses to friendly results', async () => {
  const ok = await verifyGeminiApiKey('k', async () => ({ ok: true, status: 200 }));
  assert.equal(ok.ok, true);
  const bad = await verifyGeminiApiKey('k', async () => ({ ok: false, status: 400 }));
  assert.equal(bad.ok, false);
  assert.match(bad.message, /not valid/);
  const quota = await verifyGeminiApiKey('k', async () => ({ ok: false, status: 429 }));
  assert.equal(quota.ok, false);
  assert.match(quota.message, /quota/);
  const offline = await verifyGeminiApiKey('k', async () => { throw new Error('down'); });
  assert.equal(offline.ok, false);
  assert.match(offline.message, /Could not reach Google/);
  const empty = await verifyGeminiApiKey('  ');
  assert.equal(empty.ok, false);
});

test('reminder history is kept after completion, capped at 100 finished', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-reminders-'));
  const store = new ReminderStore(dir);
  const r = store.add({
    targetNumber: '923001234567', text: 'Dawa khani hai',
    dueAt: new Date(Date.now() + 60000), type: 'both',
  });
  store.update(r.id, { status: 'done', result: 'message sent', completedAt: new Date().toISOString() });
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'done');
  // Flood with finished reminders: history caps at 100, pending survives.
  for (let i = 0; i < 120; i++) {
    const x = store.add({
      targetNumber: '923001234567', text: `old ${i}`,
      dueAt: new Date(Date.now() + 60000), type: 'message',
    });
    store.update(x.id, { status: 'failed', completedAt: new Date(Date.now() + i).toISOString() });
  }
  const after = store.list();
  assert.equal(after.filter((x) => x.status !== 'pending').length, 100);
});
