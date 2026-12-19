import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dueReminders } from '../src/scheduler.js';

const now = new Date('2026-12-19T17:00:00');
const mk = (id, dueAt, status = 'pending') => ({ id, dueAt, status });

test('only pending and due reminders are returned', () => {
  const list = [
    mk('a', '2026-12-19T16:59:00'),           // due
    mk('b', '2026-12-19T17:00:00'),           // due exactly now
    mk('c', '2026-12-19T17:01:00'),           // future
    mk('d', '2026-12-19T16:00:00', 'done'),   // already done
    mk('e', '2026-12-19T16:00:00', 'failed'), // already failed
  ];
  assert.deepEqual(dueReminders(list, now).map((r) => r.id), ['a', 'b']);
});

test('empty list', () => {
  assert.deepEqual(dueReminders([], now), []);
});
