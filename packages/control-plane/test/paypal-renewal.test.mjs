// PayPal renewals (issue #35): PAYMENT.SALE.COMPLETED fetches the subscription from PayPal's API (fake fetch) and
// applies it through SubscriptionLifecycle. Also BILLING.SUBSCRIPTION.UPDATED and RE-ACTIVATED. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AdapterParseError, PayPalApiClient, PayPalBillingAdapter, ProviderUnavailableError, SubscriptionLifecycle,
  PostgresEntitlementReader, CentralProvisioner, PLAN_CATALOGUE,
} from '../dist/index.js';
import { paypalSigner, subscriptionEvent, saleCompletedEvent, fakePayPalApi, WEBHOOK_ID, CERT_URL, PAYPAL_PLAN_MAP, ORG } from './helpers/paypal-fixtures.mjs';
import { memoryLedger } from './helpers/memory-billing-ledger.mjs';
import { fakeControlDb } from './helpers/fake-control-db.mjs';

const signer = paypalSigner();
const SUB = 'I-BW452GLLEP1G';
const BASE = 'https://api-m.sandbox.paypal.com';
const certificateFor = (url) => (url === CERT_URL ? signer.certificatePem : undefined);

/** The subscription as PayPal's API returns it after a renewal. */
const fetchedSubscription = (overrides = {}) => subscriptionEvent({ nextBillingTime: '2027-01-01T10:00:00Z', ...overrides }).resource;

function setup({ subscriptions = { [SUB]: fetchedSubscription() }, apiOptions = {}, withApi = true } = {}) {
  const db = fakeControlDb({ memberships: [{ logto_subject: 'usr_1', organisation_id: ORG }], entitlements: [] });
  const ledger = memoryLedger();
  const api = fakePayPalApi({ subscriptions, base: BASE, ...apiOptions });
  const client = new PayPalApiClient({ apiBase: BASE, clientId: 'client-id-1', clientSecret: 'client-secret-123', fetch: api.fetch });
  const adapter = new PayPalBillingAdapter({ certificateFor, planMap: PAYPAL_PLAN_MAP, ...(withApi ? { api: client } : {}) });
  const state = { clock: new Date('2026-11-01T00:00:10Z') };
  const lc = new SubscriptionLifecycle({
    adapter, secret: WEBHOOK_ID, ledger, entitlements: new PostgresEntitlementReader(db.pool),
    provisioning: new CentralProvisioner(db.pool), catalogue: PLAN_CATALOGUE, clock: () => state.clock,
  });
  const field = () => db.state.entitlements.find((e) => e.application_id === 'field');
  const deliver = (body) => signer.deliver(body, { time: state.clock });
  return { db, ledger, api, adapter, lc, state, field, deliver };
}

/** Starts the subscription with an ACTIVATED event: active until 2026-12-01T10:00:00Z. */
async function activated(s) {
  const out = await s.lc.handle(s.deliver(subscriptionEvent({ eventId: 'WH-ACT' })));
  assert.equal(out.status, 'applied');
  assert.equal(s.field().expires_at, '2026-12-01T10:00:00.000Z');
}

test('a paid renewal fetches the subscription and moves periodEndsAt forward; a replay is a duplicate', async () => {
  const s = setup();
  await activated(s);
  s.state.clock = new Date('2026-12-01T10:00:10Z');
  const renewal = s.deliver(saleCompletedEvent({ eventId: 'WH-R1', createTime: '2026-12-01T10:00:05Z' }));
  const out = await s.lc.handle(renewal);
  assert.equal(out.status, 'applied');
  assert.equal(s.field().state, 'active');
  assert.equal(s.field().expires_at, '2027-01-01T10:00:00.000Z', 'access now runs to the new next_billing_time');
  const reads = s.api.apiCalls().filter((c) => c.url === `${BASE}/v1/billing/subscriptions/${SUB}`);
  assert.equal(reads.length, 1);
  const position = s.ledger.subs.get(`paypal|${SUB}`);
  assert.equal(position.positionEventId, 'WH-R1');
  assert.equal(position.positionAt, '2026-12-01T10:00:05.000Z', 'ordered by the later of create_time and status_update_time');
  assert.equal(s.ledger.events.get('paypal|WH-R1').disposition, 'applied');
  const revisionAfter = s.field().revision;

  assert.deepEqual(await s.lc.handle(renewal), { status: 'duplicate' });
  assert.equal(s.field().revision, revisionAfter, 'the replay wrote nothing');
  assert.equal(s.field().expires_at, '2027-01-01T10:00:00.000Z');
});

