// Postgres adapter test for the Front Desk pairing store (migrations 0031, 0032 and 0037).
// Skipped unless FRONT_DESK_TEST_DATABASE_URL is set. CI points it at a freshly migrated database and logs in as
// titan_central_app, the NOINHERIT service login, so every store call goes through SET LOCAL ROLE
// titan_front_desk_pairing and the grants and row-level security of migration 0037. Organisation fixtures are written
// as titan_trusted_writer (CI grants that role to the login). A superuser URL also works for a local run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createFrontDeskPgStore } from '../src/front-desk-pairing-pg.mjs';
import { revokeSite, rotateSiteSecret } from '../src/front-desk-pairing.mjs';

const URL_ = process.env.FRONT_DESK_TEST_DATABASE_URL;
const skip = URL_ ? false : 'FRONT_DESK_TEST_DATABASE_URL not set';
// CI sets TITAN_REQUIRE_DB_TESTS=1 so a missing database fails this file instead of skipping its tests.
if (skip && process.env.TITAN_REQUIRE_DB_TESTS === '1') {
  throw new Error(`database test required but cannot run: ${skip}`);
}
// Loaded only when a database is configured, so skipped runs do not need the pg package.
async function makePool(connectionString) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString });
}
const sha = (v) => createHash('sha256').update(v).digest('hex');
const NOW = Date.now();

async function asRole(pool, role, task) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const r = await task(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

async function fixture(pool) {
  const org = randomUUID();
  const other = randomUUID();
  await asRole(pool, 'titan_trusted_writer', (c) => c.query(
    "INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ($1, $2, 'active'), ($3, $4, 'active')",
    [org, `fd-${org}`, other, `fd-${other}`],
  ));
  return { org, other };
}

test('pairing codes are single use, a provisioned site pairs once, and another company is refused', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createFrontDeskPgStore(pool);
    const { org, other } = await fixture(pool);
    const site = `site-${randomUUID().slice(0, 8)}`;
    const provisioned = sha('provisioned-secret');
    assert.equal(await store.provisionSite({ siteId: site, organisationId: org, secretSha256: provisioned }), true);
    assert.equal(await store.provisionSite({ siteId: site, organisationId: org, secretSha256: sha('other') }), false, 'provision once');
    assert.equal((await store.findSite(site)).status, 'provisioned');

    const codeA = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(codeA), organisationId: org, expiresAtMs: NOW + 900_000, nowMs: NOW });
    const found = await store.findPairingCode(sha(codeA));
    assert.equal(found.organisationId, org);
    assert.equal(found.consumed, false);
    assert.ok(Math.abs(found.expiresAtMs - (NOW + 900_000)) <= 1);

    assert.equal(await store.completePairing({ codeSha256: sha(codeA), siteId: site, organisationId: org, secretSha256: provisioned, nowMs: NOW }), true);
    assert.equal((await store.findPairingCode(sha(codeA))).consumed, true);
    assert.equal((await store.findSite(site)).status, 'active');
    assert.equal(await store.completePairing({ codeSha256: sha(codeA), siteId: site, organisationId: org, secretSha256: provisioned, nowMs: NOW }), false, 'reuse');

    const codeB = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(codeB), organisationId: org, expiresAtMs: NOW + 900_000, nowMs: NOW });
    assert.equal(await store.completePairing({ codeSha256: sha(codeB), siteId: site, organisationId: org, secretSha256: provisioned, nowMs: NOW }), true, 'same company re-pairs');
    assert.equal((await store.findSite(site)).secretSha256, provisioned, 'the provisioned secret is kept');

    const codeC = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(codeC), organisationId: other, expiresAtMs: NOW + 900_000, nowMs: NOW });
    assert.equal(await store.completePairing({ codeSha256: sha(codeC), siteId: site, organisationId: other, secretSha256: provisioned, nowMs: NOW }), false, 'company change');
    assert.equal((await store.findSite(site)).organisationId, org);
    assert.equal((await store.findPairingCode(sha(codeC))).consumed, false, 'refused change does not burn the code');
  } finally {
    await pool.end();
  }
});

test('a site that was never provisioned cannot be paired, and no site row is created', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createFrontDeskPgStore(pool);
    const { org } = await fixture(pool);
    const site = `site-${randomUUID().slice(0, 8)}`;
    const code = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(code), organisationId: org, expiresAtMs: NOW + 900_000, nowMs: NOW });
    assert.equal(await store.completePairing({ codeSha256: sha(code), siteId: site, organisationId: org, secretSha256: sha('x'), nowMs: NOW }), false);
    assert.equal(await store.findSite(site), null);
    assert.equal((await store.findPairingCode(sha(code))).consumed, false);
  } finally {
    await pool.end();
  }
});

