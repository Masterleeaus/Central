import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAppRegistration, redirectCheckFor } from '../src/app-registration-config.mjs';
import { createOidcLogin, TitanOidcLoginError, REDIRECT_NOT_REGISTERED } from '../src/oidc-login.mjs';
import { createOidcHttpAdapter } from '../src/oidc-http-adapter.mjs';

// Issue #33: the login start path must send only the application's registered callback, and refuse anything else.
const ENV = {
  TITAN_FIELD_AUDIENCE: 'aud-field', TITAN_DESK_AUDIENCE: 'aud-desk', TITAN_ACADEMY_AUDIENCE: 'aud-academy',
  TITAN_FIELD_ORIGIN: 'https://field.example.com', TITAN_DESK_ORIGIN: 'https://desk.example.com', TITAN_ACADEMY_ORIGIN: 'https://academy.example.com',
};
const registry = buildAppRegistration(ENV);
const DESK_CALLBACK = 'https://desk.example.com/auth/titan/desk/callback';
const binding = 'b'.repeat(43);
const ISSUER = 'https://id.example';
const metadata = { issuer: ISSUER, authorization_endpoint: `${ISSUER}/oidc/auth`, token_endpoint: `${ISSUER}/oidc/token` };

function loginFor(redirectUri, overrides = {}) {
  const counts = { fetch: 0, save: 0 };
  const login = createOidcLogin({
    issuer: ISSUER, clientId: 'desk-client', clientSecret: 'secret', redirectUri,
    redirectCheck: redirectCheckFor(registry, 'desk'),
    loginStore: { save: async () => { counts.save++; }, consume: async () => null },
    fetcher: async () => { counts.fetch++; return { ok: true, redirected: false, json: async () => metadata, text: async () => JSON.stringify(metadata) }; },
    verifyIdToken: async () => ({}),
    ...overrides,
  });
  return { login, counts };
}

test('valid: the exact registered callback is accepted and sent as redirect_uri', async () => {
  const { login } = loginFor(DESK_CALLBACK);
  const { authorizationUrl } = await login.begin({ browserBinding: binding });
  assert.equal(new URL(authorizationUrl).searchParams.get('redirect_uri'), DESK_CALLBACK);
});

test('foreign origin: a callback on another host is refused before any request is built', () => {
  assert.throws(() => loginFor('https://evil.example.com/auth/titan/desk/callback'), /redirect URI not registered/);
});

test('foreign application: another application callback on the same origin is refused', () => {
  assert.throws(() => loginFor('https://desk.example.com/auth/titan/field/callback'), /redirect URI not registered/);
});

test('missing: no redirect URI is refused at construction', () => {
  assert.throws(() => loginFor(undefined), /missing OIDC URL/);
});

test('missing: a login without a redirect check does not start', () => {
  assert.throws(() => createOidcLogin({
    issuer: ISSUER, clientId: 'desk-client', clientSecret: 'secret', redirectUri: DESK_CALLBACK,
    loginStore: { save: async () => {}, consume: async () => null }, verifyIdToken: async () => ({}),
  }), /redirect URI check required/);
});

test('begin refuses with a clear code and sends nothing when the check no longer accepts the callback', async () => {
  let allowed = true;
  const { login, counts } = loginFor(DESK_CALLBACK, { redirectCheck: (uri) => (allowed ? redirectCheckFor(registry, 'desk')(uri) : { ok: false, reason: 'redirect_uri_mismatch' }) });
  allowed = false;
  await assert.rejects(login.begin({ browserBinding: binding }), (error) => {
    assert.ok(error instanceof TitanOidcLoginError);
    assert.equal(error.message, REDIRECT_NOT_REGISTERED);
    return true;
  });
  assert.equal(counts.fetch, 0, 'no discovery request');
  assert.equal(counts.save, 0, 'no state stored');
});

test('start route answers 500 with the redirect error code and no authorization redirect', async () => {
  const res = { status: null, headers: null, body: '', writeHead(s, h) { this.status = s; this.headers = h; }, end(b = '') { this.body = b; } };
  const adapter = createOidcHttpAdapter({
    applicationId: 'desk', afterLogin: '/workspace',
    oidcLogin: {
      async begin() { throw new TitanOidcLoginError(REDIRECT_NOT_REGISTERED); },
      async complete() { throw new Error('not reached'); },
    },
    resolveLocalIdentity: async () => ({ authorised: false }),
    establishSession: async () => '',
  });
  const handled = await adapter({ url: '/auth/titan/desk/start', method: 'GET', headers: {} }, res);
  assert.equal(handled, true);
  assert.equal(res.status, 500);
  assert.equal(res.headers.location, undefined);
  assert.deepEqual(JSON.parse(res.body), { error: REDIRECT_NOT_REGISTERED });
});
