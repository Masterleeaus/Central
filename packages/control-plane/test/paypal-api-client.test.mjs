// PayPal REST client (issue #35, renewals): api base allow-list, id validation before any URL is built, OAuth2 token
// caching and expiry, 401 refresh, 404, failures, response size cap. No network: every response comes from a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PayPalApiClient, PayPalSubscriptionNotFoundError, ProviderUnavailableError, isAllowedPayPalApiBase, PAYPAL_SUBSCRIPTION_ID,
} from '../dist/index.js';
import { fakePayPalApi, subscriptionEvent } from './helpers/paypal-fixtures.mjs';

const BASE = 'https://api-m.sandbox.paypal.com';
const SUB = 'I-BW452GLLEP1G';
const CLIENT_ID = 'AYSq3RDGsmBLJE-otTkBtM-jBRd1TCQwFf9RGfwddNXWz0uFU9ztymylOhRS';
const SECRET = 'EGnHDxD_qRPdaLdZz8iCr8N7_MzF-YHPTkjs6NKYQvQSBngp4PTTVWkPZRbL';

function client(api, extra = {}) {
  return new PayPalApiClient({ apiBase: BASE, clientId: CLIENT_ID, clientSecret: SECRET, fetch: api.fetch, ...extra });
}

test('api base: only the live and sandbox REST hosts, exactly', () => {
  assert.equal(isAllowedPayPalApiBase('https://api-m.paypal.com'), true);
  assert.equal(isAllowedPayPalApiBase('https://api-m.sandbox.paypal.com'), true);
  for (const bad of ['https://api-m.paypal.com/', 'http://api-m.paypal.com', 'https://api.paypal.com', 'https://api-m.paypal.com.evil.example',
    'https://user@api-m.paypal.com', 'https://api-m.paypal.com:443', '', undefined, 7]) {
    assert.equal(isAllowedPayPalApiBase(bad), false, String(bad));
    assert.throws(() => new PayPalApiClient({ apiBase: bad, clientId: CLIENT_ID, clientSecret: SECRET, fetch: async () => {} }), /API base/);
  }
  assert.throws(() => new PayPalApiClient({ apiBase: BASE, clientId: 'has spaces', clientSecret: SECRET, fetch: async () => {} }), /client id/);
  assert.throws(() => new PayPalApiClient({ apiBase: BASE, clientId: CLIENT_ID, clientSecret: 'a:b', fetch: async () => {} }), (e) => /client secret/.test(e.message) && !e.message.includes('a:b'));
  assert.throws(() => new PayPalApiClient({ apiBase: BASE, clientId: CLIENT_ID, clientSecret: SECRET }), /fetch/);
});

test('a subscription id is checked before any URL is built', async () => {
  const api = fakePayPalApi();
  const c = client(api);
  for (const bad of ['I-', 'P-5ML4271244454362WXNWU5NQ', 'I-../../oauth2/token', 'I-abc?x=1', 'I-abc/def', `I-${'A'.repeat(65)}`, 'i-ABC', '', undefined]) {
    await assert.rejects(c.getSubscription(bad), TypeError, String(bad));
  }
  assert.equal(api.calls.length, 0, 'nothing was fetched');
  assert.equal(PAYPAL_SUBSCRIPTION_ID.test(`I-${'A'.repeat(64)}`), true);
});

test('token: client-credentials request, cached until shortly before expiry, then fetched again', async () => {
  let now = new Date('2026-12-01T00:00:00Z');
  const resource = subscriptionEvent().resource;
  const api = fakePayPalApi({ subscriptions: { [SUB]: resource }, expiresIn: 3600 });
  const c = client(api, { clock: () => now });
  assert.deepEqual(await c.getSubscription(SUB), resource);
  const [token, read] = api.calls;
  assert.equal(token.url, `${BASE}/v1/oauth2/token`);
  assert.equal(token.method, 'POST');
  assert.equal(token.body, 'grant_type=client_credentials');
  assert.equal(token.authorization, `Basic ${Buffer.from(`${CLIENT_ID}:${SECRET}`).toString('base64')}`);
  assert.equal(read.url, `${BASE}/v1/billing/subscriptions/${SUB}`);
  assert.equal(read.method, 'GET');
  assert.equal(read.authorization, 'Bearer A21AAtoken1');
  assert.ok(api.calls.every((call) => call.redirect === 'error' && call.hasSignal), 'no redirects, always a timeout');

  now = new Date(now.getTime() + 3_000_000); // 50 minutes: still before expiry minus the 5 minute margin
  await c.getSubscription(SUB);
  assert.equal(api.calls.filter((call) => call.url.endsWith('/oauth2/token')).length, 1, 'cached token reused');
  assert.equal(api.calls.at(-1).authorization, 'Bearer A21AAtoken1');

  now = new Date(now.getTime() + 300_000 + 1); // inside the margin
  await c.getSubscription(SUB);
  assert.equal(api.calls.filter((call) => call.url.endsWith('/oauth2/token')).length, 2, 'expired token replaced');
  assert.equal(api.calls.at(-1).authorization, 'Bearer A21AAtoken2');
});

