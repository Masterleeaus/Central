// PostgreSQL Front Desk plan level writer (migration 0044) against a real database.
// Skipped unless FRONT_DESK_TEST_DATABASE_URL is set. CI points it at a freshly migrated database and logs in as
// titan_central_app, the NOINHERIT service login, so the writer goes through SET LOCAL ROLE titan_front_desk_billing and
// the 0044 grants and row-level security. Fixtures are written as titan_trusted_writer and titan_front_desk_pairing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createFrontDeskPgStore } from '../src/front-desk-pairing-pg.mjs';
import { createFrontDeskPlanLevelPgStore } from '../src/front-desk-plan-levels-pg.mjs';

const URL_ = process.env.FRONT_DESK_TEST_DATABASE_URL;
const skip = URL_ ? false : 'FRONT_DESK_TEST_DATABASE_URL not set';
if (skip && process.env.TITAN_REQUIRE_DB_TESTS === '1') {
  throw new Error(`database test required but cannot run: ${skip}`);
}
async function makePool(connectionString) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString });
}
const sha = (v) => createHash('sha256').update(v).digest('hex');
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

/** Two companies; company A has two sites (one paired, one only provisioned), company B one paired site. */
async function fixture(pool) {
  const a = randomUUID();
  const b = randomUUID();
  await asRole(pool, 'titan_trusted_writer', (c) => c.query(
    "INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ($1, $2, 'active'), ($3, $4, 'active')",
    [a, `fdb-${a}`, b, `fdb-${b}`],
  ));
  const sites = createFrontDeskPgStore(pool);
  const tag = randomUUID().slice(0, 8);
  const ids = { a1: `a1-${tag}`, a2: `a2-${tag}`, b1: `b1-${tag}` };
  await sites.provisionSite({ siteId: ids.a1, organisationId: a, secretSha256: sha(`${tag}a1`) });
  await sites.provisionSite({ siteId: ids.a2, organisationId: a, secretSha256: sha(`${tag}a2`) });
  await sites.provisionSite({ siteId: ids.b1, organisationId: b, secretSha256: sha(`${tag}b1`) });
  return { a, b, ids, sites };
}

const change = (org, over = {}) => ({
  provider: 'paypal', subscriptionId: `I-${org.slice(0, 8)}`, organisationId: org, providerEventId: 'WH-1',
  occurredAt: '2026-12-01T00:00:00.000Z', planId: 'frontdesk_agent_team_standard', planLevel: 'agent_team',
  until: new Date(Date.now() + 30 * DAY).toISOString(), ...over,
});

async function auditRows(pool, org) {
  return asRole(pool, 'titan_front_desk_billing', async (c) => (await c.query(
    'SELECT site_id, from_level, to_level, source, provider, subscription_id, event_ref FROM titan.front_desk_plan_level_audit WHERE organisation_id = $1 ORDER BY seq',
    [org])).rows, org);
}

test('a Front Desk subscription sets every site of its company, never another company, and is audited', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, b, ids, sites } = await fixture(pool);
    const levels = createFrontDeskPlanLevelPgStore(pool);
    await levels.verifyReady();
    const c1 = change(a);
    const out = await levels.apply(c1);
    assert.equal(out.planLevel, 'agent_team');
    assert.equal(out.sitesChanged, 2);
    for (const id of [ids.a1, ids.a2]) {
      const row = await sites.findSite(id);
      assert.equal(row.planLevel, 'agent_team', id);
      assert.equal(row.planLevelUntil, Date.parse(c1.until), id);
    }
    assert.equal((await sites.findSite(ids.b1)).planLevel, 'free', 'the other company is untouched');
    const audit = await auditRows(pool, a);
    assert.equal(audit.length, 2);
    assert.ok(audit.every((r) => r.from_level === 'free' && r.to_level === 'agent_team' && r.source === 'billing_event'
      && r.provider === 'paypal' && r.subscription_id === c1.subscriptionId && r.event_ref === sha(c1.providerEventId)));
    assert.deepEqual(await auditRows(pool, b), []);
    // B's scope never sees A's grant or audit rows.
    const seen = await asRole(pool, 'titan_front_desk_billing', async (c) => (await c.query(
      'SELECT count(*)::int AS n FROM titan.front_desk_plan_grants WHERE organisation_id = $1', [a])).rows[0].n, b);
    assert.equal(seen, 0);
  } finally { await pool.end(); }
});

