import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLmsTenantAllowlist, lmsIdentityFromDecision, LMS_PRODUCT_ID, LMS_APPLICATION_ID} from '../src/lms-domain.mjs';
import {createLmsAdapter} from '../src/lms-adapter.mjs';

const ISSUER = 'https://id.example';
const ORG = '550e8400-e29b-41d4-a716-446655440000';
const SUBJECT = 'usr_lms00001';
const ALLOWED = 'org_lms_tenant_a';
const allowlist = createLmsTenantAllowlist([ALLOWED]);
const decision = (over = {}) => ({
  allowed: true, applicationId: 'academy', organisationId: ALLOWED,
  localUserId: 'lms-user-0001', localAccountId: 'lms-account-0001', ...over,
});

test('domain: product and legacy application ids', () => {
  assert.equal(LMS_PRODUCT_ID, 'lms');
  assert.equal(LMS_APPLICATION_ID, 'academy');
});

test('domain: an empty, duplicate or malformed allowlist is refused', () => {
  assert.throws(() => createLmsTenantAllowlist([]), TypeError);
  assert.throws(() => createLmsTenantAllowlist([ALLOWED, ALLOWED]), TypeError);
  assert.throws(() => createLmsTenantAllowlist(['person@example.com']), TypeError);
  assert.throws(() => createLmsTenantAllowlist('org_lms_tenant_a'), TypeError);
});

test('domain: an allowed decision maps to an LMS identity with companyRef', () => {
  assert.deepEqual({...lmsIdentityFromDecision({decision: decision(), issuer: ISSUER, subject: SUBJECT, allowlist})}, {
    productId: 'lms', applicationId: 'academy', issuer: ISSUER, subject: SUBJECT, companyRef: ALLOWED,
    localUserId: 'lms-user-0001', localAccountId: 'lms-account-0001',
  });
});

test('domain: refuses a decision for a company outside the allowlist', () => {
  assert.equal(lmsIdentityFromDecision({decision: decision({organisationId: 'org_other'}), issuer: ISSUER, subject: SUBJECT, allowlist}), null);
});

test('domain: refuses a decision for another application', () => {
  assert.equal(lmsIdentityFromDecision({decision: decision({applicationId: 'field'}), issuer: ISSUER, subject: SUBJECT, allowlist}), null);
});

test('domain: refuses a denied or missing decision', () => {
  assert.equal(lmsIdentityFromDecision({decision: decision({allowed: false}), issuer: ISSUER, subject: SUBJECT, allowlist}), null);
  assert.equal(lmsIdentityFromDecision({decision: null, issuer: ISSUER, subject: SUBJECT, allowlist}), null);
});

test('domain: refuses a decision without a local LMS account', () => {
  assert.equal(lmsIdentityFromDecision({decision: decision({localAccountId: undefined}), issuer: ISSUER, subject: SUBJECT, allowlist}), null);
  assert.equal(lmsIdentityFromDecision({decision: decision({localUserId: 'Jane Smith'}), issuer: ISSUER, subject: SUBJECT, allowlist}), null);
});

test('domain: an email address is never an LMS subject', () => {
  assert.equal(lmsIdentityFromDecision({decision: decision(), issuer: ISSUER, subject: 'jane@example.com', allowlist}), null);
});

test('adapter: resolves an allowlisted tenant for the verified subject', async () => {
  let seen;
  const adapter = createLmsAdapter({issuer: ISSUER, tenantAllowlist: allowlist, decide: async a => (seen = a, decision())});
  const identity = await adapter.resolve({issuer: ISSUER, subject: SUBJECT, organisationId: ORG});
  assert.equal(identity.companyRef, ALLOWED);
  assert.deepEqual(seen, {organisationId: ORG, subject: SUBJECT});
});

test('adapter: a different issuer is refused before authority is asked', async () => {
  let asked = false;
  const adapter = createLmsAdapter({issuer: ISSUER, tenantAllowlist: allowlist, decide: async () => (asked = true, decision())});
  assert.equal(await adapter.resolve({issuer: 'https://evil.example', subject: SUBJECT, organisationId: ORG}), null);
  assert.equal(asked, false);
});

test('adapter: a non-UUID organisation or an email subject is refused before authority is asked', async () => {
  let asked = false;
  const adapter = createLmsAdapter({issuer: ISSUER, tenantAllowlist: allowlist, decide: async () => (asked = true, decision())});
  assert.equal(await adapter.resolve({issuer: ISSUER, subject: SUBJECT, organisationId: ALLOWED}), null);
  assert.equal(await adapter.resolve({issuer: ISSUER, subject: 'jane@example.com', organisationId: ORG}), null);
  assert.equal(asked, false);
});

test('adapter: authority that returns a decision for another tenant yields no identity', async () => {
  const adapter = createLmsAdapter({issuer: ISSUER, tenantAllowlist: allowlist, decide: async () => decision({organisationId: 'org_other'})});
  assert.equal(await adapter.resolve({issuer: ISSUER, subject: SUBJECT, organisationId: ORG}), null);
});

test('adapter: authority errors fail closed', async () => {
  const adapter = createLmsAdapter({issuer: ISSUER, tenantAllowlist: allowlist, decide: async () => { throw Error('database unavailable'); }});
  assert.equal(await adapter.resolve({issuer: ISSUER, subject: SUBJECT, organisationId: ORG}), null);
});

test('adapter: construction requires an https issuer, an authority and an allowlist', () => {
  assert.throws(() => createLmsAdapter({issuer: 'http://id.example', decide: async () => null, tenantAllowlist: allowlist}), TypeError);
  assert.throws(() => createLmsAdapter({issuer: ISSUER, tenantAllowlist: allowlist}), TypeError);
  assert.throws(() => createLmsAdapter({issuer: ISSUER, decide: async () => null}), TypeError);
});
