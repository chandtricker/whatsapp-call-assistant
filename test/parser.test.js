import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseReminderCommand } from '../src/parser.js';

const now = new Date('2026-12-19T10:00:00');

test('remind in N minutes', () => {
  const r = parseReminderCommand('remind in 5 minutes dawa khani hai', now);
  assert.equal(r.text, 'dawa khani hai');
  assert.equal(r.dueAt.getTime() - now.getTime(), 5 * 60000);
});

test('remind in N hours', () => {
  const r = parseReminderCommand('Remind in 2 hours meeting hai', now);
  assert.equal(r.dueAt.getTime() - now.getTime(), 2 * 3600000);
});

test('N minute baad ... yaad dilana', () => {
  const r = parseReminderCommand('5 minute baad dawa khani hai yaad dilana', now);
  assert.equal(r.text, 'dawa khani hai');
  assert.equal(r.dueAt.getTime() - now.getTime(), 5 * 60000);
});

test('N ghante baad', () => {
  const r = parseReminderCommand('2 ghante baad paani peena hai yaad dila dena', now);
  assert.equal(r.text, 'paani peena hai');
  assert.equal(r.dueAt.getTime() - now.getTime(), 2 * 3600000);
});

test('remind YYYY-MM-DD HH:MM', () => {
  const r = parseReminderCommand('remind 2026-12-19 17:00 meeting hai', now);
  assert.equal(r.text, 'meeting hai');
  assert.equal(r.dueAt.getHours(), 17);
  assert.equal(r.dueAt.getDate(), 19);
});

test('remind at HH:MM later today', () => {
  const r = parseReminderCommand('remind at 17:30 gym jana hai', now);
  assert.equal(r.dueAt.getHours(), 17);
  assert.equal(r.dueAt.getDate(), 19);
});

test('remind at HH:MM already past -> tomorrow', () => {
  const r = parseReminderCommand('remind at 09:00 uthna hai', now);
  assert.equal(r.dueAt.getDate(), 20);
});

test('N baje ... yaad dilana picks next occurrence', () => {
  const r = parseReminderCommand('5 baje meeting hai yaad dilana', now);
  assert.equal(r.text, 'meeting hai');
  assert.equal(r.dueAt.getHours(), 17); // 10:00 now -> next 5 is 17:00
  assert.equal(r.dueAt.getDate(), 19);
});

test('non-reminder text returns null', () => {
  assert.equal(parseReminderCommand('assalam o alaikum', now), null);
  assert.equal(parseReminderCommand('', now), null);
  assert.equal(parseReminderCommand('remind in 5 minutes', now), null);
});
