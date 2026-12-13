// Synced and Solo (integration before go-live, 2026-12-13): CentralProvisioner accepts their entitlements and links only
// when built with { synced: true } or { solo: true }, and revokes their sessions on a membership reduction only then.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CentralProvisioner } from '../dist/provisioning.js';
import { SESSION_REVOKED_APPLICATION_IDS } from '../dist/session-revocation-event.js';

const ORG = '00000000-0000-4000-8000-000000000001';
const context = { actorSubject: 'ops_1', authorityReference: 'billing:test', requestId: '00000000-0000-4000-8000-0000000000aa' };
const entitlement = (applicationId) => ({ kind: 'entitlement', id: '00000000-0000-4000-8000-0000000000bb', organisationId: ORG, applicationId, features: ['session:open'] });
const link = (applicationId) => ({ kind: 'link', id: '00000000-0000-4000-8000-0000000000cc', identityId: '00000000-0000-4000-8000-0000000000dd', organisationId: ORG,
  applicationId, localUserId: 'user-1', localAccountId: 'account-1', assertion: 'a.b.c' });
const unreachable = () => ({ connect: async () => { throw new Error('reached database'); } });

test('a default provisioner refuses synced and solo before touching the database', async () => {
  for (const app of ['synced', 'solo']) {
    const p = new CentralProvisioner(unreachable());
    await assert.rejects(p.apply(context, entitlement(app)), /invalid entitlement/, app);
    await assert.rejects(p.apply(context, link(app)), /invalid account link/, app);
    // Scheduled alone does not open the other two.
    await assert.rejects(new CentralProvisioner(unreachable(), { scheduled: true }).apply(context, entitlement(app)), /invalid entitlement/, app);
  }
});

test('each flag opens exactly its own application', async () => {
  const synced = new CentralProvisioner(unreachable(), { synced: true });
  await assert.rejects(synced.apply(context, entitlement('synced')), /reached database/);
  await assert.rejects(synced.apply(context, link('synced')), /reached database/);
  await assert.rejects(synced.apply(context, entitlement('solo')), /invalid entitlement/);
  await assert.rejects(synced.apply(context, entitlement('scheduled')), /invalid entitlement/);
  const solo = new CentralProvisioner(unreachable(), { solo: true });
  await assert.rejects(solo.apply(context, entitlement('solo')), /reached database/);
  await assert.rejects(solo.apply(context, entitlement('synced')), /invalid entitlement/);
  for (const bad of ['sorted', 'supercharged', 'lms', 'central', 'frontdesk', 'Synced']) {
    await assert.rejects(new CentralProvisioner(unreachable(), { scheduled: true, synced: true, solo: true }).apply(context, entitlement(bad)), /invalid entitlement/, bad);
  }
});

function recordingPool(lock) {
  const calls = [];
  return {
    calls,
    async connect() {
      return {
        async query(q, p) {
          calls.push([q, p]);
          if (q.startsWith('SELECT command_kind')) return { rows: [] };
          if (q.includes('FOR UPDATE OF m')) return { rows: [lock] };
          if (q.startsWith('UPDATE titan.memberships')) return { rowCount: 1, rows: [] };
          if (q.startsWith('INSERT INTO titan.titan_session_revocations')) return { rows: [{ generation: 1 }], rowCount: 1 };
          return { rows: [], rowCount: 1 };
        },
        release() {},
      };
    },
  };
}
const suspend = { kind: 'membership_update', id: '00000000-0000-4000-8000-0000000000ee', organisationId: ORG, expectedRevision: 2, state: 'suspended' };
const bumpsOf = (pool) => pool.calls.filter(([q]) => q.startsWith('INSERT INTO titan.titan_session_revocations')).map(([, p]) => p[0]);
const lock = { organisation_id: ORG, role: 'manager', state: 'active', revision: 2, logto_subject: 'usr_1' };

test('a membership reduction revokes Synced and Solo sessions only on a provisioner that accepts them', async () => {
  const plain = recordingPool(lock);
  await new CentralProvisioner(plain).apply(context, suspend);
  assert.deepEqual(bumpsOf(plain), ['desk', 'field', 'academy', 'scheduled'], 'default unchanged: no row that needs migration 0045');
  const all = recordingPool(lock);
  await new CentralProvisioner(all, { scheduled: true, synced: true, solo: true }).apply({ ...context, requestId: '00000000-0000-4000-8000-0000000000ab' }, suspend);
  assert.deepEqual(bumpsOf(all), ['desk', 'field', 'academy', 'scheduled', 'synced', 'solo']);
});

test('session_revoked may carry synced and solo, never a canonical id of a legacy product', () => {
  assert.deepEqual([...SESSION_REVOKED_APPLICATION_IDS], ['field', 'desk', 'academy', 'scheduled', 'synced', 'solo']);
  for (const id of ['sorted', 'supercharged', 'lms']) assert.equal(SESSION_REVOKED_APPLICATION_IDS.includes(id), false, id);
});
