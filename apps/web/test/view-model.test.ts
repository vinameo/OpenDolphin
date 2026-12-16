import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EXPIRED_MESSAGE,
  consentErrorMessage,
  consentQuestion,
  loginErrorMessage,
  roleView,
} from '../src/view-model.ts';

test('Worker and Reviewer have distinct blue and purple styling', () => {
  const worker = roleView('WORKER');
  const reviewer = roleView('REVIEWER');
  assert.equal(worker.label, 'Worker');
  assert.equal(reviewer.label, 'Reviewer');
  assert.match(worker.badgeClass, /blue/);
  assert.match(reviewer.badgeClass, /purple/);
  assert.notEqual(worker.badgeClass, reviewer.badgeClass);
});

test('the consent question names the client and the role', () => {
  assert.equal(
    consentQuestion('Antigravity', 'WORKER'),
    'Cho Antigravity kết nối với vai trò Worker?',
  );
  assert.equal(
    consentQuestion('Antigravity', 'REVIEWER'),
    'Cho Antigravity kết nối với vai trò Reviewer?',
  );
});

test('login shows clear errors for wrong password, lockout minutes and expiry', () => {
  assert.match(loginErrorMessage(401, { error: 'invalid_credentials' }), /Sai mật khẩu/);
  const locked = loginErrorMessage(429, { error: 'rate_limited', retryAfterMinutes: 7 });
  assert.match(locked, /khóa tạm thời/);
  assert.match(locked, /7 phút/);
  const lockedFromSeconds = loginErrorMessage(429, { error: 'rate_limited', retryAfterSeconds: 125 });
  assert.match(lockedFromSeconds, /3 phút/);
  assert.equal(loginErrorMessage(410, { error: 'request_expired' }), EXPIRED_MESSAGE);
  assert.match(EXPIRED_MESSAGE, /10 phút/);
  assert.match(EXPIRED_MESSAGE, /Antigravity/);
  assert.equal(loginErrorMessage(410, null), EXPIRED_MESSAGE);
});

test('consent shows clear errors for a missing session and an expired request', () => {
  assert.match(
    consentErrorMessage(401, { error: 'invalid_session' }),
    /Phiên đăng nhập không hợp lệ/,
  );
  assert.match(consentErrorMessage(401, { error: 'invalid_session' }), /Antigravity/);
  assert.equal(consentErrorMessage(410, { error: 'request_expired' }), EXPIRED_MESSAGE);
});
