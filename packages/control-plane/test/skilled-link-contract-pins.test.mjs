// Pins the Central link-assertion contract values that Skilled (product id lms) must match (issue #71).
// Contract: docs/LINKING.md. Verifier: packages/control-plane/src/link-assertion.ts (dist build).
// Audit of the Skilled side: docs/audits/2026-12-11-skilled-link-alignment.md.
//
// Each rule below is checked by feeding a signed token through Central's own LinkAssertionVerifier, so a
// change to the verifier that moves a boundary fails here. The signing key is a fixed test-only Ed25519 key
// derived from a label. It is not a secret and is never configured in Central.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  LinkAssertionVerifier, LinkAssertionRejected, LINK_ASSERTION_AUDIENCE, LINK_ASSERTION_TYPE,
  LINK_ASSERTION_MAX_LIFETIME_SECONDS, LINK_ASSERTION_CLOCK_SKEW_SECONDS, LINK_ASSERTION_MAX_KEYS_PER_PRODUCT,
} from '../dist/link-assertion.js';
import { PRODUCT_IDS, LINK_APPLICATION_TO_PRODUCT } from '../dist/product-registry.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const NOW_ISO = '2026-11-09T02:00:00.000Z';
const NOW_S = Math.floor(Date.parse(NOW_ISO) / 1000);
const KID = 'skilled-key-2026';
const SUBJECT = 'usr_skilledpin01';
const ORG = 'org_skilledpin01';
const LU = 'lms-user-pin01';
const LA = 'lms-acct-pin01';
const EXPECTED = { applicationId: 'academy', logtoSubject: SUBJECT, logtoOrganisationId: ORG, localUserId: LU, localAccountId: LA };

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const privateKey = createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX, createHash('sha256').update('titan-central skilled contract pins v1').digest()]),
  format: 'der', type: 'pkcs8',
});
const publicJwk = { kty: 'OKP', crv: 'Ed25519', x: createPublicKey(privateKey).export({ format: 'jwk' }).x };
const wrongKey = createPrivateKey({
  key: Buffer.concat([PKCS8_ED25519_PREFIX, createHash('sha256').update('titan-central skilled contract pins wrong').digest()]),
  format: 'der', type: 'pkcs8',
});

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
/** Signs an exact header and claims object. Used to build the Skilled-shaped tokens and each rejected variant. */
function signed(claims, header = { alg: 'EdDSA', typ: LINK_ASSERTION_TYPE, kid: KID }, key = privateKey) {
  const input = `${b64u(header)}.${b64u(claims)}`;
  return `${input}.${sign(null, Buffer.from(input, 'ascii'), key).toString('base64url')}`;
}
const validClaims = (over = {}) => ({
  iss: 'lms', aud: 'titan-central', sub: SUBJECT, org: ORG, lu: LU, la: LA,
  nonce: 'a'.repeat(32), iat: NOW_S, exp: NOW_S + 120, ...over,
});

const memoryNonces = () => {
  const seen = new Set();
  return { async consume(product, nonce) { const k = `${product}|${nonce}`; if (seen.has(k)) return false; seen.add(k); return true; } };
};
const verifierFor = (kid = KID) => new LinkAssertionVerifier(
  [{ productId: 'lms', keys: [{ kid, jwk: publicJwk, notBefore: '2026-01-01T00:00:00.000Z' }] }],
  memoryNonces(), () => NOW_ISO,
);
async function codeOf(token, verifier = verifierFor(), expected = EXPECTED) {
  try { await verifier.verify(token, expected); return 'accept'; }
  catch (e) { assert.ok(e instanceof LinkAssertionRejected, `unexpected error: ${e?.message}`); return e.code; }
}

test('pins the audience, token type, lifetime, clock skew and key-set size Skilled signs against', () => {
  assert.equal(LINK_ASSERTION_AUDIENCE, 'titan-central');
  assert.equal(LINK_ASSERTION_TYPE, 'titan-link+jwt');
  assert.equal(LINK_ASSERTION_MAX_LIFETIME_SECONDS, 300);
  assert.equal(LINK_ASSERTION_CLOCK_SKEW_SECONDS, 30);
  assert.equal(LINK_ASSERTION_MAX_KEYS_PER_PRODUCT, 8);
});

