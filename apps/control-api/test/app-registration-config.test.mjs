import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { buildAppRegistration, checkRedirectUri, checkAppAudience, validateAppAudience, assertAppRegistrationStartup } from '../src/app-registration-config.mjs';
import { createOidcVerifier } from '../src/oidc.mjs';
import { productAudience } from '../src/config-read.mjs';

const ORIGINS = { TITAN_FIELD_ORIGIN: 'https://field.example.com', TITAN_DESK_ORIGIN: 'https://desk.example.com', TITAN_ACADEMY_ORIGIN: 'https://academy.example.com' };
const AUDIENCES = { TITAN_FIELD_AUDIENCE: 'aud-field', TITAN_DESK_AUDIENCE: 'aud-desk', TITAN_ACADEMY_AUDIENCE: 'aud-academy' };
const good = (over = {}) => ({ ...ORIGINS, ...AUDIENCES, ...over });
const registry = () => buildAppRegistration(good());

test('each application maps to its own audience, origin and redirect URI', () => {
  const r = registry();
  assert.equal(r.field.audience, 'aud-field');
  assert.equal(r.desk.audience, 'aud-desk');
  assert.equal(r.academy.audience, 'aud-academy');
  assert.deepEqual(r.field.redirectUris, ['https://field.example.com/auth/titan/field/callback']);
  assert.deepEqual(r.desk.postLogoutRedirectUris, ['https://desk.example.com/']);
  assert.equal(r.academy.startPath, '/auth/titan/academy/start');
  assert.equal(r.academy.callbackPath, '/auth/titan/academy/callback');
});

test('the registry is frozen, so a caller cannot widen the allowed redirect URIs at runtime', () => {
  const r = registry();
  assert.ok(Object.isFrozen(r));
  assert.ok(Object.isFrozen(r.field.redirectUris));
});

test('a missing audience or origin fails and names only the variable', () => {
  assert.throws(() => buildAppRegistration(good({ TITAN_DESK_AUDIENCE: undefined })), /TITAN_DESK_AUDIENCE must be a non-placeholder audience/);
  assert.throws(() => buildAppRegistration(good({ TITAN_ACADEMY_ORIGIN: '' })), /TITAN_ACADEMY_ORIGIN must be set/);
});

test('placeholder, padded, overlong, link and product audiences are refused', () => {
  assert.throws(() => validateAppAudience('TITAN_FIELD_AUDIENCE', 'REPLACE_ME'), /non-placeholder/);
  assert.throws(() => validateAppAudience('TITAN_FIELD_AUDIENCE', ' aud-field'), /non-placeholder/);
  assert.throws(() => validateAppAudience('TITAN_FIELD_AUDIENCE', 'x'.repeat(201)), /at most 200/);
  assert.throws(() => validateAppAudience('TITAN_FIELD_AUDIENCE', 'titan-central'), /must not equal the link audience/);
  assert.throws(() => validateAppAudience('TITAN_FIELD_AUDIENCE', 'urn:titan-central:product:sorted'), /must not use a product service audience/);
});

test('two applications sharing one audience are refused', () => {
  assert.throws(() => buildAppRegistration(good({ TITAN_DESK_AUDIENCE: 'aud-field' })), /audiences must be distinct/);
});

test('origins must be HTTPS origins, distinct, with no path, and the error does not echo the value', () => {
  assert.throws(() => buildAppRegistration(good({ TITAN_DESK_ORIGIN: 'http://desk.example.com' })), /application origins are invalid/);
  assert.throws(() => buildAppRegistration(good({ TITAN_DESK_ORIGIN: 'https://desk.example.com/app' })), /application origins are invalid/);
  assert.throws(() => buildAppRegistration(good({ TITAN_DESK_ORIGIN: 'https://field.example.com' })), /application origins are invalid/);
  try {
    buildAppRegistration(good({ TITAN_DESK_ORIGIN: 'https://user:secret@desk.example.com' }));
    assert.fail('expected a rejection');
  } catch (e) {
    assert.ok(!e.message.includes('secret'));
  }
});

