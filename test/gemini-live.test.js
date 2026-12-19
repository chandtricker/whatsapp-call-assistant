import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLiveSetup, parseLiveMessage, normalizePcmBuffer } from '../src/gemini-live.js';
import {
  resamplePcm16, PcmResampler, PacedFrameQueue, FRAME_BYTES, rmsLevel,
} from '../src/audio.js';

function pcm(samples) {
  const buf = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => buf.writeInt16LE(v, i * 2));
  return buf;
}

test('live setup: Aoede voice, Urdu language, transcription on setup', () => {
  const msg = buildLiveSetup({ model: 'gemini-4-live', voice: 'Aoede', languageCode: 'ur' });
  assert.equal(msg.setup.model, 'models/gemini-4-live');
  assert.deepEqual(msg.setup.generationConfig.responseModalities, ['AUDIO']);
  const sc = msg.setup.generationConfig.speechConfig;
  assert.equal(sc.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');
  assert.equal(sc.languageCode, 'ur');
  assert.deepEqual(msg.setup.inputAudioTranscription, {});
  assert.deepEqual(msg.setup.outputAudioTranscription, {});
  assert.equal(msg.setup.generationConfig.inputAudioTranscription, undefined);
  assert.match(msg.setup.systemInstruction.parts[0].text, /Urdu/);
  assert.equal(msg.setup.generationConfig.thinkingConfig, undefined); // fast mode
});

test('live setup without languageCode omits it', () => {
  const msg = buildLiveSetup({ model: 'models/gemini-3.8-live', languageCode: null });
  assert.equal(msg.setup.model, 'models/gemini-3.8-live');
  assert.equal(msg.setup.generationConfig.speechConfig.languageCode, undefined);
});

test('parseLiveMessage: setup, audio, transcripts, turn complete', () => {
  assert.deepEqual(parseLiveMessage({ setupComplete: {} }), [{ type: 'setupComplete' }]);
  const audio = pcm([100, -100, 200]);
  const events = parseLiveMessage({
    serverContent: {
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio.toString('base64') } }] },
      inputTranscription: { text: 'السلام علیکم', finished: true },
      outputTranscription: { text: 'وعلیکم السلام', finished: false },
      turnComplete: true,
    },
  });
  assert.equal(events[0].type, 'audio');
  assert.ok(events[0].data.equals(audio));
  assert.equal(events[1].type, 'inputTranscript');
  assert.equal(events[2].type, 'outputTranscript');
  assert.equal(events[3].type, 'turnComplete');
  assert.deepEqual(
    parseLiveMessage({ serverContent: { interrupted: true } }),
    [{ type: 'interrupted' }]);
  assert.equal(parseLiveMessage({ error: { message: 'bad' } })[0].type, 'error');
  assert.deepEqual(parseLiveMessage(null), [{ type: 'other' }]);
});

test('resamplePcm16 24k -> 16k shrinks by 2/3 and keeps level', () => {
  const input = pcm(Array.from({ length: 2400 }, (_, i) => Math.round(10000 * Math.sin(i / 10))));
  const out = resamplePcm16(input, 24000, 16000);
  assert.equal(out.length, 1600 * 2);
  assert.ok(rmsLevel(out) > 5000);
  // constant signal stays constant
  const flat = resamplePcm16(pcm(new Array(240).fill(5000)), 24000, 16000);
  for (let i = 0; i < flat.length; i += 2) assert.equal(flat.readInt16LE(i), 5000);
});

test('PcmResampler streaming matches one-shot length approx', () => {
  const input = pcm(Array.from({ length: 4800 }, (_, i) => Math.round(8000 * Math.sin(i / 8))));
  const r = new PcmResampler(24000, 16000);
  let total = 0;
  for (let off = 0; off < input.length; off += 960) {
    total += r.push(input.subarray(off, off + 960)).length;
  }
  assert.ok(Math.abs(total - 3200 * 2) <= 4, `total=${total}`);
});

