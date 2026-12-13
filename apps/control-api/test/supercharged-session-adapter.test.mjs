import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSuperchargedSessionAdapter, createSuperchargedLinkLookup, createSuperchargedSessionGuard, SUPERCHARGED_APPLICATION_ID
} from '../src/supercharged-session-adapter.mjs';

const ORG_A = '00000000-0000-4000-8000-000000000001';
const ORG_B = '00000000-0000-4000-8000-000000000002';
const issuer = 'https://id.example';
const subject = 'usr_abcdef12';

function linkStore(rows = {desk: [ORG_A, ORG_B], field: [ORG_A]}) {
  const calls = [];
  return {
    calls,
    async findVerifiedOrganisationIds(args) {
      calls.push(args);
      return rows[args.applicationId] ?? [];
    }
  };
}

function adapterDeps(overrides = {}) {
  return {
    enabled: true,
    issuer,
    audience: 'desk-client',
    origin: 'https://desk.example',
    oidcLogin: {begin: async () => ({authorizationUrl: issuer + '/authorize'}), complete: async () => ({issuer, subject})},
    linkStore: linkStore(),
    authorise: async () => ({allowed: false}),
    localAccountActive: async () => true,
    listOrganisations: async () => [],
    rotateAppSession: async () => ({token: 'x'.repeat(43), sessionId: 'sess_12345678'}),
    establishSession: async () => ({cookie: 'desk_sid=x', sessionId: 'sess_12345678'}),
    selectionStore: {save: async () => {}, consume: async () => undefined},
    ...overrides
  };
}

test('adapter is not built unless the resolved flag is exactly true', () => {
  for (const enabled of [false, 'true', 1, undefined, null]) {
    // Dependencies are deliberately absent: a disabled adapter must not validate or touch them.
    assert.equal(createSuperchargedSessionAdapter({enabled}), null);
  }
});

test('enabled adapter mounts the Supercharged application id only', () => {
  const adapter = createSuperchargedSessionAdapter(adapterDeps());
  assert.equal(adapter.applicationId, 'desk');
  assert.equal(SUPERCHARGED_APPLICATION_ID, 'desk');
  assert.equal(typeof adapter.handler, 'function');
});

test('enabled adapter refuses to start without a link store', () => {
  assert.throws(() => createSuperchargedSessionAdapter(adapterDeps({linkStore: undefined})), TypeError);
});

test('link lookup resolves only for the verified issuer and subject', async () => {
  const store = linkStore();
  const lookup = createSuperchargedLinkLookup({issuer, linkStore: store});
  assert.deepEqual(await lookup.findOrganisationIds({issuer, subject}), [ORG_A, ORG_B]);
  assert.deepEqual(store.calls, [{applicationId: 'desk', subject}]);
  assert.deepEqual(await lookup.findOrganisationIds({issuer: 'https://other.example', subject}), []);
  assert.deepEqual(await lookup.findOrganisationIds({issuer, subject: 'user@example.org'}), []);
  assert.deepEqual(await lookup.findOrganisationIds({issuer, subject: undefined}), []);
  assert.equal(store.calls.length, 1, 'a wrong issuer or malformed subject never reaches storage');
});

test('a Sorted (field) link never grants Supercharged access', async () => {
  const store = linkStore({desk: [], field: [ORG_A]});
  const lookup = createSuperchargedLinkLookup({issuer, linkStore: store});
  assert.deepEqual(await lookup.findOrganisationIds({issuer, subject}), []);
  assert.ok(store.calls.every(c => c.applicationId === 'desk'));
});

test('storage errors and malformed results fail closed to no companies', async () => {
  const failing = createSuperchargedLinkLookup({issuer, linkStore: {findVerifiedOrganisationIds: async () => { throw new Error('db down'); }}});
  assert.deepEqual(await failing.findOrganisationIds({issuer, subject}), []);
  for (const bad of ['not-a-list', [ORG_A, 'company-name'], [ORG_A, null]]) {
    const lookup = createSuperchargedLinkLookup({issuer, linkStore: {findVerifiedOrganisationIds: async () => bad}});
    assert.deepEqual(await lookup.findOrganisationIds({issuer, subject}), []);
  }
});

test('duplicate company ids are reported once', async () => {
  const lookup = createSuperchargedLinkLookup({issuer, linkStore: linkStore({desk: [ORG_A, ORG_A]})});
  assert.deepEqual(await lookup.findOrganisationIds({issuer, subject}), [ORG_A]);
});

test('revoked Supercharged session is refused on the next request', async () => {
  let generation = 0;
  const guard = createSuperchargedSessionGuard({
    loadSession: async () => ({applicationId: 'desk', localUserId: 'u1', localAccountId: 'a1', organisationId: ORG_A, logtoSubject: subject, generation: 0, expiresAt: 10 ** 12}),
    readVersion: async () => generation,
    checkAccess: async a => ({allowed: true, applicationId: 'desk', organisationId: a.organisationId, localUserId: 'u1', localAccountId: 'a1'}),
    checkLocalAccount: async () => true,
    clock: () => 1000
  });
  assert.equal((await guard({sessionId: 'sess_12345678'})).allowed, true);
  generation = 1;
  assert.equal((await guard({sessionId: 'sess_12345678'})).reason, 'session_revoked');
});

test('supercharged guard ignores a caller-supplied application id', async () => {
  const seen = [];
  const guard = createSuperchargedSessionGuard({
    applicationId: 'field',
    loadSession: async args => { seen.push(args.applicationId); return null; },
    readVersion: async () => 0,
    checkAccess: async () => ({allowed: false}),
    checkLocalAccount: async () => true
  });
  assert.equal((await guard({sessionId: 'sess_12345678'})).reason, 'session_invalid');
  assert.deepEqual(seen, ['desk']);
});
