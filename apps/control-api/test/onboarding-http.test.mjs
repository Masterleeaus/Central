/** Customer onboarding routes and their mount (issue #41). Fixture IDs only; no network and no database. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createOnboardingHandler, readOnboardingGate } from '../src/onboarding-http.mjs';
import { createOperatorPlane, ONBOARDING_COMMAND_KINDS, readOnboardingProductGates, onboardingStuckLogger } from '../src/operator-config.mjs';
import { createCentralHandler } from '../src/app.mjs';
import { createMetrics } from '../src/metrics.mjs';
import { OnboardingService, OnboardingError } from '../../../packages/control-plane/dist/index.js';

const ORIGINS = { field: 'https://field.example.test', desk: 'https://desk.example.test', academy: 'https://academy.example.test' };
const LOGTO = {
  TITAN_OPERATOR_ORGANISATION_ID: 'org_operator_fixture', TITAN_OPERATOR_ROLE_IDS: 'role_operator_fixture',
  TITAN_LOGTO_MANAGEMENT_ORIGIN: 'https://auth.example.test', TITAN_LOGTO_M2M_CLIENT_ID: 'm2m-client-fixture',
  TITAN_LOGTO_M2M_CLIENT_SECRET: 'fixture-m2m-secret-not-real', TITAN_LOGTO_MANAGEMENT_RESOURCE: 'https://auth.example.test/api',
  TITAN_LOGTO_MANAGEMENT_SCOPE: 'all',
  TITAN_FIELD_ORIGIN: ORIGINS.field, TITAN_DESK_ORIGIN: ORIGINS.desk, TITAN_ACADEMY_ORIGIN: ORIGINS.academy,
  TITAN_PRODUCT_TRUSTED_ORIGINS: `${ORIGINS.field},${ORIGINS.desk},${ORIGINS.academy}`,
};
const AUDIENCES = { field: 'aud-field', desk: 'aud-desk', academy: 'aud-academy' };
const pool = { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) };
const { x } = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
const KEY_SETS = [{ productId: 'sorted', keys: [{ kid: 'sorted-fixture-1', jwk: { kty: 'OKP', crv: 'Ed25519', x }, notBefore: '2026-01-01T00:00:00Z' }] }];
const plane = (env, extra = {}) => createOperatorPlane({ env, verifyToken: async () => ({ logtoSubject: 'usr_fixture' }), metrics: createMetrics(),
  fetcher: async () => { throw new Error('no network in tests'); }, pool, linkKeySets: KEY_SETS, ...extra });

const ID = '00000000-0000-4000-8000-0000000000aa';
const ORG = '00000000-0000-4000-8000-0000000000bb';
const row = (over = {}) => ({ id: ID, idempotencyKey: 'onboard-fixture-0001', organisationId: ORG, logtoOrganisationId: 'logto_org', ownerLogtoSubject: 'owner_1',
  organisationName: 'Acme', products: ['desk'], requestDigest: 'a'.repeat(64), state: 'pending', revision: 1, ...over });

function fakeService(overrides = {}) {
  const calls = [];
  const record = (name, result) => async (...args) => { calls.push([name, ...args]); if (result instanceof Error) throw result; return typeof result === 'function' ? result(...args) : result; };
  return {
    calls,
    start: record('start', overrides.start ?? row()),
    proveOwner: record('proveOwner', overrides.proveOwner ?? row({ state: 'verified', ownerProofDigest: 'b'.repeat(64) })),
    progressForOwner: record('progressForOwner', overrides.progressForOwner ?? { ...row(), productResults: [] }),
    progressForOrganisation: record('progressForOrganisation', overrides.progressForOrganisation ?? { ...row({ state: 'provisioned' }), productResults: [
      { onboardingId: ID, organisationId: ORG, application: 'desk', accountLinkRequired: false, outcome: 'succeeded', entitlementId: 'e', entitlementRequestId: 'r', attempts: 1 }] }),
    provision: record('provision', overrides.provision ?? row({ state: 'provisioned' })),
    rollback: record('rollback', overrides.rollback ?? row({ state: 'failed', failureCode: 'product_provisioning_failed', rolledBackAt: '2026-01-01T00:00:00.000Z' })),
  };
}
const TOKENS = { 'owner-token': { logtoSubject: 'owner_1' }, 'operator-token': { logtoSubject: 'ops_1' }, 'other-token': { logtoSubject: 'owner_2' } };
function handler({ service = fakeService(), operators = ['ops_1'], authority } = {}) {
  const logs = [];
  const h = createOnboardingHandler({
    verifyToken: async (t) => { if (TOKENS[t]) return TOKENS[t]; throw new Error('bad token'); },
    authoriseOperator: authority ?? (async (p) => operators.includes(p.logtoSubject)),
    service, logger: (event, fields) => logs.push([event, fields]),
  });
  return { h, service, logs };
}
const response = () => ({ status: 0, headers: {}, body: '', writeHead(s, h) { this.status = s; this.headers = h; }, end(b = '') { this.body = b; } });
function req(method, url, { token, body, type = 'application/json', headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = type;
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  return { method, url, headers: h, async *[Symbol.asyncIterator]() { if (raw) yield Buffer.from(raw); } };
}
async function call(h, ...args) { const res = response(); const handled = await h(req(...args), res); return { handled, status: res.status, json: res.body ? JSON.parse(res.body) : undefined }; }
const REQUEST = { idempotencyKey: 'onboard-fixture-0001', logtoOrganisationId: 'logto_org', organisationName: 'Acme', products: ['desk'] };

test('the onboarding gate is off by default and refuses unknown values', () => {
  assert.equal(readOnboardingGate({}), false);
  assert.equal(readOnboardingGate({ TITAN_ONBOARDING_ENABLED: '' }), false);
  assert.equal(readOnboardingGate({ TITAN_ONBOARDING_ENABLED: '0' }), false);
  assert.equal(readOnboardingGate({ TITAN_ONBOARDING_ENABLED: '1' }), true);
  for (const value of ['yes', 'true', '2', ' 1']) assert.throws(() => readOnboardingGate({ TITAN_ONBOARDING_ENABLED: value }), /invalid TITAN_ONBOARDING_ENABLED/);
});

test('mount: off by default; on needs the operator plane, a database and link key sets', () => {
  assert.equal(plane(LOGTO).onboardingHandler, null);
  assert.equal(plane({ ...LOGTO, TITAN_ONBOARDING_ENABLED: '0' }).onboardingHandler, null);
  assert.equal(typeof plane({ ...LOGTO, TITAN_ONBOARDING_ENABLED: '1' }).onboardingHandler, 'function');
  assert.throws(() => plane({ TITAN_ONBOARDING_ENABLED: '1' }), /requires the operator plane/);
  assert.throws(() => plane({ ...LOGTO, TITAN_ONBOARDING_ENABLED: '1' }, { linkKeySets: null }), /requires a database pool and link key sets/);
  assert.throws(() => plane({ ...LOGTO, TITAN_ONBOARDING_ENABLED: '1' }, { pool: undefined }), /requires a database pool and link key sets/);
  assert.throws(() => plane({ ...LOGTO, TITAN_ONBOARDING_ENABLED: 'on' }), /invalid TITAN_ONBOARDING_ENABLED/);
});

test('onboarding commands are limited to what onboarding needs', () => {
  assert.deepEqual([...ONBOARDING_COMMAND_KINDS].sort(), ['entitlement', 'entitlement_update', 'identity', 'link', 'link_revoke', 'membership', 'organisation']);
  for (const kind of ['membership_update', 'link_relink', 'link_review_resolve']) assert.equal(ONBOARDING_COMMAND_KINDS.includes(kind), false);
});

test('central handler: /v1/onboarding answers 404 when not mounted, and is delegated when mounted', async () => {
  const off = createCentralHandler({ pool, verifyToken: async () => ({}), issuer: 'https://issuer.example', audiences: AUDIENCES });
  const res = response();
  await off(req('POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST }), res);
  assert.equal(res.status, 404);
  const { h, service } = handler();
  const on = createCentralHandler({ pool, verifyToken: async () => ({}), issuer: 'https://issuer.example', audiences: AUDIENCES, onboardingHandler: h });
  const ok = response();
  await on(req('POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST }), ok);
  assert.equal(ok.status, 200);
  assert.equal(service.calls[0][0], 'start');
});

test('owner start uses the token subject as owner, and the response hides digests', async () => {
  const { h, service } = handler();
  const r = await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST });
  assert.equal(r.status, 200);
  assert.deepEqual(service.calls[0][1], { logtoSubject: 'owner_1', verified: true });
  assert.deepEqual(service.calls[0][2], REQUEST);
  assert.equal(r.json.onboarding.id, ID);
  assert.equal(r.json.onboarding.state, 'pending');
  assert.equal(JSON.stringify(r.json).includes('a'.repeat(64)), false, 'request digest is not returned');
  assert.equal('ownerLogtoSubject' in r.json.onboarding, false);
});

test('owner proof and progress are owner routes; the evidence must be the only field', async () => {
  const { h, service } = handler();
  const proof = await call(h, 'POST', `/v1/onboarding/${ID}/owner-proof`, { token: 'owner-token', body: { evidence: '{"applicationId":"field"}' } });
  assert.equal(proof.status, 200);
  assert.equal(proof.json.onboarding.ownerProved, true);
  assert.equal(JSON.stringify(proof.json).includes('b'.repeat(64)), false, 'proof digest is not returned');
  assert.deepEqual(service.calls.at(-1).slice(1), [{ logtoSubject: 'owner_1', verified: true }, ID, '{"applicationId":"field"}']);
  for (const body of [{}, { evidence: 1 }, { evidence: 'x', owner: 'owner_2' }, []]) {
    assert.equal((await call(h, 'POST', `/v1/onboarding/${ID}/owner-proof`, { token: 'owner-token', body })).status, 400);
  }
  const progress = await call(h, 'GET', `/v1/onboarding/${ID.toUpperCase()}`, { token: 'owner-token' });
  assert.equal(progress.status, 200);
  assert.deepEqual(service.calls.at(-1).slice(1), [{ logtoSubject: 'owner_1', verified: true }, ID]);
  assert.deepEqual(progress.json.onboarding.productResults, []);
});

test('operator routes refuse non-operators and fail closed when authority cannot be checked', async () => {
  const { h, service } = handler();
  assert.equal((await call(h, 'POST', '/v1/onboarding/provision', { token: 'owner-token', body: REQUEST })).status, 403);
  assert.equal((await call(h, 'POST', `/v1/onboarding/${ID}/rollback`, { token: 'owner-token' })).status, 403);
  assert.equal(service.calls.length, 0);
  const broken = handler({ authority: async () => { throw new Error('logto down'); } });
  assert.equal((await call(broken.h, 'POST', '/v1/onboarding/provision', { token: 'operator-token', body: REQUEST })).status, 503);
  assert.equal(broken.service.calls.length, 0);
});

test('operator provision and rollback pass a verified actor and return structured per-product results', async () => {
  const { h, service } = handler();
  const p = await call(h, 'POST', '/v1/onboarding/provision', { token: 'operator-token', body: REQUEST });
  assert.equal(p.status, 200);
  assert.deepEqual(service.calls[0].slice(1), [{ logtoSubject: 'ops_1', operatorAuthorityVerified: true }, REQUEST]);
  assert.deepEqual(service.calls[1].slice(1), [ORG, ID], 'results are read in the onboarding organisation scope');
  assert.deepEqual(p.json.onboarding.productResults, [{ application: 'desk', outcome: 'succeeded', failureCode: null, accountLinkRequired: false, attempts: 1, rolledBack: false }]);
  const r = await call(h, 'POST', `/v1/onboarding/${ID}/rollback`, { token: 'operator-token' });
  assert.equal(r.status, 200);
  assert.deepEqual(service.calls[2].slice(1), [{ logtoSubject: 'ops_1', operatorAuthorityVerified: true }, ID]);
  const withBody = await call(h, 'POST', `/v1/onboarding/${ID}/rollback`, { token: 'operator-token', headers: { 'content-length': '5' } });
  assert.equal(withBody.status, 400);
});

test('authentication, method, query, media type and size are checked before the service runs', async () => {
  const { h, service } = handler();
  assert.equal((await call(h, 'POST', '/v1/onboarding', { body: REQUEST })).status, 401);
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'forged-token', body: REQUEST })).status, 401);
  assert.equal((await call(h, 'GET', '/v1/onboarding', { token: 'owner-token' })).status, 405);
  assert.equal((await call(h, 'POST', `/v1/onboarding/${ID}`, { token: 'owner-token' })).status, 405);
  assert.equal((await call(h, 'POST', '/v1/onboarding?owner=owner_2', { token: 'owner-token', body: REQUEST })).status, 400);
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST, type: 'text/plain' })).status, 415);
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: '{bad' })).status, 400);
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: 'x'.repeat(40000) })).status, 413);
  assert.equal((await call(h, 'GET', '/v1/onboarding/not-a-uuid', { token: 'owner-token' })).status, 404);
  assert.equal((await call(h, 'GET', `/v1/onboarding/${ID}/other`, { token: 'owner-token' })).status, 404);
  assert.equal(service.calls.length, 0);
  const other = response();
  assert.equal(await h(req('GET', '/v1/admin/oidc/plans'), other), false);
});

test('service errors map to fixed codes; unexpected errors are 503 with no detail', async () => {
  const cases = [['invalid_request', 400], ['unauthenticated', 401], ['owner_proof_rejected', 403], ['not_found', 404], ['idempotency_conflict', 409],
    ['invalid_state', 409], ['rolled_back', 409], ['stale_revision', 409], ['duplicate', 409], ['retry_limit', 409]];
  for (const [code, status] of cases) {
    const { h } = handler({ service: fakeService({ start: new OnboardingError(code, 'secret detail') }) });
    const r = await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST });
    assert.equal(r.status, status, code);
    assert.deepEqual(r.json, { error: code });
  }
  const { h, logs } = handler({ service: fakeService({ start: new Error('connection to db-host:5432 failed') }) });
  const r = await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST });
  assert.equal(r.status, 503);
  assert.deepEqual(r.json, { error: 'onboarding_unavailable' });
  assert.equal(JSON.stringify(logs).includes('db-host'), false);
});

test('end to end with the real service: another owner cannot read or prove the onboarding', async () => {
  const rows = new Map();
  const store = {
    findByKey: async (k) => [...rows.values()].find((r) => r.idempotencyKey === k),
    findById: async (id) => rows.get(id),
    insert: async (r) => { rows.set(r.id, { ...r }); },
    transition: async ({ id, to, ownerProofDigest }) => { const n = { ...rows.get(id), state: to, ownerProofDigest, revision: rows.get(id).revision + 1 }; rows.set(id, n); return n; },
    products: async () => [],
  };
  const service = new OnboardingService({ store, provisioner: { apply: async () => 'created' },
    ownerProof: { verify: async ({ evidence }) => (evidence === 'good' ? 'c'.repeat(64) : undefined) } });
  const { h } = handler({ service });
  const started = await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST });
  assert.equal(started.status, 200);
  const id = started.json.onboarding.id;
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: REQUEST })).json.onboarding.id, id, 'a retry returns the same onboarding');
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'other-token', body: REQUEST })).status, 409, 'the key is bound to its owner');
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: { ...REQUEST, products: ['field'] } })).status, 409, 'the key is bound to its request');
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: { ...REQUEST, idempotencyKey: 'onboard-fixture-0002', products: ['scheduled'] } })).status, 400, 'Scheduled is off by default');
  assert.equal((await call(h, 'POST', '/v1/onboarding', { token: 'owner-token', body: { ...REQUEST, idempotencyKey: 'onboard-fixture-0003', email: 'a@example.com' } })).status, 400);
  assert.equal((await call(h, 'GET', `/v1/onboarding/${id}`, { token: 'other-token' })).status, 404);
  assert.equal((await call(h, 'POST', `/v1/onboarding/${id}/owner-proof`, { token: 'other-token', body: { evidence: 'good' } })).status, 404);
  assert.equal((await call(h, 'POST', `/v1/onboarding/${id}/owner-proof`, { token: 'owner-token', body: { evidence: 'bad' } })).status, 403);
  const proved = await call(h, 'POST', `/v1/onboarding/${id}/owner-proof`, { token: 'owner-token', body: { evidence: 'good' } });
  assert.equal(proved.json.onboarding.state, 'verified');
});

test('optional onboarding products are off by default and on only when origin and audience are both set', () => {
  assert.deepEqual({ ...readOnboardingProductGates({}) }, { scheduledEnabled: false, syncedEnabled: false, soloEnabled: false });
  const synced = { TITAN_SYNCED_ORIGIN: 'https://synced.example.test', TITAN_SYNCED_AUDIENCE: 'urn:titan-central:app:synced' };
  const solo = { TITAN_SOLO_ORIGIN: 'https://solo.example.test', TITAN_SOLO_AUDIENCE: 'urn:titan-central:app:solo' };
  assert.deepEqual({ ...readOnboardingProductGates(synced) }, { scheduledEnabled: false, syncedEnabled: true, soloEnabled: false });
  assert.deepEqual({ ...readOnboardingProductGates(solo) }, { scheduledEnabled: false, syncedEnabled: false, soloEnabled: true });
  assert.equal(readOnboardingProductGates({ TITAN_SYNCED_ORIGIN: synced.TITAN_SYNCED_ORIGIN }).syncedEnabled, false, 'origin alone');
  assert.equal(readOnboardingProductGates({ TITAN_SOLO_AUDIENCE: solo.TITAN_SOLO_AUDIENCE }).soloEnabled, false, 'audience alone');
  assert.equal(readOnboardingProductGates({ TITAN_SYNCED_ORIGIN: '', TITAN_SYNCED_AUDIENCE: '' }).syncedEnabled, false, 'empty');
  const scheduled = { TITAN_SCHEDULED_ORIGIN: 'https://scheduled.example.test', TITAN_SCHEDULED_AUDIENCE: 'urn:titan-central:app:scheduled', TITAN_PRODUCT_TRUSTED_ORIGINS: 'https://scheduled.example.test' };
  assert.equal(readOnboardingProductGates(scheduled).scheduledEnabled, true);
});

test('the stuck onboarding log line carries ids, products, attempts and codes only', () => {
  const logs = [];
  onboardingStuckLogger((event, fields) => logs.push([event, fields]))({ onboardingId: ID, organisationId: ORG, maxProductAttempts: 5,
    products: [{ application: 'field', attempts: 5, failureCode: 'provisioning_unavailable' }, { application: 'solo', attempts: 6, failureCode: null }] });
  assert.deepEqual(logs, [['onboarding_stuck_failed', { onboarding_id: ID, organisation_id: ORG, max_attempts: 5, products: 'field:5:provisioning_unavailable,solo:6:none' }]]);
});
