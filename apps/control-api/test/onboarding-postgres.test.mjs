// Customer onboarding store against a real PostgreSQL server (issue #41, migration 0017).
// Skipped unless TITAN_FLAG_TEST_DATABASE_URL is set. The URL must log in as titan_central_app, a NOINHERIT
// login role that is a member of titan_trusted_reader and titan_trusted_writer, on a database where migrations
// 0001 to 0009, 0013 and 0017 are applied. Each run uses its own keys and organisations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  OnboardingService, OnboardingError, OnboardingUniqueViolation, PostgresOnboardingStore, derivedUuid,
} from '../../../packages/control-plane/dist/index.js';

const DB_URL = process.env.TITAN_FLAG_TEST_DATABASE_URL;
const skip = DB_URL ? false : 'set TITAN_FLAG_TEST_DATABASE_URL to run against PostgreSQL 16';
// CI sets TITAN_REQUIRE_DB_TESTS=1 so a missing database fails this file instead of skipping its tests.
if (skip && process.env.TITAN_REQUIRE_DB_TESTS === '1') {
  throw new Error(`database test required but cannot run: ${skip}`);
}

const sha = (t) => createHash('sha256').update(t).digest('hex');
const RUN = Date.now().toString(36);
const OWNER = `owner-${RUN}`;
const OTHER_OWNER = `other-${RUN}`;
const ACTOR = `operator-${RUN}`;
const ORG_A = randomUUID();
const ORG_B = randomUUID();

let pool;
let store;

/** Reads as titan_trusted_reader, the role the store uses for progress reads in the test. */
async function asReader(task) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE titan_trusted_reader');
    const r = await task(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { c.release(); }
}

function request(suffix, extra = {}) {
  return {
    idempotencyKey: `onboarding-pg-${RUN}-${suffix}`,
    logtoOrganisationId: `logto-${RUN}-${suffix}`,
    organisationName: `Org ${suffix}`,
    products: ['desk'],
    ...extra,
  };
}

test.before(async () => {
  if (skip) return;
  const pg = (await import('pg')).default;
  pool = new pg.Pool({ connectionString: DB_URL, max: 4 });
  store = new PostgresOnboardingStore(pool);
});
test.after(async () => { if (pool) await pool.end(); });

test('insert then read: a new onboarding starts pending at revision 1 and is found by key and by id', { skip }, async () => {
  const req = request('insert');
  const id = derivedUuid('onboarding', req.idempotencyKey);
  const row = {
    id, idempotencyKey: req.idempotencyKey, organisationId: derivedUuid('organisation', id),
    logtoOrganisationId: req.logtoOrganisationId, ownerLogtoSubject: OWNER, organisationName: req.organisationName,
    products: ['desk'], requestDigest: sha(req.idempotencyKey), state: 'pending', revision: 1,
  };
  await store.insert(row, { actorSubject: OWNER, requestId: randomUUID() });
  const byKey = await store.findByKey(req.idempotencyKey);
  const byId = await store.findById(id);
  assert.equal(byKey.state, 'pending');
  assert.equal(byKey.revision, 1);
  assert.deepEqual(byId, byKey);
});

test('a second insert with the same key or the same Logto organisation is a unique violation and writes nothing', { skip }, async () => {
  const req = request('dup');
  const id = derivedUuid('onboarding', req.idempotencyKey);
  const base = {
    id, idempotencyKey: req.idempotencyKey, organisationId: derivedUuid('organisation', id),
    logtoOrganisationId: req.logtoOrganisationId, ownerLogtoSubject: OWNER, organisationName: req.organisationName,
    products: ['desk'], requestDigest: sha('dup'), state: 'pending', revision: 1,
  };
  await store.insert(base, { actorSubject: OWNER, requestId: randomUUID() });
  const sameKey = { ...base, id: randomUUID(), organisationId: randomUUID(), logtoOrganisationId: `other-${RUN}-dup` };
  await assert.rejects(store.insert(sameKey, { actorSubject: OWNER, requestId: randomUUID() }), OnboardingUniqueViolation);
  const sameLogto = { ...base, id: randomUUID(), idempotencyKey: `${req.idempotencyKey}-x`, organisationId: randomUUID() };
  await assert.rejects(store.insert(sameLogto, { actorSubject: OWNER, requestId: randomUUID() }), OnboardingUniqueViolation);
  const rows = await asReader((c) => c.query('SELECT count(*)::int AS n FROM titan.onboardings WHERE idempotency_key LIKE $1', [`${req.idempotencyKey}%`]));
  assert.equal(rows.rows[0].n, 1);
});

