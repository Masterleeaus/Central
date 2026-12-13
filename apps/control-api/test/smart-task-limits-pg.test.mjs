// Smart Task limits on a real PostgreSQL database (migration 0044): plan lookup, counting and concurrent creation.
// Skipped unless SMART_TASK_TEST_DATABASE_URL is set. CI points it at the freshly migrated store test database and logs
// in as titan_central_app, so every store call goes through SET LOCAL ROLE titan_smart_tasks, the organisation scope
// and the 0044 grants. Billing fixtures are written as titan_trusted_writer (CI grants that role to the login).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createSmartTaskOrchestrator } from '../src/smart-task-orchestration.mjs';
import { createPostgresSmartTaskStore, createPostgresSmartTaskLimits } from '../src/smart-task-orchestration-pg.mjs';
import { smartTaskPeriods } from '../src/smart-task-limits.mjs';

const URL_ = process.env.SMART_TASK_TEST_DATABASE_URL;
const skip = URL_ ? false : 'SMART_TASK_TEST_DATABASE_URL not set';
if (skip && process.env.TITAN_REQUIRE_DB_TESTS === '1') {
  throw new Error(`database test required but cannot run: ${skip}`);
}
async function makePool(connectionString) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString, max: 12 });
}
const DAY = 86_400_000;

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

/** Two companies. A holds Sorted Standard AI and Supercharged with its own keys, plus a lapsed Scheduled plan. */
async function fixture(pool) {
  const a = randomUUID();
  const b = randomUUID();
  await asRole(pool, 'titan_trusted_writer', async (c) => {
    await c.query("INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ($1, $2, 'active'), ($3, $4, 'active')",
      [a, `st-${a}`, b, `st-${b}`]);
    const sub = (org, id, plan, state, until) => c.query(
      `INSERT INTO titan.billing_subscriptions (provider, subscription_id, organisation_id, state, position_at, position_event_id, plan_id, access_until)
       VALUES ('paypal', $1, $2, $3, now(), 'WH-1', $4, $5)`, [`${id}-${org.slice(0, 8)}`, org, state, plan, until]);
    await sub(a, 'I-SORTED', 'sorted_standard_ai', 'active', new Date(Date.now() + 10 * DAY));
    await sub(a, 'I-SUPER', 'supercharged_byo_keys', 'active', new Date(Date.now() + 10 * DAY));
    await sub(a, 'I-SCHED', 'scheduled_standard_ai', 'cancelled', new Date(Date.now() - DAY));
    await sub(b, 'I-SOLO', 'solo_unlimited_ai', 'active', new Date(Date.now() + 10 * DAY));
  });
  return { a, b };
}

function orchestrator(pool, { now = () => Date.now(), limits } = {}) {
  return createSmartTaskOrchestrator({ store: createPostgresSmartTaskStore({ pool }), isEnabled: async () => true, now,
    limits: limits ?? createPostgresSmartTaskLimits({ pool }) });
}
const create = (o, org, taskId, productId) => o.create({ organisationId: org, taskId, actorId: 'usr_requester', policy: { scope: 'calendar:write' }, productId });

test('the current plan of each app sets its allowance; lapsed plans and other companies do not count', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, b } = await fixture(pool);
    const limits = createPostgresSmartTaskLimits({ pool });
    assert.deepEqual(await limits.allowanceFor({ organisationId: a, productId: 'sorted' }), { kind: 'daily_limit', perDay: 200, scope: 'per_app' });
    assert.deepEqual(await limits.allowanceFor({ organisationId: a, productId: 'supercharged' }), { kind: 'own_keys' });
    assert.equal(await limits.allowanceFor({ organisationId: a, productId: 'scheduled' }), null, 'lapsed');
    assert.equal(await limits.allowanceFor({ organisationId: a, productId: 'solo' }), null, 'another company\'s plan');
    assert.deepEqual(await limits.allowanceFor({ organisationId: b, productId: 'solo' }), { kind: 'monthly_fair_use', perMonth: 150000, scope: 'per_app' });
    // The function answers only for the scoped organisation.
    const crossed = await asRole(pool, 'titan_smart_tasks', async (c) => (await c.query(
      'SELECT count(*)::int AS n FROM titan.smart_task_current_plans($1::uuid)', [a])).rows[0].n, b);
    assert.equal(crossed, 0);
  } finally { await pool.end(); }
});

