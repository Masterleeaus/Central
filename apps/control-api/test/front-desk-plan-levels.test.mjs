// Front Desk plan levels from billing (migration 0044): the level rules, the in-memory writer, the entitlement read
// check, the billing lifecycle end to end, and the mount gates. The PostgreSQL writer is in front-desk-plan-levels-pg.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { SubscriptionLifecycle, PLAN_CATALOGUE } from '../../../packages/control-plane/dist/index.js';
import { fakeAdapter, deliver, FAKE_SECRET } from '../../../packages/control-plane/test/helpers/fake-billing-provider.mjs';
import { memoryLedger } from '../../../packages/control-plane/test/helpers/memory-billing-ledger.mjs';
import { createFrontDeskHandler, createMemoryFrontDeskStore, ENTITLEMENTS_PATH } from '../src/front-desk-pairing.mjs';
import {
  bestFrontDeskPlanLevel, createMemoryFrontDeskPlanLevelStore, effectiveSitePlanLevel, readFrontDeskBillingGate,
} from '../src/front-desk-plan-levels.mjs';
import { createFrontDeskPairingMount } from '../src/front-desk-pairing-mount.mjs';
import { createPayPalBillingMount } from '../src/paypal-billing-mount.mjs';

const A = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const B = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const DAY = 86_400_000;
const T0 = Date.parse('2026-12-13T00:00:00.000Z');
const sha = (v) => createHash('sha256').update(v).digest('hex');
const iso = (ms) => new Date(ms).toISOString();

