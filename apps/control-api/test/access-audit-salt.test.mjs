import test from 'node:test';
import assert from 'node:assert/strict';
import {readAccessAuditSalt, ACCESS_AUDIT_SALT_VARIABLE} from '../src/access-audit-salt.mjs';
import {createAccessAuditEmitter, hashSubject} from '../src/access-audit.mjs';

const SALT = 'a'.repeat(32);

test('unset or empty salt reads as no salt', () => {
  assert.equal(readAccessAuditSalt({}), '');
  assert.equal(readAccessAuditSalt({[ACCESS_AUDIT_SALT_VARIABLE]: ''}), '');
});

test('a salt of 32 or more characters is returned unchanged', () => {
  assert.equal(readAccessAuditSalt({[ACCESS_AUDIT_SALT_VARIABLE]: SALT}), SALT);
});

test('a short salt fails startup and the message never contains the value', () => {
  const short = 'short-secret-value';
  let message = '';
  try {
    readAccessAuditSalt({[ACCESS_AUDIT_SALT_VARIABLE]: short});
  } catch (error) {
    message = error.message;
  }
  assert.match(message, /TITAN_ACCESS_AUDIT_SALT must be at least 32 characters/);
  assert.equal(message.includes(short), false);
});

test('the salt changes the subject hash and keeps it deterministic', () => {
  const unsalted = hashSubject('user_123');
  const salted = hashSubject('user_123', SALT);
  assert.notEqual(salted, unsalted);
  assert.equal(hashSubject('user_123', SALT), salted);
  assert.notEqual(hashSubject('user_123', 'b'.repeat(32)), salted);
});

test('the emitter writes the salted hash and never the raw subject', () => {
  const lines = [];
  const emit = createAccessAuditEmitter({
    write: (line) => lines.push(line),
    clock: () => '2026-12-11T00:00:00.000Z',
    salt: readAccessAuditSalt({[ACCESS_AUDIT_SALT_VARIABLE]: SALT}),
  });
  emit({decision: 'allow', reason: 'allowed', subject: 'user_123', route: '/v1/integrations/academy/decision?x=1'});
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]);
  assert.equal(line.subject_hash, hashSubject('user_123', SALT));
  assert.equal(lines[0].includes('user_123'), false);
  assert.equal(line.route, '/v1/integrations/academy/decision');
});
