import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';

// User settings persisted in data/settings.json (gitignored, never shipped):
// talk categories, the active category, and the user's own Gemini API key.
// The key is a secret: it is only ever returned masked, never logged.

export const PRESET_CATEGORIES = [
  {
    id: 'preset-general', name: 'General', preset: true,
    instruction: 'Talk like a friendly everyday assistant. Keep the tone warm, simple and helpful for any topic.',
  },
  {
    id: 'preset-health', name: 'Health & Medicine', preset: true,
    instruction: 'Talk gently and caringly about health and medicine. Ask if the medicine was taken, encourage rest, water and following the doctor\'s advice. Never give medical diagnosis; suggest seeing a doctor for serious symptoms.',
  },
  {
    id: 'preset-study', name: 'Study', preset: true,
    instruction: 'Talk like a supportive study coach. Motivate the user to study, ask what they learned, help revise topics in simple words, and encourage short focused study sessions with breaks.',
  },
  {
    id: 'preset-work', name: 'Work', preset: true,
    instruction: 'Talk in a focused, professional way about work tasks and deadlines. Help the user prioritize, ask about progress, and keep the conversation practical and to the point.',
  },
  {
    id: 'preset-business', name: 'Business', preset: true,
    instruction: 'Talk like a business assistant. Focus on customers, orders, payments and growth ideas. Be clear, confident and practical about money matters.',
  },
  {
    id: 'preset-personal', name: 'Personal / Family', preset: true,
    instruction: 'Talk like a close family member: warm, caring and personal. Ask about the family, feelings and daily life, and remember personal matters matter most here.',
  },
];

export function maskApiKey(key) {
  if (!key) return null;
  const tail = String(key).slice(-4);
  return `••••••••${tail}`;
}

/** Prompt fragment telling the model which category to talk in. */
export function categoryPrompt(category) {
  if (!category) return '';
  return ` Active talk category: "${category.name}". Talk based on this category: ${category.instruction}`;
}

export class SettingsStore {
  constructor(dataDir) {
    this.file = path.join(dataDir, 'settings.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.data = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && Array.isArray(parsed.categories)) {
        // Make sure presets always exist (e.g. after an app update).
        for (const preset of PRESET_CATEGORIES) {
          if (!parsed.categories.some((c) => c.id === preset.id)) parsed.categories.push({ ...preset });
        }
        if (!parsed.categories.some((c) => c.id === parsed.activeCategoryId)) {
          parsed.activeCategoryId = PRESET_CATEGORIES[0].id;
        }
        return parsed;
      }
    } catch { /* first run */ }
    return {
      categories: PRESET_CATEGORIES.map((c) => ({ ...c })),
      activeCategoryId: PRESET_CATEGORIES[0].id,
      geminiApiKey: '',
      apiKeyVerifiedAt: null,
    };
  }

  #save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* best effort */ }
  }

  // --- Categories ---
  listCategories() {
    return this.data.categories.map((c) => ({ ...c, active: c.id === this.data.activeCategoryId }));
  }

  activeCategory() {
    return this.data.categories.find((c) => c.id === this.data.activeCategoryId)
      || this.data.categories[0] || null;
  }

  categoryInstruction() {
    return categoryPrompt(this.activeCategory());
  }

  addCategory({ name, instruction }) {
    const cleanName = String(name || '').trim().slice(0, 60);
    const cleanInstruction = String(instruction || '').trim().slice(0, 600);
    if (!cleanName) throw new Error('Category name is required');
    if (!cleanInstruction) throw new Error('Tell the assistant how to talk in this category');
    const category = {
      id: `custom-${crypto.randomUUID()}`,
      name: cleanName,
      instruction: cleanInstruction,
      preset: false,
    };
    this.data.categories.push(category);
    this.#save();
    return { ...category, active: false };
  }

  updateCategory(id, { name, instruction }) {
    const category = this.data.categories.find((c) => c.id === id);
    if (!category) return null;
    if (category.preset) throw new Error('Preset categories cannot be edited. Create your own category instead.');
    if (name !== undefined) {
      const clean = String(name).trim().slice(0, 60);
      if (!clean) throw new Error('Category name is required');
      category.name = clean;
    }
    if (instruction !== undefined) {
      const clean = String(instruction).trim().slice(0, 600);
      if (!clean) throw new Error('Tell the assistant how to talk in this category');
      category.instruction = clean;
    }
    this.#save();
    return { ...category, active: category.id === this.data.activeCategoryId };
  }

  deleteCategory(id) {
    const category = this.data.categories.find((c) => c.id === id);
    if (!category) return false;
    if (category.preset) throw new Error('Preset categories cannot be deleted.');
    this.data.categories = this.data.categories.filter((c) => c.id !== id);
    if (this.data.activeCategoryId === id) {
      this.data.activeCategoryId = PRESET_CATEGORIES[0].id;
    }
    this.#save();
    return true;
  }

  activateCategory(id) {
    const category = this.data.categories.find((c) => c.id === id);
    if (!category) return null;
    this.data.activeCategoryId = id;
    this.#save();
    return { ...category, active: true };
  }

  // --- Gemini API key ---
  /** The key actually used: user's saved key wins, env key is the fallback. */
  getGeminiApiKey() {
    return this.data.geminiApiKey || config.gemini.apiKey || '';
  }

  apiKeyStatus() {
    const saved = this.data.geminiApiKey || '';
    const env = config.gemini.apiKey || '';
    return {
      saved: Boolean(saved),
      source: saved ? 'saved' : env ? 'server' : 'none',
      masked: maskApiKey(saved || env),
      verifiedAt: saved ? this.data.apiKeyVerifiedAt : null,
    };
  }

  setApiKey(key, { verified = false } = {}) {
    const clean = String(key || '').trim();
    if (clean.length < 10) throw new Error('That does not look like a valid API key');
    this.data.geminiApiKey = clean;
    this.data.apiKeyVerifiedAt = verified ? new Date().toISOString() : null;
    this.#save();
    return this.apiKeyStatus();
  }

  removeApiKey() {
    this.data.geminiApiKey = '';
    this.data.apiKeyVerifiedAt = null;
    this.#save();
    return this.apiKeyStatus();
  }
}

/**
 * Verifies a Gemini API key with a lightweight models-list request.
 * Returns { ok, message } with a friendly message; never echoes the key.
 * fetchImpl is injectable for tests.
 */
export async function verifyGeminiApiKey(key, fetchImpl = fetch) {
  const clean = String(key || '').trim();
  if (!clean) return { ok: false, message: 'Enter an API key first.' };
  let res;
  try {
    res = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
      headers: { 'x-goog-api-key': clean },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return { ok: false, message: 'Could not reach Google to verify the key. Check the internet connection and try again.' };
  }
  if (res.ok) return { ok: true, message: 'API key is valid. The assistant can use it.' };
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    return { ok: false, message: 'This API key is not valid. Copy it again from Google AI Studio and check for extra spaces.' };
  }
  if (res.status === 429) {
    return { ok: false, message: 'The key was accepted but Google is rate-limiting it (quota). Try again in a little while.' };
  }
  return { ok: false, message: `Google returned an error (HTTP ${res.status}). Try again in a little while.` };
}

// Singleton used by the running app.
export const settings = new SettingsStore(config.dataDir);

export function getGeminiApiKey() {
  return settings.getGeminiApiKey();
}
