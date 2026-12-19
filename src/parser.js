/**
 * Parses reminder commands sent to the assistant on WhatsApp.
 * Supported (case-insensitive):
 *   remind in 5 minutes <text>
 *   remind in 2 hours <text>
 *   5 minute baad <text> yaad dilana
 *   2 ghante baad <text> yaad dilana
 *   remind 2026-12-19 17:00 <text>
 *   remind at 17:00 <text>          (today, or tomorrow if already past)
 *   5 baje <text> yaad dilana       (next 5 o'clock, AM/PM ambiguous -> next occurrence)
 * Returns { dueAt: Date, text } or null.
 */
export function parseReminderCommand(rawText, now = new Date()) {
  if (!rawText) return null;
  const text = String(rawText).trim();
  const lower = text.toLowerCase();

  // remind in N minutes/hours <text>
  let m = lower.match(/^remind(?:er)?\s+in\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\s+(.+)$/);
  if (m) {
    const mins = m[2].startsWith('h') ? Number(m[1]) * 60 : Number(m[1]);
    return finish(now, mins * 60000, m[3]);
  }

  // N minute/ghante baad <text> (yaad dilana|yaad dila dena)?
  m = lower.match(/^(\d+)\s*(minutes?|mins?|ghante|ghanta|hours?|hrs?)\s+baad\s+(.+)$/);
  if (m) {
    const isHour = /ghant|hour|hr/.test(m[2]);
    const mins = isHour ? Number(m[1]) * 60 : Number(m[1]);
    return finish(now, mins * 60000, stripYaad(m[3]));
  }

  // remind YYYY-MM-DD HH:MM <text>
  m = text.match(/^remind(?:er)?\s+(\d{4}-\d{2}-\d{2})[ T](\d{1,2}):(\d{2})\s+(.+)$/i);
  if (m) {
    const due = new Date(`${m[1]}T${m[2].padStart(2, '0')}:${m[3]}:00`);
    if (!isNaN(due) && m[4].trim()) return { dueAt: due, text: m[4].trim() };
    return null;
  }

  // remind at HH:MM <text>
  m = text.match(/^remind(?:er)?\s+at\s+(\d{1,2}):(\d{2})\s+(.+)$/i);
  if (m) {
    const due = nextTime(now, Number(m[1]), Number(m[2]));
    if (due && m[3].trim()) return { dueAt: due, text: m[3].trim() };
    return null;
  }

  // N baje <text> yaad dilana  -> next occurrence of that hour (checks +12h too)
  m = lower.match(/^(\d{1,2})(?::(\d{2}))?\s*baje\s+(.+)$/);
  if (m) {
    const hour = Number(m[1]);
    const minute = Number(m[2] || 0);
    if (hour > 23 || minute > 59) return null;
    const candidates = [hour, (hour + 12) % 24]
      .map((h) => nextTime(now, h, minute))
      .filter(Boolean)
      .sort((a, b) => a - b);
    const body = stripYaad(m[3]);
    if (candidates.length && body) return { dueAt: candidates[0], text: body };
    return null;
  }

  return null;
}

function finish(now, offsetMs, body) {
  const clean = (body || '').trim();
  if (!clean || offsetMs <= 0) return null;
  return { dueAt: new Date(now.getTime() + offsetMs), text: clean };
}

function stripYaad(body) {
  return body
    .replace(/\s*(yaad\s+dila(na|\s+dena|\s+do)?|remind\s+kar(na|\s+dena)?)\s*$/i, '')
    .trim();
}

function nextTime(now, hour, minute) {
  if (hour > 23 || minute > 59) return null;
  const due = new Date(now);
  due.setHours(hour, minute, 0, 0);
  if (due <= now) due.setDate(due.getDate() + 1);
  return due;
}

export const HELP_TEXT = [
  'Reminder set karne ke liye aise likho:',
  '• remind in 5 minutes dawa khani hai',
  '• 5 minute baad dawa khani hai yaad dilana',
  '• remind 2026-12-19 17:00 meeting hai',
  '• 5 baje meeting hai yaad dilana',
].join('\n');
