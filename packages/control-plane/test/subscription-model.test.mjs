import test from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedTransition, mapSubscriptionToEntitlements, SubscriptionMappingError, SUBSCRIPTION_TRANSITIONS } from '../dist/subscription-model.js';
import { validateCatalogue, resolveGrants, CatalogueError, PLAN_CATALOGUE } from '../dist/plan-catalogue.js';

const PLAN = 'sorted_standard_ai';
const cat = PLAN_CATALOGUE;
const byApp = (changes) => Object.fromEntries(changes.map(c => [c.applicationId, c]));

test('transition table: allowed moves and self-renewals', () => {
  assert.equal(isAllowedTransition(undefined, 'trial'), true);
  assert.equal(isAllowedTransition(undefined, 'active'), true);
  assert.equal(isAllowedTransition(undefined, 'grace'), false, 'a subscription cannot start in grace');
  assert.equal(isAllowedTransition('trial', 'active'), true);
  assert.equal(isAllowedTransition('active', 'grace'), true);
  assert.equal(isAllowedTransition('grace', 'active'), true, 'payment recovered');
  assert.equal(isAllowedTransition('active', 'active'), true, 'renewal');
  assert.equal(isAllowedTransition('cancelled', 'active'), true, 'cancellation reversed before access ends');
});

test('refunded and expired are terminal: no move back to an access state', () => {
  for (const from of ['refunded', 'expired']) {
    for (const to of ['trial', 'active', 'grace', 'cancelled']) assert.equal(isAllowedTransition(from, to), false, `${from} -> ${to}`);
  }
  assert.deepEqual(SUBSCRIPTION_TRANSITIONS.refunded, ['refunded']);
  assert.deepEqual(SUBSCRIPTION_TRANSITIONS.expired, ['expired']);
});

test('trial maps to trialing until trial end, with only the granted products', () => {
  const changes = byApp(mapSubscriptionToEntitlements({ state: 'trial', planId: PLAN, addOnIds: [], trialEndsAt: '2026-12-01T00:00:00.000Z' }, cat));
  assert.deepEqual(changes.field, { applicationId: 'field', state: 'trialing', features: ['clients:read', 'jobs:read', 'session:continue', 'session:open', 'team:read', 'visits:read'], expiresAt: '2026-12-01T00:00:00.000Z' });
  assert.equal(changes.desk.state, 'revoked');
  assert.deepEqual(changes.desk.features, []);
});

test('active renewal moves the expiry to the new period end', () => {
  const before = byApp(mapSubscriptionToEntitlements({ state: 'active', planId: PLAN, addOnIds: [], periodEndsAt: '2026-12-01T00:00:00.000Z' }, cat));
  const after = byApp(mapSubscriptionToEntitlements({ state: 'active', planId: PLAN, addOnIds: [], periodEndsAt: '2027-01-01T00:00:00.000Z' }, cat));
  assert.equal(before.field.state, 'active');
  assert.equal(after.field.expiresAt, '2027-01-01T00:00:00.000Z');
});

test('grace period maps to active until graceEndsAt and keeps features', () => {
  const grace = byApp(mapSubscriptionToEntitlements({ state: 'grace', planId: PLAN, addOnIds: [], graceEndsAt: '2026-12-08T00:00:00.000Z' }, cat));
  assert.equal(grace.field.state, 'active');
  assert.equal(grace.field.expiresAt, '2026-12-08T00:00:00.000Z');
  assert.ok(grace.field.features.includes('jobs:read'));
});

test('grace without an end date is rejected rather than granted open-ended (grace length is TO DECIDE)', () => {
  assert.throws(() => mapSubscriptionToEntitlements({ state: 'grace', planId: PLAN, addOnIds: [] }, cat), SubscriptionMappingError);
  assert.throws(() => mapSubscriptionToEntitlements({ state: 'active', planId: PLAN, addOnIds: [] }, cat), /periodEndsAt/);
});

test('cancellation keeps access to the paid period end when given, and revokes now when not', () => {
  const paid = byApp(mapSubscriptionToEntitlements({ state: 'cancelled', planId: PLAN, addOnIds: [], accessEndsAt: '2026-12-31T00:00:00.000Z' }, cat));
  assert.equal(paid.field.state, 'active');
  assert.equal(paid.field.expiresAt, '2026-12-31T00:00:00.000Z');
  const now = byApp(mapSubscriptionToEntitlements({ state: 'cancelled', planId: PLAN, addOnIds: [] }, cat));
  assert.equal(now.field.state, 'revoked');
  assert.deepEqual(now.field.features, []);
});

test('refund revokes every application with no features; expiry maps to expired with no features', () => {
  const refunded = mapSubscriptionToEntitlements({ state: 'refunded', planId: PLAN, addOnIds: [] }, cat);
  assert.ok(refunded.every(c => c.state === 'revoked' && c.features.length === 0 && c.expiresAt === null));
  const expired = byApp(mapSubscriptionToEntitlements({ state: 'expired', planId: PLAN, addOnIds: [] }, cat));
  assert.equal(expired.field.state, 'expired');
  assert.deepEqual(expired.field.features, []);
});

// The declared catalogue has no add-ons yet (owner decision 2026-12-13), so add-on behaviour uses a small test catalogue.
const withAddOn = validateCatalogue({
  plans: { sorted_test: { products: { field: ['session:open', 'jobs:read'] } } },
  addOns: { desk_test_addon: { products: { desk: ['session:open', 'communications:read'] } } },
});

