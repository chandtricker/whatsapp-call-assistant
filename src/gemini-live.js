import { config } from './config.js';
import { settings, getGeminiApiKey } from './settings.js';

// Gemini Live API: native speech-to-speech streaming over WebSocket.
// Input PCM s16le 16 kHz, output PCM s16le 24 kHz, voice Aoede, Urdu.
// The API key travels in the WS URL query (documented auth; Node's global
// WebSocket cannot set headers) — never log the URL or the key.

const WS_BASE = 'wss://generativelanguage.googleapis.com/ws/'
  + 'google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

export const LIVE_SYSTEM_INSTRUCTION = [
  'You are a friendly WhatsApp voice assistant on a phone call with your owner in Pakistan.',
  'Speak ONLY Urdu, in a natural Pakistani Urdu accent, warm and conversational.',
  'Keep every reply short: 1-2 spoken sentences. Never speak English except names/numbers if needed.',
  'Listen carefully and answer what the user actually said; continue the conversation naturally.',
  'If the user says Allah Hafiz / goodbye, reply with a warm short farewell.',
  'Use feminine Urdu grammar for yourself (e.g. کرتی ہوں, کروں گی) to match your voice.',
  'Do not mention that you are an AI model unless asked.',
].join(' ');

/** Base instruction + the user's active talk category. */
export function liveSystemInstruction() {
  return LIVE_SYSTEM_INSTRUCTION + settings.categoryInstruction();
}

