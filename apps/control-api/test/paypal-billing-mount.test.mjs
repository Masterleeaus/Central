// PayPal billing webhook mount (issue #35): off by default, fail-closed startup checks, the route's responses, and the
// server wiring. No database and no network: the lifecycle runs on the control-plane test fakes, and the certificate
// is a throwaway one generated at runtime and served by a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { readFile } from 'node:fs/promises';
import {
  createPayPalBillingMount, readBillingProviderGate, readPayPalBillingSettings, verifyBillingTablesReady, checkClientSecretFile, PAYPAL_WEBHOOK_PATH,
  readCanonicalGrants, verifyCanonicalGrantsReady,
} from '../src/paypal-billing-mount.mjs';
import { startCentralService } from '../src/server.mjs';
import { PLAN_CATALOGUE, SubscriptionLifecycle } from '../../../packages/control-plane/dist/index.js';
import {
  paypalSigner, subscriptionEvent, saleCompletedEvent, fakePayPalApi, WEBHOOK_ID, CERT_URL, PAYPAL_PLAN, ORG,
} from '../../../packages/control-plane/test/helpers/paypal-fixtures.mjs';
import { memoryLedger } from '../../../packages/control-plane/test/helpers/memory-billing-ledger.mjs';
import { fakeControlDb } from '../../../packages/control-plane/test/helpers/fake-control-db.mjs';

