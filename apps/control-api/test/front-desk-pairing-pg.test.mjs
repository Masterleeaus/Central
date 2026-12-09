// Postgres adapter test for the Front Desk pairing store (migration 0031). Needs a throwaway database with
// migration 0031 applied and titan.organisations present. Without FRONT_DESK_TEST_DATABASE_URL the suite is skipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { createFrontDeskPgStore } from '../src/front-desk-pairing-pg.mjs';

const URL_ = process.env.FRONT_DESK_TEST_DATABASE_URL;
const skip = URL_ ? false : 'FRONT_DESK_TEST_DATABASE_URL not set';
// Loaded only when a database is configured, so skipped runs do not need the pg package.
async function makePool(connectionString) {
  const { default: pg } = await import('pg');
  return new pg.Pool({ connectionString });
}
const sha = (v) => createHash('sha256').update(v).digest('hex');
const NOW = Date.now();

async function fixture(pool) {
  const org = randomUUID();
  const other = randomUUID();
  await pool.query('INSERT INTO titan.organisations (id) VALUES ($1), ($2)', [org, other]);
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
