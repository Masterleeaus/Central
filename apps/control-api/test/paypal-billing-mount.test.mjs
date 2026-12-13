// PayPal billing webhook mount (issue #35): off by default, fail-closed startup checks, the route's responses, and the
// server wiring. No database and no network: the lifecycle runs on the control-plane test fakes, and the certificate
// is a throwaway one generated at runtime and served by a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import {
  createPayPalBillingMount, readBillingProviderGate, readPayPalBillingSettings, verifyBillingTablesReady, PAYPAL_WEBHOOK_PATH,
} from '../src/paypal-billing-mount.mjs';
import { startCentralService } from '../src/server.mjs';
import { SubscriptionLifecycle } from '../../../packages/control-plane/dist/index.js';
import { paypalSigner, subscriptionEvent, WEBHOOK_ID, CERT_URL, PAYPAL_PLAN, ORG } from '../../../packages/control-plane/test/helpers/paypal-fixtures.mjs';
import { memoryLedger } from '../../../packages/control-plane/test/helpers/memory-billing-ledger.mjs';
import { fakeControlDb } from '../../../packages/control-plane/test/helpers/fake-control-db.mjs';

const ON = {
  TITAN_BILLING_PROVIDER: 'paypal',
  TITAN_PAYPAL_WEBHOOK_ID: WEBHOOK_ID,
  TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ [PAYPAL_PLAN]: 'example_field_plus' }),
};
const signer = paypalSigner();
const fakePool = () => ({ query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) });

function certFetch({ fail = false } = {}) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (fail) throw new Error('network down');
    return { ok: url === CERT_URL, status: url === CERT_URL ? 200 : 404, text: async () => signer.certificatePem };
  };
  return { fetch, calls };
}

test('the provider gate is off when unset or empty, on only for paypal, and any other value is an error', () => {
  assert.equal(readBillingProviderGate({}), null);
  assert.equal(readBillingProviderGate({ TITAN_BILLING_PROVIDER: '' }), null);
  assert.equal(readBillingProviderGate({ TITAN_BILLING_PROVIDER: 'paypal' }), 'paypal');
  for (const v of ['stripe', 'PayPal', ' paypal', '1']) assert.throws(() => readBillingProviderGate({ TITAN_BILLING_PROVIDER: v }), /TITAN_BILLING_PROVIDER/);
});

test('when on, one error names every missing or invalid setting and never a value', () => {
  assert.throws(() => readPayPalBillingSettings({ TITAN_BILLING_PROVIDER: 'paypal' }), (error) => {
    assert.match(error.message, /TITAN_BILLING_PROVIDER=paypal/);
    assert.match(error.message, /TITAN_PAYPAL_WEBHOOK_ID/);
    assert.match(error.message, /TITAN_PAYPAL_PLAN_MAP/);
    assert.doesNotMatch(error.message, /TITAN_PAYPAL_GRACE_DAYS/);
    return true;
  });
  for (const map of ['not json', '[]', '{}', '{"P-1":"no_such_plan"}', '{"P 1":"example_field_plus"}', '{"P-1":7}']) {
    assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_PLAN_MAP: map }), (error) => /TITAN_PAYPAL_PLAN_MAP/.test(error.message) && !error.message.includes(map), map);
  }
  for (const days of ['0', '91', '7.5', 'seven', '-1']) {
    assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_GRACE_DAYS: days }), /TITAN_PAYPAL_GRACE_DAYS/, days);
  }
  assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_WEBHOOK_ID: 'has spaces in it' }), (error) => !error.message.includes('has spaces'));
  const ok = readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_GRACE_DAYS: '14' });
  assert.deepEqual(ok, { webhookId: WEBHOOK_ID, planMap: { [PAYPAL_PLAN]: 'example_field_plus' }, gracePeriodDays: 14 });
  assert.equal(readPayPalBillingSettings(ON).gracePeriodDays, 7);
});