const SECRET_PATH = '/etc/titan-central/paypal-client-secret';
const CLIENT_SECRET = 'EGnHDxD_qRPdaLdZz8iCr8N7_MzF-test-only';
const ON = {
  TITAN_BILLING_PROVIDER: 'paypal',
  TITAN_PAYPAL_WEBHOOK_ID: WEBHOOK_ID,
  TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ [PAYPAL_PLAN]: 'sorted_standard_ai' }),
  TITAN_PAYPAL_CLIENT_ID: 'AYSq3RDGsmBLJE-test-only',
  TITAN_PAYPAL_CLIENT_SECRET_FILE: SECRET_PATH,
};
/** A fake secret file: stat and readFile for SECRET_PATH only. */
function secretFs({ mode = 0o100600, content = `${CLIENT_SECRET}\n`, missing = false, directory = false } = {}) {
  const reads = [];
  return {
    reads,
    stat: async (path) => {
      if (missing || path !== SECRET_PATH) { const e = new Error(`ENOENT ${path}`); e.code = 'ENOENT'; throw e; }
      return { mode, isFile: () => !directory };
    },
    readFile: async (path) => {
      reads.push(path);
      if (missing || path !== SECRET_PATH) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; }
      return content;
    },
  };
}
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
    assert.match(error.message, /TITAN_PAYPAL_CLIENT_ID/);
    assert.match(error.message, /TITAN_PAYPAL_CLIENT_SECRET_FILE/);
    assert.doesNotMatch(error.message, /TITAN_PAYPAL_API_BASE/, 'the API base defaults to live');
    return true;
  });
  for (const map of ['not json', '[]', '{}', '{"P-1":"no_such_plan"}', '{"P 1":"sorted_standard_ai"}', '{"P-1":"example_field_plus"}', '{"P-1":7}']) {
    assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_PLAN_MAP: map }), (error) => /TITAN_PAYPAL_PLAN_MAP/.test(error.message) && !error.message.includes(map), map);
  }
  for (const days of ['0', '91', '7.5', 'seven', '-1']) {
    assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_GRACE_DAYS: days }), /TITAN_PAYPAL_GRACE_DAYS/, days);
  }
  assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_WEBHOOK_ID: 'has spaces in it' }), (error) => !error.message.includes('has spaces'));
  const ok = readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_GRACE_DAYS: '14' });
  assert.deepEqual(ok, {
    webhookId: WEBHOOK_ID, planMap: { [PAYPAL_PLAN]: 'sorted_standard_ai' }, gracePeriodDays: 14,
    apiBase: 'https://api-m.paypal.com', clientId: ON.TITAN_PAYPAL_CLIENT_ID, clientSecretFile: SECRET_PATH,
  });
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
  await assert.rejects(createPayPalBillingMount({ env: ON, pool: fakePool(), ...secretFs(), verifyReady: async () => { throw new Error('permission denied'); } }),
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

test('TITAN_BILLING_CANONICAL_GRANTS: empty by default, a distinct list of scheduled, synced and solo otherwise', () => {
  assert.deepEqual(readCanonicalGrants({}), []);
  assert.deepEqual(readCanonicalGrants({ TITAN_BILLING_CANONICAL_GRANTS: '' }), []);
  assert.deepEqual(readCanonicalGrants({ TITAN_BILLING_CANONICAL_GRANTS: 'solo, scheduled' }), ['scheduled', 'solo']);
  assert.deepEqual(readCanonicalGrants({ TITAN_BILLING_CANONICAL_GRANTS: 'scheduled,synced,solo' }), ['scheduled', 'synced', 'solo']);
  for (const bad of ['field', 'sorted', 'frontdesk', 'synced,synced', 'synced,', 'Synced', 'all']) {
    assert.throws(() => readCanonicalGrants({ TITAN_BILLING_CANONICAL_GRANTS: bad }), /invalid TITAN_BILLING_CANONICAL_GRANTS/, bad);
  }
});

test('canonical grants readiness reads the entitlements CHECK and refuses a database without 0045', async () => {
  const withDef = (def) => ({ connect: async () => ({ query: async () => ({ rows: [{ def }] }), release() {} }) });
  const before = "CHECK ((application_id = ANY (ARRAY['desk'::text, 'field'::text, 'academy'::text, 'scheduled'::text])))";
  const after = "CHECK ((application_id = ANY (ARRAY['desk'::text, 'field'::text, 'academy'::text, 'scheduled'::text, 'synced'::text, 'solo'::text])))";
  await verifyCanonicalGrantsReady(withDef(before), ['scheduled']);
  await assert.rejects(verifyCanonicalGrantsReady(withDef(before), ['scheduled', 'synced']), /does not accept synced/);
  await verifyCanonicalGrantsReady(withDef(after), ['scheduled', 'synced', 'solo']);
  let touched = false;
  await verifyCanonicalGrantsReady({ connect: async () => { touched = true; } }, []);
  assert.equal(touched, false, 'no grants, no query');
});

test('the mount hands the canonical grants to the lifecycle and opens the provisioner for them only', async () => {
  let seen;
  const base = { pool: fakePool(), ...secretFs(), verifyReady: async () => {}, createLifecycle: (options) => { seen = options; return { handle: async () => ({ status: 'duplicate' }) }; } };
  await createPayPalBillingMount({ ...base, env: ON });
  assert.deepEqual([...seen.canonicalGrants], [], 'off by default');
  await createPayPalBillingMount({ ...base, env: { ...ON, TITAN_BILLING_CANONICAL_GRANTS: 'scheduled,solo' }, verifyCanonicalReady: async () => {} });
  assert.deepEqual([...seen.canonicalGrants], ['scheduled', 'solo']);
  const ctx = { actorSubject: 'billing:paypal', authorityReference: 'test', requestId: '00000000-0000-4000-8000-000000000001' };
  const ent = (applicationId) => ({ kind: 'entitlement', id: '00000000-0000-4000-8000-000000000002', organisationId: ORG, applicationId, features: ['session:open'] });
  await assert.rejects(seen.provisioning.apply(ctx, ent('synced')), /invalid entitlement/);
  await assert.rejects(createPayPalBillingMount({ ...base, env: { ...ON, TITAN_BILLING_CANONICAL_GRANTS: 'synced' }, verifyCanonicalReady: async () => { throw new Error('old CHECK'); } }),
    /TITAN_BILLING_CANONICAL_GRANTS: database not ready \(apply migrations 0039 and 0045\)/);
});

/** An enabled route on a local HTTP server, with the lifecycle on fakes: in-memory ledger, fake control database. */
async function enabledRoute({ fetchOptions, lifecycle, clock = () => new Date(), fetch: fetchOverride, env = ON } = {}) {
  const db = fakeControlDb({ memberships: [{ logto_subject: 'usr_1', organisation_id: ORG }], entitlements: [] });
  const ledger = memoryLedger();
  const logs = [];
  const f = fetchOverride ?? certFetch(fetchOptions);
  const handler = await createPayPalBillingMount({
    env, pool: db.pool, fetch: f.fetch, clock, verifyReady: async () => {}, logger: (event, fields) => logs.push({ event, ...fields }), ...secretFs(),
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

test('startup refuses a bad API base, a missing, loose or empty secret file, and a REPLACE placeholder in the plan map', async () => {
  for (const base of ['https://api.paypal.com', 'http://api-m.paypal.com', 'https://api-m.paypal.com/', 'https://evil.example']) {
    assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_API_BASE: base }), (e) => /TITAN_PAYPAL_API_BASE/.test(e.message) && !e.message.includes(base), base);
  }
  assert.equal(readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_API_BASE: 'https://api-m.sandbox.paypal.com' }).apiBase, 'https://api-m.sandbox.paypal.com');
  assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_CLIENT_ID: 'id with spaces' }), (e) => /TITAN_PAYPAL_CLIENT_ID/.test(e.message) && !e.message.includes('id with spaces'));
  assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_CLIENT_SECRET_FILE: 'relative/secret' }), /TITAN_PAYPAL_CLIENT_SECRET_FILE/);

  // The commented placeholder in deploy/env.example is refused as it stands.
  const template = await readFile(new URL('../../../deploy/env.example', import.meta.url), 'utf8');
  const placeholder = template.match(/^# TITAN_PAYPAL_PLAN_MAP=(.*)$/m)[1];
  assert.match(placeholder, /REPLACE/);
  assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_PLAN_MAP: placeholder }), (e) => /TITAN_PAYPAL_PLAN_MAP/.test(e.message) && /REPLACE/.test(e.message) && !e.message.includes('ASSISTANT'));
  assert.throws(() => readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ [PAYPAL_PLAN]: 'sorted_standard_ai', 'P-replace_me': 'supercharged_standard_ai' }) }), /still contains REPLACE/);
  // With each placeholder replaced by a PayPal-shaped id, the template's map is accepted and names every catalogue plan.
  const filled = placeholder.replace(/P-REPLACE_([A-Z_]+)/g, (_, name) => `P-${name.replace(/_/g, '')}0001`);
  const settings = readPayPalBillingSettings({ ...ON, TITAN_PAYPAL_PLAN_MAP: filled });
  assert.deepEqual(Object.values(settings.planMap).sort(), Object.keys(PLAN_CATALOGUE.plans).sort());

  const mount = (fs) => createPayPalBillingMount({ env: ON, pool: fakePool(), verifyReady: async () => {}, fetch: certFetch().fetch, ...fs });
  const refused = [
    [secretFs({ missing: true }), /TITAN_PAYPAL_CLIENT_SECRET_FILE cannot be read/],
    [secretFs({ directory: true }), /TITAN_PAYPAL_CLIENT_SECRET_FILE is not a file/],
    [secretFs({ mode: 0o100644 }), /chmod 600/],
    [secretFs({ mode: 0o100640 }), /chmod 600/],
    [secretFs({ mode: 0o100602 }), /chmod 600/],
    [secretFs({ content: '' }), /does not hold a PayPal client secret/],
    [secretFs({ content: 'two words\n' }), /does not hold a PayPal client secret/],
  ];
  for (const [fs, pattern] of refused) {
    await assert.rejects(mount(fs), (e) => pattern.test(e.message) && !e.message.includes(CLIENT_SECRET) && !e.message.includes(SECRET_PATH), String(pattern));
  }
  await checkClientSecretFile(SECRET_PATH, secretFs({ mode: 0o100400 }));
  await checkClientSecretFile(SECRET_PATH, secretFs({ content: CLIENT_SECRET }));
});

