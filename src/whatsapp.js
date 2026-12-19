import fs from 'node:fs';
import QRCode from 'qrcode';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} from 'baileys';
import { config, toJid, normalizeNumber } from './config.js';
import { parseReminderCommand, HELP_TEXT } from './parser.js';
import { synthesizeSpeech } from './tts.js';
import { askGemini, askGeminiText, geminiEnabled } from './gemini.js';
import { connectGeminiLive, liveEnabled } from './gemini-live.js';
import {
  pcmToWav, VadSegmenter, createSilenceKeepalive,
  PacedFrameQueue, PcmResampler, rmsLevel,
} from './audio.js';

// Minimal logger stub so we don't need pino as a direct dependency.
const silentLogger = {
  level: 'silent',
  child: () => silentLogger,
  trace() {}, debug() {}, info() {},
  warn: (...a) => console.warn('[baileys]', ...a),
  error: (...a) => console.error('[baileys]', ...a),
  fatal: (...a) => console.error('[baileys]', ...a),
};

/**
 * Owns the Baileys socket + (isolated) baileys-voip call manager.
 * If baileys-voip fails to load, messaging keeps working and call
 * attempts fail with a clear, stored reason.
 */

// --- Phone-number pairing-code login helpers ---
export const PAIRING_RATE_LIMIT_MS = 30000;

/** Validate an assistant number for pairing: digits with country code. */
export function validatePairingNumber(input) {
  if (!input) return null;
  const digits = String(input).replace(/\D/g, '').replace(/^00/, '');
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.startsWith('0')) return null; // country code never starts with 0
  return digits;
}

