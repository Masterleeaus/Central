// Signed entitlements (tzfd-entitlements/2, issue #156) and the Front Desk checkout route (tzfd-checkout/1, issue #157).
// In-memory store and a fake checkout; no database and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHmac } from 'node:crypto';
import {
  createFrontDeskHandler, createMemoryFrontDeskStore, provisionSiteSecret, mintPairingCode, revokeSite,
  ENTITLEMENTS_PATH, CHECKOUT_PATH, PAIR_PATH,
} from '../src/front-desk-pairing.mjs';
import { verifyFrontDeskEntitlementsResponse, ENTITLEMENTS_LIFETIME_SECONDS } from '../src/front-desk-signature.mjs';
import { createMemoryFrontDeskPlanLevelStore } from '../src/front-desk-plan-levels.mjs';

const COMPANY = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const OTHER = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const SITE = 'site-one';
const NOW = Date.parse('2026-06-01T10:00:00.000Z');
const NOW_S = Math.floor(NOW / 1000);
const FEATURE = 'https://superchargedat.work/api/ai';
const APPROVE = 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-2M539689T3856352J';
const PLANS = { frontdesk_assistant_standard: ['P-ASSIST', 'assistant'], frontdesk_agent_team_standard: ['P-TEAM', 'agent_team'] };

function fakeCheckout({ siteUrl = 'https://shop.example', fail } = {}) {
  const calls = [];
  return {
    calls,
    paypalPlanFor: (planId) => PLANS[planId]?.[0] ?? null,
    levelOfPlan: (planId) => PLANS[planId]?.[1] ?? null,
    siteUrlFor: async (siteId) => (siteId === SITE ? siteUrl : null),
    async createSubscription(request) {
      calls.push(request);
      if (fail) throw fail;
      return { approveUrl: APPROVE };
    },
  };
}

let nonceSeq = 0;
const freshNonce = () => (++nonceSeq).toString(16).padStart(32, '0');

function harness({ checkout, now = () => NOW, planLevels, logs = [] } = {}) {
  const store = createMemoryFrontDeskStore();
  const handler = createFrontDeskHandler({
    store, featureEndpoint: FEATURE, clock: now, logger: (event, fields) => logs.push({ event, ...fields }),
    signing: { operations: ['hosted.request'], secretForSite: async () => null },
    ...(checkout ? { checkout } : {}), ...(planLevels ? { planLevels: planLevels(store) } : {}),
  });
  const call = async ({ method, url, contract, secret, nonce = freshNonce(), body, headers = {}, ts = String(Math.floor(now() / 1000)) }) => {
    const req = {
      method, url, socket: { remoteAddress: '203.0.113.9' },
      headers: { 'x-tzfd-contract': contract, 'x-tzfd-site': SITE, 'x-tzfd-timestamp': ts, 'x-tzfd-nonce': nonce,
        'content-type': 'application/json', ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...headers },
    };
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
    req[Symbol.asyncIterator] = () => Readable.from(chunks)[Symbol.asyncIterator]();
    const out = { status: 0, headers: {}, text: '', nonce, handled: false };
    const res = { headersSent: false, writeHead(s, h) { out.status = s; out.headers = h; this.headersSent = true; }, end(t) { out.text = t ?? ''; } };
    out.handled = await handler(req, res);
    out.json = out.text ? JSON.parse(out.text) : null;
    return out;
  };
  const entitlements = (secret, contract = 'tzfd-entitlements/2', extra = {}) => call({ method: 'GET', url: ENTITLEMENTS_PATH, contract, secret, ...extra });
  const startCheckout = (secret, plan, extra = {}) => {
    const nonce = extra.nonce ?? freshNonce();
    return call({ method: 'POST', url: CHECKOUT_PATH, contract: 'tzfd-checkout/1', secret, nonce,
      body: extra.body ?? { contract: 'tzfd-checkout/1', site: SITE, nonce, plan }, ...extra });
  };
  return { store, call, entitlements, startCheckout, logs };
}

