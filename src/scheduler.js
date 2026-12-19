import fs from 'node:fs';
import { synthesizeSpeech } from './tts.js';
import { geminiEnabled } from './gemini.js';

/** Pure due-logic (unit-tested): pending reminders whose time has come. */
export function dueReminders(reminders, now = new Date()) {
  return reminders.filter(
    (r) => r.status === 'pending' && new Date(r.dueAt) <= now,
  );
}

const NOT_CONNECTED_GRACE_MS = 10 * 60 * 1000;

export class Scheduler {
  constructor(store, whatsapp, intervalMs) {
    this.store = store;
    this.whatsapp = whatsapp;
    this.intervalMs = intervalMs;
    this.timer = null;
    this.running = new Set();
  }

  start() {
    this.timer = setInterval(() => this.tick().catch((e) =>
      console.error('[scheduler]', e.message)), this.intervalMs);
    this.tick().catch(() => {});
  }

  stop() { if (this.timer) clearInterval(this.timer); }

  async tick(now = new Date()) {
    for (const reminder of dueReminders(this.store.list(), now)) {
      if (this.running.has(reminder.id)) continue;
      this.running.add(reminder.id);
      try {
        await this.#execute(reminder, now);
      } finally {
        this.running.delete(reminder.id);
      }
    }
  }

  async #execute(reminder, now) {
    if (!this.whatsapp.connected) {
      const overdueMs = now - new Date(reminder.dueAt);
      if (overdueMs < NOT_CONNECTED_GRACE_MS) return; // retry next tick
      return this.#finish(reminder, 'failed',
        'WhatsApp was not connected at reminder time');
    }

    const notes = [];
    let delivered = false;
    const wantsMessage = reminder.type === 'message' || reminder.type === 'both';
    const wantsCall = reminder.type === 'call' || reminder.type === 'both';

    if (wantsMessage) {
      try {
        await this.whatsapp.sendText(reminder.targetNumber,
          `⏰ Reminder: ${reminder.text}`);
        delivered = true;
        notes.push('message sent');
      } catch (e) {
        notes.push(`message failed: ${e.message}`);
      }
    }

    if (wantsCall) {
      let audioPath = null;
      try {
        audioPath = await synthesizeSpeech(reminder.text);
        if (geminiEnabled()) {
          const result = await this.whatsapp.callConversation(
            reminder.targetNumber, reminder.text, { openingAudioPath: audioPath });
          notes.push(`call completed (${result.mode} turns=${result.turns}, ended=${result.endedBy}`
            + `${result.error ? `, error=${result.error}` : ''})`);
          if (result.error && result.openingDelivered === false) {
            // Reminder never got spoken: send it as a voice note instead.
            await this.whatsapp.sendVoiceNote(reminder.targetNumber, audioPath);
            notes.push('fallback voice note sent (opening not delivered)');
          }
        } else {
          await this.whatsapp.callAndPlay(reminder.targetNumber, audioPath);
          notes.push('call completed');
        }
        delivered = true;
      } catch (e) {
        notes.push(`call failed: ${e.message}`);
        // Degrade gracefully: voice note first (spoken reminder, no UDP needed).
        if (audioPath) {
          try {
            await this.whatsapp.sendVoiceNote(reminder.targetNumber, audioPath);
            delivered = true;
            notes.push('fallback voice note sent');
          } catch (e2) {
            notes.push(`fallback voice note failed: ${e2.message}`);
          }
        }
        if (!delivered) {
          try {
            await this.whatsapp.sendText(reminder.targetNumber,
              `⏰ Reminder: ${reminder.text}\n(Call nahi ho saki, is liye message bhej diya.)`);
            delivered = true;
            notes.push('fallback message sent');
          } catch (e2) {
            notes.push(`fallback message failed: ${e2.message}`);
          }
        }
      } finally {
        if (audioPath) fs.rm(audioPath, { force: true }, () => {});
      }
    }

    this.#finish(reminder, delivered ? 'done' : 'failed', notes.join('; '));
  }

  #finish(reminder, status, result) {
    console.log(`[scheduler] reminder ${reminder.id} -> ${status}: ${result}`);
    this.store.update(reminder.id, {
      status,
      result,
      completedAt: new Date().toISOString(),
    });
  }
}
