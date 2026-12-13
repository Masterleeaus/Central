// Owner proof for onboarding (issue #41): a product-signed link assertion checked by the LinkAssertionVerifier.
import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkAssertionVerifier } from '../dist/link-assertion.js';
import { createLinkAssertionOwnerProofVerifier } from '../dist/onboarding-owner-proof.js';
import { OnboardingService, OnboardingError } from '../dist/onboarding.js';
import { makeProductKey, claimsFor, signClaims, memoryNonces, NOW, SUBJECT, ORG_A_LOGTO, ORG_B_LOGTO, LOCAL_USER, LOCAL_ACCOUNT } from './support/link-signing.mjs';

const sorted = makeProductKey('sorted-2026-01');
const scheduled = makeProductKey('scheduled-2026-01');
const ONBOARDING = '00000000-0000-4000-8000-0000000000aa';
function build({ nonces = memoryNonces(), sets = [{ productId: 'sorted', keys: [sorted.keyConfig] }] } = {}) {
  const verifier = new LinkAssertionVerifier(sets, nonces, () => NOW);
  return { nonces, proof: createLinkAssertionOwnerProofVerifier(verifier) };
}
const evidence = (assertion, over = {}) => JSON.stringify({ applicationId: 'field', localUserId: LOCAL_USER, localAccountId: LOCAL_ACCOUNT, assertion, ...over });
const input = (ev, over = {}) => ({ onboardingId: ONBOARDING, logtoSubject: SUBJECT, logtoOrganisationId: ORG_A_LOGTO, evidence: ev, ...over });

test('a valid product-signed assertion for the owner and organisation is accepted and returns a digest', async () => {
  const { proof, nonces } = build();
  const digest = await proof.verify(input(evidence(signClaims(sorted, claimsFor()))));
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(nonces.size, 1, 'the nonce is spent');
});

test('the same assertion cannot be used twice (replay)', async () => {
  const { proof } = build();
  const ev = evidence(signClaims(sorted, claimsFor()));
  assert.ok(await proof.verify(input(ev)));
  assert.equal(await proof.verify(input(ev)), undefined);
});

test('the subject and organisation come from the onboarding, not the evidence', async () => {
  const { proof } = build();
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor())), { logtoSubject: 'usr_someone9' })), undefined);
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor())), { logtoOrganisationId: ORG_B_LOGTO })), undefined);
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor({ org: ORG_B_LOGTO }))))), undefined);
});

test('a forged, expired, wrong-product or email-carrying assertion is rejected', async () => {
  const { proof } = build();
  const other = makeProductKey('sorted-2026-01');
  assert.equal(await proof.verify(input(evidence(signClaims(other, claimsFor())))), undefined, 'wrong key');
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor({ exp: Math.floor(Date.parse(NOW) / 1000) - 1, iat: Math.floor(Date.parse(NOW) / 1000) - 100 }))))), undefined, 'expired');
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor()), { applicationId: 'desk' }))), undefined, 'product mismatch');
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor({ email: 'owner@example.com' }))))), undefined, 'email claim');
  assert.equal(await proof.verify(input(evidence(signClaims(sorted, claimsFor()), { localAccountId: 'acct-9999-other' }))), undefined, 'account mismatch');
});

test('malformed evidence is rejected without calling the verifier', async () => {
  let called = 0;
  const proof = createLinkAssertionOwnerProofVerifier({ verify: async () => { called += 1; return { productId: 'sorted', nonce: 'n' }; } });
  const good = signClaims(sorted, claimsFor());
  for (const ev of ['fresh-login', '[]', 'null', evidence(good, { extra: 1 }), JSON.stringify({ applicationId: 'field', localUserId: LOCAL_USER, assertion: good }),
    evidence(good, { applicationId: 'central' }), evidence(good, { localUserId: 'owner@example.com' }), evidence('not-a-jws'), 'x'.repeat(9000)]) {
    assert.equal(await proof.verify(input(ev)), undefined, ev.slice(0, 40));
  }
  assert.equal(called, 0);
});

test('an unavailable nonce store is an error, not a rejection', async () => {
  const { proof } = build({ nonces: { consume: async () => { throw new Error('database down'); } } });
  await assert.rejects(proof.verify(input(evidence(signClaims(sorted, claimsFor())))), /database down/);
});

test('Scheduled can prove the owner when a Scheduled key set is configured', async () => {
  const { proof } = build({ sets: [{ productId: 'scheduled', keys: [scheduled.keyConfig] }] });
  assert.match(await proof.verify(input(evidence(signClaims(scheduled, claimsFor({ iss: 'scheduled' })), { applicationId: 'scheduled' }))), /^[0-9a-f]{64}$/);
  const { proof: noScheduled } = build();
  assert.equal(await noScheduled.verify(input(evidence(signClaims(scheduled, claimsFor({ iss: 'scheduled' })), { applicationId: 'scheduled' }))), undefined);
});

test('digests differ per onboarding and per assertion', async () => {
  const { proof } = build();
  const a = await proof.verify(input(evidence(signClaims(sorted, claimsFor()))));
  const b = await proof.verify(input(evidence(signClaims(sorted, claimsFor())), { onboardingId: '00000000-0000-4000-8000-0000000000bb' }));
  assert.notEqual(a, b);
});

test('wired into OnboardingService: proof moves the onboarding to verified; a bad proof is owner_proof_rejected', async () => {
  const rows = new Map();
  const store = {
    findByKey: async (k) => [...rows.values()].find((r) => r.idempotencyKey === k),
    findById: async (id) => rows.get(id),
    insert: async (row) => { rows.set(row.id, { ...row }); },
    transition: async ({ id, to, ownerProofDigest }) => { const next = { ...rows.get(id), state: to, ownerProofDigest, revision: rows.get(id).revision + 1 }; rows.set(id, next); return next; },
  };
  const { proof } = build();
  const service = new OnboardingService({ store, provisioner: { apply: async () => 'created' }, ownerProof: proof });
  const owner = { logtoSubject: SUBJECT, verified: true };
  const row = await service.start(owner, { idempotencyKey: 'onboard-proof-000001', logtoOrganisationId: ORG_A_LOGTO, organisationName: 'Acme', products: ['field'] });
  await assert.rejects(service.proveOwner(owner, row.id, 'fresh-login'), (e) => e instanceof OnboardingError && e.code === 'owner_proof_rejected');
  const verified = await service.proveOwner(owner, row.id, evidence(signClaims(sorted, claimsFor())));
  assert.equal(verified.state, 'verified');
  assert.match(verified.ownerProofDigest, /^[0-9a-f]{64}$/);
});

test('construction requires a verifier', () => {
  assert.throws(() => createLinkAssertionOwnerProofVerifier(undefined), TypeError);
});
