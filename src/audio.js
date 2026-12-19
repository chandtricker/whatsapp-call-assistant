// Helpers for call audio: PCM is s16le, mono, 16 kHz (baileys-voip boundary).
import { Readable } from 'node:stream';

export const SAMPLE_RATE = 16000;
export const FRAME_MS = 60; // baileys-voip pulls one 60 ms frame at a time
export const FRAME_BYTES = (SAMPLE_RATE * FRAME_MS / 1000) * 2; // 1920

/** Wraps raw s16le mono PCM in a WAV container (in memory). */
export function pcmToWav(pcm, sampleRate = SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);          // fmt chunk size
  header.writeUInt16LE(1, 20);           // PCM
  header.writeUInt16LE(1, 22);           // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32);           // block align
  header.writeUInt16LE(16, 34);          // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Root-mean-square level of an s16le PCM chunk (0..32767). */
export function rmsLevel(chunk) {
  const samples = Math.floor(chunk.length / 2);
  if (!samples) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = chunk.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

function chunkMs(chunk, sampleRate) {
  return (Math.floor(chunk.length / 2) / sampleRate) * 1000;
}

/**
 * Simple energy VAD segmenter. Feed PCM chunks with push(); it returns a
 * complete utterance Buffer when the speaker pauses, or null while still
 * listening. A short pre-roll is kept so the first syllable is not clipped.
 */
export class VadSegmenter {
  constructor({
    sampleRate = SAMPLE_RATE,
    threshold = 450,
    silenceMs = 1000,
    minSpeechMs = 400,
    maxUtteranceMs = 20000,
    preRollMs = 300,
  } = {}) {
    this.sampleRate = sampleRate;
    this.threshold = threshold;
    this.silenceMs = silenceMs;
    this.minSpeechMs = minSpeechMs;
    this.maxUtteranceMs = maxUtteranceMs;
    this.preRollMs = preRollMs;
    this.reset();
  }

  reset() {
    this.chunks = [];
    this.preRoll = [];
    this.preRollTotalMs = 0;
    this.inSpeech = false;
    this.speechMs = 0;
    this.silenceTotalMs = 0;
    this.totalMs = 0;
  }

  /** Returns an utterance Buffer when one completes, otherwise null. */
  push(chunk) {
    if (!chunk?.length) return null;
    const dur = chunkMs(chunk, this.sampleRate);
    const loud = rmsLevel(chunk) >= this.threshold;

    if (!this.inSpeech) {
      if (!loud) {
        this.preRoll.push(chunk);
        this.preRollTotalMs += dur;
        while (this.preRollTotalMs > this.preRollMs && this.preRoll.length > 1) {
          this.preRollTotalMs -= chunkMs(this.preRoll[0], this.sampleRate);
          this.preRoll.shift();
        }
        return null;
      }
      this.inSpeech = true;
      this.chunks = [...this.preRoll, chunk];
      this.totalMs = this.preRollTotalMs + dur;
      this.speechMs = dur;
      this.silenceTotalMs = 0;
      this.preRoll = [];
      this.preRollTotalMs = 0;
      return null;
    }

    this.chunks.push(chunk);
    this.totalMs += dur;
    if (loud) {
      this.speechMs += dur;
      this.silenceTotalMs = 0;
    } else {
      this.silenceTotalMs += dur;
    }

    if (this.totalMs >= this.maxUtteranceMs) return this.#emit();
    if (this.silenceTotalMs >= this.silenceMs) {
      if (this.speechMs >= this.minSpeechMs) return this.#emit();
      this.reset(); // too short: probably a noise burst, discard
    }
    return null;
  }

  /** Force-emit any buffered speech (e.g. call ending). */
  flush() {
    if (this.inSpeech && this.speechMs >= this.minSpeechMs) return this.#emit();
    this.reset();
    return null;
  }

  #emit() {
    const utterance = Buffer.concat(this.chunks);
    this.reset();
    return utterance;
  }
}