/** Provisions and pairs SITE for a company, returning the site secret. */
async function pairedSite(store, organisationId = COMPANY) {
  const secret = await provisionSiteSecret({ store, siteId: SITE, organisationId });
  const code = await mintPairingCode({ store, organisationId, nowMs: NOW });
  const site = await store.findSite(SITE);
  assert.equal(await store.completePairing({ codeSha256: (await import('node:crypto')).createHash('sha256').update(code).digest('hex'),
    siteId: SITE, organisationId, secretSha256: site.secretSha256, nowMs: NOW }), true);
  return secret;
}

const verify = (res, secret, nowSeconds = NOW_S, overrides = {}) => verifyFrontDeskEntitlementsResponse({
  body: res.text, headers: res.headers, secret, site: SITE, nonce: res.nonce, nowSeconds, ...overrides,
});

// ---- tzfd-entitlements/2

test('entitlements /2: signed reply with issued_at and expires_at, verifiable with the site secret', async () => {
  const { store, entitlements } = harness();
  const secret = await pairedSite(store);
  const res = await entitlements(secret);
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json), ['contract', 'site', 'plan_level', 'nonce', 'issued_at', 'expires_at']);
  assert.deepEqual(res.json, { contract: 'tzfd-entitlements/2', site: SITE, plan_level: 'free', nonce: res.nonce,
    issued_at: NOW_S, expires_at: NOW_S + ENTITLEMENTS_LIFETIME_SECONDS });
  assert.equal(res.headers['X-TZFD-Nonce'], res.nonce);
  assert.equal(res.headers['X-TZFD-Timestamp'], String(NOW_S));
  const mac = createHmac('sha256', secret).update(`${NOW_S}.${res.nonce}.${res.text}`).digest('hex');
  assert.equal(res.headers['X-TZFD-Signature'], `sha256=${mac}`);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(verify(res, secret), { ok: true, planLevel: 'free', expiresAt: NOW_S + 300 });
});

test('entitlements /2: a tampered body, header, nonce, site or secret fails verification', async () => {
  const { store, entitlements } = harness();
  const secret = await pairedSite(store);
  const res = await entitlements(secret);
  assert.equal(verify(res, secret, NOW_S, { body: res.text.replace('"free"', '"agent_team"') }).reason, 'signature');
  assert.equal(verify(res, secret, NOW_S, { headers: { ...res.headers, 'X-TZFD-Timestamp': String(NOW_S + 1) } }).reason, 'signature');
  assert.equal(verify(res, secret, NOW_S, { nonce: 'f'.repeat(32) }).reason, 'nonce');
  assert.equal(verify(res, secret, NOW_S, { site: 'other-site' }).reason, 'site');
  assert.equal(verify(res, 'b'.repeat(64)).reason, 'signature');
});

test('entitlements /2: an expired or stale reply is refused, and expires_at never passes plan_level_until', async () => {
  const { store, entitlements } = harness();
  const secret = await pairedSite(store);
  store.setPlanLevel(SITE, 'assistant', NOW + 60_000);
  const res = await entitlements(secret);
  assert.equal(res.json.plan_level, 'assistant');
  assert.equal(res.json.expires_at, NOW_S + 60, 'capped at the paid level end');
  assert.equal(verify(res, secret, NOW_S + 59).ok, true);
  assert.equal(verify(res, secret, NOW_S + 61).reason, 'expired');
  assert.equal(verify(res, secret, NOW_S + 400).reason, 'stale');

  store.setPlanLevel(SITE, 'agent_team', NOW + 3_600_000);
  assert.equal((await entitlements(secret)).json.expires_at, NOW_S + 300, 'a later end keeps the 300 second lifetime');
  store.setPlanLevel(SITE, 'agent_team', NOW + 500);
  const ending = await entitlements(secret);
  assert.equal(ending.json.plan_level, 'free', 'a level ending within this second is reported as free');
  store.setPlanLevel(SITE, 'agent_team', NOW - 1);
  assert.equal((await entitlements(secret)).json.plan_level, 'free');
});