test('redirect URI: the exact registered callback is accepted', () => {
  assert.deepEqual(checkRedirectUri(registry(), 'desk', 'https://desk.example.com/auth/titan/desk/callback'), { ok: true });
});

test('redirect URI mismatch is refused: another application callback, trailing slash, http, query, other host', () => {
  const r = registry();
  const cases = [
    'https://desk.example.com/auth/titan/field/callback',
    'https://desk.example.com/auth/titan/desk/callback/',
    'http://desk.example.com/auth/titan/desk/callback',
    'https://desk.example.com/auth/titan/desk/callback?next=/',
    'https://evil.example.com/auth/titan/desk/callback',
    'https://desk.example.com/auth/titan/desk/start',
    '',
    undefined,
  ];
  for (const uri of cases) assert.deepEqual(checkRedirectUri(r, 'desk', uri), { ok: false, reason: 'redirect_uri_mismatch' }, `accepted ${uri}`);
});

test('an unknown application is refused for both redirect and audience checks', () => {
  const r = registry();
  assert.deepEqual(checkRedirectUri(r, 'scheduled', 'https://desk.example.com/auth/titan/desk/callback'), { ok: false, reason: 'unknown_application' });
  assert.deepEqual(checkAppAudience(r, 'scheduled', 'aud-desk'), { ok: false, reason: 'unknown_application' });
});

test('cross-audience: a token for one application is refused by every other application', () => {
  const r = registry();
  for (const token of ['field', 'desk', 'academy']) {
    for (const target of ['field', 'desk', 'academy']) {
      const result = checkAppAudience(r, target, r[token].audience);
      assert.equal(result.ok, token === target, `${token} token for ${target}`);
      if (token !== target) assert.equal(result.reason, 'untrusted_audience');
    }
  }
});

test('a product service audience is never accepted as an application audience', () => {
  const r = registry();
  for (const app of ['field', 'desk', 'academy']) {
    assert.equal(checkAppAudience(r, app, productAudience('sorted')).reason, 'untrusted_audience');
  }
});

test('a real signed token for one application is rejected by another application verifier', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const issuer = 'https://issuer.example.test';
  const jwksUri = 'https://issuer.example.test/jwks';
  const fetcher = async () => ({ ok: true, json: async () => ({ keys: [jwk] }) });
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const mint = aud => {
    const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const now = Math.floor(Date.now() / 1000);
    const p = b64({ iss: issuer, aud, sub: 'user-1', iat: now, exp: now + 300 });
    return `${h}.${p}.${cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
  };
  const r = registry();
  const fieldVerifier = createOidcVerifier({ issuer, audience: r.field.audience, jwksUri, fetcher, allowInsecureLocalhost: false });
  const deskToken = mint(r.desk.audience);
  await assert.rejects(fieldVerifier(deskToken));
  const ownToken = await fieldVerifier(mint(r.field.audience));
  assert.ok(ownToken);
});

test('startup check passes for a valid mapping and returns the registry', () => {
  const r = assertAppRegistrationStartup(good());
  assert.equal(r.desk.audience, 'aud-desk');
  assert.deepEqual(r.field.redirectUris, ['https://field.example.com/auth/titan/field/callback']);
});

test('startup check fails when an application registers a redirect that is not its own callback', () => {
  const build = () => {
    const r = buildAppRegistration(good());
    return { ...r, desk: { ...r.desk, redirectUris: ['https://desk.example.com/auth/titan/field/callback'] } };
  };
  assert.throws(() => assertAppRegistrationStartup(good(), { build }), /redirect URI mismatch for desk/);
});

test('startup check fails when one application accepts another application callback', () => {
  const build = () => {
    const r = buildAppRegistration(good());
    return { ...r, desk: { ...r.desk, redirectUris: ['https://desk.example.com/auth/titan/desk/callback', 'https://field.example.com/auth/titan/field/callback'] } };
  };
  assert.throws(() => assertAppRegistrationStartup(good(), { build }), /redirect URI mismatch/);
});

test('startup check surfaces a bad mapping from the builder without echoing values', () => {
  assert.throws(() => assertAppRegistrationStartup(good({ TITAN_DESK_AUDIENCE: 'aud-field' })), /audiences must be distinct/);
});
