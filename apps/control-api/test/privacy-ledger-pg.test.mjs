// Postgres adapter test for the privacy ledger store (migrations 0034 and 0047). Needs a throwaway database with every
// migration applied. Without PRIVACY_LEDGER_TEST_DATABASE_URL the suite is skipped. The store itself switches to the
// titan_privacy_ledger role (0047); the URL logs in as the database owner only so the fixtures can write organisations
// and memberships (CI uses the postgres user on titan_stores_ci).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createPrivacyLedger, createMemoryStore, verifyReceipt } from '../src/privacy-ledger.mjs';
import { createAsyncPrivacyLedger } from '../src/privacy-ledger-async.mjs';
import { createPrivacyPgStore } from '../src/privacy-ledger-pg.mjs';

const URL_ = process.env.PRIVACY_LEDGER_TEST_DATABASE_URL;
const skip = URL_ ? false : 'PRIVACY_LEDGER_TEST_DATABASE_URL not set';
// CI sets TITAN_REQUIRE_DB_TESTS=1 so a missing database fails this file instead of skipping its tests.
if (skip && process.env.TITAN_REQUIRE_DB_TESTS === '1') {
  throw new Error(`database test required but cannot run: ${skip}`);
}
// Loaded only when a database is configured, so skipped runs do not need the pg package.
async function makePool(connectionString) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString });
}
const SECRET = 'r'.repeat(40);
const providers = { 'example-ai': { purposes: ['third_party_ai'], regions: ['eu-west-1'], disclosureVersion: '2026-01' } };
const admin = { subject: 'usr_admin', role: 'admin', scopes: ['consent:manage'] };

async function fixture(pool) {
  const org = randomUUID();
  const other = randomUUID();
  await pool.query(
    "INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ($1, $2, 'active'), ($3, $4, 'active')",
    [org, `pl-${org}`, other, `pl-${other}`],
  );
  return { org, other };
}

/** Builds real signed entries with the ledger, using a memory store, then reads them back from the PG store. */
function entriesFor(organisationId) {
  const ledger = createPrivacyLedger({ secret: SECRET, providers, clock: () => '2026-03-01T00:00:00.000Z', store: createMemoryStore() });
  const base = { organisationId, siteId: 'site-1', product: 'supercharged', purpose: 'third_party_ai', provider: 'example-ai',
    region: 'eu-west-1', disclosureVersion: '2026-01', actor: admin };
  assert.equal(ledger.recordConsent({ ...base, action: 'grant' }).ok, true);
  assert.equal(ledger.recordConsent({ ...base, action: 'withdraw', provider: null, region: null, disclosureVersion: null }).ok, true);
  return ledger.store.list(organisationId);
}

test('entries round trip with receipts intact, in insertion order, and stay tenant scoped', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createPrivacyPgStore(pool);
    const { org, other } = await fixture(pool);
    const entries = entriesFor(org);
    let count = 0;
    for (const e of entries) count = await store.append(e);
    assert.ok(count >= entries.length);

    const back = await store.list(org);
    assert.deepEqual(back, entries);
    assert.equal(back.every((e) => verifyReceipt(SECRET, e)), true);
    assert.deepEqual(await store.list(other), []);
  } finally {
    await pool.end();
  }
});

test('the table refuses an unknown kind, a malformed receipt and a non-object entry', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { org } = await fixture(pool);
    const good = '0'.repeat(64);
    await assert.rejects(pool.query(
      `INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry) VALUES ($1, 'deleted', $2, '{}')`, [org, good]));
    await assert.rejects(pool.query(
      `INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry) VALUES ($1, 'consent', 'short', '{}')`, [org]));
    await assert.rejects(pool.query(
      `INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, product, receipt, entry) VALUES ($1, 'consent', 'desk', $2, '{}')`, [org, good]));
    await assert.rejects(pool.query(
      `INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry) VALUES ($1, 'consent', $2, '[]')`, [org, good]));
  } finally {
    await pool.end();
  }
});

test('the store refuses a non-uuid organisation and reads nothing for one', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createPrivacyPgStore(pool);
    await assert.rejects(store.append({ organisationId: 'org-1', kind: 'consent', receipt: '0'.repeat(64) }), TypeError);
    assert.deepEqual(await store.list('org-1'), []);
  } finally {
    await pool.end();
  }
});

test('migration 0047: the store runs as titan_privacy_ledger, rows are append-only, and synced and solo are accepted', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createPrivacyPgStore(pool);
    await store.verifyReady();
    const { org } = await fixture(pool);
    for (const product of ['synced', 'solo']) {
      const ledger = createPrivacyLedger({ secret: SECRET, providers, store: createMemoryStore() });
      ledger.recordConsent({ organisationId: org, siteId: 'site-1', product, purpose: 'third_party_ai', provider: 'example-ai',
        region: 'eu-west-1', disclosureVersion: '2026-01', action: 'grant', actor: admin });
      await store.append(ledger.store.list(org)[0]);
    }
    assert.deepEqual((await store.list(org)).map((e) => e.product), ['synced', 'solo']);
    await assert.rejects(pool.query('UPDATE titan.privacy_ledger_entries SET kind = kind WHERE organisation_id = $1', [org]), /append-only/);
    await assert.rejects(pool.query('DELETE FROM titan.privacy_ledger_entries WHERE organisation_id = $1', [org]), /append-only/);
    const { rows } = await pool.query("SELECT current_user AS u");
    assert.notEqual(rows[0].u, 'titan_privacy_ledger', 'the role switch is transaction-local');
  } finally {
    await pool.end();
  }
});

test('migration 0047: member roles come only from active memberships of the scoped organisation', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createPrivacyPgStore(pool);
    const { org, other } = await fixture(pool);
    const subject = `pl-sub-${randomUUID()}`;
    const identity = randomUUID();
    await pool.query("INSERT INTO titan.identities (id, logto_subject, state) VALUES ($1, $2, 'active')", [identity, subject]);
    await pool.query("INSERT INTO titan.memberships (id, identity_id, organisation_id, role, state) VALUES ($1, $2, $3, 'owner', 'active'), ($4, $2, $5, 'member', 'suspended')",
      [randomUUID(), identity, org, randomUUID(), other]);
    assert.equal(await store.memberRole(org, subject), 'owner');
    assert.equal(await store.memberRole(other, subject), null, 'a suspended membership has no role');
    assert.equal(await store.memberRole(org, 'nobody'), null);
    assert.equal(await store.memberRole('org-1', subject), null);
  } finally {
    await pool.end();
  }
});

test('migration 0047: a second data request with the same id is refused by the database, across ledger instances', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { org } = await fixture(pool);
    const owner = { subject: 'usr_owner', role: 'owner', scopes: ['data:export'] };
    const a = createAsyncPrivacyLedger({ secret: SECRET, providers, store: createPrivacyPgStore(pool) });
    const b = createAsyncPrivacyLedger({ secret: SECRET, providers, store: createPrivacyPgStore(pool) });
    const req = { organisationId: org, requestId: 'req-1', kind: 'export', scope: 'company', actor: owner, products: ['sorted', 'solo'] };
    const results = await Promise.all([a.requestDataAction(req), b.requestDataAction(req)]);
    assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
    assert.equal(results.find((r) => !r.ok).reason, 'duplicate_request');
    assert.equal((await b.recordSubrequest({ organisationId: org, requestId: 'req-1', product: 'sorted', outcome: 'done' })).status, 'open');
    assert.equal((await a.recordSubrequest({ organisationId: org, requestId: 'req-1', product: 'solo', outcome: 'done' })).status, 'complete');
  } finally {
    await pool.end();
  }
});