/** "ABCD1234" -> "ABCD-1234" for display. */
export function formatPairingCode(code) {
  const clean = String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/** Mask a number for logs: keep country prefix + last 4. */
export function maskNumber(digits) {
  const d = String(digits || '');
  return d.length <= 6 ? '•••' : `+${d.slice(0, 2)}•••${d.slice(-4)}`;
}

function pairingError(message, statusCode, extra = {}) {
  const e = new Error(message);
  e.statusCode = statusCode;
  Object.assign(e, extra);
  return e;
}

export class WhatsAppAssistant {
  constructor(store) {
    this.store = store;
    this.sock = null;
    this.calls = null;          // baileys-voip call manager, when available
    this.voip = null;           // baileys-voip module
    this.callError = null;      // why calls are unavailable, if they are
    this.status = 'disconnected'; // disconnected | connecting | qr | connected | logged_out
    this.qrDataUrl = null;
    this.me = null;             // linked assistant number (digits)
    this.lastError = null;
    this.reconnectTimer = null;
    this.starting = false;
    this.chatHistory = []; // owner WhatsApp chat turns for Gemini context
    this.registered = false; // creds.registered: already linked once
    this.pairingLastAt = 0;  // last pairing-code request (rate limit)
    this.pairingPending = false;
  }

  get connected() { return this.status === 'connected' && !!this.sock; }

  publicStatus() {
    return {
      status: this.status,
      qrDataUrl: this.status === 'qr' ? this.qrDataUrl : null,
      me: this.me,
      lastError: this.lastError,
      pairingAvailable: !this.connected && this.status !== 'logged_out',
      callsAvailable: !!this.calls,
      callError: this.callError,
      ownerNumber: config.ownerNumber,
      defaultTargetNumber: config.defaultTargetNumber,
    };
  }

  async start() {
    if (this.starting) return;
    this.starting = true;
    try {
      fs.mkdirSync(config.authDir, { recursive: true });
      const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
      this.registered = !!state.creds.registered;
      let version;
      try {
        ({ version } = await fetchLatestBaileysVersion());
      } catch { /* offline: Baileys falls back to its bundled version */ }

      this.status = 'connecting';
      const sock = makeWASocket({
        auth: state,
        version,
        logger: silentLogger,
        browser: ['WhatsApp Assistant MVP', 'Chrome', '1.0.0'],
        markOnlineOnConnect: false,
      });
      this.sock = sock;
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('connection.update', (u) => this.#onConnectionUpdate(u));
      sock.ev.on('messages.upsert', (u) => this.#onMessages(u).catch((e) =>
        console.error('[whatsapp] message handler error:', e.message)));
      await this.#initCalls(sock);
    } catch (e) {
      this.lastError = e.message;
      this.status = 'disconnected';
      console.error('[whatsapp] start failed:', e.message);
      this.#scheduleReconnect();
    } finally {
      this.starting = false;
    }
  }

  async #initCalls(sock) {
    try {
      this.voip = await import('baileys-voip');
      this.calls = this.voip.createCallManager(sock);
      this.callError = null;
      this.calls.on('incoming', async (offer) => {
        // MVP does not answer calls; decline politely so the phone stops ringing.
        try { await offer.reject(); } catch { /* ignore */ }
      });
    } catch (e) {
      this.calls = null;
      this.callError = `baileys-voip unavailable: ${e.message}`;
      console.error('[whatsapp]', this.callError);
    }
  }

  async #onConnectionUpdate({ connection, lastDisconnect, qr }) {
    if (qr) {
      this.status = 'qr';
      try { this.qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 }); }
      catch (e) { this.lastError = `QR render failed: ${e.message}`; }
    }
    if (connection === 'open') {
      this.status = 'connected';
      this.registered = true;
      this.qrDataUrl = null;
      this.lastError = null;
      this.me = normalizeNumber(this.sock?.user?.id?.split(':')[0] || '');
      console.log(`[whatsapp] connected as ${this.me || 'unknown'}`);
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      this.sock = null;
      this.calls = null;
      this.me = null;
      this.qrDataUrl = null;
      if (code === DisconnectReason.loggedOut) {
        this.status = 'logged_out';
        this.lastError = 'Logged out from WhatsApp. Use "Reset link" on the dashboard, then scan a fresh QR.';
        console.error('[whatsapp] logged out; not reconnecting.');
      } else {
        this.status = 'disconnected';
        this.lastError = `Connection closed (code ${code ?? 'unknown'}), reconnecting…`;
        console.warn('[whatsapp]', this.lastError);
        this.#scheduleReconnect();
      }
    }
  }

  #scheduleReconnect() {
    if (this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.start();
    }, 3000);
  }

  /** Wipe the saved session and start fresh (new QR). */
  async reset() {
    try { this.sock?.end(undefined); } catch { /* ignore */ }
    this.sock = null;
    this.calls = null;
    this.me = null;
    fs.rmSync(config.authDir, { recursive: true, force: true });
    this.registered = false;
    this.pairingLastAt = 0;
    this.status = 'disconnected';
    this.lastError = null;
    await this.start();
  }


  /**
   * Request a phone-number pairing code (alternative to QR). Only works
   * while unlinked; the user types the code into WhatsApp on the
   * assistant phone (Linked Devices > Link with phone number instead).
   */
  async requestPairingCode(phoneNumber, { now = Date.now() } = {}) {
    const digits = validatePairingNumber(phoneNumber);
    if (!digits) {
      throw pairingError(
        'Enter the assistant number with country code, e.g. 923001234567', 400);
    }
    if (this.connected || this.registered) {
      throw pairingError(
        'Already connected. Reset link first if you want to link a different number.', 409);
    }
    if (this.status === 'logged_out') {
      throw pairingError(
        'This link was logged out. Tap "Reset link" first, then request a pairing code.', 409);
    }
    if (this.pairingPending) {
      throw pairingError('A pairing code request is already in progress. Wait a few seconds.', 429,
        { retryAfterSeconds: 5 });
    }
    const waitMs = PAIRING_RATE_LIMIT_MS - (now - this.pairingLastAt);
    if (this.pairingLastAt && waitMs > 0) {
      throw pairingError(
        `Please wait ${Math.ceil(waitMs / 1000)} seconds before requesting another code.`,
        429, { retryAfterSeconds: Math.ceil(waitMs / 1000) });
    }
    // Make sure a socket is connecting (pairing needs the live connection).
    if (!this.sock) {
      await this.start();
      const deadline = Date.now() + 8000;
      while (!this.sock && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!this.sock || typeof this.sock.requestPairingCode !== 'function') {
      throw pairingError('WhatsApp is still connecting. Wait a few seconds and try again.', 503);
    }
    this.pairingPending = true;
    this.pairingLastAt = now;
    try {
      console.log(`[whatsapp] pairing code requested for ${maskNumber(digits)}`);
      const code = await Promise.race([
        this.sock.requestPairingCode(digits),
        new Promise((_, reject) => setTimeout(
          () => reject(pairingError(
            'WhatsApp did not respond in time. Check the number and try again.', 504)), 20000)),
      ]);
      if (!code) throw pairingError('WhatsApp did not return a pairing code. Try again.', 502);
      return {
        code: formatPairingCode(code),
        expiresHint: 'Enter this code in WhatsApp within a few minutes — it expires quickly.',
      };
    } catch (e) {
      if (e.statusCode) throw e;
      console.error('[whatsapp] pairing code failed:', e.message);
      throw pairingError(
        'Could not get a pairing code. Check the number (with country code) '
        + 'and that WhatsApp is installed on that phone, then try again.', 502);
    } finally {
      this.pairingPending = false;
    }
  }

  async sendText(number, text) {
    if (!this.connected) throw new Error('WhatsApp is not connected (scan the QR first)');
    const jid = toJid(number);
    if (!jid) throw new Error(`Invalid number: ${number}`);
    await this.sock.sendMessage(jid, { text });
  }

  /** Sends an audio file as a WhatsApp voice note (works over TCP, no UDP needed). */
  async sendVoiceNote(number, audioPath) {
    if (!this.connected) throw new Error('WhatsApp is not connected (scan the QR first)');
    const jid = toJid(number);
    if (!jid) throw new Error(`Invalid number: ${number}`);
    const { execFile } = await import('node:child_process');
    const oggPath = audioPath.replace(/\.[^.]+$/, '') + '-voice.ogg';
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-i', audioPath, '-c:a', 'libopus', '-b:a', '32k', oggPath],
        (err) => (err ? reject(new Error(`ffmpeg failed: ${err.message}`)) : resolve()));
    });
    try {
      await this.sock.sendMessage(jid, {
        audio: fs.readFileSync(oggPath),
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
      });
    } finally {
      fs.rm(oggPath, { force: true }, () => {});
    }
  }

  /**
   * Places a 1:1 WhatsApp voice call and plays an audio file into it,
   * then hangs up. Throws with a clear reason on any failure.
   */
  async callAndPlay(number, audioPath) {
    if (!this.connected) throw new Error('WhatsApp is not connected (scan the QR first)');
    if (!this.calls || !this.voip) throw new Error(this.callError || 'Calls unavailable');
    const jid = toJid(number);
    if (!jid) throw new Error(`Invalid number: ${number}`);
    const { createAudioPlayer, createAudioResource, entersState, CallStatus, AudioPlayerStatus } = this.voip;

    const call = await this.calls.place(jid);
    try {
      await entersState(call, CallStatus.Active, 45000);
      const player = createAudioPlayer();
      player.on('error', (e) => console.error('[call] player error:', e.message));
      call.subscribe(player);
      // Speak twice so the reminder is not missed if the first seconds are clipped.
      for (let i = 0; i < 2; i++) {
        player.play(createAudioResource(audioPath));
        await entersState(player, AudioPlayerStatus.Idle, 120000);
        if (call.status === CallStatus.Ended) break;
      }
    } finally {
      try { await call.hangup(); } catch { /* already ended */ }
    }
  }

  /**
   * Places a 1:1 WhatsApp voice call, speaks the opening line, then holds a
   * two-way Urdu conversation via Gemini: listen (energy VAD on the PCM
   * receiver stream) -> Gemini audio reply -> TTS -> play, for a few turns.
   * Returns { turns, endedBy, error? }. Throws only if the call/opening
   * itself failed, so callers can fall back to a voice note.
   */
  async callAndTalk(number, openingText, { openingAudioPath = null } = {}) {
    if (!this.connected) throw new Error('WhatsApp is not connected (scan the QR first)');
    if (!this.calls || !this.voip) throw new Error(this.callError || 'Calls unavailable');
    const jid = toJid(number);
    if (!jid) throw new Error(`Invalid number: ${number}`);
    const { createAudioPlayer, createAudioResource, entersState, CallStatus, AudioPlayerStatus, StreamType } = this.voip;

    const MAX_TURNS = 6;
    const SILENCE_TIMEOUT_MS = 15000;
    const OVERALL_CAP_MS = 3 * 60 * 1000;
    const startedAt = Date.now();
    const history = [{ role: 'assistant', text: openingText }];
    let turns = 0;
    let openingDelivered = false;

    const call = await this.calls.place(jid);
    const player = createAudioPlayer();
    player.on('error', (e) => console.error('[call] player error:', e.message));

    // Incoming audio -> VAD -> utterance queue.
    const segmenter = new VadSegmenter();
    const utterances = [];
    let utteranceWaiter = null;
    let speaking = false;
    let ignoreUntil = 0;
    let callEnded = false;
    const wake = () => { if (utteranceWaiter) { const w = utteranceWaiter; utteranceWaiter = null; w(); } };
    call.on('stateChange', (_from, to) => {
      if (to.status === CallStatus.Ended) { callEnded = true; wake(); }
    });
    const receiverStream = call.receiver.subscribe();
    receiverStream.on('data', (chunk) => {
      if (speaking || Date.now() < ignoreUntil) { segmenter.reset(); return; }
      const utterance = segmenter.push(chunk);
      if (utterance) { utterances.push(utterance); wake(); }
    });
    receiverStream.on('error', (e) => console.error('[call] receiver error:', e.message));

    const nextUtterance = async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      while (!utterances.length && !callEnded && call.status !== CallStatus.Ended) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return null;
        await Promise.race([
          new Promise((r) => { utteranceWaiter = r; }),
          new Promise((r) => setTimeout(r, remaining)),
        ]);
      }
      return utterances.shift() || null;
    };

    // Silence keepalive: while listening/thinking (VAD wait, Gemini, TTS
    // synthesis) the player would otherwise send no RTP frames for many
    // seconds and the peer phone shows "reconnecting". Playing near-silent
    // comfort noise keeps frames flowing; speakFile swaps it out for speech.
    let keepalive = null;
    const startKeepalive = () => {
      if (keepalive || callEnded || call.status === CallStatus.Ended) return;
      keepalive = createSilenceKeepalive();
      try {
        player.play(createAudioResource(keepalive.stream, { inputType: StreamType.Raw }));
      } catch (e) {
        console.error('[call] keepalive start failed:', e.message);
        keepalive.stop();
        keepalive = null;
      }
    };
    const stopKeepalive = () => {
      keepalive?.stop();
      keepalive = null;
    };

    const speakFile = async (audioPath) => {
      speaking = true;
      segmenter.reset();
      stopKeepalive();
      try {
        player.play(createAudioResource(audioPath));
        await entersState(player, AudioPlayerStatus.Idle, 120000);
      } finally {
        speaking = false;
        ignoreUntil = Date.now() + 300; // echo tail guard
        segmenter.reset();
        startKeepalive();
      }
    };
    const speakText = async (text, opts) => {
      const audioPath = await synthesizeSpeech(text, opts);
      try { await speakFile(audioPath); }
      finally { fs.rm(audioPath, { force: true }, () => {}); }
    };

    try {
      await entersState(call, CallStatus.Active, 45000);
      call.subscribe(player);
      startKeepalive(); // frames flow even while opening TTS is synthesizing

      if (openingAudioPath) await speakFile(openingAudioPath);
      else await speakText(openingText);
      openingDelivered = true;
      console.log('[call] talk: opening delivered, listening');

      while (turns < MAX_TURNS && Date.now() - startedAt < OVERALL_CAP_MS) {
        if (callEnded || call.status === CallStatus.Ended) {
          return { turns, endedBy: 'peer' };
        }
        const utterance = await nextUtterance(SILENCE_TIMEOUT_MS);
        if (!utterance) {
          if (callEnded || call.status === CallStatus.Ended) return { turns, endedBy: 'peer' };
          console.log('[call] talk: silence timeout, saying goodbye');
          await speakText('ٹھیک ہے بھائی، اللہ حافظ۔', { prefix: false }).catch(() => {});
          return { turns, endedBy: 'silence' };
        }
        turns += 1;
        console.log(`[call] talk: turn ${turns}, heard ${(utterance.length / 32000).toFixed(1)}s audio`);
        const reply = await askGemini({ history, audioWavBuffer: pcmToWav(utterance) });
        history.push({ role: 'user', text: '(user spoke in audio)' });
        history.push({ role: 'assistant', text: reply });
        console.log(`[call] talk: turn ${turns}, reply ${reply.length} chars`);
        await speakText(reply, { prefix: false });
        if (/اللہ حافظ|خدا حافظ/.test(reply)) return { turns, endedBy: 'farewell' };
      }
      await speakText('ٹھیک ہے بھائی، اللہ حافظ۔', { prefix: false }).catch(() => {});
      return { turns, endedBy: turns >= MAX_TURNS ? 'max-turns' : 'time-cap' };
    } catch (e) {
      console.error('[call] talk failed:', e.message);
      if (!openingDelivered) throw e;
      // Reminder/opening already heard: apologize briefly, don't make the
      // caller fall back to a duplicate voice note.
      if (!callEnded && call.status !== CallStatus.Ended) {
        await speakText('معذرت بھائی، کچھ مسئلہ آ گیا ہے۔ اللہ حافظ۔', { prefix: false })
          .catch(() => {});
      }
      return { turns, endedBy: 'error', error: e.message };
    } finally {
      stopKeepalive();
      try { player.stop(); } catch { /* ignore */ }
      try { receiverStream.destroy(); } catch { /* ignore */ }
      try { await call.hangup(); } catch { /* already ended */ }
    }
  }

  /**
   * Two-way conversation via Gemini Live (native speech-to-speech streaming,
   * Aoede voice, Urdu) — replies start in well under a second instead of the
   * pipeline's VAD + Gemini text + TTS chain.
   *
   * The Live session connects BEFORE dialing: if setup fails, this throws
   * before any call is placed and callConversation falls back to the
   * pipeline. Once the call is answered we never redial; a mid-call Live
   * failure apologizes (existing TTS) and hangs up.
   * Returns { turns, endedBy, mode:'live', openingDelivered, error? }.
   */
  async callAndTalkLive(number, openingText) {
    if (!this.connected) throw new Error('WhatsApp is not connected (scan the QR first)');
    if (!this.calls || !this.voip) throw new Error(this.callError || 'Calls unavailable');
    const jid = toJid(number);
    if (!jid) throw new Error(`Invalid number: ${number}`);
    const { createAudioPlayer, createAudioResource, entersState, CallStatus, AudioPlayerStatus, StreamType } = this.voip;

    const OVERALL_CAP_MS = 3 * 60 * 1000;
    const SILENCE_TIMEOUT_MS = 20000;
    const output = new PacedFrameQueue();
    const resampler = new PcmResampler(24000, 16000);

    let turns = 0;
    let openingDelivered = false;
    let openingDone = false;
    let callEnded = false;
    let liveError = null;
    let farewellHeard = false;
    let ending = false;       // goodbye requested, hang up after it plays
    let goodbyeAudioStarted = false;
    let lastUserSpeechAt = Date.now();
    let lastModelAudioAt = 0;
    let finishResolve;
    const finished = new Promise((r) => { finishResolve = r; });
    let finishReason = null;
    const finish = (reason) => {
      if (!finishReason) { finishReason = reason; finishResolve(reason); }
    };

    // Connect Live first: setup failure here = no call placed yet.
    const session = await connectGeminiLive({
      handlers: {
        onAudio: (pcm24k) => {
          lastModelAudioAt = Date.now();
          openingDelivered = true;
          if (ending) goodbyeAudioStarted = true;
          output.enqueue(resampler.push(pcm24k));
        },
        onInterrupted: () => { output.flush(); resampler.reset(); },
        onTurnComplete: () => {
          output.flushPartial();
          if (!openingDone) {
            openingDone = true;
            lastUserSpeechAt = Date.now();
            console.log('[call] live: opening delivered, listening');
          } else {
            turns += 1;
            console.log(`[call] live: turn ${turns} complete`);
          }
          if (farewellHeard || ending) {
            // Let queued goodbye audio play out, then hang up.
            const waitMs = Math.min(output.queuedMs + 400, 10000);
            setTimeout(() => finish(farewellHeard ? 'farewell' : 'silence'), waitMs).unref?.();
          }
        },
        onInputTranscript: (text) => {
          lastUserSpeechAt = Date.now();
          console.log(`[call] live: input transcript ${text.length} chars`);
          if (/allah hafiz|اللہ حافظ|خدا حافظ|\bbye\b/i.test(text)) farewellHeard = true;
          if (ending && !goodbyeAudioStarted) ending = false; // user spoke again
        },
        onError: (e) => { liveError = e; finish('error'); },
        onClose: () => { if (!finishReason && openingDone) { liveError = new Error('Gemini Live connection closed'); finish('error'); } },
      },
    });

    let call = null;
    let player = null;
    let receiverStream = null;
    let liveTimers = [];
    try {
      call = await this.calls.place(jid);
      player = createAudioPlayer();
      player.on('error', (e) => console.error('[call] player error:', e.message));
      call.on('stateChange', (_from, to) => {
        if (to.status === CallStatus.Ended) { callEnded = true; finish('peer'); }
      });
      // Input forwarding: Gemini Live server VAD needs a CONTINUOUS audio
      // stream (including silence) to detect turn ends. So we never just
      // drop chunks: while the echo gate is shut (assistant speaking) or
      // before the opening turn, we forward same-length silence instead of
      // the peer audio; and a filler timer sends silence if the receiver
      // itself goes quiet (DTX), keeping the stream at real-time pace.
      const stats = {
        rxChunks: 0, rxBytes: 0, fwdChunks: 0, fwdBytes: 0,
        gatedChunks: 0, silenceChunks: 0, maxRms: 0,
      };
      let inputOpen = false; // true once opening turn is sent
      let lastForwardAt = 0;
      const forward = (buf, kind) => {
        if (session.sendAudio(buf)) {
          stats.fwdChunks += 1;
          stats.fwdBytes += buf.length;
          if (kind === 'gated') stats.gatedChunks += 1;
          if (kind === 'silence') stats.silenceChunks += 1;
          lastForwardAt = Date.now();
        }
      };
      receiverStream = call.receiver.subscribe();
      receiverStream.on('data', (chunk) => {
        if (callEnded || finishReason) return;
        stats.rxChunks += 1;
        stats.rxBytes += chunk.length;
        const rms = rmsLevel(chunk);
        if (rms > stats.maxRms) stats.maxRms = Math.round(rms);
        // Echo gate: while assistant speech is queued/playing (+250ms tail)
        // don't feed the peer audio back to Live, or it interrupts itself.
        // Tradeoff: no barge-in while the assistant is speaking.
        if (!inputOpen || output.isSpeaking(250)) {
          forward(Buffer.alloc(chunk.length), 'gated');
          return;
        }
        if (rms >= 450) lastUserSpeechAt = Date.now();
        forward(chunk, 'audio');
      });
      receiverStream.on('error', (e) => console.error('[call] receiver error:', e.message));
      const silenceFiller = setInterval(() => {
        if (!inputOpen || callEnded || finishReason) return;
        if (Date.now() - lastForwardAt >= 120) {
          forward(Buffer.alloc(3200), 'silence'); // 100 ms of silence
        }
      }, 100);
      silenceFiller.unref?.();
      const statsLogger = setInterval(() => {
        console.log('[call] live stats:', JSON.stringify({
          ...stats, speaking: output.isSpeaking(250),
          queuedMs: Math.round(output.queuedMs), turns,
        }));
      }, 5000);
      statsLogger.unref?.();
      liveTimers = [silenceFiller, statsLogger];

      await entersState(call, CallStatus.Active, 45000);
      call.subscribe(player);
      player.play(createAudioResource(output.stream, { inputType: StreamType.Raw }));
      console.log(`[call] live: call active, model=${session.model}`);
      session.sendTextTurn(
        'The call just connected. Say exactly this to the user in Urdu, warmly, '
        + `then listen for their reply: "${openingText}"`);
      inputOpen = true;
      lastForwardAt = Date.now();

      const startedAt = Date.now();
      const watchdog = setInterval(() => {
        const now = Date.now();
        if (callEnded || call.status === CallStatus.Ended) { finish('peer'); return; }
        if (now - startedAt > OVERALL_CAP_MS && !ending) {
          ending = true;
          session.sendTextTurn('Time is up. Say a short warm goodbye in Urdu now (Allah Hafiz).');
          setTimeout(() => finish('time-cap'), 8000).unref?.();
          return;
        }
        // Silence after the opening/a turn: say goodbye and hang up.
        if (openingDone && !ending && !output.isSpeaking(0)
            && now - lastUserSpeechAt > SILENCE_TIMEOUT_MS
            && now - lastModelAudioAt > SILENCE_TIMEOUT_MS) {
          console.log('[call] live: silence timeout, saying goodbye');
          ending = true;
          session.sendTextTurn('The user has been silent. Say a short warm goodbye in Urdu now (Allah Hafiz).');
          setTimeout(() => finish('silence'), 8000).unref?.();
        }
      }, 1000);
      watchdog.unref?.();
      try {
        await finished;
      } finally {
        clearInterval(watchdog);
      }

      if (finishReason === 'error') {
        console.error('[call] live failed mid-call:', liveError?.message);
        if (!callEnded && call.status !== CallStatus.Ended) {
          // Apologize with the existing TTS voice, then hang up (no redial).
          try {
            output.stop();
            const audioPath = await synthesizeSpeech(
              'معذرت بھائی، کچھ مسئلہ آ گیا ہے۔ اللہ حافظ۔', { prefix: false });
            try {
              player.play(createAudioResource(audioPath));
              await entersState(player, AudioPlayerStatus.Idle, 20000);
            } finally { fs.rm(audioPath, { force: true }, () => {}); }
          } catch { /* hang up anyway */ }
        }
        return {
          turns, endedBy: 'error', mode: 'live', openingDelivered,
          error: liveError?.message || 'Gemini Live error',
        };
      }
      return { turns, endedBy: finishReason || 'peer', mode: 'live', openingDelivered };
    } finally {
      for (const t of liveTimers) clearInterval(t);
      try { session.close(); } catch { /* ignore */ }
      output.stop();
      try { player?.stop(); } catch { /* ignore */ }
      try { receiverStream?.destroy(); } catch { /* ignore */ }
      try { await call?.hangup(); } catch { /* already ended */ }
    }
  }

  /**
   * Conversation entry point: Gemini Live streaming when enabled (fast),
   * pipeline (VAD + Gemini + TTS) as fallback. Live setup happens before
   * dialing, so a Live failure falls back without a duplicate call.
   */
  async callConversation(number, openingText, { openingAudioPath = null } = {}) {
    if (liveEnabled()) {
      try {
        return await this.callAndTalkLive(number, openingText);
      } catch (e) {
        // Only pre-dial failures throw out of callAndTalkLive.
        console.warn('[call] live unavailable, falling back to pipeline:', e.message);
      }
    }
    const result = await this.callAndTalk(number, openingText, { openingAudioPath });
    return { mode: 'talk', openingDelivered: true, ...result };
  }

  async #onMessages({ messages, type }) {
    if (type !== 'notify' || !config.ownerNumber) return;
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const senderJid = msg.key.remoteJidAlt || msg.key.remoteJid || '';
      const sender = normalizeNumber(senderJid.split('@')[0]);
      if (sender !== config.ownerNumber) continue; // owner only
      const text = msg.message.conversation
        || msg.message.extendedTextMessage?.text
        || '';
      if (!text.trim()) continue;

      const parsed = parseReminderCommand(text);
      if (parsed) {
        const reminder = this.store.add({
          targetNumber: config.ownerNumber,
          text: parsed.text,
          dueAt: parsed.dueAt,
          type: config.ownerReminderType,
          source: 'whatsapp',
        });
        await this.sendText(config.ownerNumber,
          `✅ Reminder set ho gaya.\n🕐 ${new Date(reminder.dueAt).toLocaleString()}\n📝 ${reminder.text}\n(${reminder.type === 'both' ? 'message + call' : reminder.type} aayega)`);
      } else if (/remind|yaad/i.test(text)) {
        await this.sendText(config.ownerNumber, HELP_TEXT);
      } else if (geminiEnabled()) {
        try {
          const reply = await askGeminiText(text, this.chatHistory);
          this.chatHistory.push(
            { role: 'user', text },
            { role: 'assistant', text: reply },
          );
          this.chatHistory = this.chatHistory.slice(-10);
          await this.sendText(config.ownerNumber, reply);
        } catch (e) {
          console.error('[whatsapp] Gemini chat reply failed:', e.message);
        }
      }
    }
  }
}