test('the renewal position is the later time: a status_update_time after create_time wins', async () => {
  const s = setup({ subscriptions: { [SUB]: fetchedSubscription({ statusUpdateTime: '2026-12-01T11:00:00Z' }) } });
  await activated(s);
  s.state.clock = new Date('2026-12-01T10:00:10Z');
  const event = await s.adapter.resolve(JSON.stringify(saleCompletedEvent({ eventId: 'WH-R9', createTime: '2026-12-01T10:00:05Z' })));
  assert.equal(event.occurredAt, '2026-12-01T11:00:00.000Z');
  assert.equal(event.providerEventId, 'WH-R9');
  assert.equal(event.subscriptionId, SUB);
  assert.equal(event.organisationId, ORG);
  assert.deepEqual(event.snapshot, { planId: 'sorted_standard_ai', addOnIds: [], state: 'active', periodEndsAt: '2027-01-01T10:00:00.000Z' });
});

test('a renewal for a cancelled then expired subscription cannot re-enable access', async () => {
  const s = setup();
  await activated(s);
  s.state.clock = new Date('2026-12-05T00:00:10Z');
  assert.equal((await s.lc.handle(s.deliver(subscriptionEvent({ eventId: 'WH-CAN', type: 'BILLING.SUBSCRIPTION.CANCELLED', status: 'CANCELLED',
    nextBillingTime: null, statusUpdateTime: '2026-12-05T00:00:00Z', createTime: '2026-12-05T00:00:01Z' })))).status, 'applied');
  assert.equal(s.field().state, 'revoked');
  s.state.clock = new Date('2026-12-06T00:00:10Z');
  assert.equal((await s.lc.handle(s.deliver(subscriptionEvent({ eventId: 'WH-EXP', type: 'BILLING.SUBSCRIPTION.EXPIRED', status: 'EXPIRED',
    nextBillingTime: null, statusUpdateTime: '2026-12-06T00:00:00Z', createTime: '2026-12-06T00:00:01Z' })))).status, 'applied');
  assert.equal(s.field().state, 'expired');

  // PayPal (or a stale read) still says ACTIVE: expired is terminal, so the transition is refused.
  s.state.clock = new Date('2026-12-07T00:00:10Z');
  const out = await s.lc.handle(s.deliver(saleCompletedEvent({ eventId: 'WH-R2', createTime: '2026-12-07T00:00:05Z' })));
  assert.deepEqual([out.status, out.code], ['rejected', 'transition_not_allowed']);
  assert.equal(s.field().state, 'expired');
  assert.deepEqual(s.field().features, []);

  // PayPal says EXPIRED: applied as expired, still no access.
  s.api.set(SUB, fetchedSubscription({ status: 'EXPIRED', nextBillingTime: null, statusUpdateTime: '2026-12-06T00:00:00Z' }));
  assert.equal((await s.lc.handle(s.deliver(saleCompletedEvent({ eventId: 'WH-R3', createTime: '2026-12-07T00:00:06Z' })))).status, 'applied');
  assert.equal(s.field().state, 'expired');
});

test('a delayed renewal older than the last applied event is ignored', async () => {
  const s = setup();
  await activated(s);
  s.state.clock = new Date('2026-11-01T00:00:20Z');
  const out = await s.lc.handle(s.deliver(saleCompletedEvent({ eventId: 'WH-OLD', createTime: '2026-10-01T00:00:00Z' })));
  // The fetched subscription's status_update_time (2026-11-01T00:00:00Z) is the later time, still older than WH-ACT's create_time.
  assert.deepEqual(out, { status: 'ignored', reason: 'out_of_order' });
  assert.equal(s.field().expires_at, '2026-12-01T10:00:00.000Z');
});

test('fetch failure throws ProviderUnavailableError and records nothing; unknown subscription is invalid_payload', async () => {
  const down = setup({ apiOptions: { failRead: true } });
  await activated(down);
  const before = down.ledger.events.size;
  await assert.rejects(down.lc.handle(down.deliver(saleCompletedEvent({ eventId: 'WH-R4' }))), (e) => e instanceof ProviderUnavailableError && e.code === 'paypal_unreachable');
  assert.equal(down.ledger.events.size, before, 'nothing recorded, so the redelivery is processed as new');

  const tokenDown = setup({ apiOptions: { failToken: true } });
  await assert.rejects(tokenDown.lc.handle(tokenDown.deliver(saleCompletedEvent())), ProviderUnavailableError);

  const s = setup({ subscriptions: {} });
  await activated(s);
  assert.deepEqual(await s.lc.handle(s.deliver(saleCompletedEvent({ eventId: 'WH-R5' }))), { status: 'rejected', code: 'invalid_payload' });
  assert.equal(s.ledger.events.has('paypal|WH-R5'), false);
});

