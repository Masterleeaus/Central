import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyEnvelopeSignature, createPublisher } from '../dist/outbox-publisher.js';

// Fan-out (off by default): one tenant, one event type, one route per product. Used for session_revoked, which every
// product of a company must receive (docs/EVENTS.md, tools/outbox-routes).
const ORG_A = '00000000-0000-4000-8000-00000000000a';
const ORG_B = '00000000-0000-4000-8000-00000000000b';
const SECRET_1 = '1'.repeat(64);
const SECRET_2 = '2'.repeat(64);
const route = (consumer, secret, organisationId = ORG_A) => ({ consumer, organisationId, eventTypes: ['session_revoked'], secret });

function scriptedPool(rowsToClaim) {
  const sql = [];
  const pool = { async connect() { return { async query(text, values) {
    sql.push([text, values]);
    if (text.includes('FOR UPDATE SKIP LOCKED') && text.includes('WITH due AS')) return { rows: rowsToClaim };
    if (text.includes('SELECT attempts FROM titan.outbox_events')) return { rows: [{ attempts: 1 }] };
    if (text.includes("SET status = 'published'")) return { rows: [{ id: 'x' }] };
    return { rows: [] };
  }, release() {} }; } };
  return { pool, sql };
}
const row = { id: '11111111-1111-4111-8111-111111111111', organisation_id: ORG_A, source_product: 'central', event_type: 'session_revoked',
  schema_version: 1, correlation_id: 'session_revoked', idempotency_key: 'k-1', payload: { applicationId: 'field', logtoSubject: 's', generation: 2 },
  attempts: 0, created_at: '2026-12-13T00:00:00.000Z' };

test('without fanOut, two routes for one tenant and event type are still refused', () => {
  assert.throws(() => createPublisher({ pool: {}, transport: { send: async () => {} }, routes: [route('a', SECRET_1), route('b', SECRET_2)] }), /more than one consumer/);
  assert.throws(() => createPublisher({ pool: {}, transport: { send: async () => {} }, routes: [], fanOut: 'yes' }), /fanOut must be a boolean/);
});

test('with fanOut, each matching route gets the event signed with its own secret, and no other tenant route', async () => {
  const { pool, sql } = scriptedPool([row]);
  const sent = [];
  const pub = createPublisher({ pool, fanOut: true, routes: [route('a', SECRET_1), route('b', SECRET_2), route('c', SECRET_1, ORG_B)],
    transport: { async send(envelope, target) { sent.push([envelope, target]); } } });
  assert.deepEqual(await pub.runOnce(), { claimed: 1, published: 1, failed: 0, dead: 0 });
  assert.deepEqual(sent.map(([, t]) => t.consumer), ['a', 'b']);
  assert.equal(verifyEnvelopeSignature(sent[0][0], SECRET_1), true);
  assert.equal(verifyEnvelopeSignature(sent[1][0], SECRET_2), true);
  assert.equal(verifyEnvelopeSignature(sent[1][0], SECRET_1), false);
  assert.ok(sql.some(([t]) => t.includes("SET status = 'published'")));
});

test('with fanOut, one failing route fails the whole attempt so it is retried', async () => {
  const { pool, sql } = scriptedPool([row]);
  const pub = createPublisher({ pool, fanOut: true, routes: [route('a', SECRET_1), route('b', SECRET_2)],
    transport: { async send(envelope, target) { if (target.consumer === 'b') throw new Error('down'); } } });
  const report = await pub.runOnce();
  assert.equal(report.published, 0);
  assert.equal(report.failed, 1);
  assert.ok(!sql.some(([t]) => t.includes("SET status = 'published'")));
});
