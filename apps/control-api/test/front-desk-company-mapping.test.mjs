import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  verifyTenantContext, resolveSiteBinding, resolveRequestCompany, planSiteBinding, assertCompanyUuid,
  isCompanyUuid, isSiteLocalId, TENANT_CONTEXT_CONTRACT,
} from '../src/front-desk-company-mapping.mjs';
import { canonicalJson } from '../../../packages/control-plane/dist/index.js';

const SECRET = 'fake-site-secret-for-tests-0123456789abcdef';
const COMPANY_A = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const COMPANY_B = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const SITE_1 = 'site-one';
const SITE_2 = 'site-two';
const NOW = Date.parse('2026-06-01T10:00:00.000Z');
const NONCE = 'a'.repeat(32);

function contextFor(over = {}) {
  return {
    audience: 'tzfd-front-desk', companyId: COMPANY_A, contract: TENANT_CONTEXT_CONTRACT,
    expiresAt: '2026-06-01T10:04:00.000Z', issuedAt: '2026-06-01T10:00:00.000Z', nonce: NONCE, siteId: SITE_1,
    ...over,
  };
}
const signed = (context, secret = SECRET) => ({
  context, signature: createHmac('sha256', secret).update(canonicalJson(context), 'utf8').digest('hex'),
});
const freshNonces = () => { const seen = new Set(); return async (key) => { if (seen.has(key)) return false; seen.add(key); return true; }; };
const verify = (over = {}, extra = {}) => {
  const { context, signature } = signed(contextFor(over), extra.secret);
  return verifyTenantContext({ context, signature, secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce: freshNonces(), ...extra });
};

test('a signed tenant context for the site resolves to the Central company UUID', async () => {
  const result = await verify();
  assert.equal(result.ok, true);
  assert.equal(result.companyId, COMPANY_A);
});

test('an integer site-local company id is refused even when correctly signed', async () => {
  for (const companyId of [1, '1', '42']) {
    const result = await verify({ companyId });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'site_local_id_not_company');
  }
});

test('a non-UUID or nil company id is refused', async () => {
  for (const companyId of ['COMPANY-A', COMPANY_A.toUpperCase(), '00000000-0000-0000-0000-000000000000', 'a'.repeat(36)]) {
    const result = await verify({ companyId });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_company');
  }
});

test('a context signed with another site secret, or altered after signing, is refused', async () => {
  const other = signed(contextFor(), 'another-site-secret-0123456789abcdef0');
  const signedOther = await verifyTenantContext({ context: other.context, signature: other.signature, secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce: freshNonces() });
  assert.equal(signedOther.reason, 'bad_signature');
  const { context, signature } = signed(contextFor());
  const altered = await verifyTenantContext({ context: { ...context, companyId: COMPANY_B }, signature, secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce: freshNonces() });
  assert.equal(altered.reason, 'bad_signature');
  const badHex = await verifyTenantContext({ context, signature: signature.toUpperCase(), secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce: freshNonces() });
  assert.equal(badHex.reason, 'bad_signature');
});

test('a context issued for one site is refused for another site (cross-site access)', async () => {
  const { context, signature } = signed(contextFor({ siteId: SITE_2 }));
  const result = await verifyTenantContext({ context, signature, secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce: freshNonces() });
  assert.equal(result.reason, 'site_mismatch');
});

test('audience, contract, shape and time window are checked', async () => {
  assert.equal((await verify({ audience: 'other-service' })).reason, 'audience_mismatch');
  assert.equal((await verify({ contract: 'tzfd-tenant-context/2' })).reason, 'unsupported_contract');
  assert.equal((await verify({ nonce: 'XYZ' })).reason, 'invalid_context');
  assert.equal((await verify({ issuedAt: '2026-06-01 10:00:00' })).reason, 'invalid_context');
  assert.equal((await verify({ issuedAt: '2026-06-01T10:10:00.000Z', expiresAt: '2026-06-01T10:15:00.000Z' })).reason, 'from_future');
  assert.equal((await verify({ issuedAt: '2026-05-31T10:00:00.000Z', expiresAt: '2026-06-01T09:59:00.000Z' })).reason, 'expired');
  assert.equal((await verify({ expiresAt: '2026-06-01T10:06:00.000Z' })).reason, 'lifetime_invalid');
  const extra = { ...contextFor(), extra: 'x' };
  const { signature } = signed(extra);
  const result = await verifyTenantContext({ context: extra, signature, secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce: freshNonces() });
  assert.equal(result.reason, 'invalid_context');
});

