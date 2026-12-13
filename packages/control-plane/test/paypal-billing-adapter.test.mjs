// PayPal billing adapter (issue #35): crc32, certificate URL rules, offline signature verification, the status mapping,
// and one run through SubscriptionLifecycle. Keys and certificates are generated here at runtime; nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  AdapterParseError, crc32, isAllowedPayPalCertificateUrl, PayPalBillingAdapter, snapshotFromSubscription,
  SubscriptionLifecycle, CentralProvisioner, PostgresEntitlementReader, PLAN_CATALOGUE,
} from '../dist/index.js';
import { paypalSigner, subscriptionEvent, WEBHOOK_ID, CERT_URL, PAYPAL_PLAN, PAYPAL_PLAN_MAP, ORG } from './helpers/paypal-fixtures.mjs';
import { selfSignedCertificate } from './helpers/self-signed-cert.mjs';
import { memoryLedger } from './helpers/memory-billing-ledger.mjs';
import { fakeControlDb } from './helpers/fake-control-db.mjs';

const signer = paypalSigner();
const NOW = new Date('2026-11-01T00:00:10Z');
const adapterWith = (certificateFor = (url) => (url === CERT_URL ? signer.certificatePem : undefined), extra = {}) =>
  new PayPalBillingAdapter({ certificateFor, planMap: PAYPAL_PLAN_MAP, ...extra });
const verify = (delivery, { adapter = adapterWith(), secret = WEBHOOK_ID, now = NOW } = {}) => adapter.verify(delivery, secret, now);

test('crc32 matches the standard IEEE check values', () => {
  assert.equal(crc32(''), 0);
  assert.equal(crc32('123456789'), 0xcbf43926);
  assert.equal(crc32('123456789'), 3421780262);
  assert.equal(crc32('The quick brown fox jumps over the lazy dog'), 0x414fa339);
  assert.equal(crc32('a'), 0xe8b7be43);
  assert.equal(crc32(Buffer.from('123456789')), 3421780262);
  assert.equal(crc32('é'), crc32(Buffer.from([0xc3, 0xa9])), 'strings are taken as UTF-8');
});

test('certificate URLs: only https on the four PayPal API hosts, on the certificate path', () => {
  for (const host of ['api.paypal.com', 'api-m.paypal.com', 'api.sandbox.paypal.com', 'api-m.sandbox.paypal.com']) {
    assert.equal(isAllowedPayPalCertificateUrl(`https://${host}/v1/notifications/certs/CERT-360caa42-fca2a594-a5cafa77`), true, host);
  }
  for (const bad of [
    'http://api.paypal.com/v1/notifications/certs/CERT-1',
    'https://evil.example/v1/notifications/certs/CERT-1',
    'https://api.paypal.com.evil.example/v1/notifications/certs/CERT-1',
    'https://www.paypal.com/v1/notifications/certs/CERT-1',
    'https://user:pw@api.paypal.com/v1/notifications/certs/CERT-1',
    'https://api.paypal.com:8443/v1/notifications/certs/CERT-1',
    'https://api.paypal.com/v1/notifications/certs/CERT-1?x=1',
    'https://api.paypal.com/v1/notifications/certs/CERT-1#f',
    'https://api.paypal.com/v1/other/CERT-1',
    'https://api.paypal.com/v1/notifications/certs/../../x',
    'https://API.PAYPAL.COM/v1/notifications/certs/CERT-1',
    'not a url', '', undefined, 42,
  ]) assert.equal(isAllowedPayPalCertificateUrl(bad), false, String(bad));
});

test('a correctly signed delivery verifies and returns the transmission time', () => {
  const d = signer.deliver(subscriptionEvent(), { time: '2026-11-01T00:00:00Z' });
  assert.deepEqual(verify(d), { ok: true, timestamp: Date.parse('2026-11-01T00:00:00Z') / 1000 });
});

test('signature failures: wrong key, tampered body, wrong webhook id, tampered headers', () => {
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const body = subscriptionEvent();
  assert.deepEqual(verify(signer.deliver(body, { time: NOW, key: other })), { ok: false, code: 'bad_signature' });
  const tampered = signer.deliver(body, { time: NOW });
  assert.deepEqual(verify({ ...tampered, rawBody: tampered.rawBody.replace('ACTIVE', 'EXPIRED') }), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verify(signer.deliver(body, { time: NOW, signedBody: '{}' })), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verify(signer.deliver(body, { time: NOW, webhookId: 'OTHERWEBHOOK123' })), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verify(signer.deliver(body, { time: NOW }), { secret: 'OTHERWEBHOOK123' }), { ok: false, code: 'bad_signature' });
  const good = signer.deliver(body, { time: NOW });
  assert.deepEqual(verify({ ...good, headers: { ...good.headers, 'paypal-transmission-id': 'different-id' } }), { ok: false, code: 'bad_signature' });
  assert.deepEqual(verify({ ...good, headers: { ...good.headers, 'paypal-transmission-time': '2026-11-01T00:00:09Z' } }), { ok: false, code: 'bad_signature' });
});

