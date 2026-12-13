// Smart task outbox copy, member roles and the mounted route on a real PostgreSQL database (migration 0047).
// Skipped unless SMART_TASK_TEST_DATABASE_URL is set. CI logs in as titan_central_app, so every store call goes through
// SET LOCAL ROLE titan_smart_tasks and the organisation scope. Fixtures are written as titan_trusted_writer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createSmartTaskOrchestrator } from '../src/smart-task-orchestration.mjs';
import { createPostgresSmartTaskStore, createPostgresMemberRoles } from '../src/smart-task-orchestration-pg.mjs';
import { createSmartTaskMount } from '../src/smart-task-mount.mjs';
import { callerFromVerified } from '../src/service-route-auth.mjs';

const URL_ = process.env.SMART_TASK_TEST_DATABASE_URL;
const skip = URL_ ? false : 'SMART_TASK_TEST_DATABASE_URL not set';
if (skip && process.env.TITAN_REQUIRE_DB_TESTS === '1') {
  throw new Error(`database test required but cannot run: ${skip}`);
}
async function makePool(connectionString) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString, max: 6 });
}

async function asRole(pool, role, task, organisationId) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    if (organisationId) await c.query("SELECT set_config('titan.organisation_id', $1, true)", [organisationId]);
    const r = await task(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

async function fixture(pool) {
  const a = randomUUID();
  const b = randomUUID();
  const owner = `st-owner-${a}`;
  const member = `st-member-${a}`;
  await asRole(pool, 'titan_trusted_writer', async (c) => {
    await c.query("INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ($1, $2, 'active'), ($3, $4, 'active')",
      [a, `sto-${a}`, b, `sto-${b}`]);
    for (const [subject, role] of [[owner, 'owner'], [member, 'member']]) {
      const id = randomUUID();
      await c.query("INSERT INTO titan.identities (id, logto_subject, state) VALUES ($1, $2, 'active')", [id, subject]);
      await c.query("INSERT INTO titan.memberships (id, identity_id, organisation_id, role, state) VALUES ($1, $2, $3, $4, 'active')", [randomUUID(), id, a, role]);
    }
  });
  return { a, b, owner, member };
}

const outboxRows = (pool, org) => asRole(pool, 'titan_smart_tasks', (c) => c.query(
  "SELECT idempotency_key, payload FROM titan.outbox_events WHERE organisation_id = $1::uuid AND event_type = 'smart_task_changed' ORDER BY created_at",
  [org]).then((r) => r.rows), org);

test('every move is copied to the outbox in its transaction, and only the own organisation sees the copies', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, b } = await fixture(pool);
    const o = createSmartTaskOrchestrator({ store: createPostgresSmartTaskStore({ pool, copyToOutbox: true }), isEnabled: async () => true });
    const taskId = `ob-${a.slice(0, 8)}`;
    assert.equal((await o.create({ organisationId: a, taskId, actorId: 'usr_req', policy: { scope: 'calendar:write' }, productId: 'sorted' })).ok, true);
    assert.equal((await o.validate({ organisationId: a, taskId, actorId: 'usr_req', allowedScopes: ['calendar:write'] })).ok, true);
    const rows = await outboxRows(pool, a);
    assert.deepEqual(rows.map((r) => r.idempotency_key), [`smart_task:${a}:${taskId}:1`, `smart_task:${a}:${taskId}:2`]);
    assert.deepEqual(rows.map((r) => r.payload.to), ['requested', 'validated']);
    assert.equal(rows[0].payload.productId, 'sorted');
    const seenByB = await asRole(pool, 'titan_smart_tasks', (c) => c.query('SELECT count(*)::int AS n FROM titan.outbox_events WHERE organisation_id = $1::uuid', [a]).then((r) => r.rows[0].n), b);
    assert.equal(seenByB, 0);
    await assert.rejects(asRole(pool, 'titan_smart_tasks', (c) => c.query(
      `INSERT INTO titan.outbox_events (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
       VALUES ($1, 'central', 'session_revoked', 1, 'x', $2, '{}', $3)`, [a, `other-${a}`, '0'.repeat(64)]), a), /row-level security/);
  } finally {
    await pool.end();
  }
});