test('an expired pairing code cannot be completed', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createFrontDeskPgStore(pool);
    const { org } = await fixture(pool);
    const site = `site-${randomUUID().slice(0, 8)}`;
    const provisioned = sha('expiry-secret');
    await store.provisionSite({ siteId: site, organisationId: org, secretSha256: provisioned });
    const code = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(code), organisationId: org, expiresAtMs: NOW + 60_000, nowMs: NOW });
    assert.equal(await store.completePairing({ codeSha256: sha(code), siteId: site, organisationId: org, secretSha256: provisioned, nowMs: NOW + 120_000 }), false);
    assert.equal((await store.findSite(site)).status, 'provisioned');
  } finally {
    await pool.end();
  }
});

test('a signed request nonce is recorded once', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createFrontDeskPgStore(pool);
    const key = `site-${randomUUID()}|${'a'.repeat(32)}`;
    assert.equal(await store.recordNonce(key, NOW + 300_000), true);
    assert.equal(await store.recordNonce(key, NOW + 300_000), false);
  } finally {
    await pool.end();
  }
});

test('the service login has no direct privilege; the pairing role is used for every store call', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const { rows } = await pool.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    if (!rows[0].rolsuper) {
      for (const table of ['front_desk_sites', 'front_desk_pairing_codes', 'front_desk_request_nonces']) {
        await assert.rejects(pool.query(`SELECT 1 FROM titan.${table} LIMIT 1`), (err) => err.code === '42501', table);
      }
    }
    await createFrontDeskPgStore(pool).verifyReady();
  } finally {
    await pool.end();
  }
});

test('rotation issues a new secret hash for the same company only, and a revoked site cannot be rotated or paired', { skip }, async () => {
  const pool = await makePool(URL_);
  try {
    const store = createFrontDeskPgStore(pool);
    const { org, other } = await fixture(pool);
    const site = `site-${randomUUID().slice(0, 8)}`;
    const first = sha('first-secret');
    await store.provisionSite({ siteId: site, organisationId: org, secretSha256: first });

    await assert.rejects(rotateSiteSecret({ store, siteId: site, organisationId: other, nowMs: NOW }), /not found/, 'other company');
    assert.equal((await store.findSite(site)).secretSha256, first);
    const secret = await rotateSiteSecret({ store, siteId: site, organisationId: org, nowMs: NOW });
    assert.match(secret, /^[0-9a-f]{64}$/);
    const rotated = await store.findSite(site);
    assert.equal(rotated.secretSha256, sha(secret), 'only the hash is stored');
    assert.equal(rotated.status, 'provisioned');

    // The old hash no longer completes a pairing; the new one does.
    const codeA = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(codeA), organisationId: org, expiresAtMs: NOW + 900_000, nowMs: NOW });
    assert.equal(await store.completePairing({ codeSha256: sha(codeA), siteId: site, organisationId: org, secretSha256: first, nowMs: NOW }), false);
    assert.equal((await store.findPairingCode(sha(codeA))).consumed, false, 'a refused pairing does not burn the code');
    assert.equal(await store.completePairing({ codeSha256: sha(codeA), siteId: site, organisationId: org, secretSha256: sha(secret), nowMs: NOW }), true);

    await assert.rejects(revokeSite({ store, siteId: site, organisationId: other, nowMs: NOW }), /not found/, 'other company');
    assert.equal((await store.findSite(site)).status, 'active');
    assert.equal(await revokeSite({ store, siteId: site, organisationId: org, nowMs: NOW }), true);
    const revoked = await store.findSite(site);
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.secretSha256, null, 'the secret hash is cleared');
    await assert.rejects(revokeSite({ store, siteId: site, organisationId: org, nowMs: NOW }), /already revoked/);
    await assert.rejects(rotateSiteSecret({ store, siteId: site, organisationId: org, nowMs: NOW }), /revoked/);
    assert.equal(await store.provisionSite({ siteId: site, organisationId: org, secretSha256: sha('again') }), false, 'no re-provisioning');

    const codeB = `code-${randomUUID()}`;
    await store.insertPairingCode({ codeSha256: sha(codeB), organisationId: org, expiresAtMs: NOW + 900_000, nowMs: NOW });
    assert.equal(await store.completePairing({ codeSha256: sha(codeB), siteId: site, organisationId: org, secretSha256: sha(secret), nowMs: NOW }), false);
    assert.equal((await store.findPairingCode(sha(codeB))).consumed, false);
  } finally {
    await pool.end();
  }
});
