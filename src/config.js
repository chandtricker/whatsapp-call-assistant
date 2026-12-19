import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Tiny .env loader (no dependency). Real environment variables win.
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

export function normalizeNumber(input) {
  if (!input) return null;
  const digits = String(input).replace(/\D/g, '').replace(/^00/, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return digits;
}

export function toJid(number) {
  const digits = normalizeNumber(number);
  return digits ? `${digits}@s.whatsapp.net` : null;
}

export const config = {
  root,
  port: Number(process.env.SERVER_PORT || process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  ownerNumber: normalizeNumber(process.env.OWNER_NUMBER || ''),
  defaultTargetNumber: normalizeNumber(process.env.DEFAULT_TARGET_NUMBER || ''),
  authDir: path.resolve(root, process.env.AUTH_DIR || 'auth'),
  dataDir: path.resolve(root, process.env.DATA_DIR || 'data'),
  schedulerIntervalMs: Number(process.env.SCHEDULER_INTERVAL_MS || 15000),
  ownerReminderType: ['message', 'call', 'both'].includes(process.env.OWNER_REMINDER_TYPE)
    ? process.env.OWNER_REMINDER_TYPE
    : 'both',
  // Two-way call mode: 'live' = Gemini Live speech-to-speech streaming
  // (fast, default when GEMINI_API_KEY set), 'pipeline' = VAD+Gemini+TTS.
  talkMode: (process.env.TALK_MODE || 'live').toLowerCase(),
  gemini: {
    apiKey: process.env.GEMINI_API_KEY || '',
    model: process.env.GEMINI_MODEL || 'gemini-4-hydrogen',
    timeoutMs: Number(process.env.GEMINI_TIMEOUT_MS || 30000),
    liveModel: process.env.GEMINI_LIVE_MODEL || 'gemini-4-live',
    liveFallbackModel: process.env.GEMINI_LIVE_FALLBACK_MODEL || 'gemini-3.8-live',
    liveVoice: process.env.GEMINI_LIVE_VOICE || 'Aoede',
  },
  tts: {
    // 'gemini' (Aoede voice, Urdu) when GEMINI_API_KEY is set, else edge-tts.
    // Set TTS_PROVIDER=edge to force edge-tts.
    provider: (process.env.TTS_PROVIDER || 'gemini').toLowerCase(),
    geminiModel: process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-lite-tts',
    geminiVoice: process.env.GEMINI_TTS_VOICE || 'Aoede',
    geminiStyle: process.env.GEMINI_TTS_STYLE
      || 'natural Pakistani Urdu accent, warm friendly conversational',
    geminiTimeoutMs: Number(process.env.GEMINI_TTS_TIMEOUT_MS || 20000),
    voice: process.env.TTS_VOICE || 'ur-PK-AsadNeural',
    edgeTtsBin: process.env.EDGE_TTS_BIN || 'edge-tts',
    // Optional full custom command; use {text} and {out} placeholders.
    customCommand: process.env.TTS_COMMAND || '',
    timeoutMs: Number(process.env.TTS_TIMEOUT_MS || 30000),
  },
};