test('off by default: nothing is checked, fetched or built and no route is mounted', async () => {
  let touched = 0;
  const mount = await createPayPalBillingMount({
    env: {}, pool: fakePool(), fetch: async () => { touched++; }, verifyReady: async () => { touched++; }, createLifecycle: () => { touched++; },
  });
  assert.equal(mount, null);
  assert.equal(touched, 0);
});

test('when on, startup fails closed without a pool, or when the billing tables are not ready', async () => {
  await assert.rejects(createPayPalBillingMount({ env: ON, pool: undefined, verifyReady: async () => {} }), /no Central database pool/);
  await assert.rejects(createPayPalBillingMount({ env: ON, pool: fakePool(), verifyReady: async () => { throw new Error('permission denied'); } }),
    /database not ready \(apply migration 0015/);
  await assert.rejects(createPayPalBillingMount({ env: { ...ON, TITAN_PAYPAL_WEBHOOK_ID: '' }, pool: fakePool(), verifyReady: async () => {} }), /TITAN_PAYPAL_WEBHOOK_ID/);
});

test('the readiness check reads both billing tables as titan_trusted_writer and writes nothing', async () => {
  const statements = [];
  let released = 0;
  const pool = { connect: async () => ({ query: async (sql) => { statements.push(sql); return { rows: [] }; }, release() { released++; } }) };
  await verifyBillingTablesReady(pool);
  assert.deepEqual(statements, ['BEGIN', 'SET LOCAL ROLE titan_trusted_writer', 'SELECT 1 FROM titan.billing_events LIMIT 0', 'SELECT 1 FROM titan.billing_subscriptions LIMIT 0', 'ROLLBACK']);
  assert.equal(released, 1);
  const failing = { connect: async () => ({ query: async (sql) => { statements.push(sql); if (sql.includes('billing_events')) throw new Error('no table'); return { rows: [] }; }, release() { released++; } }) };
  statements.length = 0;
  await assert.rejects(verifyBillingTablesReady(failing), /no table/);
  assert.equal(statements.at(-1), 'ROLLBACK');
  assert.equal(released, 2);
});

/** An enabled route on a local HTTP server, with the lifecycle on fakes: in-memory ledger, fake control database. */
async function enabledRoute({ fetchOptions, lifecycle, clock = () => new Date() } = {}) {
  const db = fakeControlDb({ memberships: [{ logto_subject: 'usr_1', organisation_id: ORG }], entitlements: [] });
  const ledger = memoryLedger();
  const logs = [];
  const f = certFetch(fetchOptions);
  const handler = await createPayPalBillingMount({
    env: ON, pool: db.pool, fetch: f.fetch, clock, verifyReady: async () => {}, logger: (event, fields) => logs.push({ event, ...fields }),
    createLifecycle: lifecycle ?? ((options) => new SubscriptionLifecycle({ ...options, ledger })),
  });
  const server = createHttpServer(async (req, res) => { if (!(await handler(req, res))) { res.writeHead(404); res.end(); } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (delivery, path = PAYPAL_WEBHOOK_PATH) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...delivery.headers }, body: delivery.rawBody });
  return { db, ledger, logs, fetchCalls: f.calls, base, post, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('enabled route: applied, duplicate and out-of-order deliveries answer 200, and entitlements change', async () => {
  const r = await enabledRoute();
  try {
    const first = signer.deliver(subscriptionEvent({ eventId: 'WH-A', statusUpdateTime: '2026-11-02T00:00:00Z', createTime: '2026-11-02T00:00:00Z' }));
    let res = await r.post(first);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'applied' });
    assert.equal(r.db.state.entitlements.find((e) => e.application_id === 'field').state, 'active');
    res = await r.post(first);
    assert.deepEqual([res.status, await res.json()], [200, { status: 'duplicate' }]);
    res = await r.post(signer.deliver(subscriptionEvent({ eventId: 'WH-B', statusUpdateTime: '2026-11-01T00:00:00Z', createTime: '2026-11-01T00:00:00Z' })));
    assert.deepEqual([res.status, await res.json()], [200, { status: 'ignored' }]);
    assert.equal(r.fetchCalls.length, 1, 'the certificate is fetched once and cached');
    assert.equal(r.ledger.events.get('paypal|WH-A').disposition, 'applied');
  } finally { await r.close(); }
});

