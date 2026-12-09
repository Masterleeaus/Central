import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createSessionExchangeResolver } from '../src/session-exchange.mjs';
import { noSessionResolver, selectSessionResolver } from '../src/server.mjs';
import { createLauncherSessionExchange } from '../../control-api/src/launcher-session-exchange.mjs';
import { CENTRAL, SESSION, ALLOW, DENY, fakeCentral, startLauncher, startMockCentral, testConfig } from './helpers.mjs';

const COOKIE = 'launcher_sid=browser-only-cookie-value';
const TOKEN = 'token-abc123-fixture-0123456789';

async function get(origin, path, options = {}) {
  const res = await fetch(`${origin}${path}`, { redirect: 'manual', ...options });
  return { status: res.status, text: await res.text() };
}

test('the stub resolver is used unless sessionExchange is true, and makes no request', async () => {
  const calls = [];
  const fetchImpl = async (url) => { calls.push(String(url)); return new Response('{}', { status: 200 }); };
  const off = selectSessionResolver(testConfig(), fetchImpl);
  assert.equal(off, noSessionResolver);
  assert.equal(await off({ headers: { cookie: COOKIE } }), null);
  assert.equal(calls.length, 0);

  const on = selectSessionResolver(testConfig({ sessionExchange: true }), fetchImpl);
  assert.notEqual(on, noSessionResolver);
  await on({ headers: { cookie: COOKIE } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0], `${CENTRAL}/v1/launcher/session`);
});

/**
 * Contract: the real Central exchange handler (control-api) served over HTTP, with a fake loader that only accepts
 * one launcher cookie. The launcher resolver and launcher page run against it, and Central access checks are fakes.
 */
async function centralExchangeServer(loadSession) {
  const handler = createLauncherSessionExchange({ loadSession });
  const server = createServer(async (req, res) => {
    if (!(await handler(req, res))) { res.writeHead(404); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function launcherWithExchange({ loadSession, decisions }) {
  const exchange = await centralExchangeServer(loadSession);
  const central = fakeCentral(decisions ?? { field: ALLOW, desk: DENY, academy: DENY });
  const config = testConfig({ sessionExchange: true });
  const resolveSession = createSessionExchangeResolver({ centralOrigin: exchange.origin, timeoutMs: 2000, fetchImpl: globalThis.fetch });
  const launcher = await startLauncher({ config, resolveSession, fetchImpl: central.fetchImpl });
  return {
    ...launcher,
    calls: central.calls,
    close: async () => { await launcher.close(); await exchange.close(); },
  };
}

test('a signed-in browser cookie yields the product list, and the token stays off the page', async () => {
  const loadCookies = [];
  const loadSession = async (req) => {
    loadCookies.push(req.headers.cookie);
    return req.headers.cookie === COOKIE ? { organisationId: SESSION.organisationId, accessToken: TOKEN, companyName: 'Acme Cleaning' } : null;
  };
  const h = await launcherWithExchange({ loadSession });
  try {
    const res = await get(h.origin, '/', { headers: { cookie: COOKIE } });
    assert.equal(res.status, 200);
    assert.deepEqual(loadCookies, [COOKIE]);
    assert.match(res.text, /Acme Cleaning/);
    assert.match(res.text, /Open Sorted/);
    assert.equal(res.text.includes(TOKEN), false);
    assert.equal(h.calls.length, 3, 'one access check per product');
    assert.ok(h.calls.every((c) => JSON.stringify(c.init.headers).includes(TOKEN)), 'access checks carry the bearer token');
  } finally {
    await h.close();
  }
});

test('no cookie or a rejected cookie shows the signed-out page and makes no access checks', async () => {
  const h = await launcherWithExchange({ loadSession: async (req) => (req.headers.cookie === COOKIE ? SESSION : null) });
  try {
    const none = await get(h.origin, '/');
    assert.equal(none.status, 200);
    assert.match(none.text, new RegExp(`${CENTRAL}/auth/titan/desk/start`));
    assert.equal(none.text.includes('Open Sorted'), false);

    const wrong = await get(h.origin, '/', { headers: { cookie: 'launcher_sid=other' } });
    assert.equal(wrong.status, 200);
    assert.equal(wrong.text.includes('Open Sorted'), false);
    assert.equal(h.calls.length, 0);
  } finally {
    await h.close();
  }
});

test('an exchange outage shows the signed-out page, not a crash', async () => {
  const exchange = await startMockCentral((req, res) => { res.writeHead(503); res.end(); });
  const central = fakeCentral({});
  const config = testConfig({ sessionExchange: true });
  const resolveSession = createSessionExchangeResolver({ centralOrigin: exchange.origin, timeoutMs: 2000 });
  const launcher = await startLauncher({ config, resolveSession, fetchImpl: central.fetchImpl });
  try {
    const res = await get(launcher.origin, '/', { headers: { cookie: COOKIE } });
    assert.equal(res.status, 200);
    assert.equal(res.text.includes('Open Sorted'), false);
    assert.equal(central.calls.length, 0);
  } finally {
    await launcher.close();
    await exchange.close();
  }
});

test('the signed-out launcher page has no local password form and signs in only through Central', async () => {
  const h = await launcherWithExchange({ loadSession: async () => null });
  try {
    const res = await get(h.origin, '/');
    assert.equal(res.status, 200);
    assert.equal(/<form\b/i.test(res.text), false);
    assert.equal(/type=["']?password/i.test(res.text), false);
    const hrefs = [...res.text.matchAll(/href="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(hrefs.length > 0);
    assert.ok(hrefs.every((href) => href.startsWith(`${CENTRAL}/auth/titan/`)), JSON.stringify(hrefs));
  } finally {
    await h.close();
  }
});
