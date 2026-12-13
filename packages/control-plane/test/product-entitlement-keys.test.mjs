import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralAccessService } from '../dist/access.js';
import { allGrantApplications } from '../dist/applications.js';
import { PLAN_CATALOGUE, validateCatalogue } from '../dist/plan-catalogue.js';
import { mapSubscriptionToEntitlements } from '../dist/subscription-model.js';

// Per-product entitlement keys (issue #104). Each key a product checks must be granted by a catalogue plan,
// denied when the plan does not grant it, and denied by default when no entitlement applies.
const NOW = '2026-12-09T12:00:00Z';
const PERIOD_END = '2027-01-01T00:00:00.000Z';
const PAST = '2026-11-01T00:00:00.000Z';
const ISSUER = 'https://auth.titan.test/oidc';
const AUDIENCE = { field: 'field-client', desk: 'desk-client', academy: 'academy-client', scheduled: 'scheduled-client', synced: 'synced-client', solo: 'solo-client' };
const trust = { expectedIssuer: ISSUER, audienceByApplication: AUDIENCE };

// The keys each product checks: every action its registry declares for the owner role (the role that holds them all).
// Every grant application: field, desk, academy, and scheduled, synced and solo (accepted because their audience is set).
const APPS = allGrantApplications().map(a => a.id);
const KEYS = Object.fromEntries(allGrantApplications().map(a => [a.id, [...a.defaultActions.owner]]));

function repository(entitlements, role = 'owner') {
  return {
    identityBySubject: async subject => (subject === 'logto-1' ? { id: 'ti-1', logtoSubject: 'logto-1', status: 'active' } : undefined),
    organisation: async id => (id === 'org-1' ? { id, logtoOrganisationId: 'lo-1', status: 'active' } : undefined),
    memberships: async (identityId, organisationId) => [{ id: 'm-1', identityId, organisationId, role, status: 'active', revision: 1 }],
    entitlements: async (organisationId, applicationId) => entitlements.filter(e => e.organisationId === organisationId && e.applicationId === applicationId),
    localLinks: async (identityId, organisationId, applicationId) => [{ id: 'l-1', identityId, organisationId, applicationId, localUserId: 'fu-1', localAccountId: 'fa-1', status: 'verified', verifiedAt: NOW, revision: 1 }],
  };
}

const principalFor = app => ({ logtoSubject: 'logto-1', issuer: ISSUER, audience: AUDIENCE[app], verifiedAt: NOW });

/** Maps a subscription snapshot and returns the entitlement row Central would hold for one application. */
function entitlementFor(catalogue, snapshot, app) {
  const change = mapSubscriptionToEntitlements(snapshot, catalogue).find(c => c.applicationId === app);
  if (!change) return undefined; // a legacy plan maps no change for scheduled, synced or solo: no row at all
  return { id: `e-${app}`, organisationId: 'org-1', applicationId: app, status: change.state, features: change.features, expiresAt: change.expiresAt ?? undefined, revision: 1 };
}

const decide = (entitlements, app, action, role) => new CentralAccessService(repository(entitlements.filter(Boolean), role), trust).authorise({
  principal: principalFor(app), organisationId: 'org-1', applicationId: app, action, now: NOW,
});

const activeSnapshot = planId => ({ state: 'active', planId, addOnIds: [], periodEndsAt: PERIOD_END });

test('every product key is granted by at least one catalogue plan', () => {
  for (const app of APPS) {
    assert.ok(KEYS[app].length > 0, `${app} declares keys`);
    for (const key of KEYS[app]) {
      const plan = Object.keys(PLAN_CATALOGUE.plans).find(id => (PLAN_CATALOGUE.plans[id].products[app] ?? []).includes(key));
      assert.ok(plan, `${app} ${key} is granted by a plan`);
    }
  }
});

for (const app of APPS) {
  for (const key of KEYS[app]) {
    test(`${app} ${key}: allowed when the subscription plan grants it`, async () => {
      const plan = Object.keys(PLAN_CATALOGUE.plans).find(id => (PLAN_CATALOGUE.plans[id].products[app] ?? []).includes(key));
      const entitlements = [entitlementFor(PLAN_CATALOGUE, activeSnapshot(plan), app)];
      const decision = await decide(entitlements, app, key);
      assert.equal(decision.allowed, true, `${app} ${key} via ${plan}`);
      assert.equal(decision.entitlementRevision, 1);
    });

    test(`${app} ${key}: denied as feature_denied when the plan does not grant it`, async () => {
      const others = KEYS[app].filter(k => k !== key);
      const catalogue = validateCatalogue({ plans: { without_key: { products: { [app]: others } } }, addOns: {} });
      const entitlements = [entitlementFor(catalogue, activeSnapshot('without_key'), app)];
      assert.deepEqual(await decide(entitlements, app, key), { allowed: false, reason: 'feature_denied' });
    });
  }
}

test('default deny: no subscription means no entitlement for any product', async () => {
  for (const app of APPS) {
    for (const key of KEYS[app]) assert.deepEqual(await decide([], app, key), { allowed: false, reason: 'entitlement_missing' }, `${app} ${key}`);
  }
});