test('a failed outbox write rolls back the move and its event', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a } = await fixture(pool);
    const taskId = `rb-${a.slice(0, 8)}`;
    const o = createSmartTaskOrchestrator({ store: createPostgresSmartTaskStore({ pool, copyToOutbox: true }), isEnabled: async () => true });
    await o.create({ organisationId: a, taskId, actorId: 'usr_req', policy: { scope: 'calendar:write' } });
    // Another event already holds the key the validate move would use, with a different payload: idempotency_conflict.
    await asRole(pool, 'titan_trusted_writer', (c) => c.query(
      `INSERT INTO titan.outbox_events (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
       VALUES ($1, 'central', 'smart_task_changed', 1, 'x', $2, '{"x":1}', $3)`, [a, `smart_task:${a}:${taskId}:2`, '0'.repeat(64)]));
    await assert.rejects(o.validate({ organisationId: a, taskId, actorId: 'usr_req', allowedScopes: ['calendar:write'] }), /different event/);
    const task = await o.read({ organisationId: a, taskId });
    assert.equal(task.state, 'requested');
    assert.equal(task.version, 1);
    const events = await createPostgresSmartTaskStore({ pool }).listEvents(a, taskId);
    assert.equal(events.length, 1);
  } finally {
    await pool.end();
  }
});

test('member roles and the mounted route: only an active owner or admin approves', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, b, owner, member } = await fixture(pool);
    const roles = createPostgresMemberRoles({ pool });
    await roles.verifyReady();
    assert.equal(await roles.roleOf({ organisationId: a, subject: owner }), 'owner');
    assert.equal(await roles.roleOf({ organisationId: a, subject: member }), 'member');
    assert.equal(await roles.roleOf({ organisationId: b, subject: owner }), null);
    const env = { TITAN_SMART_TASKS_ENABLED: '1', TITAN_SMART_TASKS_PRODUCTS: 'supercharged', TITAN_SMART_TASKS_SCOPES: 'calendar:write',
      TITAN_SMART_TASKS_OUTBOX: '1', TITAN_OIDC_ISSUER: 'https://auth.example.test/oidc', TITAN_OIDC_JWKS_URI: 'https://auth.example.test/oidc/jwks' };
    const verifyCaller = async (token) => callerFromVerified('supercharged', { logtoSubject: 'svc', claims: { titan_organisation_id: token === 'a' ? a : b } });
    const handler = await createSmartTaskMount({ env, pool, verifyCaller });
    const call = async (url, body, token = 'a') => {
      const req = { method: 'POST', url, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } };
      req[Symbol.asyncIterator] = () => Readable.from([Buffer.from(JSON.stringify(body))])[Symbol.asyncIterator]();
      const out = {};
      await handler(req, { writeHead(s) { out.status = s; }, end(t) { out.json = JSON.parse(t); } });
      return out;
    };
    const taskId = `mt-${a.slice(0, 8)}`;
    assert.equal((await call('/v1/smart-tasks', { taskId, actorId: 'usr_req', policy: { scope: 'calendar:write' } })).status, 201);
    assert.equal((await call(`/v1/smart-tasks/${taskId}/approve`, { actorId: member })).status, 403);
    assert.equal((await call(`/v1/smart-tasks/${taskId}/approve`, { actorId: owner }, 'b')).status, 403);
    const ok = await call(`/v1/smart-tasks/${taskId}/approve`, { actorId: owner });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.task.state, 'approved');
    assert.equal((await outboxRows(pool, a)).filter((r) => r.payload.taskId === taskId).length, 3);
  } finally {
    await pool.end();
  }
});