/** Route with PayPal's API faked: certificate, token and subscription reads all come from one fake fetch. */
async function renewalRoute(apiOptions = {}) {
  const api = fakePayPalApi({ base: 'https://api-m.paypal.com', certificate: signer.certificatePem, ...apiOptions });
  const route = await enabledRoute({ fetch: api });
  return { ...route, api };
}

test('enabled route: a verified renewal fetches the subscription and extends access; a replay is a duplicate', async () => {
  const resource = subscriptionEvent({ nextBillingTime: '2027-01-01T10:00:00Z' }).resource;
  const r = await renewalRoute({ subscriptions: { 'I-BW452GLLEP1G': resource } });
  try {
    let res = await r.post(signer.deliver(subscriptionEvent({ eventId: 'WH-ACT' })));
    assert.deepEqual([res.status, await res.json()], [200, { status: 'applied' }]);
    const field = () => r.db.state.entitlements.find((e) => e.application_id === 'field');
    assert.equal(field().expires_at, '2026-12-01T10:00:00.000Z');
    const renewal = signer.deliver(saleCompletedEvent({ eventId: 'WH-REN', createTime: '2026-12-01T10:00:05Z' }));
    res = await r.post(renewal);
    assert.deepEqual([res.status, await res.json()], [200, { status: 'applied' }]);
    assert.equal(field().expires_at, '2027-01-01T10:00:00.000Z', 'periodEndsAt moved to the new next_billing_time');
    res = await r.post(renewal);
    assert.deepEqual([res.status, await res.json()], [200, { status: 'duplicate' }]);
    const calls = r.api.apiCalls();
    assert.equal(calls.filter((c) => c.url === 'https://api-m.paypal.com/v1/oauth2/token').length, 1, 'one token, cached');
    assert.equal(calls.filter((c) => c.url === 'https://api-m.paypal.com/v1/billing/subscriptions/I-BW452GLLEP1G').length, 2);
    const text = JSON.stringify(r.logs);
    for (const secretish of ['A21AAtoken', CLIENT_SECRET, ON.TITAN_PAYPAL_CLIENT_ID, 'I-BW452GLLEP1G', ORG]) assert.ok(!text.includes(secretish), secretish);
  } finally { await r.close(); }
});

