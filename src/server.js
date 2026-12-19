import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { config, normalizeNumber } from './config.js';
import { ReminderStore } from './store.js';
import { WhatsAppAssistant } from './whatsapp.js';
import { Scheduler } from './scheduler.js';
import { synthesizeSpeech } from './tts.js';
import { geminiEnabled } from './gemini.js';
import { connectGeminiLive } from './gemini-live.js';
import { PacedFrameQueue, FRAME_BYTES } from './audio.js';
import { settings, verifyGeminiApiKey, getGeminiApiKey } from './settings.js';
import { SessionStore, SESSION_TTL_MS } from './sessions.js';

const store = new ReminderStore(config.dataDir);
const whatsapp = new WhatsAppAssistant(store);
const scheduler = new Scheduler(store, whatsapp, config.schedulerIntervalMs);

const app = express();
app.use(express.json({ limit: '64kb' }));

// --- Persistent session-cookie auth (only enforced when ADMIN_PASSWORD is
// set). Sessions live in data/sessions.json (hashed tokens, 30-day expiry)
// so a login survives browser close and server restarts; logout deletes it.
const sessions = new SessionStore(config.dataDir, { adminPassword: config.adminPassword });
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k) out[k] = decodeURIComponent(v.join('='));
  }
  return out;
}
function isAuthed(req) {
  if (!config.adminPassword) return true;
  return sessions.validate(parseCookies(req).session);
}
function sessionCookie(req, value, maxAgeSeconds) {
  // Secure only when actually on https (direct or behind the hosting
  // proxy), so plain-http local testing still works.
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const secure = req.secure || proto === 'https';
  return `session=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`
    + (secure ? '; Secure' : '');
}
function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  res.status(401).json({ error: 'Login required' });
}

app.post('/api/login', (req, res) => {
  const given = Buffer.from(String(req.body?.password || ''));
  const expected = Buffer.from(config.adminPassword);
  const ok = config.adminPassword
    && given.length === expected.length
    && crypto.timingSafeEqual(given, expected);
  if (!ok) return res.status(401).json({ error: 'Wrong password' });
  const token = sessions.create();
  res.setHeader('Set-Cookie', sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)));
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  sessions.destroy(parseCookies(req).session);
  res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
  res.json({ ok: true });
});

// Quiet session check for page load: always 200 so a logged-out visit
// produces no 401 console errors. Protected APIs still return 401.
app.get('/api/session', (req, res) => {
  res.json({ authenticated: isAuthed(req), authRequired: !!config.adminPassword });
});

app.get('/api/status', requireAuth, (req, res) => {
  res.json({
    whatsapp: whatsapp.publicStatus(),
    authRequired: !!config.adminPassword,
    serverTime: new Date().toISOString(),
  });
});

app.get('/api/reminders', requireAuth, (req, res) => {
  res.json({ reminders: store.list() });
});

app.post('/api/reminders', requireAuth, (req, res) => {
  const targetNumber = normalizeNumber(req.body?.targetNumber);
  const text = String(req.body?.text || '').trim();
  const dueAt = new Date(req.body?.dueAt);
  const type = ['message', 'call', 'both'].includes(req.body?.type) ? req.body.type : 'both';
  if (!targetNumber) return res.status(400).json({ error: 'Enter a valid target number with country code, e.g. 923001234567' });
  if (!text) return res.status(400).json({ error: 'Reminder text is empty' });
  if (isNaN(dueAt)) return res.status(400).json({ error: 'Choose a valid date and time' });
  if (dueAt <= new Date()) return res.status(400).json({ error: 'That time has already passed. Choose a future time.' });
  const reminder = store.add({ targetNumber, text, dueAt, type });
  res.status(201).json({ reminder });
});

