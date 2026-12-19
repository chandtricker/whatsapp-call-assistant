import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WhatsAppAssistant, validatePairingNumber, formatPairingCode, maskNumber,
} from '../src/whatsapp.js';

function fakeAssistant({ status = 'qr', registered = false, code = 'ABCD1234' } = {}) {
  const wa = new WhatsAppAssistant({});
  wa.status = status;
  wa.registered = registered;
  wa.sock = {
    requestPairingCode: async (digits) => {
      wa._requestedFor = digits;
      return code;
    },
  };
  return wa;
}

test('validatePairingNumber accepts country-code numbers, strips formatting', () => {
  assert.equal(validatePairingNumber('923001234567'), '923001234567');
  assert.equal(validatePairingNumber('+92 300 1234567'), '923001234567');
  assert.equal(validatePairingNumber('0092-300-1234567'), '923001234567');
  assert.equal(validatePairingNumber(''), null);
  assert.equal(validatePairingNumber('12345'), null); // too short, no country code
  assert.equal(validatePairingNumber('03001234567'), null); // leading 0 = no country code
  assert.equal(validatePairingNumber('1234567890123456'), null); // too long
  assert.equal(validatePairingNumber(null), null);
});

test('formatPairingCode and maskNumber', () => {
  assert.equal(formatPairingCode('ABCD1234'), 'ABCD-1234');
  assert.equal(formatPairingCode('abcd1234'), 'ABCD-1234');
  assert.equal(maskNumber('923001234567'), '+92•••4567');
  assert.ok(!maskNumber('923001234567').includes('300123'));
});

test('pairing code request succeeds while waiting to link (QR state)', async () => {
  const wa = fakeAssistant();
  const result = await wa.requestPairingCode('+92 300 1234567');
  assert.equal(result.code, 'ABCD-1234');
  assert.equal(wa._requestedFor, '923001234567');
  assert.match(result.expiresHint, /expires/);
});

test('invalid number is rejected with 400 before touching the socket', async () => {
  const wa = fakeAssistant();
  await assert.rejects(wa.requestPairingCode('123'),
    (e) => e.statusCode === 400);
  assert.equal(wa._requestedFor, undefined);
});

test('already connected / registered is rejected with 409', async () => {
  const connected = fakeAssistant({ status: 'connected', registered: true });
  await assert.rejects(connected.requestPairingCode('923001234567'),
    (e) => e.statusCode === 409 && /Already connected/.test(e.message));
  const registered = fakeAssistant({ status: 'disconnected', registered: true });
  await assert.rejects(registered.requestPairingCode('923001234567'),
    (e) => e.statusCode === 409);
});

test('logged out asks for reset first (409)', async () => {
  const wa = fakeAssistant({ status: 'logged_out' });
  await assert.rejects(wa.requestPairingCode('923001234567'),
    (e) => e.statusCode === 409 && /Reset link/.test(e.message));
});

test('second request inside 30s is rate limited (429)', async () => {
  const wa = fakeAssistant();
  const t0 = 1_000_000;
  await wa.requestPairingCode('923001234567', { now: t0 });
  await assert.rejects(wa.requestPairingCode('923001234567', { now: t0 + 5000 }),
    (e) => e.statusCode === 429 && e.retryAfterSeconds === 25);
  // After the window it works again.
  const again = await wa.requestPairingCode('923001234567', { now: t0 + 31000 });
  assert.equal(again.code, 'ABCD-1234');
});

test('socket failure becomes a friendly 502, not a raw error', async () => {
  const wa = fakeAssistant();
  wa.sock.requestPairingCode = async () => { throw new Error('rate-overlimit'); };
  await assert.rejects(wa.requestPairingCode('923001234567'),
    (e) => e.statusCode === 502 && /Could not get a pairing code/.test(e.message));
});