test('PacedFrameQueue emits speech frames then comfort noise, flush drops speech', async () => {
  const q = new PacedFrameQueue({ intervalMs: 10 });
  const frames = [];
  q.stream.on('data', (f) => frames.push(f));
  const speech = Buffer.alloc(FRAME_BYTES * 2, 0x10); // loud-ish constant
  q.enqueue(speech);
  assert.equal(q.queuedBytes, FRAME_BYTES * 2);
  assert.ok(q.isSpeaking());
  await new Promise((r) => setTimeout(r, 90));
  q.stop();
  assert.ok(frames.length >= 5, `frames=${frames.length}`);
  assert.ok(frames.every((f) => f.length === FRAME_BYTES));
  const speechFrames = frames.filter((f) => rmsLevel(f) > 1000);
  assert.equal(speechFrames.length, 2);
  const noiseFrames = frames.filter((f) => rmsLevel(f) <= 1000);
  assert.ok(noiseFrames.length >= 3); // keepalive fill before/after speech
  assert.ok(noiseFrames.every((f) => rmsLevel(f) < 20)); // inaudible

  const q2 = new PacedFrameQueue({ intervalMs: 10 });
  q2.enqueue(Buffer.alloc(FRAME_BYTES * 5, 0x10));
  q2.flush();
  assert.equal(q2.queuedBytes, 0);
  q2.stop();
});

test('PacedFrameQueue flushPartial pads trailing partial frame', async () => {
  const q = new PacedFrameQueue({ intervalMs: 10 });
  q.stream.on('data', () => {});
  q.enqueue(Buffer.alloc(1000, 0x10));
  q.flushPartial();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(q.queuedBytes, 0);
  assert.equal(q.isSpeaking(0), false);
  q.stop();
});

test('PacedFrameQueue: non-frame-multiple speech fully drains, gate clears', async () => {
  // Regression: greeting audio length is not a frame multiple; the trailing
  // remainder used to stick in the queue, isSpeaking() stayed true forever,
  // the echo gate never opened and user speech never reached Gemini Live.
  const q = new PacedFrameQueue({ intervalMs: 10 });
  const frames = [];
  q.stream.on('data', (f) => frames.push(f));
  q.enqueue(Buffer.alloc(FRAME_BYTES * 3 + 500, 0x10));
  q.flushPartial(); // turnComplete with a large queue still pending
  assert.ok(q.isSpeaking(0));
  const deadline = Date.now() + 2000;
  while (q.isSpeaking(0) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(q.queuedBytes, 0);
  assert.equal(q.isSpeaking(0), false, 'echo gate must clear after speech');
  const speechFrames = frames.filter((f) => rmsLevel(f) > 100);
  assert.equal(speechFrames.length, 4); // 3 full + 1 padded partial
  q.stop();
});

test('PacedFrameQueue: partial remainder drains even without flushPartial', async () => {
  const q = new PacedFrameQueue({ intervalMs: 10 });
  q.stream.on('data', () => {});
  q.enqueue(Buffer.alloc(FRAME_BYTES + 300, 0x10));
  const deadline = Date.now() + 2000;
  while (q.isSpeaking(0) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(q.queuedBytes, 0);
  assert.equal(q.isSpeaking(0), false);
  q.stop();
});

test('normalizePcmBuffer handles views with byteOffset and odd lengths', () => {
  const backing = Buffer.alloc(16, 0x7f);
  const view = new Int16Array(backing.buffer, backing.byteOffset + 4, 4);
  view.set([1000, -1000, 2000, -2000]);
  const out = normalizePcmBuffer(view);
  assert.equal(out.length, 8);
  assert.equal(out.readInt16LE(0), 1000);
  assert.equal(out.readInt16LE(6), -2000);
  assert.equal(normalizePcmBuffer(Buffer.alloc(5)).length, 4); // whole samples
  assert.equal(normalizePcmBuffer(null).length, 0);
});