test('pins the product id Skilled uses: legacy academy maps to lms, and lms is a known product', () => {
  assert.ok(PRODUCT_IDS.includes('lms'));
  assert.equal(LINK_APPLICATION_TO_PRODUCT.academy, 'lms');
});

test('a Skilled-shaped token with the exact header and nine claims is accepted', async () => {
  assert.equal(await codeOf(signed(validClaims())), 'accept');
});

test('each required claim is needed: aud gives wrong_audience, every other claim gives missing_claim', async () => {
  for (const name of ['iss', 'sub', 'org', 'lu', 'la', 'nonce', 'iat', 'exp']) {
    const claims = validClaims();
    delete claims[name];
    assert.equal(await codeOf(signed(claims)), 'missing_claim', `dropping ${name}`);
  }
  const noAud = validClaims();
  delete noAud.aud;
  assert.equal(await codeOf(signed(noAud)), 'wrong_audience');
});

test('each display, contact or email claim is forbidden, even beside valid identifiers', async () => {
  const forbidden = ['email', 'email_verified', 'name', 'given_name', 'family_name', 'display_name', 'displayName',
    'preferred_username', 'username', 'nickname', 'phone_number'];
  for (const name of forbidden) {
    assert.equal(await codeOf(signed(validClaims({ [name]: 'someone' }))), 'forbidden_claim', name);
  }
});

test('lifetime: 1 and 300 seconds are accepted; 0, 301 and 1.5 are bad_lifetime', async () => {
  assert.equal(await codeOf(signed(validClaims({ exp: NOW_S + 1 }))), 'accept');
  assert.equal(await codeOf(signed(validClaims({ exp: NOW_S + 300 }))), 'accept');
  assert.equal(await codeOf(signed(validClaims({ exp: NOW_S }))), 'bad_lifetime');
  assert.equal(await codeOf(signed(validClaims({ exp: NOW_S + 301 }))), 'bad_lifetime');
  assert.equal(await codeOf(signed(validClaims({ exp: NOW_S + 1.5 }))), 'bad_lifetime');
});

test('nonce: 22 and 128 base64url characters are accepted; 21, 129, padding and spaces are malformed', async () => {
  assert.equal(await codeOf(signed(validClaims({ nonce: 'n'.repeat(22) }))), 'accept');
  assert.equal(await codeOf(signed(validClaims({ nonce: 'n'.repeat(128) }))), 'accept');
  assert.equal(await codeOf(signed(validClaims({ nonce: 'n'.repeat(21) }))), 'malformed');
  assert.equal(await codeOf(signed(validClaims({ nonce: 'n'.repeat(129) }))), 'malformed');
  assert.equal(await codeOf(signed(validClaims({ nonce: `${'n'.repeat(21)}=` }))), 'malformed');
  assert.equal(await codeOf(signed(validClaims({ nonce: `${'n'.repeat(20)} abc` }))), 'malformed');
});

test('identifiers sub, org, lu, la: 8 and 128 characters are accepted; 7, 129, @ and spaces are refused', async () => {
  const long = `a${'b'.repeat(127)}`;
  assert.equal(await codeOf(signed(validClaims({ sub: 'abcdefgh' })), verifierFor(), { ...EXPECTED, logtoSubject: 'abcdefgh' }), 'accept');
  assert.equal(await codeOf(signed(validClaims({ org: long })), verifierFor(), { ...EXPECTED, logtoOrganisationId: long }), 'accept');
  assert.equal(await codeOf(signed(validClaims({ lu: 'usr.a_b:c-d' })), verifierFor(), { ...EXPECTED, localUserId: 'usr.a_b:c-d' }), 'accept');
  assert.equal(await codeOf(signed(validClaims({ sub: 'abcdefg' }))), 'identifier_not_permitted');
  assert.equal(await codeOf(signed(validClaims({ org: `a${'b'.repeat(128)}` }))), 'identifier_not_permitted');
  assert.equal(await codeOf(signed(validClaims({ la: 'person@example.net' }))), 'identifier_not_permitted');
  assert.equal(await codeOf(signed(validClaims({ lu: 'Jane Smith' }))), 'identifier_not_permitted');
  assert.equal(await codeOf(signed(validClaims({ sub: '.abcdefgh' }))), 'identifier_not_permitted');
});