/**
 * One 60 ms frame of near-silent comfort noise (amplitude ~±8 of 32767,
 * inaudible). Non-zero on purpose: pure digital silence can be suppressed
 * by DTX in the Opus/relay path, which would defeat the keepalive.
 * Deterministic LCG so it is cheap and unit-testable.
 */
export function comfortNoiseFrame(seed = 1, amplitude = 8) {
  const buf = Buffer.alloc(FRAME_BYTES);
  let state = seed >>> 0 || 1;
  const span = amplitude * 2 + 1;
  for (let i = 0; i < FRAME_BYTES; i += 2) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf.writeInt16LE(((state >>> 16) % span) - amplitude, i);
  }
  return { buffer: buf, seed: state };
}

/**
 * Endless real-time-paced comfort-noise stream. While a call is Active but
 * the assistant is listening/thinking, playing this through the AudioPlayer
 * keeps RTP frames flowing so the peer phone does not show "reconnecting"
 * during the gaps between spoken turns.
 *
 * Frames are pushed on an interval at real-time pace (never burst), and a
 * tick is skipped if the consumer falls behind, so buffering stays bounded
 * (~8 frames max). Call stop() when speech starts or the call ends.
 */
export function createSilenceKeepalive({ amplitude = 8, intervalMs = FRAME_MS } = {}) {
  const stream = new Readable({
    highWaterMark: FRAME_BYTES * 4,
    read() {},
  });
  let seed = 0x2545f491;
  let stopped = false;
  const pushFrame = () => {
    if (stopped || stream.destroyed) return;
    if (stream.readableLength > FRAME_BYTES * 8) return; // consumer behind: skip, stay bounded
    const frame = comfortNoiseFrame(seed, amplitude);
    seed = frame.seed;
    stream.push(frame.buffer);
  };
  // Small pre-roll so the player leaves Buffering immediately.
  pushFrame(); pushFrame(); pushFrame();
  const timer = setInterval(pushFrame, intervalMs);
  timer.unref?.();
  return {
    stream,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      stream.destroy();
    },
    get stopped() { return stopped; },
  };
}

/**
 * Resamples s16le mono PCM between sample rates (linear interpolation).
 * Gemini Live speaks 24 kHz; baileys-voip wants 16 kHz.
 */
export function resamplePcm16(pcm, fromRate, toRate) {
  const inSamples = Math.floor(pcm.length / 2);
  if (!inSamples || fromRate === toRate) return Buffer.from(pcm.subarray(0, inSamples * 2));
  const outSamples = Math.max(1, Math.floor(inSamples * toRate / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outSamples; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = pcm.readInt16LE(idx * 2);
    const b = idx + 1 < inSamples ? pcm.readInt16LE((idx + 1) * 2) : a;
    out.writeInt16LE(Math.round(a + (b - a) * frac), i * 2);
  }
  return out;
}

/**
 * Stateful streaming resampler: keeps fractional phase + last sample across
 * chunks so streamed audio does not click at chunk boundaries.
 */
export class PcmResampler {
  constructor(fromRate = 24000, toRate = SAMPLE_RATE) {
    this.ratio = fromRate / toRate;
    this.phase = 0;      // fractional input position carried over
    this.lastSample = 0; // final sample of previous chunk
    this.hasLast = false;
  }

  push(pcm) {
    const inSamples = Math.floor(pcm.length / 2);
    if (!inSamples) return Buffer.alloc(0);
    const sampleAt = (i) => (i < 0 ? this.lastSample : pcm.readInt16LE(i * 2));
    const out = [];
    let pos = this.phase;
    while (pos < inSamples) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = sampleAt(idx);
      const b = idx + 1 < inSamples ? sampleAt(idx + 1) : a;
      out.push(Math.round(a + (b - a) * frac));
      pos += this.ratio;
    }
    this.phase = pos - inSamples;
    this.lastSample = sampleAt(inSamples - 1);
    this.hasLast = true;
    const buf = Buffer.alloc(out.length * 2);
    out.forEach((v, i) => buf.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2));
    return buf;
  }

  reset() { this.phase = 0; this.lastSample = 0; this.hasLast = false; }
}

