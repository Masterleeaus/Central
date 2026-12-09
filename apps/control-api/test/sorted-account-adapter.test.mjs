import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createSortedAccountAdapter,SORTED_APPLICATION_ID} from '../src/sorted-account-adapter.mjs';

const ISSUER = 'https://id.example';
const AUDIENCE = 'field-client';
const SUBJECT = 'usr_sorted0001';
const identity = {issuer: ISSUER, subject: SUBJECT};

// Fake CentralAccessService decision for one organisation, bound to Sorted's application id.
const grant = (organisationId, over = {}) => ({
  allowed: true, applicationId: 'field', organisationId,
  localUserId: 'sorted-user-0001', localAccountId: 'sorted-account-0001', ...over,
});

function build(over = {}) {
  const calls = [];
  const d = {
    findOrganisationIds: async () => ['org_1'],
    authorise: async ({organisationId}) => { calls.push(organisationId); return grant(organisationId); },
    localAccountActive: async () => true,
    ...over,
  };
  const adapter = createSortedAccountAdapter({
    issuer: ISSUER, audience: AUDIENCE,
    findOrganisationIds: d.findOrganisationIds, authorise: d.authorise, localAccountActive: d.localAccountActive,
  });
  return {adapter, calls};
}

test('single verified organisation maps to the Sorted account', async () => {
  const {adapter} = build();
  assert.equal(SORTED_APPLICATION_ID, 'field');
  assert.deepEqual(await adapter.resolveIdentity(identity), {
    authorised: true, localUserId: 'sorted-user-0001', localAccountId: 'sorted-account-0001', organisationId: 'org_1',
  });
});

test('authority is asked for Sorted with a session:open action and the verified principal', async () => {
  let seen;
  const {adapter} = build({authorise: async (a) => { seen = a; return grant('org_1'); }});
  await adapter.resolveIdentity(identity);
  assert.equal(seen.applicationId, 'field');
  assert.equal(seen.action, 'session:open');
  assert.equal(seen.principal.logtoSubject, SUBJECT);
  assert.equal(seen.principal.issuer, ISSUER);
});

test('a caller cannot name another application', async () => {
  const {adapter, calls} = build();
  assert.equal((await adapter.resolveIdentity({...identity, applicationId: 'desk'})).authorised, false);
  assert.equal((await adapter.resolveOrganisation({...identity, organisationId: 'org_1', applicationId: 'academy'})).authorised, false);
  assert.deepEqual(calls, []);
});

test('cross-tenant: an organisation outside verified membership is refused before authority is asked', async () => {
  const {adapter, calls} = build({findOrganisationIds: async () => ['org_1']});
  const result = await adapter.resolveOrganisation({...identity, organisationId: 'org_other'});
  assert.equal(result.authorised, false);
  assert.deepEqual(calls, []);
});

test('cross-tenant: a decision for a different organisation is refused', async () => {
  const {adapter} = build({authorise: async () => grant('org_2')});
  assert.equal((await adapter.resolveIdentity(identity)).authorised, false);
});

test('a decision for another application is refused, even for an allowed organisation', async () => {
  const {adapter} = build({authorise: async ({organisationId}) => grant(organisationId, {applicationId: 'desk'})});
  assert.equal((await adapter.resolveIdentity(identity)).authorised, false);
});

test('a decision without a local account is refused', async () => {
  const {adapter} = build({authorise: async ({organisationId}) => grant(organisationId, {localAccountId: ''})});
  assert.equal((await adapter.resolveIdentity(identity)).authorised, false);
});

test('an inactive Sorted account is refused', async () => {
  const {adapter} = build({localAccountActive: async () => false});
  assert.equal((await adapter.resolveIdentity(identity)).authorised, false);
});

test('several organisations return selection, listing only organisations that pass every check', async () => {
  const {adapter} = build({
    findOrganisationIds: async () => ['org_1', 'org_2', 'org_3'],
    authorise: async ({organisationId}) => grant(organisationId, {localAccountId: `acct-${organisationId}`}),
    localAccountActive: async ({organisationId}) => organisationId !== 'org_2',
  });
  const result = await adapter.resolveIdentity(identity);
  assert.equal(result.authorised, false);
  assert.equal(result.selectionRequired, true);
  assert.deepEqual(result.organisationIds, ['org_1', 'org_3']);
});

test('an email address is never accepted as the subject', async () => {
  let lookedUp = false;
  const {adapter} = build({findOrganisationIds: async () => { lookedUp = true; return ['org_1']; }});
  assert.equal((await adapter.resolveIdentity({issuer: ISSUER, subject: 'person@example.com'})).authorised, false);
  assert.equal(lookedUp, false);
});

test('a different issuer is refused', async () => {
  const {adapter} = build();
  assert.equal((await adapter.resolveIdentity({issuer: 'https://evil.example', subject: SUBJECT})).authorised, false);
});

test('authority errors fail closed', async () => {
  const {adapter} = build({authorise: async () => { throw Error('database unavailable'); }});
  assert.equal((await adapter.resolveIdentity(identity)).authorised, false);
});

test('the live local account check is required', () => {
  assert.throws(() => createSortedAccountAdapter({
    issuer: ISSUER, audience: AUDIENCE, findOrganisationIds: async () => [], authorise: async () => ({allowed: false}),
  }), TypeError);
});
