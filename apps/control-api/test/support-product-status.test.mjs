/** Support console product health through probeProduct (issues #29 and #39). Fake fetch only; no network. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { buildProductRegistry, PROBE_PATHS } from '../../../packages/control-plane/dist/index.js';
import { createProbeProductStatus, probeResultToStatus, SUPPORT_PROBE_REQUEST_TIMEOUT_MS } from '../src/support-product-status.mjs';
import { createSupportHandler, SUPPORT_GRANT_HEADER } from '../src/support.mjs';
import { readSupportConfig, createOperatorPlane, SUPPORT_ROLE_IDS_VARIABLE, SUPPORT_GRANT_KEY_VARIABLE, SUPPORT_PRODUCT_PROBES_VARIABLE } from '../src/operator-config.mjs';
import { createMetrics } from '../src/metrics.mjs';

const ORIGINS = { sorted: 'https://sorted.example.test', supercharged: 'https://supercharged.example.test', lms: 'https://lms.example.test' };
const registry = (serviceOrigins = ORIGINS) => buildProductRegistry({ serviceOrigins, trustedOrigins: Object.values(ORIGINS) });
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const CAPS = {
  sorted: ['health', 'version', 'tenant-link:verify', 'jobs:read', 'visits:read'],
  supercharged: ['health', 'version', 'tenant-link:verify', 'communications:read', 'agents:read'],
  lms: ['health', 'version', 'tenant-link:verify', 'courses:read', 'certificates:read'],
};
const goodVersion = (id) => ({ contractVersion: '0.1.0-draft', capabilities: CAPS[id] });
const NOW_MS = Date.parse('2026-11-09T10:00:00.000Z');
const ORG = '33333333-3333-4333-8333-333333333333';
const KEY = 'k'.repeat(40);
const SUPPORT = 'op_support';

/** routes[origin][path] = Response | (init) => Response | Promise. Every call is recorded. */
function fakeFetch(routes) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const u = new URL(url);
    const route = routes[u.origin]?.[u.pathname];
    if (typeof route === 'function') return route(init);
    return route ?? json(404, {});
  };
  return { fetch, calls };
}
const healthy = (id, extra = {}) => ({ [PROBE_PATHS.health]: () => json(200, { status: 'ok', ...extra }), [PROBE_PATHS.version]: () => json(200, goodVersion(id)) });

// ---------- mapping ----------

test('probe results map to ok, degraded and down, and unknown reasons are not passed through', () => {
  const at = '2026-11-09T10:00:00.000Z';
  assert.deepEqual(probeResultToStatus({ health: { ok: true }, version: { ok: true } }, at), { status: 'ok', checkedAt: at });
  assert.deepEqual(probeResultToStatus({ health: { ok: true }, version: { ok: false, reason: 'contract_incompatible' } }, at), { status: 'degraded', checkedAt: at, reason: 'contract_incompatible' });
  assert.deepEqual(probeResultToStatus({ health: { ok: false, reason: 'timeout' }, version: { ok: true } }, at), { status: 'down', checkedAt: at, reason: 'timeout' });
  assert.deepEqual(probeResultToStatus({ health: { ok: false, reason: 'https://leak.internal' }, version: { ok: false } }, at), { status: 'down', checkedAt: at, reason: 'network_error' });
});

// ---------- productStatus ----------

test('productStatus probes only the registered origin, sends no tenant or credential, and keeps only status fields', async () => {
  const { fetch, calls } = fakeFetch({ [ORIGINS.sorted]: healthy('sorted', { secret: 'leaked-value' }) });
  const productStatus = createProbeProductStatus({ registry: registry(), fetch, clock: () => NOW_MS });
  const report = await productStatus('sorted', ORG);
  assert.deepEqual(report, { status: 'ok', checkedAt: '2026-11-09T10:00:00.000Z' });
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.ok(c.url.startsWith(`${ORIGINS.sorted}/titan/v1/`));
    assert.ok(!c.url.includes(ORG), 'organisation id is never sent');
    assert.equal(c.init.redirect, 'manual');
    assert.deepEqual(Object.keys(c.init.headers), ['accept']);
  }
});

