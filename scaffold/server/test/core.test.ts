import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { parseCookies } from '../src/auth.js';
import { canAdvanceStatus, parseSignature, verifyHmac } from '../src/webhooks.js';

test('parseSignature accepts valid header and rejects malformed ones', () => {
  const validHex = 'a'.repeat(64);
  assert.deepEqual(parseSignature(`t=1700000000,v1=${validHex}`), {
    t: 1700000000,
    v1: validHex,
  });
  assert.equal(parseSignature(undefined), null);
  assert.equal(parseSignature('t=abc,v1=' + validHex), null);
  assert.equal(parseSignature('t=1700000000,v1=short'), null);
  assert.equal(parseSignature('t=1700000000'), null);
});

test('verifyHmac validates exact raw bytes without throwing on length mismatch', () => {
  const secret = 'whsec_test_secret';
  const raw = Buffer.from('{"id":"evt_1","text":"hi"}', 'utf8');
  const t = 1700000000;
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${raw.toString('utf8')}`).digest('hex');

  assert.equal(verifyHmac(raw, t, sig, secret), true);
  assert.equal(verifyHmac(Buffer.from('{"id":"evt_1", "text":"hi"}', 'utf8'), t, sig, secret), false);
  assert.equal(verifyHmac(raw, t, '0'.repeat(64), secret), false);
  assert.equal(verifyHmac(raw, t, 'not-hex', secret), false);
});

test('canAdvanceStatus enforces monotonic outbound status transitions', () => {
  assert.equal(canAdvanceStatus('queued', 'sent'), true);
  assert.equal(canAdvanceStatus('queued', 'delivered'), true);
  assert.equal(canAdvanceStatus('sent', 'delivered'), true);
  assert.equal(canAdvanceStatus('sent', 'failed'), true);

  // Out-of-order and duplicate transitions must not go backwards or change final states
  assert.equal(canAdvanceStatus('delivered', 'sent'), false);
  assert.equal(canAdvanceStatus('failed', 'sent'), false);
  assert.equal(canAdvanceStatus('delivered', 'failed'), false);
  assert.equal(canAdvanceStatus('delivered', 'delivered'), false);
});

test('parseCookies decodes cookie pairs safely', () => {
  assert.deepEqual(parseCookies('foo=bar; sb_session=abc%3D123'), {
    foo: 'bar',
    sb_session: 'abc=123',
  });
  assert.deepEqual(parseCookies(undefined), {});
});