test('entitlements /2: the end is read after the billing refresh, so a moved end is used', async () => {
  let levels;
  const { store, entitlements } = harness({ planLevels: (store) => (levels = createMemoryFrontDeskPlanLevelStore({ sites: store, clock: () => NOW })) });
  const secret = await pairedSite(store);
  await levels.apply({ provider: 'paypal', subscriptionId: 'I-ONE', providerEventId: 'WH-1', organisationId: COMPANY,
    planId: 'frontdesk_assistant_standard', planLevel: 'assistant', occurredAt: new Date(NOW - 1000).toISOString(), until: new Date(NOW + 120_000).toISOString() });
  store.setPlanLevel(SITE, 'assistant', NOW + 3_600_000); // a stale stored end, corrected by the refresh
  const res = await entitlements(secret);
  assert.equal(res.json.plan_level, 'assistant');
  assert.equal(res.json.expires_at, NOW_S + 120);
});

test('entitlements: a revoked site, a wrong secret or a replayed nonce is refused on /2', async () => {
  const { store, entitlements } = harness();
  const secret = await pairedSite(store);
  assert.equal((await entitlements('b'.repeat(64))).status, 401);
  const first = await entitlements(secret);
  assert.equal((await entitlements(secret, 'tzfd-entitlements/2', { nonce: first.nonce })).status, 409);
  await revokeSite({ store, siteId: SITE, organisationId: COMPANY, nowMs: NOW });
  const revoked = await entitlements(secret);
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers['X-TZFD-Signature'], undefined);
});

test('entitlements /1 is unchanged for the merged plugin: three fields, no signature; unknown contracts are refused', async () => {
  const { store, entitlements } = harness();
  const secret = await pairedSite(store);
  store.setPlanLevel(SITE, 'agent_team', NOW + 60_000);
  const v1 = await entitlements(secret, 'tzfd-entitlements/1');
  assert.equal(v1.status, 200);
  assert.deepEqual(v1.json, { contract: 'tzfd-entitlements/1', site: SITE, plan_level: 'agent_team' });
  assert.equal(v1.headers['X-TZFD-Signature'], undefined);
  assert.equal(v1.headers['x-tzfd-timestamp'], String(NOW_S));
  for (const contract of ['tzfd-entitlements/3', 'tzfd-entitlements', 'tzfd-checkout/1', 'central-pairing/1']) {
    const res = await entitlements(secret, contract);
    assert.equal(res.status, 400, contract);
    assert.equal(res.json.reason, 'unsupported_contract');
  }
});

// ---- POST /api/tzfd/checkout

test('checkout: not handled unless configured', async () => {
  const { startCheckout } = harness();
  assert.equal((await startCheckout('a'.repeat(64), 'frontdesk_assistant_standard')).handled, false);
});

test('checkout: returns only a signed PayPal approve link; PayPal gets the company, the plan and the site\'s own wp-admin', async () => {
  const checkout = fakeCheckout({ siteUrl: 'https://shop.example/blog' });
  const logs = [];
  const { store, startCheckout } = harness({ checkout, logs });
  const secret = await pairedSite(store);
  const res = await startCheckout(secret, 'frontdesk_assistant_standard');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json), ['contract', 'site', 'nonce', 'issued_at', 'expires_at', 'approve_url']);
  assert.equal(res.json.approve_url, APPROVE);
  assert.equal(res.json.nonce, res.nonce);
  const mac = createHmac('sha256', secret).update(`${res.headers['X-TZFD-Timestamp']}.${res.nonce}.${res.text}`).digest('hex');
  assert.equal(res.headers['X-TZFD-Signature'], `sha256=${mac}`);
  assert.equal(checkout.calls.length, 1);
  const [sent] = checkout.calls;
  assert.equal(sent.planId, 'P-ASSIST');
  assert.equal(sent.customId, COMPANY);
  assert.equal(sent.returnUrl, 'https://shop.example/blog/wp-admin/admin.php?page=tzsem-ai-services&tzsem_checkout=return');
  assert.equal(sent.cancelUrl, 'https://shop.example/blog/wp-admin/admin.php?page=tzsem-ai-services&tzsem_checkout=cancel');
  assert.match(sent.requestId, /^[0-9a-f]{64}$/);
  // Starting a checkout grants nothing: the level changes only from the verified webhook.
  assert.equal((await store.findSite(SITE)).planLevel, 'free');
  assert.ok(!JSON.stringify(logs).includes('ba_token') && !JSON.stringify(logs).includes(secret));
});

