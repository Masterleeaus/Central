import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createCentralHandler, perApplicationAudiences } from '../src/app.mjs';
import { readCanonicalAccessAudiences } from '../src/access-check-applications.mjs';

// GET /v1/access/check for Scheduled, Synced and Solo (gap 1 of the product connection review, 2026-12-13).
const ORG = '00000000-0000-4000-8000-000000000001';
const ISSUER = 'https://auth.titan.test/oidc';
const LEGACY = { field: 'aud-field', desk: 'aud-desk', academy: 'aud-academy' };
const SCHEDULED = 'urn:titan-central:app:scheduled';

/** A pool that answers the read snapshot queries of withCentralReadSnapshot with one member and one Scheduled grant. */
function fakePool({ features = ['session:open', 'bookings:read'], role = 'member' } = {}) {
  return {
    async connect() {
      return {
        async query(sql, values = []) {
          if (/FROM titan\.identities/.test(sql)) return { rows: [{ id: 'ti-1', logto_subject: values[0], state: 'active' }] };
          if (/FROM titan\.organisations/.test(sql)) return { rows: [{ id: values[0], logto_organisation_id: 'lo-1', state: 'active' }] };
          if (/FROM titan\.memberships/.test(sql)) return { rows: [{ id: 'm-1', identity_id: 'ti-1', organisation_id: ORG, role, state: 'active', expires_at: null, revision: 1 }] };
          if (/FROM titan\.entitlements/.test(sql)) return { rows: values[1] === 'scheduled' ? [{ id: 'e-1', organisation_id: ORG, application_id: 'scheduled', state: 'active', features, expires_at: null, revision: 2 }] : [] };
          if (/FROM titan\.local_account_links/.test(sql)) return { rows: [{ id: 'l-1', identity_id: 'ti-1', organisation_id: ORG, application_id: values[2], local_user_id: 'u-1', local_account_id: 'a-1', state: 'verified', verified_at: new Date(), revision: 1 }] };
          return { rows: [] };
        },
        release() {},
      };
    },
  };
}