/** Memory sites (paired), memory writer, and the entitlement route with a movable clock. */
async function harness({ withPlanLevels = true, planLevels: override } = {}) {
  let now = T0;
  const clock = () => now;
  const sites = createMemoryFrontDeskStore();
  const secrets = {};
  for (const [siteId, org] of [['site-a1', A], ['site-a2', A], ['site-b1', B]]) {
    secrets[siteId] = `${siteId}-secret`.padEnd(64, '0').slice(0, 64).replace(/[^0-9a-f]/g, 'a');
    await sites.provisionSite({ siteId, organisationId: org, secretSha256: sha(secrets[siteId]) });
    const code = sha(`code-${siteId}`);
    await sites.insertPairingCode({ codeSha256: code, organisationId: org, expiresAtMs: now + DAY, nowMs: now });
    assert.equal(await sites.completePairing({ codeSha256: code, siteId, organisationId: org, secretSha256: sha(secrets[siteId]), nowMs: now }), true);
  }
  const levels = createMemoryFrontDeskPlanLevelStore({ sites, clock });
  const logs = [];
  const handler = createFrontDeskHandler({ store: sites, featureEndpoint: 'https://superchargedat.work/api/ai', clock,
    logger: (event, fields) => logs.push({ event, ...fields }),
    ...(withPlanLevels ? { planLevels: override ?? levels } : {}) });
  let n = 0;
  const read = async (siteId) => {
    const req = {
      method: 'GET', url: ENTITLEMENTS_PATH, socket: { remoteAddress: '203.0.113.9' },
      headers: { authorization: `Bearer ${secrets[siteId]}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-site': siteId,
        'x-tzfd-timestamp': String(Math.floor(now / 1000)), 'x-tzfd-nonce': (++n).toString(16).padStart(32, '0') },
    };
    req[Symbol.asyncIterator] = () => Readable.from([])[Symbol.asyncIterator]();
    const out = {};
    await handler(req, { headersSent: false, writeHead(s) { out.status = s; }, end(t) { out.body = JSON.parse(t); } });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.deepEqual(Object.keys(out.body).sort(), ['contract', 'plan_level', 'site'], 'tzfd-entitlements/1 shape unchanged');
    assert.equal(out.body.contract, 'tzfd-entitlements/1');
    return out.body.plan_level;
  };
  return { sites, levels, read, logs, setNow: (ms) => { now = ms; }, now: () => now };
}

const change = (org, over = {}) => ({
  provider: 'paypal', subscriptionId: 'I-TEAM', organisationId: org, providerEventId: 'WH-1', occurredAt: iso(T0),
  planId: 'frontdesk_agent_team_standard', planLevel: 'agent_team', until: iso(T0 + 30 * DAY), ...over,
});

test('the gate is off by default and needs PayPal billing', () => {
  assert.equal(readFrontDeskBillingGate({}), false);
  assert.equal(readFrontDeskBillingGate({ TITAN_FRONT_DESK_BILLING_ENABLED: '0' }), false);
  assert.equal(readFrontDeskBillingGate({ TITAN_FRONT_DESK_BILLING_ENABLED: '1', TITAN_BILLING_PROVIDER: 'paypal' }), true);
  assert.throws(() => readFrontDeskBillingGate({ TITAN_FRONT_DESK_BILLING_ENABLED: '1' }), /needs TITAN_BILLING_PROVIDER=paypal/);
  assert.throws(() => readFrontDeskBillingGate({ TITAN_FRONT_DESK_BILLING_ENABLED: 'yes' }), /use 1 or 0/);
});

test('the best level: highest running level, latest end at that level, nothing after it ends', () => {
  const g = [{ planLevel: 'assistant', untilMs: T0 + 5 * DAY }, { planLevel: 'agent_team', untilMs: T0 + DAY }, { planLevel: 'agent_team', untilMs: T0 + 2 * DAY }, { planLevel: 'free', untilMs: null }];
  assert.deepEqual(bestFrontDeskPlanLevel(g, T0), { planLevel: 'agent_team', untilMs: T0 + 2 * DAY });
  assert.deepEqual(bestFrontDeskPlanLevel(g, T0 + 3 * DAY), { planLevel: 'assistant', untilMs: T0 + 5 * DAY });
  assert.deepEqual(bestFrontDeskPlanLevel(g, T0 + 5 * DAY), { planLevel: 'free', untilMs: null }, 'an end is exclusive');
  assert.equal(effectiveSitePlanLevel({ planLevel: 'assistant', planLevelUntil: T0 }, T0), 'free');
  assert.equal(effectiveSitePlanLevel({ planLevel: 'assistant', planLevelUntil: null }, T0 + 99 * DAY), 'assistant', 'a level set by hand has no end');
});

test('a Front Desk subscription covers every site of its company and no other; every change is audited', async () => {
  const h = await harness();
  await h.levels.apply(change(A));
  assert.equal(await h.read('site-a1'), 'agent_team');
  assert.equal(await h.read('site-a2'), 'agent_team');
  assert.equal(await h.read('site-b1'), 'free', 'another company is untouched');
  const audit = h.levels.audit().filter((a) => a.source === 'billing_event');
  assert.deepEqual(audit.map((a) => [a.siteId, a.fromLevel, a.toLevel]), [['site-a1', 'free', 'agent_team'], ['site-a2', 'free', 'agent_team']]);
  assert.ok(audit.every((a) => a.organisationId === A && a.eventRef === sha('WH-1')));
});

test('replay safety: the same event again changes nothing; an older event never moves the grant back', async () => {
  const h = await harness();
  await h.levels.apply(change(A, { providerEventId: 'WH-2', occurredAt: iso(T0 + 1000) }));
  const audited = h.levels.audit().length;
  await h.levels.apply(change(A, { providerEventId: 'WH-2', occurredAt: iso(T0 + 1000) }));
  await h.levels.apply(change(A, { providerEventId: 'WH-1', occurredAt: iso(T0), planLevel: 'free', until: null }));
  assert.equal(h.levels.audit().length, audited);
  assert.equal(await h.read('site-a1'), 'agent_team');
});

test('cancelling with no paid end, a refund or expiry returns the sites to free', async () => {
  for (const state of ['cancelled', 'refunded', 'expired']) {
    const h = await harness();
    await h.levels.apply(change(A));
    await h.levels.apply(change(A, { providerEventId: `WH-${state}`, occurredAt: iso(T0 + DAY), planLevel: 'free', until: null }));
    assert.equal(await h.read('site-a1'), 'free', state);
  }
});

test('a lapsed subscription with no billing event reads free, or falls back to another running subscription', async () => {
  const h = await harness();
  await h.levels.apply(change(A, { until: iso(T0 + DAY) }));
  await h.levels.apply(change(A, { subscriptionId: 'I-ASSIST', planId: 'frontdesk_assistant_light', planLevel: 'assistant', until: iso(T0 + 3 * DAY) }));
  assert.equal(await h.read('site-a1'), 'agent_team');
  h.setNow(T0 + 2 * DAY);
  assert.equal(await h.read('site-a1'), 'assistant');
  h.setNow(T0 + 4 * DAY);
  assert.equal(await h.read('site-a2'), 'free');
  assert.equal((await h.sites.findSite('site-a1')).planLevel, 'free', 'the read check writes the level back');
  assert.ok(h.levels.audit().some((a) => a.source === 'read_check' && a.toLevel === 'free'));
});

test('a site paired after the subscription gets the company level on its first read', async () => {
  const h = await harness();
  await h.levels.apply(change(A));
  h.sites.setPlanLevel('site-a2', 'free');
  assert.equal(await h.read('site-a2'), 'agent_team');
});

test('without the read check, or when it fails, a stored level past its end still reads free', async () => {
  const off = await harness({ withPlanLevels: false });
  await off.levels.apply(change(A, { until: iso(T0 + DAY) }));
  assert.equal(await off.read('site-a1'), 'agent_team');
  off.setNow(T0 + 2 * DAY);
  assert.equal(await off.read('site-a1'), 'free');
  const broken = await harness({ planLevels: { refresh: async () => { throw new Error('database unavailable'); } } });
  broken.sites.setPlanLevel('site-a1', 'assistant', T0 + DAY);
  assert.equal(await broken.read('site-a1'), 'assistant');
  broken.setNow(T0 + DAY);
  assert.equal(await broken.read('site-a1'), 'free');
  assert.ok(broken.logs.some((l) => l.event === 'front_desk_plan_level' && l.outcome === 'refresh_failed'));
});

test('invalid changes are refused before anything is written', async () => {
  const h = await harness();
  for (const bad of [
    change(A, { planId: 'sorted_standard_ai' }), change(A, { planLevel: 'pro' }), change(A, { organisationId: 'not-a-uuid' }),
    change(A, { planLevel: 'free' }), change(A, { until: null }), change(A, { occurredAt: 'yesterday' }),
  ]) await assert.rejects(h.levels.apply(bad), /invalid Front Desk plan level change/);
  assert.deepEqual(h.levels.grants(), []);
  await h.levels.apply(change(A));
  await assert.rejects(h.levels.apply(change(B)), /another organisation/, 'a subscription cannot move to another company');
});

test('through the billing lifecycle: a Front Desk subscription reaches the site; Sorted never touches plan_level', async () => {
  const h = await harness();
  const lifecycle = new SubscriptionLifecycle({
    adapter: fakeAdapter(), secret: FAKE_SECRET, ledger: memoryLedger(), catalogue: PLAN_CATALOGUE,
    entitlements: { entitlement: async () => undefined }, provisioning: { apply: async () => { throw new Error('no entitlement write expected'); } },
    frontDeskPlanLevels: h.levels,
  });
  const send = (body) => lifecycle.handle(deliver(body));
  const ev = (id, state, extra) => ({ id, subscription: 'I-FD', organisation: A, occurred: iso(T0), state, plan: 'frontdesk_assistant_standard', ...extra });
  assert.equal((await send(ev('e1', 'active', { periodEndsAt: iso(T0 + 30 * DAY) }))).status, 'applied');
  assert.equal(await h.read('site-a1'), 'assistant');
  assert.deepEqual(await send(ev('e1', 'active', { periodEndsAt: iso(T0 + 30 * DAY) })), { status: 'duplicate' });
  const sorted = new SubscriptionLifecycle({
    adapter: fakeAdapter(), secret: FAKE_SECRET, ledger: memoryLedger(), catalogue: PLAN_CATALOGUE,
    entitlements: { entitlement: async () => undefined }, provisioning: { apply: async () => ({}) },
    frontDeskPlanLevels: { apply: async () => { throw new Error('a Sorted plan reached the Front Desk writer'); } },
  });
  assert.equal((await sorted.handle(deliver({ id: 's1', subscription: 'I-S', organisation: A, occurred: iso(T0), state: 'active', plan: 'sorted_standard_ai', periodEndsAt: iso(T0 + DAY) }))).status, 'applied');
  assert.equal((await send(ev('e2', 'cancelled', { occurred: iso(T0 + DAY) }))).status, 'applied');
  assert.equal(await h.read('site-a1'), 'free');
});

test('mounts: the pairing route and the PayPal route use the writer only with the gate, and check the database first', async () => {
  const secretsText = JSON.stringify({ 'site-a1': 'a'.repeat(64) });
  const pairingEnv = {
    TITAN_FRONT_DESK_PAIRING_ENABLED: '1', TITAN_FRONT_DESK_FEATURE_ENDPOINT: 'https://superchargedat.work/api/ai',
    TITAN_FRONT_DESK_OPERATIONS: 'chat', TITAN_FRONT_DESK_SITE_SECRETS_FILE: '/etc/titan/front-desk-sites.json',
  };
  const pool = { connect: async () => ({}), query: async () => ({ rows: [] }) };
  const fsOk = { readFile: async () => secretsText, stat: async () => ({ isFile: () => true, mode: 0o100600 }) };
  const store = () => ({ ...createMemoryFrontDeskStore(), verifyReady: async () => {} });
  let built = 0;
  const createPlanLevels = () => { built += 1; return { verifyReady: async () => {}, refresh: async () => 'free' }; };
  assert.ok(await createFrontDeskPairingMount({ env: pairingEnv, pool, ...fsOk, createStore: store, createPlanLevels }));
  assert.equal(built, 0, 'gate off: no writer');
  const on = { ...pairingEnv, TITAN_FRONT_DESK_BILLING_ENABLED: '1', TITAN_BILLING_PROVIDER: 'paypal' };
  assert.ok(await createFrontDeskPairingMount({ env: on, pool, ...fsOk, createStore: store, createPlanLevels }));
  assert.equal(built, 1);
  await assert.rejects(createFrontDeskPairingMount({ env: on, pool, ...fsOk, createStore: store,
    createPlanLevels: () => ({ verifyReady: async () => { throw new Error('permission denied'); } }) }), /plan levels: database not ready.*0044/);
  await assert.rejects(createFrontDeskPairingMount({ env: { ...pairingEnv, TITAN_FRONT_DESK_BILLING_ENABLED: '1' }, pool, ...fsOk, createStore: store, createPlanLevels }),
    /needs TITAN_BILLING_PROVIDER=paypal/);

  const paypalEnv = {
    TITAN_BILLING_PROVIDER: 'paypal', TITAN_PAYPAL_WEBHOOK_ID: 'WH-ID-1', TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ 'P-FD': 'frontdesk_assistant_light' }),
    TITAN_PAYPAL_CLIENT_ID: 'A'.repeat(40), TITAN_PAYPAL_CLIENT_SECRET_FILE: '/etc/titan/paypal-secret',
  };
  const paypalFs = { readFile: async () => `${'E'.repeat(40)}\n`, stat: async () => ({ isFile: () => true, mode: 0o100600 }) };
  const captured = [];
  const createLifecycle = (options) => { captured.push(options); return { handle: async () => ({ status: 'applied', mutations: 0 }) }; };
  const writer = { apply: async () => {}, verifyReady: async () => {} };
  await createPayPalBillingMount({ env: paypalEnv, pool, fetch: async () => { throw new Error('no fetch'); }, verifyReady: async () => {}, createLifecycle, ...paypalFs, createFrontDeskPlanLevels: () => writer });
  assert.equal(captured[0].frontDeskPlanLevels, undefined, 'gate off: the lifecycle gets no Front Desk writer');
  await createPayPalBillingMount({ env: { ...paypalEnv, TITAN_FRONT_DESK_BILLING_ENABLED: '1' }, pool, fetch: async () => { throw new Error('no fetch'); }, verifyReady: async () => {}, createLifecycle, ...paypalFs, createFrontDeskPlanLevels: () => writer });
  assert.equal(captured[1].frontDeskPlanLevels, writer);
  await assert.rejects(createPayPalBillingMount({ env: { ...paypalEnv, TITAN_FRONT_DESK_BILLING_ENABLED: '1' }, pool, fetch: async () => {}, verifyReady: async () => {}, createLifecycle, ...paypalFs,
    createFrontDeskPlanLevels: () => ({ verifyReady: async () => { throw new Error('no role'); } }) }), /plan levels: database not ready.*0044/);
});
