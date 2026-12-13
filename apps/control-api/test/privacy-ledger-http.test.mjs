/** Privacy ledger routes (issue #158): privacy-ledger-http.mjs and privacy-ledger-mount.mjs, with the async ledger on the
 * in-memory store, a fake token verifier and fake member roles. The PostgreSQL store, its role and row-level security
 * are tested in privacy-ledger-pg.test.mjs and tests/sql/privacy_ledger_grants.sql. Policy and audit code only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createAsyncPrivacyLedger } from '../src/privacy-ledger-async.mjs';
import { createMemoryStore, verifyReceipt } from '../src/privacy-ledger.mjs';
import { createPrivacyLedgerHandler, OPERATOR_CALLER } from '../src/privacy-ledger-http.mjs';
import { createPrivacyLedgerMount, readPrivacyLedgerGate, readPrivacyLedgerSettings } from '../src/privacy-ledger-mount.mjs';
import { callerFromVerified } from '../src/service-route-auth.mjs';

const SECRET = 's'.repeat(40);
const ORG_A = '00000000-0000-4000-8000-00000000a158';
const ORG_B = '00000000-0000-4000-8000-00000000b158';
const providers = { 'example-ai': { purposes: ['third_party_ai'], regions: ['eu-west-1'], disclosureVersion: '2026-01' } };
const TOKENS = {
  'tok-super-a': { name: 'supercharged', org: ORG_A, scope: 'consent:manage' },
  'tok-noscope-a': { name: 'supercharged', org: ORG_A, scope: '' },
  'tok-lms-a': { name: 'lms', org: ORG_A, scope: 'consent:manage' },
  'tok-sorted-a': { name: 'sorted', org: ORG_A },
  'tok-scheduled-a': { name: 'scheduled', org: ORG_A },
  'tok-super-b': { name: 'supercharged', org: ORG_B, scope: 'consent:manage' },
  'tok-op-a': { name: OPERATOR_CALLER, org: ORG_A, scope: 'data:export data:erase' },
  'tok-op-export-a': { name: OPERATOR_CALLER, org: ORG_A, scope: 'data:export' },
};
const ROLES = { [ORG_A]: { usr_owner: 'owner', usr_admin: 'admin', usr_member: 'member' }, [ORG_B]: { usr_owner_b: 'owner' } };

async function verifyCaller(token) {
  const t = TOKENS[token];
  if (!t) throw new Error('bad token');
  return callerFromVerified(t.name, { logtoSubject: `svc-${t.name}`, claims: { titan_organisation_id: t.org, ...(t.scope !== undefined ? { scope: t.scope } : {}) } });
}

function harness({ store = createMemoryStore() } = {}) {
  const ledger = createAsyncPrivacyLedger({ secret: SECRET, providers, store, clock: () => '2026-12-13T00:00:00.000Z' });
  const logs = [];
  const handler = createPrivacyLedgerHandler({ verifyCaller, ledger, logger: (event, fields) => logs.push({ event, ...fields }),
    memberRole: async (org, subject) => ROLES[org]?.[subject] ?? null });
  const call = async (method, url, { token = 'tok-super-a', body } = {}) => {
    const req = { method, url, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) } };
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
    req[Symbol.asyncIterator] = () => Readable.from(payload)[Symbol.asyncIterator]();
    const out = { status: null, text: '' };
    const res = { writeHead(status, h) { out.status = status; out.headers = h; }, end(text) { out.text = text ?? ''; } };
    out.handled = await handler(req, res);
    out.json = out.text ? JSON.parse(out.text) : null;
    return out;
  };
  return { call, store, ledger, logs };
}

const consent = (over = {}) => ({ siteId: 'site-1', purpose: 'third_party_ai', provider: 'example-ai', action: 'grant',
  region: 'eu-west-1', disclosureVersion: '2026-01', actorSubject: 'usr_admin', ...over });
const ingestion = (env = 'staging', site = 'site-1') => `/v1/privacy/ingestion?siteId=${site}&purpose=third_party_ai&provider=example-ai&environment=${env}`;

test('consent: the organisation and product come from the token, the role from the membership lookup', async () => {
  const h = harness();
  const res = await h.call('POST', '/v1/privacy/consents', { body: consent({ organisationId: ORG_B, product: 'sorted' }) });
  assert.equal(res.status, 201);
  const [entry] = await h.store.list(ORG_A);
  assert.equal(entry.organisationId, ORG_A);
  assert.equal(entry.product, 'supercharged');
  assert.equal(verifyReceipt(SECRET, entry), true);
  assert.deepEqual(await h.store.list(ORG_B), []);
  await h.call('POST', '/v1/privacy/consents', { token: 'tok-lms-a', body: consent() });
  assert.equal((await h.store.list(ORG_A)).at(-1).product, 'skilled');
});

test('consent is refused for a member, a missing scope, an unknown provider and an operator token', async () => {
  const h = harness();
  const member = await h.call('POST', '/v1/privacy/consents', { body: consent({ actorSubject: 'usr_member' }) });
  assert.deepEqual([member.status, member.json.reason], [403, 'insufficient_role']);
  const stranger = await h.call('POST', '/v1/privacy/consents', { body: consent({ actorSubject: 'usr_owner_b' }) });
  assert.deepEqual([stranger.status, stranger.json.reason], [403, 'insufficient_role']);
  const noScope = await h.call('POST', '/v1/privacy/consents', { token: 'tok-noscope-a', body: consent() });
  assert.deepEqual([noScope.status, noScope.json.reason], [403, 'missing_scope']);
  const provider = await h.call('POST', '/v1/privacy/consents', { body: consent({ provider: 'other-ai' }) });
  assert.deepEqual([provider.status, provider.json.reason], [422, 'provider_not_registered']);
  const operator = await h.call('POST', '/v1/privacy/consents', { token: 'tok-op-a', body: consent() });
  assert.deepEqual([operator.status, operator.json.reason], [403, 'product_required']);
  const noActor = await h.call('POST', '/v1/privacy/consents', { body: consent({ actorSubject: '' }) });
  assert.equal(noActor.status, 400);
  assert.deepEqual(await h.store.list(ORG_A), []);
});

test('ingestion: production is refused; a withdrawal during an active run stops the next decision', async () => {
  const h = harness();
  assert.equal((await h.call('GET', ingestion())).json.reason, 'consent_missing');
  await h.call('POST', '/v1/privacy/consents', { body: consent() });
  assert.deepEqual((await h.call('GET', ingestion())).json, { allowed: true, reason: null });
  assert.deepEqual((await h.call('GET', ingestion('production'))).json, { allowed: false, reason: 'production_not_attested' });
  await h.call('POST', '/v1/privacy/consents', { body: consent({ action: 'withdraw', provider: 'example-ai', region: null, disclosureVersion: null }) });
  assert.deepEqual((await h.call('GET', ingestion())).json, { allowed: false, reason: 'consent_withdrawn' });
  assert.equal((await h.call('GET', ingestion(), { token: 'tok-super-b' })).json.reason, 'consent_missing', 'another organisation sees nothing');
  assert.equal((await h.call('GET', ingestion(), { token: 'tok-op-a' })).status, 403);
});

test('data requests: only the operator token opens one, with the scope and role rules of the ledger', async () => {
  const h = harness();
  const body = { requestId: 'req-1', kind: 'erase', scope: 'site', siteId: 'site-1', actorSubject: 'usr_admin', products: ['supercharged', 'sorted'] };
  const fromProduct = await h.call('POST', '/v1/privacy/data-requests', { body });
  assert.deepEqual([fromProduct.status, fromProduct.json.reason], [403, 'operator_required']);
  const noErase = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-export-a', body });
  assert.deepEqual([noErase.status, noErase.json.reason], [403, 'missing_scope']);
  const opened = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body });
  assert.equal(opened.status, 201);
  assert.equal(opened.json.status, 'open');
  const dup = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body });
  assert.deepEqual([dup.status, dup.json.reason], [409, 'duplicate_request']);
  const company = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { ...body, requestId: 'req-2', scope: 'company', siteId: undefined } });
  assert.deepEqual([company.status, company.json.reason], [403, 'insufficient_role'], 'company-wide needs the owner');
  const owner = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { ...body, requestId: 'req-2', scope: 'company', siteId: undefined, actorSubject: 'usr_owner' } });
  assert.equal(owner.status, 201);
  const badProducts = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { ...body, requestId: 'req-3', products: ['desk'] } });
  assert.equal(badProducts.status, 400);
});

test('subrequests: each product reports its own result, a failure is logged, and the request completes when all are done', async () => {
  const h = harness();
  await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { requestId: 'req-1', kind: 'export', scope: 'site', siteId: 'site-1', actorSubject: 'usr_admin', products: ['supercharged', 'sorted', 'synced'] } });
  const path = '/v1/privacy/data-requests/req-1/subrequests';
  assert.equal((await h.call('POST', path, { body: { outcome: 'done' } })).json.status, 'open');
  const failed = await h.call('POST', path, { token: 'tok-sorted-a', body: { outcome: 'failed' } });
  assert.equal(failed.json.status, 'open');
  assert.equal((await h.ledger.exceptions(ORG_A)).length, 1);
  const notListed = await h.call('POST', path, { token: 'tok-scheduled-a', body: { outcome: 'done' } });
  assert.deepEqual([notListed.status, notListed.json.reason], [404, 'not_found']);
  const otherOrg = await h.call('POST', path, { token: 'tok-super-b', body: { outcome: 'done' } });
  assert.equal(otherOrg.status, 404);
  const operator = await h.call('POST', path, { token: 'tok-op-a', body: { outcome: 'done' } });
  assert.equal(operator.status, 403);
  await h.call('POST', path, { token: 'tok-sorted-a', body: { outcome: 'done' } });
  // Synced is not a listed product token here, so its result goes through the ledger directly.
  assert.equal((await h.ledger.recordSubrequest({ organisationId: ORG_A, requestId: 'req-1', product: 'synced', outcome: 'done' })).status, 'complete');
  const read = await h.call('GET', '/v1/privacy/data-requests/req-1', { token: 'tok-op-a' });
  assert.equal(read.json.request.status, 'complete');
  assert.deepEqual(read.json.request.subrequests, { supercharged: 'done', sorted: 'done', synced: 'done' });
  assert.equal((await h.call('GET', '/v1/privacy/data-requests/req-1', { token: 'tok-super-b' })).status, 404);
});

test('a request survives a restart: a new ledger on the same store rebuilds it from the stored entries', async () => {
  const store = createMemoryStore();
  const first = harness({ store });
  await first.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { requestId: 'req-1', kind: 'erase', scope: 'site', siteId: 'site-1', actorSubject: 'usr_admin', products: ['supercharged', 'sorted'] } });
  await first.call('POST', '/v1/privacy/data-requests/req-1/subrequests', { body: { outcome: 'done' } });
  const second = harness({ store });
  const res = await second.call('POST', '/v1/privacy/data-requests/req-1/subrequests', { token: 'tok-sorted-a', body: { outcome: 'done' } });
  assert.equal(res.json.status, 'complete');
  const dup = await second.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { requestId: 'req-1', kind: 'erase', scope: 'site', siteId: 'site-1', actorSubject: 'usr_admin' } });
  assert.equal(dup.status, 409);
});

test('a concurrent duplicate refused by the database index is reported as duplicate_request', async () => {
  const inner = createMemoryStore();
  const store = { list: (o) => inner.list(o), append(entry) { if (entry.kind === 'data_request') throw Object.assign(new Error('dup'), { code: '23505' }); return inner.append(entry); } };
  const h = harness({ store });
  const res = await h.call('POST', '/v1/privacy/data-requests', { token: 'tok-op-a', body: { requestId: 'req-1', kind: 'export', scope: 'site', siteId: 'site-1', actorSubject: 'usr_admin' } });
  assert.deepEqual([res.status, res.json.reason], [409, 'duplicate_request']);
});

test('authentication, methods, queries, bodies, unknown paths and store failures', async () => {
  const h = harness();
  assert.equal((await h.call('POST', '/v1/privacy/consents', { token: null, body: consent() })).status, 401);
  assert.equal((await h.call('POST', '/v1/privacy/consents', { token: 'nope', body: consent() })).status, 401);
  assert.equal((await h.call('GET', '/v1/privacy/consents')).status, 405);
  assert.equal((await h.call('GET', '/v1/privacy/data-requests')).status, 405);
  assert.equal((await h.call('GET', '/v1/privacy/data-requests/req-1/subrequests')).status, 405);
  assert.equal((await h.call('POST', '/v1/privacy/data-requests/req-1')).status, 405);
  assert.equal((await h.call('POST', '/v1/privacy/consents?x=1', { body: consent() })).status, 400);
  assert.equal((await h.call('POST', '/v1/privacy/consents', { body: '{' })).status, 400);
  assert.equal((await h.call('GET', '/v1/privacy/other')).status, 404);
  assert.equal((await h.call('GET', '/v1/other')).handled, false);
  const broken = harness({ store: { async list() { throw new Error('db down postgres://secret@host'); }, async append() { throw new Error('db down'); } } });
  const res = await broken.call('GET', ingestion());
  assert.equal(res.status, 503);
  assert.ok(!JSON.stringify(broken.logs).includes('postgres://'));
});

test('mount: off by default; settings checked; operator audience must not be a product audience; database must be ready', async () => {
  assert.equal(readPrivacyLedgerGate({}), false);
  assert.throws(() => readPrivacyLedgerGate({ TITAN_PRIVACY_LEDGER_ENABLED: 'true' }), /TITAN_PRIVACY_LEDGER_ENABLED/);
  assert.equal(await createPrivacyLedgerMount({ env: {} }), null);
  const env = { TITAN_PRIVACY_LEDGER_ENABLED: '1', TITAN_OIDC_ISSUER: 'https://auth.example.test/oidc', TITAN_OIDC_JWKS_URI: 'https://auth.example.test/oidc/jwks' };
  assert.throws(() => readPrivacyLedgerSettings(env), /TITAN_PRIVACY_LEDGER_PRODUCTS.*TITAN_PRIVACY_LEDGER_RECEIPT_SECRET/);
  const good = { ...env, TITAN_PRIVACY_LEDGER_PRODUCTS: 'supercharged,sorted', TITAN_PRIVACY_LEDGER_RECEIPT_SECRET: SECRET };
  assert.throws(() => readPrivacyLedgerSettings({ ...good, TITAN_PRIVACY_LEDGER_RECEIPT_SECRET: 'short' }), /RECEIPT_SECRET/);
  assert.throws(() => readPrivacyLedgerSettings({ ...good, TITAN_PRIVACY_LEDGER_PROVIDERS: '{bad' }), /PROVIDERS/);
  assert.throws(() => readPrivacyLedgerSettings({ ...good, TITAN_PRIVACY_LEDGER_PROVIDERS: '{"x":{"purposes":["ads"],"regions":[],"disclosureVersion":"1"}}' }), /PROVIDERS/);
  assert.throws(() => readPrivacyLedgerSettings({ ...good, TITAN_PRIVACY_LEDGER_OPERATOR_AUDIENCE: 'urn:titan-central:product:sorted' }), /OPERATOR_AUDIENCE/);
  try { readPrivacyLedgerSettings({ ...good, TITAN_PRIVACY_LEDGER_RECEIPT_SECRET: 'short' }); } catch (e) { assert.ok(!e.message.includes('short')); }
  const settings = readPrivacyLedgerSettings({ ...good, TITAN_PRIVACY_LEDGER_PROVIDERS: JSON.stringify(providers), TITAN_PRIVACY_LEDGER_OPERATOR_AUDIENCE: 'urn:titan-central:operator:privacy' });
  assert.deepEqual(settings.providers, providers);
  assert.equal(settings.operatorAudience, 'urn:titan-central:operator:privacy');
  await assert.rejects(createPrivacyLedgerMount({ env: good }), /no Central database pool/);
  const pool = { connect() {}, query() {} };
  await assert.rejects(createPrivacyLedgerMount({ env: good, pool, createStore: () => ({ async verifyReady() { throw new Error('x'); } }) }), /apply migrations 0034 and 0047/);
  const inner = createMemoryStore();
  const handler = await createPrivacyLedgerMount({ env: good, pool, verifyCaller,
    createStore: () => ({ async verifyReady() {}, append: (e) => inner.append(e), list: (o) => inner.list(o), async memberRole() { return 'admin'; } }) });
  assert.equal(typeof handler, 'function');
});
