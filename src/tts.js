import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from './config.js';
import { getGeminiApiKey } from './settings.js';

function run(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${(stderr || err.message || '').toString().trim().slice(0, 300)}`));
      else resolve(stdout);
    });
  });
}

function runShell(command, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile('/bin/sh', ['-c', command], { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) reject(new Error(`TTS_COMMAND failed: ${(stderr || err.message || '').toString().trim().slice(0, 300)}`));
      else resolve(stdout);
    });
  });
}

/**
 * Roman Urdu ("5 baje dawa yaad dilana") read by an Urdu voice comes out with
 * an English accent. Converting to Urdu script first gives proper Urdu
 * pronunciation. Uses Google Input Tools transliteration; falls back to the
 * original text on any failure. Text already in Urdu script is left alone.
 */
export async function toUrduScript(text) {
  if (/[؀-ۿ]/.test(text)) return text;
  try {
    const url = 'https://inputtools.google.com/request?itc=ur-t-i0-und&num=1&cp=0&cs=1&ie=utf-8&oe=utf-8&text='
      + encodeURIComponent(text);
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    const data = await res.json();
    if (data?.[0] !== 'SUCCESS' || !Array.isArray(data[1])) return text;
    const converted = data[1]
      .map((segment) => segment?.[1]?.[0] || segment?.[0] || '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    return converted || text;
  } catch {
    return text;
  }
}

/** Gemini TTS is used when a key is set and provider isn't forced to edge. */
export function useGeminiTts(provider, apiKey) {
  return Boolean(apiKey) && provider !== 'edge';
}

/**
 * Gemini TTS request body. The text is a VERBATIM transcript — delivery
 * instructions must go in the speech_metadata annotation, never in text.
 */
export function buildGeminiTtsBody(text, { model, voice, style }) {
  return {
    model,
    input: [{
      type: 'user_input',
      content: [{
        type: 'text',
        text,
        annotations: [{ type: 'speech_metadata', style }],
      }],
    }],
    response_format: { type: 'audio' },
    generation_config: { speech_config: [{ voice }] },
  };
}

/** Extracts WAV bytes from a Gemini TTS response (steps or output_audio). */
export function parseGeminiTtsAudio(data) {
  let b64 = null;
  if (typeof data?.output_audio?.data === 'string') b64 = data.output_audio.data;
  if (!b64 && Array.isArray(data?.steps)) {
    for (const step of data.steps) {
      for (const item of step?.content || []) {
        if (item?.type === 'audio' && typeof item.data === 'string') b64 = item.data;
      }
    }
  }
  if (!b64) return null;
  let buf = Buffer.from(b64, 'base64');
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') return null;
  // Trim any trailing chunk (e.g. C2PA) beyond the RIFF declared size.
  const declared = buf.readUInt32LE(4) + 8;
  if (declared >= 44 && declared < buf.length) buf = buf.subarray(0, declared);
  return buf;
}

async function synthesizeGeminiTts(spoken) {
  const body = buildGeminiTtsBody(spoken, {
    model: config.tts.geminiModel,
    voice: config.tts.geminiVoice,
    style: config.tts.geminiStyle,
  });
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': getGeminiApiKey(),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.tts.geminiTimeoutMs),
  });
  if (!res.ok) {
    const detail = (await res.text().catch(() => '')).slice(0, 200);
    throw new Error(`Gemini TTS HTTP ${res.status}: ${detail}`);
  }
  const audio = parseGeminiTtsAudio(await res.json());
  if (!audio) throw new Error('Gemini TTS returned no audio');
  const out = path.join(os.tmpdir(), `wa-reminder-${crypto.randomUUID()}.wav`);
  fs.writeFileSync(out, audio);
  return out;
}

/**
 * Turns reminder text into an audio file the call player can stream (mp3/wav,
 * FFmpeg transcodes it). Tries, in order:
 *   1. TTS_COMMAND env (custom, {text} and {out} placeholders)
 *   2. Gemini TTS (voice Aoede, Urdu) when GEMINI_API_KEY is set
 *   3. edge-tts (free Microsoft neural voices, e.g. ur-PK-AsadNeural) — needs internet
 *   4. espeak-ng (offline, robotic) if installed
 * Throws with a clear reason if none works; the scheduler then falls back to a message.
 */
export async function synthesizeSpeech(text, { prefix = true } = {}) {
  const body = await toUrduScript(text);
  const spoken = prefix ? `یاد دہانی۔ ${body}` : body;
  const out = path.join(os.tmpdir(), `wa-reminder-${crypto.randomUUID()}.mp3`);
  const errors = [];

  if (config.tts.customCommand) {
    try {
      const cmd = config.tts.customCommand
        .replaceAll('{text}', JSON.stringify(spoken))
        .replaceAll('{out}', JSON.stringify(out));
      await runShell(cmd, config.tts.timeoutMs);
      if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
      errors.push('TTS_COMMAND produced no audio file');
    } catch (e) { errors.push(e.message); }
  }

  if (useGeminiTts(config.tts.provider, getGeminiApiKey())) {
    try {
      return await synthesizeGeminiTts(spoken);
    } catch (e) {
      console.error(`[tts] Gemini TTS failed, falling back to edge-tts: ${e.message}`);
      errors.push(e.message);
    }
  }

  try {
    await run(config.tts.edgeTtsBin,
      ['--voice', config.tts.voice, '--text', spoken, '--write-media', out],
      config.tts.timeoutMs);
    if (fs.existsSync(out) && fs.statSync(out).size > 0) return out;
    errors.push('edge-tts produced no audio file');
  } catch (e) { errors.push(e.message); }

  const wav = out.replace(/\.mp3$/, '.wav');
  try {
    await run('espeak-ng', ['-v', 'ur', '-s', '140', '-w', wav, spoken], config.tts.timeoutMs);
    if (fs.existsSync(wav) && fs.statSync(wav).size > 0) return wav;
    errors.push('espeak-ng produced no audio file');
  } catch (e) { errors.push(e.message); }

  throw new Error(`TTS unavailable (${errors.join(' | ')})`);
}