test('transmission time is checked after the signature, with the shared tolerance', () => {
  assert.deepEqual(verify(signer.deliver(subscriptionEvent(), { time: new Date(NOW.getTime() - 301_000) })), { ok: false, code: 'stale_timestamp' });
  assert.deepEqual(verify(signer.deliver(subscriptionEvent(), { time: new Date(NOW.getTime() + 301_000) })), { ok: false, code: 'future_timestamp' });
  assert.equal(verify(signer.deliver(subscriptionEvent(), { time: new Date(NOW.getTime() - 299_000) })).ok, true);
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  assert.deepEqual(verify(signer.deliver(subscriptionEvent(), { time: new Date(NOW.getTime() - 9_999_000), key: other })), { ok: false, code: 'bad_signature' },
    'a stale and badly signed delivery reports the signature');
});

test('header problems: missing, wrong algorithm, malformed, certificate host, missing certificate', () => {
  const good = signer.deliver(subscriptionEvent(), { time: NOW });
  for (const name of Object.keys(good.headers)) {
    const headers = { ...good.headers }; delete headers[name];
    assert.deepEqual(verify({ ...good, headers }), { ok: false, code: 'missing_signature' }, name);
  }
  assert.deepEqual(verify(signer.deliver(subscriptionEvent(), { time: NOW, algo: 'SHA1withRSA' })), { ok: false, code: 'unsupported_algorithm' });
  assert.deepEqual(verify({ ...good, headers: { ...good.headers, 'paypal-transmission-sig': 'not base64!' } }), { ok: false, code: 'malformed_signature' });
  assert.deepEqual(verify({ ...good, headers: { ...good.headers, 'paypal-transmission-time': '1 Nov 2026' } }), { ok: false, code: 'malformed_signature' });
  assert.deepEqual(verify({ ...good, headers: { ...good.headers, 'paypal-transmission-id': 'bad|id' } }), { ok: false, code: 'malformed_signature' });
  const looked = [];
  const tracking = adapterWith((url) => { looked.push(url); return signer.certificatePem; });
  assert.deepEqual(verify(signer.deliver(subscriptionEvent(), { time: NOW, certUrl: 'https://evil.example/v1/notifications/certs/CERT-1' }), { adapter: tracking }),
    { ok: false, code: 'certificate_url_not_allowed' });
  assert.deepEqual(looked, [], 'a refused URL is never looked up');
  assert.deepEqual(verify(good, { adapter: adapterWith(() => undefined) }), { ok: false, code: 'certificate_unavailable' });
  assert.deepEqual(verify(good, { adapter: adapterWith(() => { throw new Error('lookup failed'); }) }), { ok: false, code: 'certificate_unavailable' });
  assert.deepEqual(verify(good, { adapter: adapterWith(() => 'not a pem') }), { ok: false, code: 'certificate_unavailable' });
  const ec = selfSignedCertificate({ keyType: 'ec' });
  assert.deepEqual(verify(good, { adapter: adapterWith(() => ec.certificatePem) }), { ok: false, code: 'certificate_unavailable' }, 'only RSA keys');
  assert.throws(() => verify(good, { secret: '' }), /webhook id/);
});

const parse = (body, extra) => adapterWith(undefined, extra).parse(JSON.stringify(body));

test('ACTIVE in a trial cycle is trial until next_billing_time', () => {
  const e = parse(subscriptionEvent({ cycles: [
    { tenure_type: 'TRIAL', sequence: 1, cycles_completed: 1, cycles_remaining: 0, total_cycles: 1 },
    { tenure_type: 'REGULAR', sequence: 2, cycles_completed: 0, cycles_remaining: 0, total_cycles: 0 },
  ] }));
  assert.equal(e.provider, 'paypal');
  assert.equal(e.subscriptionId, 'I-BW452GLLEP1G');
  assert.equal(e.organisationId, ORG);
  assert.deepEqual(e.snapshot, { planId: 'example_field_plus', addOnIds: [], state: 'trial', trialEndsAt: '2026-12-01T10:00:00.000Z' });
});

test('ACTIVE after a regular cycle is active until next_billing_time', () => {
  const e = parse(subscriptionEvent({ cycles: [
    { tenure_type: 'TRIAL', sequence: 1, cycles_completed: 1 }, { tenure_type: 'REGULAR', sequence: 2, cycles_completed: 1 },
  ] }));
  assert.deepEqual(e.snapshot, { planId: 'example_field_plus', addOnIds: [], state: 'active', periodEndsAt: '2026-12-01T10:00:00.000Z' });
  assert.equal(parse(subscriptionEvent({ cycles: [] })).snapshot.state, 'active');
});