test('enabled route: signature failures answer 401, payload rejections 400, and logs hold codes only', async () => {
  const r = await enabledRoute();
  try {
    const good = signer.deliver(subscriptionEvent({ eventId: 'WH-C' }));
    let res = await r.post({ ...good, rawBody: good.rawBody.replace('ACTIVE', 'EXPIRED') });
    assert.deepEqual([res.status, await res.json()], [401, { error: 'signature_rejected', code: 'bad_signature' }]);
    res = await r.post(signer.deliver(subscriptionEvent(), { certUrl: 'https://evil.example/v1/notifications/certs/CERT-1' }));
    assert.deepEqual([res.status, (await res.json()).code], [401, 'certificate_url_not_allowed']);
    res = await r.post(signer.deliver(subscriptionEvent(), { webhookId: 'SOMEOTHERWEBHOOK' }));
    assert.deepEqual([res.status, (await res.json()).code], [401, 'bad_signature']);
    res = await r.post(signer.deliver(subscriptionEvent(), { time: new Date(Date.now() - 3_600_000) }));
    assert.deepEqual([res.status, (await res.json()).code], [401, 'stale_timestamp']);
    res = await r.post({ rawBody: good.rawBody, headers: {} });
    assert.deepEqual([res.status, (await res.json()).code], [401, 'missing_signature']);
    res = await r.post(signer.deliver(subscriptionEvent({ planId: 'P-NOTMAPPED' })));
    assert.deepEqual([res.status, (await res.json()).code], [400, 'invalid_payload']);
    res = await r.post(signer.deliver(subscriptionEvent({ customId: 'not-an-organisation' })));
    assert.deepEqual([res.status, (await res.json()).code], [400, 'invalid_payload']);
    res = await r.post(signer.deliver(subscriptionEvent({ status: 'APPROVAL_PENDING', type: 'BILLING.SUBSCRIPTION.CREATED' })));
    assert.equal(res.status, 400); await res.text();
    res = await r.post(signer.deliver(subscriptionEvent({ eventId: 'WH-D', status: 'CANCELLED', type: 'BILLING.SUBSCRIPTION.CANCELLED', nextBillingTime: null })));
    assert.deepEqual([res.status, (await res.json()).code], [400, 'transition_not_allowed'], 'a first event cannot be a cancellation');
    assert.deepEqual(r.fetchCalls, [CERT_URL], 'the refused URL was never fetched');
    const text = JSON.stringify(r.logs);
    assert.ok(r.logs.every((l) => l.event === 'billing_webhook' && l.provider === 'paypal'));
    for (const secretish of [ORG, 'I-BW452GLLEP1G', WEBHOOK_ID, good.headers['paypal-transmission-sig'], 'evil.example']) assert.ok(!text.includes(secretish), secretish);
  } finally { await r.close(); }
});

test('enabled route: method, size and encoding limits, and other paths are left alone', async () => {
  const r = await enabledRoute();
  try {
    let res = await fetch(`${r.base}${PAYPAL_WEBHOOK_PATH}`);
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'POST');
    await res.text();
    res = await r.post({ rawBody: 'x'.repeat(70_000), headers: {} });
    assert.equal(res.status, 413); await res.text();
    res = await fetch(`${r.base}${PAYPAL_WEBHOOK_PATH}`, { method: 'POST', body: Buffer.from([0xff, 0xfe, 0x00]) });
    assert.equal(res.status, 400); await res.text();
    res = await r.post(signer.deliver(subscriptionEvent()), '/billing/paypal/other');
    assert.equal(res.status, 404, 'the handler does not answer other paths'); await res.text();
  } finally { await r.close(); }
});

