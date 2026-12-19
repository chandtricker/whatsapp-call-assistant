import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pcmToWav, rmsLevel, VadSegmenter,
  comfortNoiseFrame, createSilenceKeepalive, FRAME_BYTES,
} from '../src/audio.js';

function pcmChunk(amplitude, ms = 60) {
  const samples = Math.round((16000 * ms) / 1000);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(amplitude, i * 2);
  return buf;
}

test('pcmToWav writes a valid WAV header', () => {
  const pcm = pcmChunk(1000, 100);
  const wav = pcmToWav(pcm);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1);      // PCM
  assert.equal(wav.readUInt16LE(22), 1);      // mono
  assert.equal(wav.readUInt32LE(24), 16000);  // sample rate
  assert.equal(wav.readUInt16LE(34), 16);     // bits
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('rmsLevel: silence is 0, loud chunk is high', () => {
  assert.equal(rmsLevel(pcmChunk(0)), 0);
  assert.ok(rmsLevel(pcmChunk(8000)) > 7000);
});

test('VAD emits an utterance after speech + pause', () => {
  const vad = new VadSegmenter();
  let utterance = null;
  // 0.5s silence, 1s speech, then silence until the 1.0s pause triggers.
  for (let i = 0; i < 8; i++) assert.equal(vad.push(pcmChunk(0)), null);
  for (let i = 0; i < 17; i++) assert.equal(vad.push(pcmChunk(6000)), null);
  for (let i = 0; i < 25 && !utterance; i++) utterance = vad.push(pcmChunk(0));
  assert.ok(utterance, 'expected an utterance');
  const seconds = utterance.length / 32000;
  assert.ok(seconds > 1.5 && seconds < 3, `utterance ${seconds}s`);
});

test('VAD discards short noise bursts', () => {
  const vad = new VadSegmenter();
  vad.push(pcmChunk(6000)); // one 60ms burst, below min speech
  let utterance = null;
  for (let i = 0; i < 30; i++) utterance = vad.push(pcmChunk(0)) || utterance;
  assert.equal(utterance, null);
});

test('VAD caps very long utterances', () => {
  const vad = new VadSegmenter({ maxUtteranceMs: 1000 });
  let utterance = null;
  for (let i = 0; i < 40 && !utterance; i++) utterance = vad.push(pcmChunk(6000));
  assert.ok(utterance);
  assert.ok(utterance.length / 32000 <= 1.2);
});

test('comfortNoiseFrame: one 60ms frame, near-silent but non-zero', () => {
  const { buffer, seed } = comfortNoiseFrame(12345);
  assert.equal(buffer.length, FRAME_BYTES);
  let max = 0;
  let nonZero = 0;
  for (let i = 0; i < buffer.length; i += 2) {
    const v = Math.abs(buffer.readInt16LE(i));
    if (v > max) max = v;
    if (v) nonZero++;
  }
  assert.ok(max <= 8, `max amplitude ${max}`);
  assert.ok(nonZero > buffer.length / 4, 'mostly non-zero so DTX cannot suppress it');
  assert.ok(rmsLevel(buffer) < 20, 'inaudible, far below VAD threshold');
  assert.notEqual(seed, 12345);
});

test('silence keepalive streams frames at pace and stops cleanly', async () => {
  const keepalive = createSilenceKeepalive({ intervalMs: 10 });
  let bytes = 0;
  keepalive.stream.on('data', (chunk) => { bytes += chunk.length; });
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(bytes >= FRAME_BYTES * 5, `expected several frames, got ${bytes} bytes`);
  assert.equal(bytes % FRAME_BYTES, 0, 'whole frames only');
  keepalive.stop();
  assert.equal(keepalive.stopped, true);
  const atStop = bytes;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(bytes, atStop, 'no frames after stop');
  keepalive.stop(); // idempotent
});

test('silence keepalive buffering stays bounded without a consumer', async () => {
  const keepalive = createSilenceKeepalive({ intervalMs: 5 });
  // No 'data' listener: stream stays paused, ticks must skip once full.
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(
    keepalive.stream.readableLength <= FRAME_BYTES * 9,
    `buffered ${keepalive.stream.readableLength} bytes`,
  );
  keepalive.stop();
});
