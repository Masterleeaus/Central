import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import {
  rotateSiteSecret, revokeSite, createMemorySiteLifecycleStore, createFrontDeskSiteLifecyclePgStore,
} from '../src/front-desk-site-lifecycle.mjs';
import { resolveRequestCompany, verifyTenantContext, TENANT_CONTEXT_CONTRACT } from '../src/front-desk-company-mapping.mjs';
import { canonicalJson } from '../../../packages/control-plane/dist/index.js';

const COMPANY_A = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const COMPANY_B = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const NOW = Date.parse('2026-06-01T10:00:00.000Z');
const sha = (v) => createHash('sha256').update(v, 'utf8').digest('hex');
const OLD_SECRET = 'old-site-secret-0123456789abcdef0123456789abcdef';
let counter = 0;
const random = (n) => Buffer.alloc(n, ++counter);

function storeWith(rows) {
  return createMemorySiteLifecycleStore(new Map(rows.map((row) => [row.siteId, { planLevel: 'free', rotatedAt: null, revokedAt: null, ...row }])));
}
const site = (over = {}) => ({ siteId: 'site-one', organisationId: COMPANY_A, status: 'active', secretSha256: sha(OLD_SECRET), ...over });
// The binding a resolver reads, built from the stored row.
const bindingStore = (store) => ({
  findSiteBinding: async (siteId) => {
    const row = await store.findSite(siteId);
    return row && { siteId: row.siteId, companyId: row.organisationId, status: row.status, revokedAt: row.revokedAt };
  },
});

test('rotation returns a new secret once, stores only its hash, and keeps the binding', async () => {
  const store = storeWith([site()]);
  const secret = await rotateSiteSecret({ store, siteId: 'site-one', organisationId: COMPANY_A, nowMs: NOW, random });
  assert.match(secret, /^[0-9a-f]{64}$/);
  const row = await store.findSite('site-one');
  assert.equal(row.secretSha256, sha(secret));
  assert.notEqual(row.secretSha256, sha(OLD_SECRET));
  assert.equal(row.rotatedAt, NOW);
  assert.equal(row.organisationId, COMPANY_A);
  assert.equal(row.status, 'active');
  assert.equal(JSON.stringify(row).includes(secret), false, 'secret is never stored');
  assert.equal((await resolveRequestCompany({ store: bindingStore(store), siteId: 'site-one' })).companyId, COMPANY_A);
});

test('after rotation a tenant context signed with the old secret no longer verifies', async () => {
  const store = storeWith([site()]);
  const secret = await rotateSiteSecret({ store, siteId: 'site-one', organisationId: COMPANY_A, nowMs: NOW, random });
  const context = { audience: 'tzfd-front-desk', companyId: COMPANY_A, contract: TENANT_CONTEXT_CONTRACT,
    expiresAt: '2026-06-01T10:04:00.000Z', issuedAt: '2026-06-01T10:00:00.000Z', nonce: 'c'.repeat(32),
    scope: 'hosted.request', siteId: 'site-one' };
  const signature = createHmac('sha256', OLD_SECRET).update(canonicalJson(context), 'utf8').digest('hex');
  const args = { context, signature, siteId: 'site-one', now: NOW, consumeNonce: async () => true,
    grantedScopes: ['hosted.request'], requiredScope: 'hosted.request' };
  assert.equal((await verifyTenantContext({ ...args, secret })).reason, 'bad_signature');
  const fresh = createHmac('sha256', secret).update(canonicalJson(context), 'utf8').digest('hex');
  assert.equal((await verifyTenantContext({ ...args, signature: fresh, secret })).ok, true);
});

test('a provisioned site can be rotated; a revoked, unknown or other company site cannot', async () => {
  const store = storeWith([site({ siteId: 'prov', status: 'provisioned' }), site({ siteId: 'gone', status: 'revoked', secretSha256: null, revokedAt: NOW - 1 })]);
  assert.match(await rotateSiteSecret({ store, siteId: 'prov', organisationId: COMPANY_A, nowMs: NOW, random }), /^[0-9a-f]{64}$/);
  assert.equal((await store.findSite('prov')).status, 'provisioned');
  await assert.rejects(() => rotateSiteSecret({ store, siteId: 'gone', organisationId: COMPANY_A, nowMs: NOW, random }), /not rotatable/);
  await assert.rejects(() => rotateSiteSecret({ store, siteId: 'nobody', organisationId: COMPANY_A, nowMs: NOW, random }), /not rotatable/);
  await assert.rejects(() => rotateSiteSecret({ store, siteId: 'prov', organisationId: COMPANY_B, nowMs: NOW, random }), /not rotatable/);
  assert.equal((await store.findSite('gone')).secretSha256, null, 'a revoked site stays without a secret');
});