test('Standard AI: 200 a day per app; the 201st is refused, other apps and the next Melbourne day are not', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a } = await fixture(pool);
    let at = Date.parse('2026-12-13T12:00:00.000Z'); // 11 pm in Melbourne
    const o = orchestrator(pool, { now: () => at });
    const day = smartTaskPeriods(at).day;
    // Start the day at 199, as if 199 tasks were already admitted.
    await asRole(pool, 'titan_smart_tasks', (c) => c.query(
      "INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used) VALUES ($1, 'sorted', 'day', $2, 199)", [a, day]), a);
    const tag = randomUUID().slice(0, 8);
    assert.equal((await create(o, a, `t200-${tag}`, 'sorted')).ok, true, 'under the limit');
    const over = await create(o, a, `t201-${tag}`, 'sorted');
    assert.deepEqual(over, { ok: false, code: 'daily_limit_reached', detail: { productId: 'sorted', period: 'day', periodStart: day, limit: 200 } });
    assert.equal(await o.read({ organisationId: a, taskId: `t201-${tag}` }), null, 'a refused task leaves no row');
    assert.equal((await create(o, a, `super-${tag}`, 'supercharged')).ok, true, 'own keys: not limited');
    at += 2 * 60 * 60 * 1000; // 1 am the next day in Melbourne
    assert.equal((await create(o, a, `next-${tag}`, 'sorted')).ok, true, 'a new day starts at zero');
    const usage = await createPostgresSmartTaskStore({ pool }).listUsage(a);
    assert.deepEqual(usage.filter((u) => u.productId === 'sorted' && u.period === 'day').map((u) => [u.periodStart, u.used]),
      [[day, 200], [smartTaskPeriods(at).day, 1]]);
  } finally { await pool.end(); }
});

test('concurrent creates never pass the limit and never lose a count', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a } = await fixture(pool);
    const limits = { allowanceFor: async () => ({ kind: 'daily_limit', perDay: 5, scope: 'per_app' }) };
    const o = orchestrator(pool, { limits });
    const tag = randomUUID().slice(0, 8);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => create(o, a, `c${i}-${tag}`, 'synced')));
    assert.equal(results.filter((r) => r.ok).length, 5);
    assert.ok(results.filter((r) => !r.ok).every((r) => r.code === 'daily_limit_reached'));
    const usage = await createPostgresSmartTaskStore({ pool }).listUsage(a);
    assert.equal(usage.find((u) => u.productId === 'synced' && u.period === 'day').used, 5);
    assert.equal(usage.find((u) => u.productId === 'synced' && u.period === 'month').used, 5);
    assert.equal(usage.find((u) => u.productId === '_account').used, 5);
  } finally { await pool.end(); }
});

test('Unlimited AI fair use is counted per calendar month and resets on the 1st (Melbourne)', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { b } = await fixture(pool);
    let at = Date.parse('2026-12-31T12:30:00.000Z'); // 11:30 pm on 31 December in Melbourne
    const o = orchestrator(pool, { now: () => at });
    const month = smartTaskPeriods(at).month;
    await asRole(pool, 'titan_smart_tasks', (c) => c.query(
      "INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used) VALUES ($1, 'solo', 'month', $2, 150000)", [b, month]), b);
    const tag = randomUUID().slice(0, 8);
    const over = await create(o, b, `m1-${tag}`, 'solo');
    assert.equal(over.code, 'monthly_limit_reached');
    assert.equal(over.detail.limit, 150000);
    at += 60 * 60 * 1000; // 1 January
    assert.equal((await create(o, b, `m2-${tag}`, 'solo')).ok, true);
  } finally { await pool.end(); }
});

test('the usage counter only goes up by one, and only in its own company\'s scope', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, b } = await fixture(pool);
    await asRole(pool, 'titan_smart_tasks', (c) => c.query(
      "INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used) VALUES ($1, 'sorted', 'day', '2026-12-13', 3)", [a]), a);
    await assert.rejects(asRole(pool, 'titan_smart_tasks', (c) => c.query(
      "UPDATE titan.smart_task_usage SET used = 0 WHERE organisation_id = $1", [a]), a), /only goes up by one|violates check/);
    await assert.rejects(asRole(pool, 'titan_smart_tasks', (c) => c.query(
      'DELETE FROM titan.smart_task_usage WHERE organisation_id = $1', [a]), a), (e) => e.code === '42501');
    const other = await asRole(pool, 'titan_smart_tasks', (c) => c.query(
      'UPDATE titan.smart_task_usage SET used = used + 1 WHERE organisation_id = $1', [a]), b);
    assert.equal(other.rowCount, 0);
    await assert.rejects(asRole(pool, 'titan_smart_tasks', (c) => c.query(
      "INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used) VALUES ($1, 'sorted', 'day', '2026-12-14', 1)", [a]), b),
    (e) => e.code === '42501');
  } finally { await pool.end(); }
});