test('productStatus: a contract mismatch is degraded, a 500 is down, a redirect is down and not followed', async () => {
  let followed = false;
  const { fetch } = fakeFetch({
    [ORIGINS.sorted]: { [PROBE_PATHS.health]: () => json(200, { status: 'ok' }), [PROBE_PATHS.version]: () => json(200, { contractVersion: '9.9.9', capabilities: CAPS.sorted }) },
    [ORIGINS.supercharged]: { [PROBE_PATHS.health]: () => json(500, { error: 'stack trace here' }) },
    [ORIGINS.lms]: { [PROBE_PATHS.health]: () => new Response(null, { status: 302, headers: { location: 'https://evil.example.test/' } }) },
    'https://evil.example.test': { '/': () => { followed = true; return json(200, {}); } },
  });
  const productStatus = createProbeProductStatus({ registry: registry(), fetch, clock: () => NOW_MS });
  assert.deepEqual(await productStatus('sorted', ORG), { status: 'degraded', checkedAt: '2026-11-09T10:00:00.000Z', reason: 'contract_incompatible' });
  assert.deepEqual(await productStatus('supercharged', ORG), { status: 'down', checkedAt: '2026-11-09T10:00:00.000Z', reason: 'http_status' });
  assert.deepEqual(await productStatus('lms', ORG), { status: 'down', checkedAt: '2026-11-09T10:00:00.000Z', reason: 'redirect' });
  assert.equal(followed, false);
});

test('productStatus: each probe request times out on its own, even when fetch never settles', async () => {
  const { fetch } = fakeFetch({ [ORIGINS.sorted]: { [PROBE_PATHS.health]: () => new Promise(() => {}), [PROBE_PATHS.version]: () => new Promise(() => {}) } });
  const productStatus = createProbeProductStatus({ registry: registry(), fetch, requestTimeoutMs: 20 });
  const started = Date.now();
  const report = await productStatus('sorted', ORG);
  assert.equal(report.status, 'down');
  assert.equal(report.reason, 'timeout');
  assert.ok(Date.now() - started < 1000);
});

test('productStatus: an unknown product or one with no origin is not probed and returns null', async () => {
  const { fetch, calls } = fakeFetch({});
  const productStatus = createProbeProductStatus({ registry: registry(), fetch });
  assert.equal(await productStatus('scheduled', ORG), null);
  assert.equal(await productStatus('field', ORG), null);
  assert.equal(await productStatus('../etc', ORG), null);
  assert.equal(calls.length, 0);
});

test('createProbeProductStatus refuses a missing registry, fetch or out-of-range limits', () => {
  const fetch = async () => json(200, {});
  assert.throws(() => createProbeProductStatus({ fetch }), TypeError);
  assert.throws(() => createProbeProductStatus({ registry: registry() }), TypeError);
  assert.throws(() => createProbeProductStatus({ registry: registry(), fetch, requestTimeoutMs: 0 }), TypeError);
  assert.throws(() => createProbeProductStatus({ registry: registry(), fetch, requestTimeoutMs: 60_000 }), TypeError);
  assert.throws(() => createProbeProductStatus({ registry: registry(), fetch, maxBodyBytes: 10 }), TypeError);
  assert.ok(SUPPORT_PROBE_REQUEST_TIMEOUT_MS * 2 < 1500, 'two sequential probe requests fit inside the console product timeout');
});

// ---------- through the support handler ----------

const ORGS = { [ORG]: { id: ORG, logtoOrganisationId: 'org_acme', status: 'active', createdAt: '2026-01-01T00:00:00.000Z' } };
const central = () => ({
  readAt: '2026-11-09T10:00:00.000Z', organisation: ORGS[ORG], memberships: { active: 1, invited: 0, suspended: 0, revoked: 0 },
  products: [
    { productId: 'sorted', applicationId: 'field', entitlement: null, links: { verified: 0, revoked: 0 } },
    { productId: 'supercharged', applicationId: 'desk', entitlement: null, links: { verified: 0, revoked: 0 } },
    { productId: 'lms', applicationId: 'academy', entitlement: null, links: { verified: 0, revoked: 0 } },
  ],
  activity: { limit: 20, events: [] },
});