app.delete('/api/reminders/:id', requireAuth, (req, res) => {
  if (!store.remove(req.params.id)) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

app.post('/api/test/message', requireAuth, async (req, res) => {
  const targetNumber = normalizeNumber(req.body?.targetNumber);
  if (!targetNumber) return res.status(400).json({ error: 'Enter a valid number with country code' });
  try {
    await whatsapp.sendText(targetNumber,
      String(req.body?.text || 'Assalam o alaikum! Ye WhatsApp Assistant ka test message hai. ✅'));
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

app.post('/api/test/call', requireAuth, async (req, res) => {
  const targetNumber = normalizeNumber(req.body?.targetNumber);
  if (!targetNumber) return res.status(400).json({ error: 'Enter a valid number with country code' });
  let audioPath = null;
  try {
    const text = String(req.body?.text || 'Ye WhatsApp Assistant ki test call hai.');
    audioPath = await synthesizeSpeech(text);
    if (geminiEnabled()) {
      const result = await whatsapp.callConversation(targetNumber, text, { openingAudioPath: audioPath });
      res.json({ ok: true, ...result });
    } else {
      await whatsapp.callAndPlay(targetNumber, audioPath);
      res.json({ ok: true, mode: 'play' });
    }
  } catch (e) {
    res.status(502).json({ error: e.message });
  } finally {
    if (audioPath) fs.rm(audioPath, { force: true }, () => {});
  }
});

app.post('/api/test/voice-note', requireAuth, async (req, res) => {
  const targetNumber = normalizeNumber(req.body?.targetNumber);
  if (!targetNumber) return res.status(400).json({ error: 'Enter a valid number with country code' });
  let audioPath = null;
  try {
    audioPath = await synthesizeSpeech(
      String(req.body?.text || 'Ye WhatsApp Assistant ka voice note hai.'));
    await whatsapp.sendVoiceNote(targetNumber, audioPath);
    res.json({ ok: true });
  } catch (e) {
    res.status(502).json({ error: e.message });
  } finally {
    if (audioPath) fs.rm(audioPath, { force: true }, () => {});
  }
});

// Admin-only Gemini Live latency check (no WhatsApp call): connects, sends a
// greeting turn, then streams a synthesized Urdu utterance and measures
// time-to-first-audio for both. Useful where outbound WS is blocked locally.
app.post('/api/test/live-check', requireAuth, async (req, res) => {
  if (!geminiEnabled()) return res.status(400).json({ error: 'Gemini API key is not set. Add it on the API Key page.' });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let firstAudioAt = 0;
  let audioBytes = 0;
  let inputTranscript = '';
  let outputTranscript = '';
  let turnWaiter = null;
  let session = null;
  let utterancePath = null;
  try {
    const tConnect = Date.now();
    session = await connectGeminiLive({
      handlers: {
        onAudio: (pcm) => { if (!firstAudioAt) firstAudioAt = Date.now(); audioBytes += pcm.length; },
        onTurnComplete: () => turnWaiter?.(),
        onInputTranscript: (t) => { inputTranscript += t; },
        onOutputTranscript: (t) => { outputTranscript += t; },
      },
    });
    const connectMs = Date.now() - tConnect;
    const waitTurn = async (ms) => {
      await Promise.race([new Promise((r) => { turnWaiter = r; }), sleep(ms)]);
      turnWaiter = null;
    };

    let t0 = Date.now(); firstAudioAt = 0; audioBytes = 0; outputTranscript = '';
    session.sendTextTurn('The call just connected. Say exactly this to the user in Urdu, warmly, '
      + 'then listen for their reply: "السلام علیکم بھائی! میں آپ کا واٹس ایپ اسسٹنٹ ہوں۔ بتائیں، آپ کیسے ہیں؟"');
    await waitTurn(30000);
    const greeting = {
      firstAudioMs: firstAudioAt ? firstAudioAt - t0 : null,
      audioSeconds: +(audioBytes / 48000).toFixed(2),
      outputTranscript,
    };

    // Stream a synthesized Urdu utterance at real-time pace (16 kHz PCM).
    utterancePath = await synthesizeSpeech('السلام علیکم، میں ٹھیک ہوں۔ آپ سنائیں، آج کا دن کیسا گزرا؟', { prefix: false });
    const { execFile } = await import('node:child_process');
    const pcm = await new Promise((resolve, reject) => {
      execFile('ffmpeg', ['-v', 'error', '-i', utterancePath, '-ar', '16000', '-ac', '1', '-f', 's16le', '-'],
        { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 },
        (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
    firstAudioAt = 0; audioBytes = 0; inputTranscript = ''; outputTranscript = '';
    const chunkBytes = 3200; // 100 ms
    for (let off = 0; off < pcm.length; off += chunkBytes) {
      session.sendAudio(pcm.subarray(off, off + chunkBytes));
      await sleep(100);
    }
    const tEnd = Date.now();
    const silence = Buffer.alloc(chunkBytes);
    for (let i = 0; i < 15 && !firstAudioAt; i++) { session.sendAudio(silence); await sleep(100); }
    await waitTurn(30000);
    const reply = {
      firstAudioAfterInputEndMs: firstAudioAt ? firstAudioAt - tEnd : null,
      audioSeconds: +(audioBytes / 48000).toFixed(2),
      inputTranscript,
      outputTranscript,
    };
    // Simulate the call output path: non-frame-multiple speech must fully
    // drain so isSpeaking() (the echo gate) clears — regression check for
    // the stuck-gate bug where user speech never reached Gemini Live.
    const queueGateTest = await (async () => {
      const q = new PacedFrameQueue({ intervalMs: 10 });
      q.stream.on('data', () => {});
      const tQ = Date.now();
      q.enqueue(Buffer.alloc(FRAME_BYTES * 3 + 500, 0x10));
      q.flushPartial();
      while (q.isSpeaking(0) && Date.now() - tQ < 3000) await sleep(20);
      const result = { gateCleared: !q.isSpeaking(0), drainMs: Date.now() - tQ };
      q.stop();
      return result;
    })();
    res.json({ ok: true, model: session.model, connectMs, greeting, reply, queueGateTest });
  } catch (e) {
    res.status(502).json({ error: e.message });
  } finally {
    try { session?.close(); } catch { /* ignore */ }
    if (utterancePath) fs.rm(utterancePath, { force: true }, () => {});
  }
});


// --- Talk categories ---
app.get('/api/categories', requireAuth, (req, res) => {
  res.json({ categories: settings.listCategories(), activeCategoryId: settings.activeCategory()?.id });
});

app.post('/api/categories', requireAuth, (req, res) => {
  try {
    const category = settings.addCategory({
      name: req.body?.name, instruction: req.body?.instruction,
    });
    res.status(201).json({ category });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.put('/api/categories/:id', requireAuth, (req, res) => {
  try {
    const category = settings.updateCategory(req.params.id, {
      name: req.body?.name, instruction: req.body?.instruction,
    });
    if (!category) return res.status(404).json({ error: 'Category not found' });
    res.json({ category });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/categories/:id', requireAuth, (req, res) => {
  try {
    if (!settings.deleteCategory(req.params.id)) {
      return res.status(404).json({ error: 'Category not found' });
    }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post('/api/categories/:id/activate', requireAuth, (req, res) => {
  const category = settings.activateCategory(req.params.id);
  if (!category) return res.status(404).json({ error: 'Category not found' });
  res.json({ category });
});

// --- Gemini API key (masked status only; the full key never leaves) ---
app.get('/api/settings/api-key', requireAuth, (req, res) => {
  res.json({ apiKey: settings.apiKeyStatus() });
});

app.post('/api/settings/api-key/verify', requireAuth, async (req, res) => {
  const key = String(req.body?.key || '').trim() || getGeminiApiKey();
  const result = await verifyGeminiApiKey(key);
  res.json(result);
});

app.post('/api/settings/api-key', requireAuth, async (req, res) => {
  const key = String(req.body?.key || '').trim();
  if (!key) return res.status(400).json({ error: 'Enter an API key first.' });
  // Verify before saving so a wrong key never replaces a working one.
  const result = await verifyGeminiApiKey(key);
  if (!result.ok) return res.status(400).json({ error: result.message });
  try {
    const apiKey = settings.setApiKey(key, { verified: true });
    res.json({ ok: true, apiKey, message: 'API key verified and saved. The assistant will use it now.' });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.delete('/api/settings/api-key', requireAuth, (req, res) => {
  res.json({ ok: true, apiKey: settings.removeApiKey() });
});

app.post('/api/whatsapp/pairing-code', requireAuth, async (req, res) => {
  try {
    const result = await whatsapp.requestPairingCode(req.body?.phoneNumber);
    res.json({ ok: true, ...result });
  } catch (e) {
    const body = { error: e.message };
    if (e.retryAfterSeconds) body.retryAfterSeconds = e.retryAfterSeconds;
    res.status(e.statusCode || 502).json(body);
  }
});

app.post('/api/whatsapp/reset', requireAuth, async (req, res) => {
  try {
    await whatsapp.reset();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.use(express.static(path.join(config.root, 'public')));

app.listen(config.port, config.host, () => {
  console.log(`[server] dashboard: http://localhost:${config.port}`);
  if (!config.adminPassword) {
    console.warn('[server] WARNING: ADMIN_PASSWORD not set — dashboard is open to anyone who can reach it. Set it in .env before exposing this publicly.');
  }
  if (!config.ownerNumber) {
    console.warn('[server] OWNER_NUMBER not set — WhatsApp reminder commands are disabled.');
  }
  whatsapp.start();
  scheduler.start();
});