test('header: kid of 64 characters is accepted; 65, a space, an extra field, alg none and wrong typ are refused', async () => {
  assert.equal(await codeOf(signed(validClaims(), { alg: 'EdDSA', typ: LINK_ASSERTION_TYPE, kid: 'k'.repeat(64) }),
    verifierFor('k'.repeat(64))), 'accept');
  assert.equal(await codeOf(signed(validClaims(), { alg: 'EdDSA', typ: LINK_ASSERTION_TYPE, kid: 'k'.repeat(65) })), 'malformed');
  assert.equal(await codeOf(signed(validClaims(), { alg: 'EdDSA', typ: LINK_ASSERTION_TYPE, kid: 'not valid' })), 'malformed');
  assert.equal(await codeOf(signed(validClaims(), { alg: 'EdDSA', typ: LINK_ASSERTION_TYPE, kid: KID, x5c: 'x' })), 'malformed');
  assert.equal(await codeOf(signed(validClaims(), { alg: 'none', typ: LINK_ASSERTION_TYPE, kid: KID })), 'bad_algorithm');
  assert.equal(await codeOf(signed(validClaims(), { alg: 'EdDSA', typ: 'JWT', kid: KID })), 'bad_algorithm');
});

test('the kid must be configured for lms; a token under an unconfigured kid is unknown_key', async () => {
  assert.equal(await codeOf(signed(validClaims())), 'accept');
  assert.equal(await codeOf(signed(validClaims(), undefined, privateKey), verifierFor('lms-2026-11')), 'unknown_key');
});

test('a token signed by a different key is bad_signature', async () => {
  assert.equal(await codeOf(signed(validClaims(), undefined, wrongKey)), 'bad_signature');
});

test('the Skilled recorded vector LMS-LA-V01 is accepted under its own kid and public key, then replay is refused', async () => {
  const vector = JSON.parse(readFileSync(path.join(here, 'fixtures/skilled-link-assertions/LMS-LA-V01.json'), 'utf8'));
  const verifier = new LinkAssertionVerifier(
    [{ productId: 'lms', keys: [{ kid: vector.kid, jwk: vector.publicJwk, notBefore: '2026-01-01T00:00:00.000Z' }] }],
    memoryNonces(), () => vector.now,
  );
  const expected = { applicationId: 'academy', logtoSubject: vector.request.logtoSubject,
    logtoOrganisationId: vector.request.logtoOrganisationId, localUserId: vector.request.localUserId,
    localAccountId: vector.request.localAccountId };
  const result = await verifier.verify(vector.token, expected);
  assert.equal(result.productId, 'lms');
  assert.equal(result.nonce, 'Qk3vT9xLmN2pR8sW4yZ1aB');
  assert.equal(result.issuedAt, '2026-11-10T22:33:29.000Z');
  assert.equal(result.expiresAt, '2026-11-10T22:35:29.000Z');
  await assert.rejects(verifier.verify(vector.token, expected), (e) => e instanceof LinkAssertionRejected && e.code === 'replayed');
});

test('the skew tolerance: iat up to 30 seconds ahead is accepted; further ahead is future_dated', async () => {
  assert.equal(await codeOf(signed(validClaims({ iat: NOW_S + 30, exp: NOW_S + 150 }))), 'accept');
  assert.equal(await codeOf(signed(validClaims({ iat: NOW_S + 31, exp: NOW_S + 151 }))), 'future_dated');
});