test('a replayed context is refused and the nonce is recorded only after the other checks pass', async () => {
  const consumed = new Set();
  const consumeNonce = async (key) => { if (consumed.has(key)) return false; consumed.add(key); return true; };
  const first = await verify({}, { consumeNonce });
  const second = await verify({}, { consumeNonce });
  assert.equal(first.ok, true);
  assert.equal(second.reason, 'replayed');
  // A refused context does not use up its nonce.
  const badSig = signed(contextFor({ nonce: 'b'.repeat(32) }));
  await verifyTenantContext({ context: badSig.context, signature: '0'.repeat(64), secret: SECRET, siteId: SITE_1, now: NOW, consumeNonce });
  assert.equal(consumed.size, 1);
});

test('a site binding returns only the bound UUID and refuses wrong, revoked and missing mappings', () => {
  const binding = { siteId: SITE_1, companyId: COMPANY_A, status: 'active', revokedAt: null };
  assert.deepEqual({ ...resolveSiteBinding({ binding, siteId: SITE_1 }) }, { ok: true, companyId: COMPANY_A, siteId: SITE_1 });
  assert.equal(resolveSiteBinding({ binding, siteId: SITE_1, companyId: COMPANY_B }).reason, 'company_mismatch');
  assert.equal(resolveSiteBinding({ binding, siteId: SITE_1, companyId: 1 }).reason, 'site_local_id_not_company');
  assert.equal(resolveSiteBinding({ binding: { ...binding, status: 'revoked' }, siteId: SITE_1 }).reason, 'revoked_mapping');
  assert.equal(resolveSiteBinding({ binding: { ...binding, revokedAt: '2026-05-01T00:00:00Z' }, siteId: SITE_1 }).reason, 'revoked_mapping');
  assert.equal(resolveSiteBinding({ binding: null, siteId: SITE_1 }).reason, 'missing_mapping');
  assert.equal(resolveSiteBinding({ binding, siteId: SITE_2 }).reason, 'site_mismatch');
});

test('an integer stored as the binding company is never treated as a company', () => {
  const binding = { siteId: SITE_1, companyId: '1', status: 'active', revokedAt: null };
  assert.equal(resolveSiteBinding({ binding, siteId: SITE_1 }).reason, 'invalid_mapping');
});

test('request resolution uses the stored binding, refuses integers, and lets several sites share one company', async () => {
  const bindings = new Map([
    [SITE_1, { siteId: SITE_1, companyId: COMPANY_A, status: 'active', revokedAt: null }],
    [SITE_2, { siteId: SITE_2, companyId: COMPANY_A, status: 'active', revokedAt: null }],
  ]);
  const store = { findSiteBinding: async (siteId) => bindings.get(siteId) ?? null };
  assert.equal((await resolveRequestCompany({ store, siteId: SITE_1 })).companyId, COMPANY_A);
  assert.equal((await resolveRequestCompany({ store, siteId: SITE_2 })).companyId, COMPANY_A);
  assert.equal((await resolveRequestCompany({ store, siteId: SITE_1, presentedCompanyId: 1 })).reason, 'site_local_id_not_company');
  assert.equal((await resolveRequestCompany({ store, siteId: SITE_1, presentedCompanyId: COMPANY_B })).reason, 'company_mismatch');
  assert.equal((await resolveRequestCompany({ store, siteId: 'unknown-site' })).reason, 'missing_mapping');
  assert.equal((await resolveRequestCompany({ store, siteId: 'bad site!' })).reason, 'invalid_site');
});

test('a site cannot be moved to another company by a plain re-pair', () => {
  assert.equal(planSiteBinding({ existing: undefined, companyId: COMPANY_A }), 'create');
  assert.equal(planSiteBinding({ existing: { companyId: COMPANY_A, status: 'revoked' }, companyId: COMPANY_B }), 'create');
  assert.equal(planSiteBinding({ existing: { companyId: COMPANY_A, status: 'active' }, companyId: COMPANY_A }), 'rotate');
  assert.equal(planSiteBinding({ existing: { companyId: COMPANY_A, status: 'active' }, companyId: COMPANY_B }), 'company_change_required');
  assert.throws(() => planSiteBinding({ existing: undefined, companyId: 1 }), /invalid Central company id/);
});

test('identifier helpers separate integers from UUIDs', () => {
  assert.equal(isCompanyUuid(COMPANY_A), true);
  assert.equal(isCompanyUuid('1'), false);
  assert.equal(isSiteLocalId(1), true);
  assert.equal(isSiteLocalId(COMPANY_A), false);
  assert.throws(() => assertCompanyUuid(1), /site-local integer/);
  assert.equal(assertCompanyUuid(COMPANY_A), COMPANY_A);
});

test('the verifier refuses to run without a usable site secret', async () => {
  await assert.rejects(() => verifyTenantContext({ context: contextFor(), signature: '0'.repeat(64), secret: 'short', siteId: SITE_1, now: NOW, consumeNonce: freshNonces() }), /site secret/);
});