test('a failed payment while ACTIVE, or SUSPENDED, is grace from the event time plus the grace period', () => {
  const failed = parse(subscriptionEvent({ type: 'BILLING.SUBSCRIPTION.PAYMENT.FAILED', createTime: '2026-11-20T00:00:00Z' }));
  assert.equal(failed.occurredAt, '2026-11-20T00:00:00.000Z', 'status_update_time does not move on a failed payment');
  assert.deepEqual(failed.snapshot, { planId: 'example_field_plus', addOnIds: [], state: 'grace', graceEndsAt: '2026-11-27T00:00:00.000Z' });
  const suspended = parse(subscriptionEvent({ type: 'BILLING.SUBSCRIPTION.SUSPENDED', status: 'SUSPENDED', statusUpdateTime: '2026-11-21T00:00:00Z', createTime: '2026-11-21T00:00:01Z' }), { gracePeriodDays: 3 });
  assert.equal(suspended.snapshot.state, 'grace');
  assert.equal(suspended.snapshot.graceEndsAt, '2026-11-24T00:00:01.000Z');
});

test('CANCELLED keeps access to next_billing_time when given, EXPIRED ends it', () => {
  const kept = parse(subscriptionEvent({ type: 'BILLING.SUBSCRIPTION.CANCELLED', status: 'CANCELLED' }));
  assert.deepEqual(kept.snapshot, { planId: 'example_field_plus', addOnIds: [], state: 'cancelled', accessEndsAt: '2026-12-01T10:00:00.000Z' });
  const now = parse(subscriptionEvent({ type: 'BILLING.SUBSCRIPTION.CANCELLED', status: 'CANCELLED', nextBillingTime: null }));
  assert.deepEqual(now.snapshot, { planId: 'example_field_plus', addOnIds: [], state: 'cancelled' });
  assert.equal(parse(subscriptionEvent({ type: 'BILLING.SUBSCRIPTION.EXPIRED', status: 'EXPIRED' })).snapshot.state, 'expired');
});

test('occurredAt is the later of status_update_time and the event create_time, falling back to either', () => {
  assert.equal(parse(subscriptionEvent({ statusUpdateTime: '2026-11-02T00:00:00Z', createTime: '2026-11-01T00:00:00Z' })).occurredAt, '2026-11-02T00:00:00.000Z');
  assert.equal(parse(subscriptionEvent({ statusUpdateTime: null, createTime: '2026-11-03T00:00:00Z' })).occurredAt, '2026-11-03T00:00:00.000Z');
  assert.equal(parse(subscriptionEvent({ createTime: null })).occurredAt, '2026-11-01T00:00:00.000Z');
  assert.throws(() => parse(subscriptionEvent({ statusUpdateTime: null, createTime: null })), AdapterParseError);
  assert.throws(() => parse(subscriptionEvent({ createTime: 'yesterday' })), AdapterParseError);
});

test('parse errors: pending or approved subscriptions, other events, unmapped plan, bad organisation id, bad shapes', () => {
  for (const status of ['APPROVAL_PENDING', 'APPROVED', 'UNKNOWN']) assert.throws(() => parse(subscriptionEvent({ status })), AdapterParseError, status);
  for (const type of ['PAYMENT.SALE.COMPLETED', 'PAYMENT.SALE.REFUNDED', 'CHECKOUT.ORDER.APPROVED', 'BILLING.PLAN.CREATED']) {
    assert.throws(() => parse(subscriptionEvent({ type })), AdapterParseError, type);
  }
  assert.throws(() => parse(subscriptionEvent({ planId: 'P-NOTMAPPED' })), /not mapped/);
  for (const customId of [null, 'org-1', '', '33333333-3333-4333-8333-33333333333', 42]) {
    assert.throws(() => parse(subscriptionEvent({ customId })), /organisation id/, String(customId));
  }
  assert.equal(parse(subscriptionEvent({ customId: ORG.toUpperCase() })).organisationId, ORG, 'organisation id is normalised to lower case');
  assert.throws(() => parse(subscriptionEvent({ eventId: '' })), AdapterParseError);
  assert.throws(() => parse(subscriptionEvent({ subscriptionId: 'I-1/../x' })), AdapterParseError);
  assert.throws(() => parse(subscriptionEvent({ cycles: [{ tenure_type: 'OTHER', cycles_completed: 0 }] })), AdapterParseError);
  assert.throws(() => parse(subscriptionEvent({ cycles: [{ tenure_type: 'REGULAR', cycles_completed: -1 }] })), AdapterParseError);
  assert.throws(() => parse(subscriptionEvent({ nextBillingTime: 'soon' })), AdapterParseError);
  assert.throws(() => adapterWith().parse('not json'), AdapterParseError);
  assert.throws(() => adapterWith().parse('[]'), AdapterParseError);
  assert.throws(() => adapterWith().parse(JSON.stringify({ ...subscriptionEvent(), resource: null })), AdapterParseError);
});

