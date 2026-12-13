import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralAccessService, acceptsApplication } from '../dist/access.js';
import { PLAN_CATALOGUE } from '../dist/plan-catalogue.js';
import { mapSubscriptionToEntitlements } from '../dist/subscription-model.js';

// Access check for products with no legacy id (scheduled, synced, solo). Accepted only when the trust configuration
// carries their audience; the plan's features and the registry's role actions then decide, as for field, desk, academy.
const NOW = '2026-12-13T12:00:00Z';
const ISSUER = 'https://auth.titan.test/oidc';
const LEGACY = { field: 'aud-field', desk: 'aud-desk', academy: 'aud-academy' };
const WITH_SCHEDULED = { ...LEGACY, scheduled: 'urn:titan-central:app:scheduled' };

function repository(entitlements, role = 'member') {
  return {
    identityBySubject: async s => (s === 'logto-1' ? { id: 'ti-1', logtoSubject: s, status: 'active' } : undefined),
    organisation: async id => ({ id, logtoOrganisationId: 'lo-1', status: 'active' }),
    memberships: async (identityId, organisationId) => [{ id: 'm-1', identityId, organisationId, role, status: 'active', revision: 1 }],
    entitlements: async (organisationId, applicationId) => entitlements.filter(e => e.applicationId === applicationId),
    localLinks: async (identityId, organisationId, applicationId) => [{ id: 'l-1', identityId, organisationId, applicationId, localUserId: 'u-1', localAccountId: 'a-1', status: 'verified', verifiedAt: NOW, revision: 1 }],
  };
}
const scheduledGrant = planId => {
  const change = mapSubscriptionToEntitlements({ state: 'active', planId, addOnIds: [], periodEndsAt: '2027-01-13T00:00:00.000Z' }, PLAN_CATALOGUE)
    .find(c => c.applicationId === 'scheduled');
  return { id: 'e-1', organisationId: 'org-1', applicationId: 'scheduled', status: change.state, features: change.features, revision: 3 };
};
const decide = (audiences, entitlements, action, { app = 'scheduled', audience = audiences[app], role } = {}) =>
  new CentralAccessService(repository(entitlements, role), { expectedIssuer: ISSUER, audienceByApplication: audiences }).authorise({
    principal: { logtoSubject: 'logto-1', issuer: ISSUER, audience, verifiedAt: NOW }, organisationId: 'org-1', applicationId: app, action, now: NOW,
  });

test('scheduled answers session:open and bookings:read from a Scheduled plan', async () => {
  for (const action of ['session:open', 'bookings:read']) {
    const d = await decide(WITH_SCHEDULED, [scheduledGrant('scheduled_standard_ai')], action);
    assert.equal(d.allowed, true, action);
    assert.equal(d.applicationId, 'scheduled');
    assert.equal(d.entitlementRevision, 3);
  }
});

test('scheduled is refused when its audience is not configured (default)', async () => {
  const d = await decide(LEGACY, [scheduledGrant('scheduled_standard_ai')], 'session:open', { audience: 'urn:titan-central:app:scheduled' });
  assert.deepEqual(d, { allowed: false, reason: 'invalid_principal' });
  assert.equal(acceptsApplication({ expectedIssuer: ISSUER, audienceByApplication: LEGACY }, 'scheduled'), false);
  assert.equal(acceptsApplication({ expectedIssuer: ISSUER, audienceByApplication: { ...LEGACY, scheduled: '' } }, 'scheduled'), false);
});

test('a token for another application is refused for scheduled, and a scheduled token for desk', async () => {
  const grant = [scheduledGrant('scheduled_standard_ai')];
  assert.equal((await decide(WITH_SCHEDULED, grant, 'session:open', { audience: 'aud-desk' })).reason, 'untrusted_audience');
  assert.equal((await decide(WITH_SCHEDULED, grant, 'session:open', { app: 'desk', audience: WITH_SCHEDULED.scheduled })).reason, 'untrusted_audience');
});

test('scheduled: no entitlement, an unknown action and the learner role are denied', async () => {
  assert.equal((await decide(WITH_SCHEDULED, [], 'session:open')).reason, 'entitlement_missing');
  assert.equal((await decide(WITH_SCHEDULED, [scheduledGrant('scheduled_standard_ai')], 'jobs:read')).reason, 'role_denied');
  assert.equal((await decide(WITH_SCHEDULED, [scheduledGrant('scheduled_standard_ai')], 'session:open', { role: 'learner' })).reason, 'role_denied');
  const expired = { ...scheduledGrant('scheduled_standard_ai'), status: 'expired' };
  assert.equal((await decide(WITH_SCHEDULED, [expired], 'session:open')).reason, 'entitlement_missing');
});

test('synced and solo answer session:open only, once their audience is configured', async () => {
  for (const app of ['synced', 'solo']) {
    const audiences = { ...LEGACY, [app]: `urn:titan-central:app:${app}` };
    const grant = [{ id: 'e-2', organisationId: 'org-1', applicationId: app, status: 'active', features: ['session:open'], revision: 1 }];
    assert.equal((await decide(audiences, grant, 'session:open', { app })).allowed, true);
    assert.equal((await decide(audiences, grant, 'bookings:read', { app })).reason, 'role_denied');
    assert.equal((await decide(LEGACY, grant, 'session:open', { app, audience: audiences[app] })).reason, 'invalid_principal');
  }
});

test('acceptsApplication refuses anything that is not a known application id', () => {
  const trust = { expectedIssuer: ISSUER, audienceByApplication: WITH_SCHEDULED };
  for (const app of ['field', 'desk', 'academy', 'scheduled']) assert.equal(acceptsApplication(trust, app), true);
  for (const app of ['sorted', 'lms', 'central', '', undefined, 'toString', '__proto__']) assert.equal(acceptsApplication(trust, app), false);
});
