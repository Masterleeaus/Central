import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralAccessService } from '../dist/access.js';
import { allApplications } from '../dist/applications.js';
import { PLAN_CATALOGUE, validateCatalogue } from '../dist/plan-catalogue.js';
import { mapSubscriptionToEntitlements } from '../dist/subscription-model.js';

// Per-product entitlement keys (issue #104). Each key a product checks must be granted by a catalogue plan,
// denied when the plan does not grant it, and denied by default when no entitlement applies.
const NOW = '2026-12-09T12:00:00Z';
const PERIOD_END = '2027-01-01T00:00:00.000Z';
const PAST = '2026-11-01T00:00:00.000Z';
const ISSUER = 'https://auth.titan.test/oidc';
const AUDIENCE = { field: 'field-client', desk: 'desk-client', academy: 'academy-client' };
const trust = { expectedIssuer: ISSUER, audienceByApplication: AUDIENCE };

// The keys each product checks: every action its registry declares for the owner role (the role that holds them all).
const APPS = allApplications().map(a => a.id);
const KEYS = Object.fromEntries(allApplications().map(a => [a.id, [...a.defaultActions.owner]]));

function repository(entitlements) {
  return {
    identityBySubject: async subject => (subject === 'logto-1' ? { id: 'ti-1', logtoSubject: 'logto-1', status: 'active' } : undefined),
    organisation: async id => (id === 'org-1' ? { id, logtoOrganisationId: 'lo-1', status: 'active' } : undefined),
    memberships: async (identityId, organisationId) => [{ id: 'm-1', identityId, organisationId, role: 'owner', status: 'active', revision: 1 }],
    entitlements: async (organisationId, applicationId) => entitlements.filter(e => e.organisationId === organisationId && e.applicationId === applicationId),
    localLinks: async (identityId, organisationId, applicationId) => [{ id: 'l-1', identityId, organisationId, applicationId, localUserId: 'fu-1', localAccountId: 'fa-1', status: 'verified', verifiedAt: NOW, revision: 1 }],
  };
}

const principalFor = app => ({ logtoSubject: 'logto-1', issuer: ISSUER, audience: AUDIENCE[app], verifiedAt: NOW });

/** Maps a subscription snapshot and returns the entitlement row Central would hold for one application. */
function entitlementFor(catalogue, snapshot, app) {
  const change = mapSubscriptionToEntitlements(snapshot, catalogue).find(c => c.applicationId === app);
  return { id: `e-${app}`, organisationId: 'org-1', applicationId: app, status: change.state, features: change.features, expiresAt: change.expiresAt ?? undefined, revision: 1 };
}

const decide = (entitlements, app, action) => new CentralAccessService(repository(entitlements), trust).authorise({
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
    assert.deepEqual([...PLAN_CATALOGUE.plans[`sorted_${option}`].products.field], ['clients:read', 'jobs:read', 'session:open', 'team:read', 'visits:read']);
    assert.deepEqual([...PLAN_CATALOGUE.plans[`supercharged_${option}`].products.desk], ['agents:read', 'communications:read', 'session:open']);
  }
  assert.deepEqual([...PLAN_CATALOGUE.plans.skilled_course.products.academy], ['certificates:read', 'courses:read', 'learners:read', 'session:open']);
});