test('checkout: a plan id that is not mapped is refused and PayPal is not called', async () => {
  const checkout = fakeCheckout();
  const { store, startCheckout } = harness({ checkout });
  const secret = await pairedSite(store);
  for (const plan of ['frontdesk_assistant_heavy', 'frontdesk_unknown']) {
    const res = await startCheckout(secret, plan);
    assert.equal(res.status, 400, plan);
    assert.equal(res.json.error, 'plan_not_available');
  }
  for (const plan of ['sorted_standard_ai', 'FRONTDESK_X', '', 7]) {
    const res = await startCheckout(secret, plan);
    assert.equal(res.status, 400);
    assert.equal(res.json.reason, 'fields');
  }
  assert.equal(checkout.calls.length, 0);
});

test('checkout: a replayed nonce is refused before PayPal is called again', async () => {
  const checkout = fakeCheckout();
  const { store, startCheckout } = harness({ checkout });
  const secret = await pairedSite(store);
  const nonce = freshNonce();
  assert.equal((await startCheckout(secret, 'frontdesk_assistant_standard', { nonce })).status, 200);
  const again = await startCheckout(secret, 'frontdesk_assistant_standard', { nonce });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, 'replayed');
  assert.equal(checkout.calls.length, 1);
});

test('checkout: a revoked, unpaired or wrongly authenticated site is refused', async () => {
  const checkout = fakeCheckout();
  const { store, startCheckout } = harness({ checkout });
  const unpaired = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY });
  assert.equal((await startCheckout(unpaired, 'frontdesk_assistant_standard')).status, 401, 'provisioned but never paired');
  const { store: s2, startCheckout: start2 } = harness({ checkout });
  const secret = await pairedSite(s2);
  assert.equal((await start2(undefined, 'frontdesk_assistant_standard')).status, 401);
  assert.equal((await start2('c'.repeat(64), 'frontdesk_assistant_standard')).status, 401);
  await revokeSite({ store: s2, siteId: SITE, organisationId: COMPANY, nowMs: NOW });
  assert.equal((await start2(secret, 'frontdesk_assistant_standard')).status, 401);
  assert.equal(checkout.calls.length, 0);
});

test('checkout: PayPal outage answers 503 with retry-after; a PayPal refusal answers 502', async () => {
  const outage = fakeCheckout({ fail: Object.assign(new Error('paypal_unreachable'), { name: 'ProviderUnavailableError' }) });
  const a = harness({ checkout: outage });
  const secretA = await pairedSite(a.store);
  const res = await a.startCheckout(secretA, 'frontdesk_assistant_standard');
  assert.equal(res.status, 503);
  assert.equal(res.headers['retry-after'], '60');
  assert.equal(res.json.reason, 'payment_provider');

  const refused = fakeCheckout({ fail: Object.assign(new Error('refused'), { name: 'PayPalRequestRefusedError' }) });
  const b = harness({ checkout: refused });
  const secretB = await pairedSite(b.store);
  const r = await b.startCheckout(secretB, 'frontdesk_assistant_standard');
  assert.equal(r.status, 502);
  assert.equal(r.json.error, 'checkout_refused');

  const badLink = { ...fakeCheckout(), createSubscription: async () => ({ approveUrl: 'https://evil.example/approve' }) };
  const c = harness({ checkout: badLink });
  const secretC = await pairedSite(c.store);
  assert.equal((await c.startCheckout(secretC, 'frontdesk_assistant_standard')).status, 503);
});