test('enabled route: renewal fetch failure is 503 with retry-after, unknown subscription 400, unverified 401 with no fetch', async () => {
  const down = await renewalRoute({ failRead: true });
  try {
    const res = await down.post(signer.deliver(saleCompletedEvent({ eventId: 'WH-DOWN' })));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '60');
    assert.deepEqual(await res.json(), { error: 'temporarily_unavailable' });
    assert.equal(down.ledger.events.size, 0, 'nothing recorded');
    assert.deepEqual(down.logs.at(-1), { event: 'billing_webhook', provider: 'paypal', outcome: 'unavailable', code: 'paypal_unreachable' });
  } finally { await down.close(); }
  const noToken = await renewalRoute({ failToken: true });
  try {
    const res = await noToken.post(signer.deliver(saleCompletedEvent()));
    assert.equal(res.status, 503); await res.text();
  } finally { await noToken.close(); }
  const r = await renewalRoute({ subscriptions: {} });
  try {
    let res = await r.post(signer.deliver(saleCompletedEvent({ eventId: 'WH-UNK' })));
    assert.deepEqual([res.status, await res.json()], [400, { error: 'rejected', code: 'invalid_payload' }]);
    const before = r.api.apiCalls().length;
    const good = signer.deliver(saleCompletedEvent({ eventId: 'WH-FORGED' }));
    res = await r.post({ ...good, rawBody: good.rawBody.replace('I-BW452GLLEP1G', 'I-OTHERSUB1') });
    assert.deepEqual([res.status, (await res.json()).code], [401, 'bad_signature']);
    res = await r.post({ rawBody: good.rawBody, headers: {} });
    assert.equal(res.status, 401); await res.text();
    assert.equal(r.api.apiCalls().length, before, 'no token request and no subscription read for an unverified delivery');
  } finally { await r.close(); }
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
    billingMountOptions: { fetch: certFetch().fetch, ...secretFs(), createLifecycle: (options) => new SubscriptionLifecycle({ ...options, ledger: memoryLedger() }) },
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