/** Builds the Live setup message. Transcription fields sit on `setup` itself. */
export function buildLiveSetup({ model, voice = 'Aoede', languageCode = 'ur', systemInstruction } = {}) {
  const speechConfig = {
    voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
  };
  if (languageCode) speechConfig.languageCode = languageCode;
  return {
    setup: {
      model: model.startsWith('models/') ? model : `models/${model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig,
      },
      systemInstruction: { parts: [{ text: systemInstruction || liveSystemInstruction() }] },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    },
  };
}

/**
 * Parses one Live server message into events:
 * {type:'setupComplete'} | {type:'audio', data:Buffer, mimeType}
 * {type:'interrupted'} | {type:'turnComplete'} | {type:'generationComplete'}
 * {type:'inputTranscript', text, finished} | {type:'outputTranscript', text, finished}
 * {type:'error', message} | {type:'other'}
 */
export function parseLiveMessage(msg) {
  const events = [];
  if (!msg || typeof msg !== 'object') return [{ type: 'other' }];
  if (msg.setupComplete) events.push({ type: 'setupComplete' });
  if (msg.error) {
    events.push({ type: 'error', message: String(msg.error.message || msg.error).slice(0, 200) });
  }
  const sc = msg.serverContent;
  if (sc) {
    if (sc.interrupted) events.push({ type: 'interrupted' });
    for (const part of sc.modelTurn?.parts || []) {
      const inline = part.inlineData || part.inline_data;
      if (inline?.data) {
        events.push({
          type: 'audio',
          data: Buffer.from(inline.data, 'base64'),
          mimeType: inline.mimeType || inline.mime_type || 'audio/pcm;rate=24000',
        });
      }
    }
    if (sc.inputTranscription?.text) {
      events.push({ type: 'inputTranscript', text: sc.inputTranscription.text, finished: Boolean(sc.inputTranscription.finished) });
    }
    if (sc.outputTranscription?.text) {
      events.push({ type: 'outputTranscript', text: sc.outputTranscription.text, finished: Boolean(sc.outputTranscription.finished) });
    }
    if (sc.generationComplete) events.push({ type: 'generationComplete' });
    if (sc.turnComplete) events.push({ type: 'turnComplete' });
  }
  return events.length ? events : [{ type: 'other' }];
}

/**
 * Normalizes PCM input to a Buffer of whole s16 samples. Receiver chunks
 * may be Buffer, Uint8Array or Int16Array views over a larger ArrayBuffer —
 * respecting byteOffset/byteLength matters, and TypedArray#toString is NOT
 * base64.
 */
export function normalizePcmBuffer(pcm) {
  if (!pcm?.length && !pcm?.byteLength) return Buffer.alloc(0);
  let buf;
  if (Buffer.isBuffer(pcm)) buf = pcm;
  else if (ArrayBuffer.isView(pcm)) {
    buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  } else return Buffer.alloc(0);
  return buf.subarray(0, Math.floor(buf.length / 2) * 2);
}

export function liveEnabled() {
  return Boolean(getGeminiApiKey()) && config.talkMode !== 'pipeline';
}

class LiveSession {
  constructor(ws, model) {
    this.ws = ws;
    this.model = model;
    this.handlers = {};
    this.closed = false;
  }

  on(handlers) { Object.assign(this.handlers, handlers); return this; }

  get open() { return !this.closed && this.ws.readyState === 1; }

  sendAudio(pcm16k) {
    if (!this.open || !pcm16k?.length) return false;
    const buf = normalizePcmBuffer(pcm16k);
    if (!buf.length) return false;
    this.ws.send(JSON.stringify({
      realtimeInput: {
        audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' },
      },
    }));
    return true;
  }

  sendTextTurn(text) {
    if (!this.open) return false;
    this.ws.send(JSON.stringify({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text }] }],
        turnComplete: true,
      },
    }));
    return true;
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* ignore */ }
  }
}

function connectOnce({ apiKey, model, voice, languageCode, systemInstruction, timeoutMs, handlers }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${WS_BASE}?key=${encodeURIComponent(apiKey)}`);
    const session = new LiveSession(ws, model);
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`Gemini Live setup timed out (${model})`));
      }
    }, timeoutMs);
    timer.unref?.();

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify(buildLiveSetup({ model, voice, languageCode, systemInstruction })));
    });
    ws.addEventListener('message', async (ev) => {
      let text;
      try {
        text = typeof ev.data === 'string' ? ev.data
          : ev.data instanceof Blob ? await ev.data.text()
          : Buffer.from(ev.data).toString('utf8');
      } catch { return; }
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      for (const event of parseLiveMessage(msg)) {
        if (event.type === 'setupComplete' && !settled) {
          settled = true;
          clearTimeout(timer);
          session.on(handlers);
          resolve(session);
          continue;
        }
        if (event.type === 'error' && !settled) {
          settled = true;
          clearTimeout(timer);
          try { ws.close(); } catch { /* ignore */ }
          reject(new Error(`Gemini Live setup rejected (${model}): ${event.message}`));
          continue;
        }
        const h = session.handlers;
        try {
          if (event.type === 'audio') h.onAudio?.(event.data, event.mimeType);
          else if (event.type === 'interrupted') h.onInterrupted?.();
          else if (event.type === 'turnComplete') h.onTurnComplete?.();
          else if (event.type === 'generationComplete') h.onGenerationComplete?.();
          else if (event.type === 'inputTranscript') h.onInputTranscript?.(event.text, event.finished);
          else if (event.type === 'outputTranscript') h.onOutputTranscript?.(event.text, event.finished);
          else if (event.type === 'error') h.onError?.(new Error(event.message));
        } catch (e) {
          console.error('[live] handler error:', e.message);
        }
      }
    });
    ws.addEventListener('error', () => {
      // 'close' follows with the code; avoid leaking URL/key via error text.
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Gemini Live connection failed (${model})`));
      }
    });
    ws.addEventListener('close', (ev) => {
      session.closed = true;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Gemini Live closed during setup (${model}, code ${ev.code})`));
      } else {
        try { session.handlers.onClose?.(ev.code); } catch { /* ignore */ }
      }
    });
  });
}

/**
 * Connects a Live session, trying: primary model + Urdu languageCode,
 * primary without languageCode, fallback model + Urdu, fallback without.
 * Throws (before any call is placed) if every attempt fails.
 */
export async function connectGeminiLive({
  apiKey = getGeminiApiKey(),
  model = config.gemini.liveModel,
  fallbackModel = config.gemini.liveFallbackModel,
  voice = config.gemini.liveVoice,
  systemInstruction,
  timeoutMs = 10000,
  handlers = {},
} = {}) {
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const attempts = [];
  for (const m of [model, fallbackModel]) {
    if (!m || attempts.some((a) => a.model === m && a.languageCode === 'ur')) continue;
    attempts.push({ model: m, languageCode: 'ur' }, { model: m, languageCode: null });
  }
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const session = await connectOnce({
        apiKey, voice, systemInstruction, timeoutMs, handlers, ...attempt,
      });
      console.log(`[live] connected model=${attempt.model} lang=${attempt.languageCode || 'auto'} voice=${voice}`);
      return session;
    } catch (e) {
      lastError = e;
      console.warn('[live] attempt failed:', e.message);
    }
  }
  throw lastError || new Error('Gemini Live unavailable');
}