test('an unverified renewal delivery triggers no token request and no subscription fetch', async () => {
  const s = setup();
  const good = s.deliver(saleCompletedEvent({ eventId: 'WH-R6' }));
  assert.equal((await s.lc.handle({ ...good, rawBody: good.rawBody.replace('WH-R6', 'WH-R7') })).code, 'bad_signature');
  assert.equal((await s.lc.handle({ rawBody: good.rawBody, headers: {} })).code, 'missing_signature');
  assert.equal((await s.lc.handle(signer.deliver(saleCompletedEvent(), { webhookId: 'OTHERWEBHOOK' }))).code, 'bad_signature');
  assert.equal(s.api.calls.length, 0);
});

test('renewal payloads and fetched subscriptions that cannot be used are invalid_payload', async () => {
  const cases = [
    [saleCompletedEvent({ subscriptionId: null }), {}],
    [saleCompletedEvent({ subscriptionId: 'P-NOTASUB' }), {}],
    [saleCompletedEvent({ subscriptionId: 'I-../../x' }), {}],
    [saleCompletedEvent({ createTime: 'yesterday' }), {}],
    [saleCompletedEvent(), { [SUB]: fetchedSubscription({ customId: null }) }],
    [saleCompletedEvent(), { [SUB]: fetchedSubscription({ customId: 'not-a-uuid' }) }],
    [saleCompletedEvent(), { [SUB]: fetchedSubscription({ planId: 'P-NOTMAPPED' }) }],
    [saleCompletedEvent(), { [SUB]: fetchedSubscription({ status: 'APPROVAL_PENDING' }) }],
    [saleCompletedEvent(), { [SUB]: fetchedSubscription({ subscriptionId: 'I-SOMEOTHER' }) }],
  ];
  for (const [body, subscriptions] of cases) {
    const s = setup({ subscriptions });
    await assert.rejects(s.adapter.resolve(JSON.stringify(body)), AdapterParseError, JSON.stringify(body).slice(0, 80));
    assert.deepEqual(await s.lc.handle(s.deliver(body)), { status: 'rejected', code: 'invalid_payload' });
  }
  const noApi = setup({ withApi: false });
  await assert.rejects(noApi.adapter.resolve(JSON.stringify(saleCompletedEvent())), /PayPal API client/);
  assert.equal(noApi.api.calls.length, 0);
  // Without an api, subscription events still resolve through parse exactly as before.
  assert.equal((await noApi.lc.handle(noApi.deliver(subscriptionEvent({ eventId: 'WH-X' })))).status, 'applied');
});

test('BILLING.SUBSCRIPTION.UPDATED and RE-ACTIVATED are applied from their own resource, with no fetch', async () => {
  const s = setup();
  await activated(s);
  s.state.clock = new Date('2026-11-10T00:00:10Z');
  assert.equal((await s.lc.handle(s.deliver(subscriptionEvent({ eventId: 'WH-SUS', type: 'BILLING.SUBSCRIPTION.SUSPENDED', status: 'SUSPENDED',
    statusUpdateTime: '2026-11-10T00:00:00Z', createTime: '2026-11-10T00:00:01Z' })))).status, 'applied');
  assert.equal(s.field().expires_at, '2026-11-17T00:00:01.000Z', 'grace from the event time');
  s.state.clock = new Date('2026-11-11T00:00:10Z');
  assert.equal((await s.lc.handle(s.deliver(subscriptionEvent({ eventId: 'WH-REA', type: 'BILLING.SUBSCRIPTION.RE-ACTIVATED',
    statusUpdateTime: '2026-11-11T00:00:00Z', createTime: '2026-11-11T00:00:01Z' })))).status, 'applied');
  assert.equal(s.field().expires_at, '2026-12-01T10:00:00.000Z');
  s.state.clock = new Date('2026-11-12T00:00:10Z');
  assert.equal((await s.lc.handle(s.deliver(subscriptionEvent({ eventId: 'WH-UPD', type: 'BILLING.SUBSCRIPTION.UPDATED',
    nextBillingTime: '2026-12-12T00:00:00Z', statusUpdateTime: '2026-11-11T00:00:00Z', createTime: '2026-11-12T00:00:01Z' })))).status, 'applied');
  assert.equal(s.field().expires_at, '2026-12-12T00:00:00.000Z');
  assert.equal(s.api.calls.length, 0);
});

test('a plan map key still holding a REPLACE placeholder is refused', () => {
  assert.throws(() => new PayPalBillingAdapter({ certificateFor, planMap: { 'P-REPLACE_WITH_FRONTDESK_ASSISTANT_LIGHT_PLAN_ID': 'frontdesk_assistant_light' } }), /placeholder/);
  assert.throws(() => new PayPalBillingAdapter({ certificateFor, planMap: PAYPAL_PLAN_MAP, api: {} }), /getSubscription/);
});