test('add-on features merge into the plan per application; the same input maps to the same output', () => {
  const snapshot = { state: 'active', planId: 'sorted_test', addOnIds: ['desk_test_addon'], periodEndsAt: '2026-12-01T00:00:00.000Z' };
  const first = mapSubscriptionToEntitlements(snapshot, withAddOn);
  assert.deepEqual(first, mapSubscriptionToEntitlements(snapshot, withAddOn));
  const byId = byApp(first);
  assert.equal(byId.desk.state, 'active');
  assert.deepEqual(byId.desk.features, ['communications:read', 'session:open']);
  assert.equal(byId.academy.state, 'revoked');
});

test('unknown plan and unknown add-on are rejected by the mapping', () => {
  assert.throws(() => mapSubscriptionToEntitlements({ state: 'active', planId: 'nope', addOnIds: [], periodEndsAt: '2026-12-01T00:00:00.000Z' }, cat), CatalogueError);
  assert.throws(() => resolveGrants(cat, PLAN, ['nope']), /unknown add-on/);
  assert.throws(() => resolveGrants(withAddOn, 'sorted_test', ['desk_test_addon', 'desk_test_addon']), /more than once/);
});

const valid = () => ({
  plans: { p_one: { products: { field: ['jobs:read'] } } },
  addOns: { a_one: { products: { desk: ['communications:read'] } } },
});

test('catalogue validation accepts a well-formed catalogue and freezes it', () => {
  const c = validateCatalogue(valid());
  assert.equal(c.validated, true);
  assert.ok(Object.isFrozen(c.plans.p_one));
});

test('catalogue validation rejects unknown products, undeclared features, and bad or shared ids', () => {
  assert.throws(() => validateCatalogue({ plans: { p: { products: { payroll: ['jobs:read'] } } }, addOns: {} }), /unknown product "payroll"/);
  assert.throws(() => validateCatalogue({ plans: { p: { products: { field: ['made:up'] } } }, addOns: {} }), /not declared for product "field"/);
  assert.throws(() => validateCatalogue({ plans: { p: { products: { desk: ['jobs:read'] } } }, addOns: {} }), /not declared for product "desk"/);
  assert.throws(() => validateCatalogue({ plans: { 'Bad-Id': { products: { field: ['jobs:read'] } } }, addOns: {} }), /id must match/);
  assert.throws(() => validateCatalogue({ plans: { p: { products: { field: ['jobs:read'] } } }, addOns: { p: { products: { desk: ['communications:read'] } } } }), /more than once/);
  assert.throws(() => validateCatalogue({ plans: { p: { products: {} } }, addOns: {} }), /at least one product/);
  assert.throws(() => validateCatalogue({ plans: {}, addOns: {} }), /no plans/);
  assert.throws(() => validateCatalogue({ plans: null, addOns: {} }), /must declare/);
});

test('catalogue validation reports every problem at once', () => {
  try { validateCatalogue({ plans: { p: { products: { payroll: ['x'] } } }, addOns: {} }); assert.fail('expected throw'); }
  catch (e) { assert.ok(e instanceof CatalogueError); assert.ok(e.problems.length >= 1); }
});

test('subscriptionAccessUntil: the end of access for each state, null without access, missing date refused', async () => {
  const { subscriptionAccessUntil } = await import('../dist/subscription-model.js');
  const at = '2026-12-01T00:00:00.000Z';
  const base = { planId: 'sorted_standard_ai', addOnIds: [] };
  assert.equal(subscriptionAccessUntil({ ...base, state: 'trial', trialEndsAt: at }), at);
  assert.equal(subscriptionAccessUntil({ ...base, state: 'active', periodEndsAt: at }), at);
  assert.equal(subscriptionAccessUntil({ ...base, state: 'grace', graceEndsAt: at }), at);
  assert.equal(subscriptionAccessUntil({ ...base, state: 'cancelled', accessEndsAt: at }), at);
  assert.equal(subscriptionAccessUntil({ ...base, state: 'cancelled' }), null);
  assert.equal(subscriptionAccessUntil({ ...base, state: 'refunded' }), null);
  assert.equal(subscriptionAccessUntil({ ...base, state: 'expired' }), null);
  assert.throws(() => subscriptionAccessUntil({ ...base, state: 'active' }), /requires periodEndsAt/);
});

test('a legacy plan maps one change per legacy application; a Scheduled, Synced or Solo plan adds its own', () => {
  const active = { state: 'active', planId: PLAN, addOnIds: [], periodEndsAt: '2026-12-01T00:00:00.000Z' };
  assert.deepEqual(mapSubscriptionToEntitlements(active, cat).map(c => c.applicationId), ['field', 'desk', 'academy']);
  for (const [plan, app, features] of [['scheduled_standard_ai', 'scheduled', ['bookings:read', 'session:continue', 'session:open']], ['synced_byo_keys', 'synced', ['session:continue', 'session:open']], ['solo_unlimited_ai', 'solo', ['session:continue', 'session:open']]]) {
    const changes = byApp(mapSubscriptionToEntitlements({ ...active, planId: plan }, cat));
    assert.deepEqual(Object.keys(changes), ['field', 'desk', 'academy', app], plan);
    assert.deepEqual(changes[app], { applicationId: app, state: 'active', features, expiresAt: '2026-12-01T00:00:00.000Z' }, plan);
    assert.deepEqual(changes.field.features, [], 'not granted, nothing to keep');
    const refunded = byApp(mapSubscriptionToEntitlements({ state: 'refunded', planId: plan, addOnIds: [] }, cat));
    assert.deepEqual(refunded[app], { applicationId: app, state: 'revoked', features: [], expiresAt: null }, plan);
  }
  // A Front Desk plan covers no application at all.
  assert.deepEqual(mapSubscriptionToEntitlements({ ...active, planId: 'frontdesk_assistant_light' }, cat).map(c => c.applicationId), ['field', 'desk', 'academy']);
});
