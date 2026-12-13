// Lifecycle state table for issue #35: trial, active, past_due, cancelled and expired.
// Naming: the canonical subscription model calls the payment-failed state `grace`, and the entitlement
// state for a live trial is `trialing`. `past_due` in this table is the grace state (see docs/SUBSCRIPTIONS.md).
// Access rule mirrored from src/access.ts: an entitlement grants access only when its status is `active` or
// `trialing`, and its expiry (if any) is still in the future.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SubscriptionLifecycle } from '../dist/subscription-lifecycle.js';
import { CentralProvisioner } from '../dist/provisioning.js';
import { PostgresEntitlementReader } from '../dist/billing-ledger-pg.js';
import { PLAN_CATALOGUE } from '../dist/plan-catalogue.js';
import { mapSubscriptionToEntitlements } from '../dist/subscription-model.js';
import { fakeAdapter, deliver, FAKE_SECRET } from './helpers/fake-billing-provider.mjs';
import { memoryLedger } from './helpers/memory-billing-ledger.mjs';
import { fakeControlDb } from './helpers/fake-control-db.mjs';

const ORG = '33333333-3333-4333-8333-333333333333';
const PLUS = 'example_field_plus';
const MEMBER = { logto_subject: 'usr_1', organisation_id: ORG };
const grantsAccess = (entitlementState) => entitlementState === 'active' || entitlementState === 'trialing';

// One row per lifecycle state. `expect` is the field (Sorted) entitlement after the snapshot is applied.
const TABLE = [
  {
    name: 'trial',
    snapshot: { state: 'trial', planId: PLUS, addOnIds: [], trialEndsAt: '2026-12-01T00:00:00.000Z' },
    expect: { state: 'trialing', expiresAt: '2026-12-01T00:00:00.000Z', access: true, features: true },
  },
  {
    name: 'active',
    snapshot: { state: 'active', planId: PLUS, addOnIds: [], periodEndsAt: '2026-12-15T00:00:00.000Z' },
    expect: { state: 'active', expiresAt: '2026-12-15T00:00:00.000Z', access: true, features: true },
  },
  {
    name: 'past_due (subscription state grace)',
    snapshot: { state: 'grace', planId: PLUS, addOnIds: [], graceEndsAt: '2026-12-22T00:00:00.000Z' },
    expect: { state: 'active', expiresAt: '2026-12-22T00:00:00.000Z', access: true, features: true },
  },
  {
    name: 'cancelled with paid access end',
    snapshot: { state: 'cancelled', planId: PLUS, addOnIds: [], accessEndsAt: '2026-12-31T00:00:00.000Z' },
    expect: { state: 'active', expiresAt: '2026-12-31T00:00:00.000Z', access: true, features: true },
  },
  {
    name: 'cancelled with no access end (owner decision: immediate or end of period)',
    snapshot: { state: 'cancelled', planId: PLUS, addOnIds: [] },
    expect: { state: 'revoked', expiresAt: null, access: false, features: false },
  },
  {
    name: 'expired',
    snapshot: { state: 'expired', planId: PLUS, addOnIds: [] },
    expect: { state: 'expired', expiresAt: null, access: false, features: false },
  },
];

test('state table: each state maps to the expected field entitlement, access and features', () => {
  for (const row of TABLE) {
    const field = mapSubscriptionToEntitlements(row.snapshot, PLAN_CATALOGUE).find(c => c.applicationId === 'field');
    assert.equal(field.state, row.expect.state, `${row.name}: state`);
    assert.equal(field.expiresAt, row.expect.expiresAt, `${row.name}: expiresAt`);
    assert.equal(grantsAccess(field.state), row.expect.access, `${row.name}: access`);
    assert.equal(field.features.length > 0, row.expect.features, `${row.name}: features`);
  }
});

function harness() {
  const db = fakeControlDb({ memberships: [MEMBER], entitlements: [] });
  const ledger = memoryLedger();
  const lc = new SubscriptionLifecycle({
    adapter: fakeAdapter(), secret: FAKE_SECRET, ledger,
    entitlements: new PostgresEntitlementReader(db.pool),
    provisioning: new CentralProvisioner(db.pool), catalogue: PLAN_CATALOGUE,
  });
  const send = (body) => lc.handle(deliver(body));
  const field = () => db.state.entitlements.find(e => e.application_id === 'field');
  return { db, send, field };
}
const ev = (id, occurred, state, extra = {}) => ({ id, subscription: 'sub_1', organisation: ORG, occurred, state, plan: PLUS, addOns: [], ...extra });

test('lifecycle walk: trial, active, past_due, cancelled with access end, expired, with access at each step', async () => {
  const h = harness();
  const steps = [
    { body: ev('s1', '2026-11-01T00:00:00Z', 'trial', { trialEndsAt: '2026-12-01T00:00:00.000Z' }), state: 'trialing', expiresAt: '2026-12-01T00:00:00.000Z' },
    { body: ev('s2', '2026-11-02T00:00:00Z', 'active', { periodEndsAt: '2026-12-15T00:00:00.000Z' }), state: 'active', expiresAt: '2026-12-15T00:00:00.000Z' },
    { body: ev('s3', '2026-12-16T00:00:00Z', 'grace', { graceEndsAt: '2026-12-22T00:00:00.000Z' }), state: 'active', expiresAt: '2026-12-22T00:00:00.000Z' },
    { body: ev('s4', '2026-12-17T00:00:00Z', 'cancelled', { accessEndsAt: '2026-12-31T00:00:00.000Z' }), state: 'active', expiresAt: '2026-12-31T00:00:00.000Z' },
    { body: ev('s5', '2027-01-01T00:00:00Z', 'expired'), state: 'expired', expiresAt: null },
  ];
  for (const step of steps) {
    const out = await h.send(step.body);
    assert.equal(out.status, 'applied', `${step.body.id} applied`);
    assert.equal(h.field().state, step.state, `${step.body.id} state`);
    assert.equal(h.field().expires_at ?? null, step.expiresAt, `${step.body.id} expiry`);
    assert.equal(grantsAccess(h.field().state), step.state === 'trialing' || step.state === 'active', `${step.body.id} access`);
  }
  assert.equal(h.db.revocationsFor('field', 'usr_1', ORG), 1, 'only the final expiry is a reduction that revokes sessions');
});

test('expired cannot start a subscription: rejected, recorded, and nothing written', async () => {
  const h = harness();
  const out = await h.send(ev('x1', '2026-11-01T00:00:00Z', 'expired'));
  assert.deepEqual(out, { status: 'rejected', code: 'transition_not_allowed', reason: 'none->expired' });
  assert.equal(h.db.state.entitlements.length, 0);
});

test('a past_due (grace) event cannot start a subscription', async () => {
  const h = harness();
  const out = await h.send(ev('x2', '2026-11-01T00:00:00Z', 'grace', { graceEndsAt: '2026-12-08T00:00:00.000Z' }));
  assert.equal(out.code, 'transition_not_allowed');
  assert.equal(h.db.state.entitlements.length, 0);
});