/**
 * Single paced output stream for a whole live call: emits one 60 ms frame
 * every 60 ms into the AudioPlayer — queued speech frames when available,
 * near-silent comfort noise otherwise (keeps RTP flowing, no
 * "reconnecting"). Speech is enqueued as 16 kHz PCM buffers of any size.
 */
export class PacedFrameQueue {
  constructor({ amplitude = 8, intervalMs = FRAME_MS } = {}) {
    this.amplitude = amplitude;
    this.intervalMs = intervalMs;
    this.queue = Buffer.alloc(0);
    this.seed = 0x2545f491;
    this.stopped = false;
    this.lastSpeechFrameAt = 0;
    this.lastEnqueueAt = 0;
    this.padPartial = false;
    this.speechFramesEmitted = 0;
    this.stream = new Readable({ highWaterMark: FRAME_BYTES * 4, read() {} });
    // Pre-roll so the player leaves Buffering immediately.
    this.#tick(); this.#tick(); this.#tick();
    this.timer = setInterval(() => this.#tick(), intervalMs);
    this.timer.unref?.();
  }

  /** Queue 16 kHz speech PCM for paced playback. */
  enqueue(pcm) {
    if (this.stopped || !pcm?.length) return;
    const even = pcm.subarray(0, Math.floor(pcm.length / 2) * 2);
    this.queue = this.queue.length ? Buffer.concat([this.queue, even]) : Buffer.from(even);
    this.lastEnqueueAt = Date.now();
  }

  /** Drop queued speech immediately (model interrupted / barge-in). */
  flush() { this.queue = Buffer.alloc(0); this.padPartial = false; }

  /**
   * Mark end of a spoken turn: the trailing partial frame (speech length is
   * almost never an exact frame multiple) must be padded and played out.
   * Without this the remainder sits in the queue forever, isSpeaking()
   * never clears, and the echo gate stays shut — user speech never reaches
   * Gemini Live and no reply ever comes.
   */
  flushPartial() { this.padPartial = true; }

  get queuedBytes() { return this.queue.length; }
  get queuedMs() { return (this.queue.length / 2 / SAMPLE_RATE) * 1000; }

  /** True while speech is queued/playing or within the echo tail after it. */
  isSpeaking(tailMs = 250) {
    return this.queue.length > 0 || (Date.now() - this.lastSpeechFrameAt < tailMs && this.lastSpeechFrameAt > 0);
  }

  #tick() {
    if (this.stopped || this.stream.destroyed) return;
    if (this.stream.readableLength > FRAME_BYTES * 8) return; // consumer behind
    if (this.queue.length >= FRAME_BYTES) {
      const frame = this.queue.subarray(0, FRAME_BYTES);
      this.queue = this.queue.subarray(FRAME_BYTES);
      this.lastSpeechFrameAt = Date.now();
      this.speechFramesEmitted += 1;
      this.stream.push(Buffer.from(frame));
    } else if (this.queue.length > 0
        && (this.padPartial || Date.now() - this.lastEnqueueAt > 150)) {
      // Trailing partial frame: pad with comfort noise and play it out so
      // the queue fully drains and isSpeaking()/echo gate clear. The 150 ms
      // grace avoids padding mid-stream between arriving chunks.
      const noise = comfortNoiseFrame(this.seed, this.amplitude);
      this.seed = noise.seed;
      const frame = Buffer.concat([
        this.queue, noise.buffer.subarray(0, FRAME_BYTES - this.queue.length),
      ]);
      this.queue = Buffer.alloc(0);
      this.padPartial = false;
      this.lastSpeechFrameAt = Date.now();
      this.speechFramesEmitted += 1;
      this.stream.push(frame);
    } else {
      const frame = comfortNoiseFrame(this.seed, this.amplitude);
      this.seed = frame.seed;
      this.stream.push(frame.buffer);
    }
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    this.queue = Buffer.alloc(0);
    this.stream.destroy();
  }
}