function harness({ fetchRoutes, role = true, failAudit = false, reg = registry() } = {}) {
  const { fetch, calls } = fakeFetch(fetchRoutes);
  const store = {
    audits: [],
    async findOrganisationById(id) { return ORGS[id]; },
    async findOrganisationByLogtoId() { return undefined; },
    async readCentral() { return central(); },
    async recordAudit(input) { if (failAudit) throw new Error('audit down'); store.audits.push(input); return input.correlationId; },
  };
  const handler = createSupportHandler({
    verifyToken: async () => ({ logtoSubject: SUPPORT }), authoriseSupport: async () => role, store, grantKey: KEY,
    clock: () => NOW_MS, productStatus: createProbeProductStatus({ registry: reg, fetch, clock: () => NOW_MS }),
  });
  return { handler, calls, store };
}

async function call(handler, method, url, { grant, body } = {}) {
  const headers = { authorization: 'Bearer tok_x' };
  if (grant) headers[SUPPORT_GRANT_HEADER] = grant;
  let stream = Readable.from([]);
  if (body) { headers['content-type'] = 'application/json'; stream = Readable.from([Buffer.from(JSON.stringify(body))]); }
  const res = { statusCode: 0, headersSent: false, writeHead(s) { this.statusCode = s; this.headersSent = true; }, end(d) { this.raw = d; this.body = d ? JSON.parse(d) : undefined; } };
  await handler(Object.assign(stream, { method, url, headers }), res);
  return res;
}
const grantFor = async (h) => (await call(h.handler, 'POST', '/v1/support/grants', { body: { organisationId: ORG, reason: 'integration_health' } })).body.grant;

test('overview shows live probe health per product, with reasons, and no origin, body or secret', async () => {
  const h = harness({ fetchRoutes: {
    [ORIGINS.sorted]: healthy('sorted', { token: 'leaked-value' }),
    [ORIGINS.supercharged]: { [PROBE_PATHS.health]: () => json(200, { status: 'ok' }), [PROBE_PATHS.version]: () => json(200, { contractVersion: '2.0.0', capabilities: [] }) },
    [ORIGINS.lms]: { [PROBE_PATHS.health]: () => { throw new Error('ECONNREFUSED 10.0.0.5'); } },
  } });
  const r = await call(h.handler, 'GET', `/v1/support/organisations/${ORG}`, { grant: await grantFor(h) });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.products.map((p) => p.health), [
    { freshness: 'live', status: 'ok', checkedAt: '2026-11-09T10:00:00.000Z' },
    { freshness: 'live', status: 'degraded', checkedAt: '2026-11-09T10:00:00.000Z', reason: 'contract_incompatible' },
    { freshness: 'live', status: 'down', checkedAt: '2026-11-09T10:00:00.000Z', reason: 'network_error' },
  ]);
  assert.equal(r.body.sources.productHealth.freshness, 'live');
  for (const leak of ['leaked-value', 'example.test', '10.0.0.5', 'ECONNREFUSED', '2.0.0']) assert.ok(!r.raw.includes(leak), `no ${leak} in output`);
});

test('probes never run before access is enforced: no role, no grant, or no audit record means no product call', async () => {
  const routes = { [ORIGINS.sorted]: healthy('sorted'), [ORIGINS.supercharged]: healthy('supercharged'), [ORIGINS.lms]: healthy('lms') };
  const ok = harness({ fetchRoutes: routes });
  const grant = await grantFor(ok);

  const noRole = harness({ fetchRoutes: routes, role: false });
  assert.equal((await call(noRole.handler, 'GET', `/v1/support/organisations/${ORG}`, { grant })).statusCode, 403);
  assert.equal(noRole.calls.length, 0);

  const noGrant = harness({ fetchRoutes: routes });
  assert.equal((await call(noGrant.handler, 'GET', `/v1/support/organisations/${ORG}`)).statusCode, 403);
  assert.equal(noGrant.calls.length, 0);

  const noAudit = harness({ fetchRoutes: routes, failAudit: true });
  assert.equal((await call(noAudit.handler, 'GET', `/v1/support/organisations/${ORG}`, { grant })).statusCode, 503);
  assert.equal(noAudit.calls.length, 0);
});

