// CentralProvisioner accepts 'scheduled' entitlements and links only when built with { scheduled: true } (issue #41).
import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralProvisioner } from '../dist/provisioning.js';

const ORG = '00000000-0000-4000-8000-000000000001';
const context = { actorSubject: 'ops_1', authorityReference: 'onboarding:test', requestId: '00000000-0000-4000-8000-0000000000aa' };
const entitlement = (applicationId) => ({ kind: 'entitlement', id: '00000000-0000-4000-8000-0000000000bb', organisationId: ORG, applicationId, features: [] });
const link = (applicationId) => ({ kind: 'link', id: '00000000-0000-4000-8000-0000000000cc', identityId: '00000000-0000-4000-8000-0000000000dd', organisationId: ORG,
  applicationId, localUserId: 'user-1', localAccountId: 'account-1', assertion: 'a.b.c' });
const reached = { message: 'reached database' };
const pool = () => ({ connect: async () => { throw new Error(reached.message); } });

test('default provisioner refuses scheduled before touching the database', async () => {
  const p = new CentralProvisioner(pool());
  await assert.rejects(p.apply(context, entitlement('scheduled')), /invalid entitlement/);
  await assert.rejects(p.apply(context, link('scheduled')), /invalid account link/);
  await assert.rejects(p.apply(context, entitlement('desk')), /reached database/);
});

test('scheduled-enabled provisioner accepts scheduled and still refuses unknown products', async () => {
  const p = new CentralProvisioner(pool(), { scheduled: true });
  await assert.rejects(p.apply(context, entitlement('scheduled')), /reached database/);
  await assert.rejects(p.apply(context, link('scheduled')), /reached database/);
  await assert.rejects(p.apply(context, entitlement('lms')), /invalid entitlement/);
  await assert.rejects(p.apply(context, entitlement('central')), /invalid entitlement/);
});