test('default deny: a product the plan does not cover is revoked and denied', async () => {
  const entitlements = APPS.map(app => entitlementFor(PLAN_CATALOGUE, activeSnapshot('sorted_standard_ai'), app));
  assert.deepEqual(await decide(entitlements, 'desk', 'session:open'), { allowed: false, reason: 'entitlement_missing' });
  assert.deepEqual(await decide(entitlements, 'academy', 'session:open'), { allowed: false, reason: 'entitlement_missing' });
  for (const app of ['scheduled', 'synced', 'solo']) assert.deepEqual(await decide(entitlements, app, 'session:open'), { allowed: false, reason: 'entitlement_missing' }, app);
  assert.equal((await decide(entitlements, 'field', 'session:open')).allowed, true);
});

test('default deny: cancelled without an access end, refunded and expired all deny every key', async () => {
  const snapshots = [
    { state: 'cancelled', planId: 'sorted_standard_ai', addOnIds: [] },
    { state: 'refunded', planId: 'sorted_standard_ai', addOnIds: [] },
    { state: 'expired', planId: 'sorted_standard_ai', addOnIds: [] },
  ];
  for (const snapshot of snapshots) {
    const entitlements = [entitlementFor(PLAN_CATALOGUE, snapshot, 'field')];
    for (const key of KEYS.field) assert.deepEqual(await decide(entitlements, 'field', key), { allowed: false, reason: 'entitlement_missing' }, `${snapshot.state} ${key}`);
  }
});

test('default deny: a lapsed trial or grace window denies with entitlement_expired', async () => {
  const trial = entitlementFor(PLAN_CATALOGUE, { state: 'trial', planId: 'supercharged_standard_ai', addOnIds: [], trialEndsAt: PAST }, 'desk');
  assert.deepEqual(await decide([trial], 'desk', 'agents:read'), { allowed: false, reason: 'entitlement_expired' });
  const grace = entitlementFor(PLAN_CATALOGUE, { state: 'grace', planId: 'skilled_course', addOnIds: [], graceEndsAt: PAST }, 'academy');
  assert.deepEqual(await decide([grace], 'academy', 'learners:read'), { allowed: false, reason: 'entitlement_expired' });
});

test('each app plan grants session:open plus every mapped key of its application, whatever its AI option', () => {
  for (const option of ['byo_keys', 'standard_ai', 'unlimited_ai']) {
    assert.deepEqual([...PLAN_CATALOGUE.plans[`sorted_${option}`].products.field], ['clients:read', 'jobs:read', 'session:continue', 'session:open', 'team:read', 'visits:read']);
    assert.deepEqual([...PLAN_CATALOGUE.plans[`supercharged_${option}`].products.desk], ['agents:read', 'communications:read', 'session:continue', 'session:open']);
    assert.deepEqual([...PLAN_CATALOGUE.plans[`scheduled_${option}`].products.scheduled], ['bookings:read', 'session:continue', 'session:open']);
    assert.deepEqual([...PLAN_CATALOGUE.plans[`synced_${option}`].products.synced], ['session:continue', 'session:open']);
    assert.deepEqual([...PLAN_CATALOGUE.plans[`solo_${option}`].products.solo], ['session:continue', 'session:open']);
  }
  assert.deepEqual([...PLAN_CATALOGUE.plans.skilled_course.products.academy], ['certificates:read', 'courses:read', 'learners:read', 'session:continue', 'session:open']);
});

// session:continue (issue #104): apps/control-api/src/session-security.mjs checks it on every protected request, so
// every plan and role that may open a session must also be able to continue it.
test('session:continue is granted by every plan that grants session:open, for every application', () => {
  const entries = { ...PLAN_CATALOGUE.plans, ...PLAN_CATALOGUE.addOns };
  let checked = 0;
  for (const [id, entry] of Object.entries(entries)) {
    for (const [app, features] of Object.entries(entry.products)) {
      if (!features.includes('session:open')) continue;
      assert.ok(features.includes('session:continue'), `${id} grants ${app} session:open but not session:continue`);
      checked += 1;
    }
  }
  assert.ok(checked >= 16, 'every app plan was checked');
});

test('session:continue is held by every role that may open a session, and by no other role', () => {
  for (const app of allGrantApplications()) {
    for (const [role, actions] of Object.entries(app.defaultActions)) {
      assert.equal(actions.includes('session:continue'), actions.includes('session:open'), `${app.id} ${role}`);
    }
  }
});

for (const [app, plan] of [['field', 'sorted_byo_keys'], ['desk', 'supercharged_standard_ai'], ['academy', 'skilled_course'], ['scheduled', 'scheduled_unlimited_ai'], ['synced', 'synced_standard_ai'], ['solo', 'solo_byo_keys']]) {
  test(`${app} session:continue: allowed on ${plan}, denied after cancel, on another product's plan and for a role with no session`, async () => {
    assert.equal((await decide([entitlementFor(PLAN_CATALOGUE, activeSnapshot(plan), app)], app, 'session:continue')).allowed, true);
    const cancelled = entitlementFor(PLAN_CATALOGUE, { state: 'cancelled', planId: plan, addOnIds: [] }, app);
    assert.deepEqual(await decide([cancelled], app, 'session:continue'), { allowed: false, reason: 'entitlement_missing' });
    const other = entitlementFor(PLAN_CATALOGUE, activeSnapshot(app === 'field' ? 'supercharged_byo_keys' : 'sorted_byo_keys'), app);
    assert.deepEqual(await decide([other], app, 'session:continue'), { allowed: false, reason: 'entitlement_missing' });
    if (app !== 'academy') {
      const active = entitlementFor(PLAN_CATALOGUE, activeSnapshot(plan), app);
      assert.deepEqual(await decide([active], app, 'session:continue', 'learner'), { allowed: false, reason: 'role_denied' });
    }
  });
}