test('a transition at a stale revision is refused, and the audit trail names the actor and request', { skip }, async () => {
  const req = request('stale');
  const id = derivedUuid('onboarding', req.idempotencyKey);
  await store.insert({
    id, idempotencyKey: req.idempotencyKey, organisationId: derivedUuid('organisation', id),
    logtoOrganisationId: req.logtoOrganisationId, ownerLogtoSubject: OWNER, organisationName: req.organisationName,
    products: ['desk'], requestDigest: sha('stale'), state: 'pending', revision: 1,
  }, { actorSubject: OWNER, requestId: randomUUID() });
  const proofDigest = sha('proof-stale');
  const requestId = randomUUID();
  const verified = await store.transition({ id, expectedRevision: 1, to: 'verified', ownerProofDigest: proofDigest },
    { actorSubject: OWNER, requestId });
  assert.equal(verified.state, 'verified');
  assert.equal(verified.revision, 2);
  await assert.rejects(store.transition({ id, expectedRevision: 1, to: 'failed', failureCode: 'core_provisioning_failed' },
    { actorSubject: OWNER, requestId: randomUUID() }), (e) => e.name === 'OnboardingStaleRevision');
  const events = await asReader((c) => c.query(
    'SELECT event, actor_subject, request_id::text AS request_id FROM titan.onboarding_events WHERE onboarding_id=$1 ORDER BY id', [id]));
  assert.deepEqual(events.rows.map((r) => r.event), ['started', 'owner_proved']);
  assert.equal(events.rows[1].actor_subject, OWNER);
  assert.equal(events.rows[1].request_id, requestId);
});

test('tenant isolation: another organisation cannot read the onboarding progress', { skip }, async () => {
  const service = new OnboardingService({
    store,
    provisioner: { apply: async () => { throw new Error('not used'); } },
    ownerProof: { verify: async () => undefined },
  });
  const req = request('tenant', { products: ['field'] });
  const id = derivedUuid('onboarding', req.idempotencyKey);
  await store.insert({
    id, idempotencyKey: req.idempotencyKey, organisationId: ORG_A,
    logtoOrganisationId: req.logtoOrganisationId, ownerLogtoSubject: OTHER_OWNER, organisationName: req.organisationName,
    products: ['field'], requestDigest: sha('tenant'), state: 'pending', revision: 1,
  }, { actorSubject: OTHER_OWNER, requestId: randomUUID() });
  const own = await service.progressForOrganisation(ORG_A, id);
  assert.equal(own.state, 'pending');
  await assert.rejects(service.progressForOrganisation(ORG_B, id), (e) => e instanceof OnboardingError && e.code === 'not_found');
  // The owner of the record reads it; a different principal gets the same answer as for a missing record.
  await assert.rejects(service.progressForOwner({ logtoSubject: OWNER, verified: true }, id), (e) => e.code === 'not_found');
});

test('support read: the onboarding is found by its organisation, Synced and Solo included (migration 0046)', { skip }, async () => {
  const service = new OnboardingService({
    store,
    provisioner: { apply: async () => { throw new Error('not used'); } },
    ownerProof: { verify: async () => undefined },
  });
  const req = request('by-org', { products: ['solo', 'synced'] });
  const id = derivedUuid('onboarding', req.idempotencyKey);
  const organisationId = randomUUID();
  await store.insert({
    id, idempotencyKey: req.idempotencyKey, organisationId,
    logtoOrganisationId: req.logtoOrganisationId, ownerLogtoSubject: OWNER, organisationName: req.organisationName,
    products: ['solo', 'synced'], requestDigest: sha('by-org'), state: 'pending', revision: 1,
  }, { actorSubject: OWNER, requestId: randomUUID() });
  assert.equal((await store.findByOrganisation(organisationId)).id, id);
  assert.equal(await store.findByOrganisation(randomUUID()), undefined);
  const view = await service.progressForOrganisationId(organisationId);
  assert.deepEqual([...view.products], ['solo', 'synced']);
  assert.deepEqual(view.productResults, []);
});