test('replay and ordering: the same event writes nothing new, an older event is ignored, a refund returns sites to free', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, ids, sites } = await fixture(pool);
    const levels = createFrontDeskPlanLevelPgStore(pool);
    const c1 = change(a, { providerEventId: 'WH-2', occurredAt: '2026-12-02T00:00:00.000Z' });
    await levels.apply(c1);
    const before = (await auditRows(pool, a)).length;
    assert.equal((await levels.apply(c1)).sitesChanged, 0, 'replay');
    const older = change(a, { providerEventId: 'WH-1', occurredAt: '2026-12-01T00:00:00.000Z', planLevel: 'free', until: null });
    assert.equal((await levels.apply(older)).planLevel, 'agent_team', 'an older event does not move the grant back');
    assert.equal((await auditRows(pool, a)).length, before);
    const refund = change(a, { providerEventId: 'WH-3', occurredAt: '2026-12-03T00:00:00.000Z', planLevel: 'free', until: null });
    await levels.apply(refund);
    assert.equal((await sites.findSite(ids.a1)).planLevel, 'free');
    assert.equal((await sites.findSite(ids.a1)).planLevelUntil, null);
    assert.deepEqual((await auditRows(pool, a)).slice(-2).map((r) => [r.from_level, r.to_level]), [['agent_team', 'free'], ['agent_team', 'free']]);
  } finally { await pool.end(); }
});

test('a lapsed subscription with no event: the read check drops the sites to free, or to another running subscription', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, ids, sites } = await fixture(pool);
    const levels = createFrontDeskPlanLevelPgStore(pool);
    const now = Date.now();
    await levels.apply(change(a, { subscriptionId: 'I-TEAM', until: new Date(now + DAY).toISOString() }));
    await levels.apply(change(a, { subscriptionId: 'I-ASSIST', planId: 'frontdesk_assistant_light', planLevel: 'assistant', until: new Date(now + 3 * DAY).toISOString() }));
    assert.equal((await sites.findSite(ids.a1)).planLevel, 'agent_team');
    assert.equal(await levels.refresh({ organisationId: a, nowMs: now + 2 * DAY }), 'assistant', 'falls back to the running subscription');
    assert.equal((await sites.findSite(ids.a2)).planLevel, 'assistant');
    assert.equal(await levels.refresh({ organisationId: a, nowMs: now + 4 * DAY }), 'free');
    assert.equal((await sites.findSite(ids.a1)).planLevel, 'free');
    const audit = await auditRows(pool, a);
    assert.ok(audit.slice(-4).every((r) => r.source === 'read_check' && r.provider === null && r.event_ref === null));
  } finally { await pool.end(); }
});

test('the pairing role still cannot write plan levels, and the billing role cannot read secrets or change other columns', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { a, b, ids } = await fixture(pool);
    for (const column of ['plan_level', 'plan_level_until']) {
      await assert.rejects(asRole(pool, 'titan_front_desk_pairing', (c) => c.query(
        `UPDATE titan.front_desk_sites SET ${column} = ${column === 'plan_level' ? "'agent_team'" : 'now()'} WHERE site_id = $1`, [ids.a1])),
      (e) => e.code === '42501', column);
    }
    await assert.rejects(asRole(pool, 'titan_front_desk_billing', (c) => c.query('SELECT secret_sha256 FROM titan.front_desk_sites'), a),
      (e) => e.code === '42501');
    await assert.rejects(asRole(pool, 'titan_front_desk_billing', (c) => c.query("UPDATE titan.front_desk_sites SET status = 'revoked' WHERE site_id = $1", [ids.a1]), a),
      (e) => e.code === '42501');
    const other = await asRole(pool, 'titan_front_desk_billing', (c) => c.query(
      "UPDATE titan.front_desk_sites SET plan_level = 'assistant', plan_level_until = now() + interval '1 day' WHERE site_id = $1", [ids.b1]), a);
    assert.equal(other.rowCount, 0, 'another company\'s site is not visible in this scope');
    await assert.rejects(asRole(pool, 'titan_front_desk_billing', (c) => c.query(
      'DELETE FROM titan.front_desk_plan_level_audit'), a), (e) => e.code === '42501');
    // A grant for one company cannot be written in another company's scope.
    await assert.rejects(asRole(pool, 'titan_front_desk_billing', (c) => c.query(
      `INSERT INTO titan.front_desk_plan_grants (provider, subscription_id, organisation_id, plan_id, plan_level, until, position_at, position_event_id)
       VALUES ('paypal', 'I-X', $1, 'frontdesk_assistant_light', 'assistant', now() + interval '1 day', now(), 'WH-X')`, [b]), a),
    (e) => e.code === '42501');
    // The service login itself holds nothing.
    const c = await pool.connect();
    try {
      await assert.rejects(c.query('SELECT 1 FROM titan.front_desk_plan_grants'), (e) => e.code === '42501');
    } finally { c.release(); }
  } finally { await pool.end(); }
});