test('token: concurrent reads share one token request; a 401 on the read refreshes the token once', async () => {
  const resource = subscriptionEvent().resource;
  const api = fakePayPalApi({ subscriptions: { [SUB]: resource } });
  const c = client(api);
  await Promise.all([c.getSubscription(SUB), c.getSubscription(SUB), c.getSubscription(SUB)]);
  assert.equal(api.calls.filter((call) => call.url.endsWith('/oauth2/token')).length, 1);

  let rejectNext = 1;
  const wrapped = {
    fetch: async (url, init) => {
      if (url.includes('/billing/subscriptions/') && rejectNext-- > 0) return { ok: false, status: 401, text: async () => '' };
      return api.fetch(url, init);
    },
  };
  const c2 = client(wrapped);
  assert.deepEqual(await c2.getSubscription(SUB), resource);
  const always401 = client({ fetch: async (url, init) => (url.includes('/billing/subscriptions/') ? { ok: false, status: 401, text: async () => '' } : api.fetch(url, init)) });
  await assert.rejects(always401.getSubscription(SUB), (e) => e instanceof ProviderUnavailableError && e.code === 'paypal_api_failed');
});

test('a secret loader is called for each new token, and its failure is unavailable without the value', async () => {
  let loads = 0;
  const api = fakePayPalApi({ subscriptions: { [SUB]: subscriptionEvent().resource } });
  const c = client(api, { clientSecret: async () => { loads++; return SECRET; } });
  await c.getSubscription(SUB);
  await c.getSubscription(SUB);
  assert.equal(loads, 1);
  const broken = client(api, { clientSecret: async () => { throw new Error(`ENOENT ${SECRET}`); } });
  await assert.rejects(broken.getSubscription(SUB), (e) => e instanceof ProviderUnavailableError && e.code === 'paypal_secret_unreadable' && !e.message.includes(SECRET));
  const bad = client(api, { clientSecret: () => 'x' });
  await assert.rejects(bad.getSubscription(SUB), (e) => e.code === 'paypal_secret_unreadable');
});

test('404 is not-found; network, token and server failures are unavailable; no token or body in any message', async () => {
  const missing = client(fakePayPalApi());
  await assert.rejects(missing.getSubscription('I-UNKNOWN1'), PayPalSubscriptionNotFoundError);

  await assert.rejects(client(fakePayPalApi({ failToken: true })).getSubscription(SUB), (e) => e instanceof ProviderUnavailableError && e.code === 'paypal_unreachable');
  await assert.rejects(client(fakePayPalApi({ failRead: true })).getSubscription(SUB), (e) => e.code === 'paypal_unreachable');
  const status = (code, body = '{}') => ({ fetch: async (url) => (url.endsWith('/oauth2/token')
    ? { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'A21AAsecret-token', expires_in: 100000 }) }
    : { ok: code < 300, status: code, text: async () => body }) });
  for (const code of [500, 503, 429, 403, 302]) {
    await assert.rejects(client(status(code)).getSubscription(SUB), (e) => e.code === 'paypal_api_failed' && !e.message.includes('A21AAsecret-token'), String(code));
  }
  await assert.rejects(client(status(200, 'not json')).getSubscription(SUB), (e) => e.code === 'paypal_api_failed');
  await assert.rejects(client(status(200, '[1]')).getSubscription(SUB), (e) => e.code === 'paypal_api_failed');
  const tokenStatus = (body, code = 200) => ({ fetch: async () => ({ ok: code === 200, status: code, text: async () => JSON.stringify(body) }) });
  for (const body of [{}, { access_token: 'tok en', expires_in: 10 }, { access_token: 'tok', expires_in: 0 }, { access_token: 'tok', expires_in: '9' }]) {
    await assert.rejects(client(tokenStatus(body)).getSubscription(SUB), (e) => e.code === 'paypal_token_failed', JSON.stringify(body));
  }
  await assert.rejects(client(tokenStatus({ error: 'invalid_client' }, 401)).getSubscription(SUB), (e) => e.code === 'paypal_token_failed');
});

test('a response over the size cap is refused, by declared length or while streaming', async () => {
  const big = JSON.stringify({ id: SUB, pad: 'x'.repeat(2000) });
  const tokenOk = { ok: true, status: 200, text: async () => JSON.stringify({ access_token: 'tok', expires_in: 100000 }) };
  const declared = { fetch: async (url) => (url.endsWith('/oauth2/token') ? tokenOk
    : { ok: true, status: 200, headers: { get: (h) => (h === 'content-length' ? String(big.length) : null) }, text: async () => { throw new Error('must not read'); } }) };
  await assert.rejects(client(declared, { maxBodyBytes: 1024 }).getSubscription(SUB), (e) => e.code === 'paypal_response_too_large');
  let cancelled = false;
  const streamed = { fetch: async (url) => (url.endsWith('/oauth2/token') ? tokenOk : {
    ok: true, status: 200, headers: { get: () => null },
    body: new ReadableStream({ pull(controller) { controller.enqueue(new TextEncoder().encode('x'.repeat(512))); }, cancel() { cancelled = true; } }),
    text: async () => { throw new Error('must not read'); },
  }) };
  await assert.rejects(client(streamed, { maxBodyBytes: 1024 }).getSubscription(SUB), (e) => e.code === 'paypal_response_too_large');
  assert.equal(cancelled, true, 'the stream is cancelled once over the cap');
  const plain = { fetch: async (url) => (url.endsWith('/oauth2/token') ? tokenOk : { ok: true, status: 200, text: async () => big }) };
  await assert.rejects(client(plain, { maxBodyBytes: 1024 }).getSubscription(SUB), (e) => e.code === 'paypal_response_too_large');
});