test('snapshotFromSubscription maps a subscription fetched from the API the same way', () => {
  const sub = subscriptionEvent().resource;
  assert.deepEqual(snapshotFromSubscription(sub, { planMap: PAYPAL_PLAN_MAP, occurredAt: '2026-11-05T00:00:00Z' }),
    { planId: 'example_field_plus', addOnIds: [], state: 'active', periodEndsAt: '2026-12-01T10:00:00.000Z' });
  assert.deepEqual(snapshotFromSubscription(sub, { planMap: new Map([[PAYPAL_PLAN, 'example_field_basic']]), occurredAt: '2026-11-05T00:00:00Z', paymentFailed: true, gracePeriodDays: 1 }),
    { planId: 'example_field_basic', addOnIds: [], state: 'grace', graceEndsAt: '2026-11-06T00:00:00.000Z' });
  assert.throws(() => snapshotFromSubscription(sub, { planMap: PAYPAL_PLAN_MAP, occurredAt: 'never' }), AdapterParseError);
});

test('constructor checks: certificate lookup, plan map and grace period', () => {
  assert.throws(() => new PayPalBillingAdapter({ planMap: PAYPAL_PLAN_MAP }), /certificate lookup/);
  assert.throws(() => adapterWith(undefined, { planMap: {} }), /at least one/);
  assert.throws(() => adapterWith(undefined, { planMap: { 'P 1': 'example_field_plus' } }), /PayPal plan id/);
  assert.throws(() => adapterWith(undefined, { planMap: { 'P-1': 'Not-A-Plan' } }), /catalogue plan id/);
  for (const gracePeriodDays of [0, -1, 1.5, 91, '7']) assert.throws(() => adapterWith(undefined, { gracePeriodDays }), /grace period/);
  assert.equal(adapterWith().name, 'paypal');
});

test('through SubscriptionLifecycle: signed events change entitlements, replays and bad signatures do not', async () => {
  const db = fakeControlDb({ memberships: [{ logto_subject: 'usr_1', organisation_id: ORG }], entitlements: [] });
  const ledger = memoryLedger();
  let clock = new Date('2026-11-01T00:00:10Z');
  const lc = new SubscriptionLifecycle({
    adapter: adapterWith(), secret: WEBHOOK_ID, ledger, entitlements: new PostgresEntitlementReader(db.pool),
    provisioning: new CentralProvisioner(db.pool), catalogue: PLAN_CATALOGUE, clock: () => clock,
  });
  const field = () => db.state.entitlements.find((e) => e.application_id === 'field');
  const trial = signer.deliver(subscriptionEvent({ eventId: 'WH-1', cycles: [{ tenure_type: 'TRIAL', cycles_completed: 1 }, { tenure_type: 'REGULAR', cycles_completed: 0 }] }), { time: clock });
  assert.equal((await lc.handle(trial)).status, 'applied');
  assert.equal(field().state, 'trialing');
  assert.equal(field().expires_at, '2026-12-01T10:00:00.000Z');
  assert.deepEqual(await lc.handle(trial), { status: 'duplicate' });

  clock = new Date('2026-12-01T10:00:10Z');
  const cancelled = signer.deliver(subscriptionEvent({ eventId: 'WH-2', type: 'BILLING.SUBSCRIPTION.CANCELLED', status: 'CANCELLED', nextBillingTime: null,
    statusUpdateTime: '2026-12-01T10:00:00Z', createTime: '2026-12-01T10:00:01Z' }), { time: clock });
  assert.equal((await lc.handle(cancelled)).status, 'applied');
  assert.equal(field().state, 'revoked');

  const late = signer.deliver(subscriptionEvent({ eventId: 'WH-0', statusUpdateTime: '2026-11-01T00:00:00Z', createTime: '2026-11-01T00:00:00Z' }), { time: clock });
  assert.deepEqual(await lc.handle(late), { status: 'ignored', reason: 'out_of_order' }, 'a delayed ACTIVE event cannot re-enable access');
  assert.equal(field().state, 'revoked');

  const forged = { ...cancelled, rawBody: cancelled.rawBody.replace('CANCELLED', 'ACTIVE') };
  assert.deepEqual(await lc.handle(forged), { status: 'rejected', code: 'bad_signature' });
  const unmapped = signer.deliver(subscriptionEvent({ eventId: 'WH-3', planId: 'P-NOTMAPPED' }), { time: clock });
  assert.deepEqual(await lc.handle(unmapped), { status: 'rejected', code: 'invalid_payload' });
});