test('revoke disconnects only a live site of the same company and the binding then refuses', async () => {
  const store = storeWith([site(), site({ siteId: 'site-two' })]);
  assert.equal(await revokeSite({ store, siteId: 'site-one', organisationId: COMPANY_B, nowMs: NOW }), false, 'other company');
  assert.equal((await store.findSite('site-one')).status, 'active');
  assert.equal(await revokeSite({ store, siteId: 'site-one', organisationId: COMPANY_A, nowMs: NOW }), true);
  const row = await store.findSite('site-one');
  assert.equal(row.status, 'revoked');
  assert.equal(row.secretSha256, null);
  assert.equal(row.revokedAt, NOW);
  assert.equal(await revokeSite({ store, siteId: 'site-one', organisationId: COMPANY_A, nowMs: NOW }), false, 'already revoked');
  assert.equal(await revokeSite({ store, siteId: 'nobody', organisationId: COMPANY_A, nowMs: NOW }), false);
  const resolver = bindingStore(store);
  assert.equal((await resolveRequestCompany({ store: resolver, siteId: 'site-one' })).reason, 'revoked_mapping');
  // The company's other site is untouched (one company, several sites).
  assert.equal((await resolveRequestCompany({ store: resolver, siteId: 'site-two' })).companyId, COMPANY_A);
  await assert.rejects(() => rotateSiteSecret({ store, siteId: 'site-one', organisationId: COMPANY_A, nowMs: NOW, random }), /not rotatable/);
});

test('rotate and revoke refuse integer company ids, bad site ids and a missing store', async () => {
  const store = storeWith([site()]);
  for (const fn of [rotateSiteSecret, revokeSite]) {
    await assert.rejects(() => fn({ store, siteId: 'site-one', organisationId: 1, nowMs: NOW, random }), /site-local integer/);
    await assert.rejects(() => fn({ store, siteId: 'site-one', organisationId: '1', nowMs: NOW, random }), /site-local integer/);
    await assert.rejects(() => fn({ store, siteId: 'site-one', organisationId: 'not-a-uuid', nowMs: NOW, random }), /invalid Central company id/);
    await assert.rejects(() => fn({ store, siteId: 'bad site!', organisationId: COMPANY_A, nowMs: NOW, random }), /invalid site id/);
    await assert.rejects(() => fn({ store, siteId: 'site-one', organisationId: COMPANY_A, nowMs: -1, random }), /invalid time/);
    await assert.rejects(() => fn({ store: {}, siteId: 'site-one', organisationId: COMPANY_A, nowMs: NOW, random }), /store required/);
  }
  assert.equal((await store.findSite('site-one')).secretSha256, sha(OLD_SECRET), 'refusals change nothing');
});

test('the Postgres store scopes each update to the site, the company and a live status', async () => {
  const calls = [];
  const pool = { query: async (sql, params) => { calls.push({ sql, params }); return { rowCount: params[0] === 'site-one' ? 1 : 0 }; } };
  const store = createFrontDeskSiteLifecyclePgStore(pool);
  assert.equal(await store.rotateSiteSecret({ siteId: 'site-one', organisationId: COMPANY_A, secretSha256: sha('x'), nowMs: NOW }), true);
  assert.equal(await store.revokeSite({ siteId: 'site-two', organisationId: COMPANY_A, nowMs: NOW }), false);
  for (const { sql } of calls) {
    assert.match(sql, /WHERE site_id = \$1::text AND organisation_id = \$2::uuid AND status IN \('provisioned', 'active'\)/);
  }
  assert.match(calls[0].sql, /SET secret_sha256 = \$3::text, rotated_at = /);
  assert.deepEqual(calls[0].params, ['site-one', COMPANY_A, sha('x'), NOW]);
  assert.match(calls[1].sql, /SET status = 'revoked', secret_sha256 = NULL, revoked_at = /);
  assert.deepEqual(calls[1].params, ['site-two', COMPANY_A, NOW]);
  assert.throws(() => createFrontDeskSiteLifecyclePgStore({}), /pool required/);
});