async function check({ audiences, tokenAudience, application = 'scheduled', action = 'session:open', pool = fakePool() }) {
  const principal = { logtoSubject: 'user-1', issuer: ISSUER, audience: tokenAudience, verifiedAt: new Date().toISOString() };
  const server = createServer(createCentralHandler({ pool, verifyToken: async () => principal, issuer: ISSUER, audiences, activityRecorder: async () => {} }));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/v1/access/check?organisation_id=${ORG}&application=${application}&action=${action}`, { headers: { authorization: 'Bearer abc.def.ghi' } });
    return { status: r.status, body: await r.json() };
  } finally { server.close(); await once(server, 'close'); }
}

test('scheduled is refused with 400 while its audience is not configured (the default)', async () => {
  const r = await check({ audiences: LEGACY, tokenAudience: SCHEDULED });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'invalid_parameters');
  for (const application of ['synced', 'solo']) assert.equal((await check({ audiences: LEGACY, tokenAudience: SCHEDULED, application })).status, 400);
});

test('scheduled answers session:open and bookings:read when configured', async () => {
  for (const action of ['session:open', 'bookings:read']) {
    const r = await check({ audiences: { ...LEGACY, scheduled: SCHEDULED }, tokenAudience: SCHEDULED, action });
    assert.equal(r.status, 200, action);
    assert.deepEqual(r.body, { allowed: true, role: 'member', reason: 'allowed' });
  }
});

test('scheduled denies an action the plan does not grant, and a token for another app', async () => {
  const audiences = { ...LEGACY, scheduled: SCHEDULED };
  const noBookings = await check({ audiences, tokenAudience: SCHEDULED, action: 'bookings:read', pool: fakePool({ features: ['session:open'] }) });
  assert.equal(noBookings.status, 403);
  assert.equal(noBookings.body.reason, 'feature_denied');
  const wrongToken = await check({ audiences, tokenAudience: 'aud-desk' });
  assert.equal(wrongToken.status, 403);
  assert.equal(wrongToken.body.reason, 'untrusted_audience');
  const scheduledTokenForDesk = await check({ audiences, tokenAudience: SCHEDULED, application: 'desk' });
  assert.equal(scheduledTokenForDesk.body.reason, 'untrusted_audience');
  // synced is still refused: only scheduled was configured.
  assert.equal((await check({ audiences, tokenAudience: SCHEDULED, application: 'synced' })).status, 400);
});

test('per-application audiences stay distinct and refuse unknown applications', () => {
  assert.deepEqual(perApplicationAudiences({ ...LEGACY, scheduled: SCHEDULED }), { ...LEGACY, scheduled: SCHEDULED });
  assert.throws(() => perApplicationAudiences({ ...LEGACY, scheduled: 'aud-desk' }), /per-application audiences required/);
  assert.throws(() => perApplicationAudiences({ ...LEGACY, synced: '' }), /per-application audiences required/);
  assert.throws(() => perApplicationAudiences({ ...LEGACY, sorted: 'aud-sorted' }), /per-application audiences required/);
});

test('readCanonicalAccessAudiences: on only when TITAN_BILLING_CANONICAL_GRANTS lists the product and its audience is set', () => {
  const env = { TITAN_FIELD_AUDIENCE: 'aud-field', TITAN_DESK_AUDIENCE: 'aud-desk', TITAN_ACADEMY_AUDIENCE: 'aud-academy' };
  assert.deepEqual(readCanonicalAccessAudiences(env), {});
  assert.deepEqual(readCanonicalAccessAudiences({ ...env, TITAN_SCHEDULED_AUDIENCE: SCHEDULED }), {});
  assert.deepEqual(readCanonicalAccessAudiences({ ...env, TITAN_BILLING_CANONICAL_GRANTS: 'scheduled' }), {});
  assert.deepEqual(readCanonicalAccessAudiences({ ...env, TITAN_BILLING_CANONICAL_GRANTS: 'scheduled,synced', TITAN_SCHEDULED_AUDIENCE: SCHEDULED }), { scheduled: SCHEDULED });
  assert.deepEqual(readCanonicalAccessAudiences({
    ...env, TITAN_BILLING_CANONICAL_GRANTS: 'scheduled,synced,solo', TITAN_SCHEDULED_AUDIENCE: SCHEDULED,
    TITAN_SYNCED_AUDIENCE: 'urn:titan-central:app:synced', TITAN_SOLO_AUDIENCE: 'urn:titan-central:app:solo',
  }), { scheduled: SCHEDULED, synced: 'urn:titan-central:app:synced', solo: 'urn:titan-central:app:solo' });
});

test('readCanonicalAccessAudiences refuses bad values, naming the variable only', () => {
  const env = { TITAN_FIELD_AUDIENCE: 'aud-field', TITAN_DESK_AUDIENCE: 'aud-desk', TITAN_ACADEMY_AUDIENCE: 'aud-academy' };
  assert.throws(() => readCanonicalAccessAudiences({ ...env, TITAN_SYNCED_AUDIENCE: 'REPLACE_ME' }), /^Error: TITAN_SYNCED_AUDIENCE must be a non-placeholder/);
  assert.throws(() => readCanonicalAccessAudiences({ ...env, TITAN_SOLO_AUDIENCE: ' x' }), /TITAN_SOLO_AUDIENCE/);
  assert.throws(() => readCanonicalAccessAudiences({ ...env, TITAN_SOLO_AUDIENCE: 'titan-central' }), /link audience/);
  assert.throws(() => readCanonicalAccessAudiences({ ...env, TITAN_SOLO_AUDIENCE: 'aud-desk' }), /TITAN_SOLO_AUDIENCE must differ from TITAN_DESK_AUDIENCE/);
  assert.throws(() => readCanonicalAccessAudiences({ ...env, TITAN_SYNCED_AUDIENCE: 'same', TITAN_SOLO_AUDIENCE: 'same' }), /TITAN_SOLO_AUDIENCE must differ from TITAN_SYNCED_AUDIENCE/);
  assert.throws(() => readCanonicalAccessAudiences({ ...env, TITAN_BILLING_CANONICAL_GRANTS: 'sorted' }), /TITAN_BILLING_CANONICAL_GRANTS/);
});