test('a product outage that hangs degrades only that product and still answers 200', async () => {
  const h = harness({ fetchRoutes: {
    [ORIGINS.sorted]: { [PROBE_PATHS.health]: () => new Promise(() => {}) },
    [ORIGINS.supercharged]: healthy('supercharged'),
    [ORIGINS.lms]: healthy('lms'),
  } });
  const r = await call(h.handler, 'GET', `/v1/support/organisations/${ORG}`, { grant: await grantFor(h) });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.products[0].health.status, 'down');
  assert.equal(r.body.products[0].health.reason, 'timeout');
  assert.equal(r.body.products[1].health.status, 'ok');
  assert.equal(r.body.memberships.active, 1);
});

test('a product with no registered origin is shown as unavailable (not_configured), not as down', async () => {
  const h = harness({ fetchRoutes: { [ORIGINS.sorted]: healthy('sorted') }, reg: registry({ sorted: ORIGINS.sorted }) });
  const r = await call(h.handler, 'GET', `/v1/support/organisations/${ORG}`, { grant: await grantFor(h) });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.body.products.map((p) => p.health), [
    { freshness: 'live', status: 'ok', checkedAt: '2026-11-09T10:00:00.000Z' },
    { freshness: 'unavailable', reason: 'not_configured' },
    { freshness: 'unavailable', reason: 'not_configured' },
  ]);
  assert.equal(r.body.sources.productHealth.freshness, 'partial');
  assert.ok(h.calls.every((c) => c.url.startsWith(ORIGINS.sorted)));
});

// ---------- configuration ----------

const OPERATOR = { TITAN_OPERATOR_ORGANISATION_ID: 'org_operator_fixture', TITAN_OPERATOR_ROLE_IDS: 'role_operator_fixture' };
const LOGTO = {
  TITAN_LOGTO_MANAGEMENT_ORIGIN: 'https://auth.example.test', TITAN_LOGTO_M2M_CLIENT_ID: 'm2m-client-fixture',
  TITAN_LOGTO_M2M_CLIENT_SECRET: 'fixture-m2m-secret-not-real', TITAN_LOGTO_MANAGEMENT_RESOURCE: 'https://auth.example.test/api',
  TITAN_LOGTO_MANAGEMENT_SCOPE: 'all',
  TITAN_FIELD_ORIGIN: ORIGINS.sorted, TITAN_DESK_ORIGIN: ORIGINS.supercharged, TITAN_ACADEMY_ORIGIN: ORIGINS.lms,
  TITAN_PRODUCT_TRUSTED_ORIGINS: Object.values(ORIGINS).join(','),
};
const SUPPORT_ENV = { [SUPPORT_ROLE_IDS_VARIABLE]: 'role_support_fixture', [SUPPORT_GRANT_KEY_VARIABLE]: 'fixture-support-grant-key-0123456789-ABCDEFG' };

test('probes are off by default and only 1 turns them on; other values and probes without support stop startup', () => {
  assert.equal(readSupportConfig(SUPPORT_ENV).productProbes, false);
  assert.equal(readSupportConfig({ ...SUPPORT_ENV, [SUPPORT_PRODUCT_PROBES_VARIABLE]: '0' }).productProbes, false);
  assert.equal(readSupportConfig({ ...SUPPORT_ENV, [SUPPORT_PRODUCT_PROBES_VARIABLE]: '1' }).productProbes, true);
  for (const value of ['true', 'yes', '2', 'REPLACE_ME']) {
    assert.throws(() => readSupportConfig({ ...SUPPORT_ENV, [SUPPORT_PRODUCT_PROBES_VARIABLE]: value }), (e) => e.message === `invalid ${SUPPORT_PRODUCT_PROBES_VARIABLE}`);
  }
  assert.throws(() => readSupportConfig({ [SUPPORT_PRODUCT_PROBES_VARIABLE]: '1' }), new RegExp(`${SUPPORT_PRODUCT_PROBES_VARIABLE} requires`));
});

test('with probes on, the operator plane builds the support handler and makes no product call at startup', () => {
  let fetches = 0;
  const built = createOperatorPlane({
    env: { ...LOGTO, ...OPERATOR, ...SUPPORT_ENV, [SUPPORT_PRODUCT_PROBES_VARIABLE]: '1' },
    verifyToken: async () => ({ logtoSubject: 'usr_fixture' }), metrics: createMetrics(),
    fetcher: async () => { fetches += 1; throw new Error('no network in tests'); },
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
  });
  assert.equal(typeof built.supportHandler, 'function');
  assert.equal(fetches, 0);
});
