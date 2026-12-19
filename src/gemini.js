import { config } from './config.js';
import { settings, getGeminiApiKey } from './settings.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/interactions';

export function geminiEnabled() {
  return Boolean(getGeminiApiKey());
}

/** Extracts reply text from an Interactions API response (several shapes). */
export function parseGeminiReply(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const parts = [];
  const collect = (items) => {
    for (const item of items || []) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
      if (Array.isArray(item.content)) collect(item.content);
      else if (item.content && typeof item.content === 'object') collect([item.content]);
      if (Array.isArray(item.parts)) collect(item.parts);
    }
  };
  collect(data?.steps);
  collect(data?.outputs);
  collect(data?.candidates);
  return parts.join(' ').trim();
}

async function callGemini(input) {
  const apiKey = getGeminiApiKey();
  if (!apiKey) throw new Error('Gemini API key is not set');
  let lastError = null;
  // The model can return 503 under high demand; retry a couple of times.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, attempt * 2000));
    let res;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({ model: config.gemini.model, input }),
        signal: AbortSignal.timeout(config.gemini.timeoutMs),
      });
    } catch (e) {
      lastError = new Error(`Gemini request failed: ${e.message}`);
      continue;
    }
    const data = await res.json().catch(() => null);
    if (res.ok) {
      const reply = parseGeminiReply(data);
      if (reply) return reply;
      throw new Error('Gemini returned an empty reply');
    }
    const message = data?.error?.message || `HTTP ${res.status}`;
    lastError = new Error(`Gemini API error ${res.status}: ${String(message).slice(0, 200)}`);
    if (res.status !== 429 && res.status < 500) break; // only retry transient errors
  }
  throw lastError || new Error('Gemini request failed');
}

function historyText(history) {
  if (!history?.length) return '';
  const lines = history
    .slice(-8)
    .map((h) => `${h.role === 'assistant' ? 'Assistant' : 'User'}: ${h.text}`);
  return `\n\nConversation so far:\n${lines.join('\n')}`;
}

/**
 * Sends one spoken utterance (WAV buffer) to Gemini and returns its reply
 * in Urdu script, ready for TTS.
 */
export function buildCallPrompt(history = []) {
  return [
    'You are a friendly WhatsApp voice assistant speaking Urdu on a phone call.',
    'Listen to the user audio and reply naturally, continuing the conversation.',
    'Reply in Urdu script only (no Roman Urdu, no English), 1-2 short spoken sentences.',
    'If the user says goodbye or Allah Hafiz, reply with a warm farewell.',
    'Do not mention that you are an AI model unless asked.',
  ].join(' ') + settings.categoryInstruction() + historyText(history);
}

export async function askGemini({ history = [], audioWavBuffer }) {
  const prompt = buildCallPrompt(history);
  return callGemini([
    { type: 'text', text: prompt },
    { type: 'audio', mime_type: 'audio/wav', data: audioWavBuffer.toString('base64') },
  ]);
}

/** Text-only reply for WhatsApp chat, in Roman Urdu. */
export function buildTextPrompt(message, history = []) {
  return [
    'You are a friendly WhatsApp assistant. Reply in Roman Urdu (Urdu written in English letters),',
    'short and natural, 1-3 sentences. Do not mention that you are an AI model unless asked.',
  ].join(' ') + settings.categoryInstruction() + historyText(history) + `\n\nUser: ${message}`;
}

export async function askGeminiText(message, history = []) {
  const prompt = buildTextPrompt(message, history);
  return callGemini([{ type: 'text', text: prompt }]);
}
