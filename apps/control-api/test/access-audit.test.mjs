import test from 'node:test';
import assert from 'node:assert/strict';
import {createAccessAuditEmitter, hashSubject, ACCESS_REASONS} from '../src/access-audit.mjs';
import {call, subject, token, requestId} from './service-decision-harness.mjs';

const KEYS = ['decision', 'event', 'reason', 'route', 'subject_hash', 'ts'];
const FIXED_TS = '2026-12-10T09:00:00.000Z';

function capture(options = {}) {
 const lines = [];
 const emit = createAccessAuditEmitter({ write: (line) => lines.push(line), clock: () => FIXED_TS, ...options });
 return { lines, emit };
}

test('allow event has the fixed line shape and a hashed subject', () => {
 const { lines, emit } = capture();
 emit({ decision: 'allow', reason: 'allowed', subject, route: '/v1/integrations/academy/decision' });
 assert.equal(lines.length, 1);
 const parsed = JSON.parse(lines[0]);
 assert.deepEqual(Object.keys(parsed).sort(), KEYS);
 assert.deepEqual(parsed, {
  ts: FIXED_TS,
  event: 'access_decision',
  decision: 'allow',
  reason: 'allowed',
  subject_hash: hashSubject(subject),
  route: '/v1/integrations/academy/decision',
 });
 assert.match(parsed.subject_hash, /^[0-9a-f]{32}$/);
 assert.equal(lines[0].includes(subject), false, 'raw subject must not be logged');
});

test('deny event records the reason and a null subject hash when there is no subject', () => {
 const { lines, emit } = capture();
 emit({ decision: 'deny', reason: 'unauthenticated', route: '/v1/integrations/academy/decision' });
 const parsed = JSON.parse(lines[0]);
 assert.equal(parsed.decision, 'deny');
 assert.equal(parsed.reason, 'unauthenticated');
 assert.equal(parsed.subject_hash, null);
});

test('unknown decision or reason values are normalised, never written as free text', () => {
 const { lines, emit } = capture();
 emit({ decision: 'maybe', reason: 'Bearer ' + token, route: '/x' });
 const parsed = JSON.parse(lines[0]);
 assert.equal(parsed.decision, 'deny');
 assert.equal(parsed.reason, 'invalid_request');
 assert.equal(lines[0].includes(token), false);
 assert.equal(ACCESS_REASONS.includes(parsed.reason), true);
});

test('route keeps only the path, so query strings carrying secrets are dropped', () => {
 const { lines, emit } = capture();
 emit({ decision: 'deny', reason: 'invalid_request', route: '/v1/integrations/academy/decision?access_token=eyJsecretvalue123&code=abc' });
 const parsed = JSON.parse(lines[0]);
 assert.equal(parsed.route, '/v1/integrations/academy/decision');
 assert.equal(lines[0].includes('eyJsecretvalue123'), false);
 assert.equal(lines[0].includes('code=abc'), false);
});

test('salt changes the hash and the clock is injectable', () => {
 const plain = capture();
 const salted = capture({ salt: 'pepper-value' });
 plain.emit({ decision: 'allow', reason: 'allowed', subject });
 salted.emit({ decision: 'allow', reason: 'allowed', subject });
 assert.notEqual(JSON.parse(plain.lines[0]).subject_hash, JSON.parse(salted.lines[0]).subject_hash);
 assert.equal(JSON.parse(plain.lines[0]).ts, FIXED_TS);
});

test('a failing writer never throws into the request path', () => {
 const emit = createAccessAuditEmitter({ write: () => { throw new Error('disk full ' + token); } });
 assert.doesNotThrow(() => emit({ decision: 'allow', reason: 'allowed', subject }));
});

test('handler emits exactly one allow line and no secret text', async () => {
 const { lines, emit } = capture();
 const r = await call({ audit: emit });
 assert.equal(r.status, 200);
 assert.equal(lines.length, 1);
 const parsed = JSON.parse(lines[0]);
 assert.equal(parsed.decision, 'allow');
 assert.equal(parsed.reason, 'allowed');
 assert.equal(parsed.subject_hash, hashSubject(subject));
 assert.equal(lines[0].includes(token), false);
 assert.equal(lines[0].includes(subject), false);
 assert.equal(lines[0].includes(requestId), false);
});

test('handler denials each emit one deny line with the matching reason', async () => {
 const cases = [
  [{ auth: 'Bearer wrong-' + 'z'.repeat(40) }, 401, 'unauthenticated'],
  [{ method: 'GET' }, 405, 'method_not_allowed'],
  [{ url: '/v1/integrations/academy/decision?x=1' }, 400, 'invalid_request'],
  [{ body: '{not json' }, 400, 'invalid_request'],
  [{ decide: async () => null }, 403, 'account_not_authorised'],
  [{ decide: async () => { throw Error('DB credential leaked ' + token); } }, 503, 'decision_unavailable'],
 ];
 for (const [options, status, reason] of cases) {
  const { lines, emit } = capture();
  const r = await call({ ...options, audit: emit });
  assert.equal(r.status, status, reason);
  assert.equal(lines.length, 1, reason);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.decision, 'deny', reason);
  assert.equal(parsed.reason, reason);
  assert.equal(parsed.route, '/v1/integrations/academy/decision');
  assert.equal(lines[0].includes(token), false, reason + ' must not log the service token');
  assert.equal(lines[0].includes('DB credential'), false, reason + ' must not log error text');
  assert.equal(lines[0].includes('wrong-zzz'), false, reason + ' must not log the presented credential');
 }
});

test('an account_not_authorised denial hashes the subject, never the raw value', async () => {
 const { lines, emit } = capture();
 await call({ decide: async () => null, audit: emit });
 const parsed = JSON.parse(lines[0]);
 assert.equal(parsed.subject_hash, hashSubject(subject));
 assert.equal(lines[0].includes(subject), false);
});

test('a throwing audit sink does not change the decision response', async () => {
 const r = await call({ audit: () => { throw new Error('sink down'); } });
 assert.equal(r.status, 200);
 assert.equal(r.body.decision.allowed, true);
});