test('checkout: the plan the site already has, or a lower one while a higher one is active, is refused; an upgrade is allowed', async () => {
  const checkout = fakeCheckout();
  const { store, startCheckout } = harness({ checkout });
  const secret = await pairedSite(store);
  store.setPlanLevel(SITE, 'assistant', NOW + 86_400_000);
  const same = await startCheckout(secret, 'frontdesk_assistant_standard');
  assert.equal(same.status, 409);
  assert.equal(same.json.error, 'plan_already_active');
  assert.equal((await startCheckout(secret, 'frontdesk_agent_team_standard')).status, 200, 'upgrade');
  store.setPlanLevel(SITE, 'agent_team', NOW + 86_400_000);
  const lower = await startCheckout(secret, 'frontdesk_assistant_standard');
  assert.equal(lower.status, 409);
  assert.equal(lower.json.error, 'higher_plan_active');
  store.setPlanLevel(SITE, 'agent_team', NOW - 1);
  assert.equal((await startCheckout(secret, 'frontdesk_assistant_standard')).status, 200, 'an ended level no longer counts');
  assert.equal(checkout.calls.length, 2);
});

test('checkout: no registered site address, bad body or headers, and the wrong method are refused', async () => {
  const checkout = fakeCheckout({ siteUrl: null });
  const { store, startCheckout, call } = harness({ checkout });
  const secret = await pairedSite(store);
  const noUrl = await startCheckout(secret, 'frontdesk_assistant_standard');
  assert.equal(noUrl.status, 503);
  assert.equal(noUrl.json.reason, 'site_url_not_registered');
  const nonce = freshNonce();
  for (const body of [
    { contract: 'tzfd-checkout/1', site: SITE, nonce, plan: 'frontdesk_assistant_standard', extra: 1 },
    { contract: 'tzfd-checkout/1', site: 'other', nonce, plan: 'frontdesk_assistant_standard' },
    { contract: 'tzfd-checkout/1', site: SITE, nonce: 'f'.repeat(32), plan: 'frontdesk_assistant_standard' },
    { contract: 'tzfd-checkout/2', site: SITE, nonce, plan: 'frontdesk_assistant_standard' },
  ]) {
    assert.equal((await startCheckout(secret, null, { nonce, body })).status, 400);
  }
  assert.equal((await startCheckout(secret, null, { body: '{"x":' })).status, 400);
  assert.equal((await startCheckout(secret, 'frontdesk_assistant_standard', { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await startCheckout(secret, 'frontdesk_assistant_standard', { ts: String(NOW_S - 600) })).status, 400);
  assert.equal((await startCheckout(secret, 'frontdesk_assistant_standard', { contract: 'tzfd-entitlements/2' })).status, 400);
  assert.equal((await call({ method: 'GET', url: CHECKOUT_PATH, contract: 'tzfd-checkout/1', secret })).status, 405);
  assert.equal((await call({ method: 'POST', url: PAIR_PATH, contract: 'central-pairing/1' })).handled, true);
  assert.equal(checkout.calls.length, 0);
});

test('checkout: custom_id is always the company the site is bound to', async () => {
  const checkout = fakeCheckout();
  const { store, startCheckout } = harness({ checkout });
  const secret = await pairedSite(store, OTHER);
  assert.equal((await startCheckout(secret, 'frontdesk_agent_team_standard')).status, 200);
  assert.equal(checkout.calls[0].customId, OTHER, 'custom_id is always the site\'s own company');
});

test('the handler refuses an incomplete checkout configuration', () => {
  assert.throws(() => createFrontDeskHandler({ store: createMemoryFrontDeskStore(), featureEndpoint: FEATURE, checkout: { paypalPlanFor() {} } }), /checkout needs/);
});