test('enabled route: a certificate fetch failure is 503 so PayPal retries; a lifecycle error is 500', async () => {
  const down = await enabledRoute({ fetchOptions: { fail: true } });
  try {
    const res = await down.post(signer.deliver(subscriptionEvent()));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '60');
    await res.text();
    assert.equal(down.ledger.events.size, 0, 'nothing is recorded');
  } finally { await down.close(); }
  const broken = await enabledRoute({ lifecycle: () => ({ handle: async () => { throw new TypeError('database went away'); } }) });
  try {
    const res = await broken.post(signer.deliver(subscriptionEvent()));
    assert.deepEqual([res.status, await res.json()], [500, { error: 'processing_failed' }]);
    assert.deepEqual(broken.logs.at(-1), { event: 'billing_webhook', provider: 'paypal', outcome: 'failed', code: 'TypeError' });
  } finally { await broken.close(); }
});

// Server wiring.
const SERVICE_ENV = {
  TITAN_CENTRAL_DATABASE_URL: 'postgresql://unit-test.example/central',
  TITAN_OIDC_ISSUER: 'https://issuer.example', TITAN_OIDC_JWKS_URI: 'https://issuer.example/jwks',
  TITAN_FIELD_AUDIENCE: 'field-aud', TITAN_DESK_AUDIENCE: 'desk-aud', TITAN_ACADEMY_AUDIENCE: 'academy-aud',
};
async function availablePort() {
  const server = createNetServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
function fakeDatabase() {
  const stats = { ended: 0 };
  class Pool {
    async query() { return { rows: [] }; }
    async connect() { return { async query() { return { rows: [] }; }, release() {} }; }
    async end() { stats.ended++; }
  }
  return { stats, loadPg: async () => ({ Pool }) };
}

test('server: the PayPal webhook is not mounted by default', async () => {
  const db = fakeDatabase();
  const port = await availablePort();
  const service = await startCentralService({ env: { ...SERVICE_ENV, TITAN_CENTRAL_PORT: String(port) }, loadPg: db.loadPg, verifyToken: async () => ({}) });
  try {
    const res = await fetch(`http://127.0.0.1:${port}${PAYPAL_WEBHOOK_PATH}`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 404);
    await res.text();
  } finally { await service.close(); }
});

test('server: provider on with settings missing fails startup with a clear message and closes the pool', async () => {
  const db = fakeDatabase();
  await assert.rejects(startCentralService({
    env: { ...SERVICE_ENV, TITAN_BILLING_PROVIDER: 'paypal' }, loadPg: db.loadPg, verifyToken: async () => ({}),
  }), (error) => /PayPal billing is on/.test(error.message) && /TITAN_PAYPAL_WEBHOOK_ID/.test(error.message) && /TITAN_PAYPAL_PLAN_MAP/.test(error.message));
  assert.equal(db.stats.ended, 1);
  await assert.rejects(startCentralService({
    env: { ...SERVICE_ENV, TITAN_BILLING_PROVIDER: 'stripe' }, loadPg: db.loadPg, verifyToken: async () => ({}),
  }), /TITAN_BILLING_PROVIDER/);
});

test('server: provider on with every setting mounts the webhook before the other handlers', async () => {
  const db = fakeDatabase();
  const port = await availablePort();
  const service = await startCentralService({
    env: { ...SERVICE_ENV, ...ON, TITAN_CENTRAL_PORT: String(port) }, loadPg: db.loadPg, verifyToken: async () => ({}),
    billingMountOptions: { fetch: certFetch().fetch, createLifecycle: (options) => new SubscriptionLifecycle({ ...options, ledger: memoryLedger() }) },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${port}${PAYPAL_WEBHOOK_PATH}`, { method: 'POST', body: '{}' });
    assert.equal(res.status, 401, 'the webhook handler answers: signature headers missing');
    assert.equal((await res.json()).code, 'missing_signature');
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200, 'other routes are unchanged');
    await health.text();
  } finally { await service.close(); }
  assert.equal(db.stats.ended, 1);
});
