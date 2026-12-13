import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createCentralOidcBrowserHandler } from '../src/central-oidc-browser.mjs';
import { createCentralSelectionHttp } from '../src/central-selection-http.mjs';
import { createCentralBrowserRouter } from '../src/central-browser-router.mjs';
import { createStateSealer } from '../src/oidc-state-crypto.mjs';
import {
  createCompanyHandback, readCompanyHandbackSettings, signCompanyChoice, verifyCompanyChoice,
  HANDBACK_COOKIE, HANDBACK_PARAM,
} from '../src/company-handback.mjs';

// Company hand-back (gap 2 of the product connection review, 2026-12-13): a person with several companies is sent from
// a product to Central's list and comes back to that product with the chosen company, in a token the product verifies.
const CENTRAL = 'https://titanzero.pro';
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const SECRET_SCHEDULED = 'a1'.repeat(32);
const SECRET_SORTED = 'b2'.repeat(32);
const DESTINATIONS = { sorted: 'https://app.sortedat.work/', supercharged: 'https://app.superchargedat.work/', lms: 'https://app.skilledat.work/', scheduled: 'https://app.scheduledat.work/' };
const RETURN_SCHEDULED = 'https://app.scheduledat.work/auth/titan/scheduled/start';
const ENV = { TITAN_CENTRAL_HANDBACK_ENABLED: '1', TITAN_CENTRAL_HANDBACK_SECRET_SCHEDULED: SECRET_SCHEDULED, TITAN_CENTRAL_HANDBACK_SECRET_SORTED: SECRET_SORTED };
const STATE = 'product-nonce-0123456789';
const sealer = createStateSealer({ key: randomBytes(32) });
const handbackFor = (env = ENV) => createCompanyHandback({ settings: readCompanyHandbackSettings(env, DESTINATIONS), sealer, issuer: CENTRAL });
const makeRes = () => ({ status: 0, headers: {}, body: null, writeHead(status, headers) { this.status = status; this.headers = headers; }, end(body) { this.body = body; } });
const cookiesOf = res => [].concat(res.headers['set-cookie'] ?? []);
const cookieValue = (res, name) => cookiesOf(res).map(c => c.split(';')[0]).find(c => c.startsWith(`${name}=`));
const verified = { subject: 'logto-user-1', issuer: 'https://auth.titanzero.io/oidc' };

function browser({ entries = [{ companyId: A, authorised: true }], handback = handbackFor(), selectionFlow } = {}) {
  return createCentralOidcBrowserHandler({
    oidcLogin: { async begin() { return { authorizationUrl: 'https://auth.titanzero.io/oidc/auth?state=abc' }; }, async complete() { return verified; } },
    sessions: { async issue() { return { cookie: `__Host-titan-central=${'Y'.repeat(43)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800` }; } },
    async listEligibleCompanies() { return entries; },
    async recheckCompany() { return true; },
    handback, selectionFlow, clientIp: () => `ip-${Math.random()}`,
  });
}
async function start(handler, query = `?return_to=${encodeURIComponent(RETURN_SCHEDULED)}&state=${STATE}`) {
  const res = makeRes();
  await handler({ method: 'GET', url: `/auth/central/start${query}`, headers: {} }, res);
  return res;
}
async function finish(handler, startRes) {
  const cookie = [cookieValue(startRes, '__Host-titan-central-oidc'), cookieValue(startRes, HANDBACK_COOKIE)].filter(Boolean).join('; ');
  const res = makeRes();
  await handler({ method: 'GET', url: '/auth/central/callback?state=s&code=c', headers: { cookie } }, res);
  return res;
}

test('settings: off by default; on needs a valid secret for a product with a launcher origin', () => {
  assert.equal(readCompanyHandbackSettings({}, DESTINATIONS), null);
  assert.equal(readCompanyHandbackSettings({ TITAN_CENTRAL_HANDBACK_ENABLED: '0', TITAN_CENTRAL_HANDBACK_SECRET_SCHEDULED: SECRET_SCHEDULED }, DESTINATIONS), null);
  assert.throws(() => readCompanyHandbackSettings({ TITAN_CENTRAL_HANDBACK_ENABLED: 'yes' }, DESTINATIONS), /TITAN_CENTRAL_HANDBACK_ENABLED/);
  assert.throws(() => readCompanyHandbackSettings({ TITAN_CENTRAL_HANDBACK_ENABLED: '1' }, DESTINATIONS), /needs at least one/);
  assert.throws(() => readCompanyHandbackSettings({ ...ENV, TITAN_CENTRAL_HANDBACK_SECRET_SCHEDULED: 'short' }, DESTINATIONS), /TITAN_CENTRAL_HANDBACK_SECRET_SCHEDULED must be 64/);
  assert.throws(() => readCompanyHandbackSettings({ ...ENV, TITAN_CENTRAL_HANDBACK_SECRET_SOLO: 'c3'.repeat(32) }, DESTINATIONS), /no launcher origin \(TITAN_CENTRAL_SOLO_ORIGIN\)/);
  assert.throws(() => readCompanyHandbackSettings({ ...ENV, TITAN_CENTRAL_HANDBACK_SECRET_SORTED: SECRET_SCHEDULED }, DESTINATIONS), /must be different/);
  const settings = readCompanyHandbackSettings(ENV, DESTINATIONS);
  assert.deepEqual(Object.keys(settings.products).sort(), ['scheduled', 'sorted']);
  assert.equal(settings.products.scheduled.returnTo, RETURN_SCHEDULED);
  assert.equal(settings.products.sorted.returnTo, 'https://app.sortedat.work/auth/titan/field/start');
});

test('one company: the product gets the person back with a signed choice it can verify', async () => {
  const handler = browser();
  const started = await start(handler);
  assert.equal(started.status, 303);
  assert.match(cookieValue(started, HANDBACK_COOKIE), /^__Host-titan-central-return=v1\./);
  assert.match(cookiesOf(started).find(c => c.startsWith(HANDBACK_COOKIE)), /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/);
  const done = await finish(handler, started);
  assert.equal(done.status, 303);
  const back = new URL(done.headers.location);
  assert.equal(`${back.origin}${back.pathname}`, RETURN_SCHEDULED);
  assert.deepEqual([...back.searchParams.keys()], [HANDBACK_PARAM]);
  const claims = verifyCompanyChoice(back.searchParams.get(HANDBACK_PARAM), { secret: SECRET_SCHEDULED, issuer: CENTRAL, product: 'scheduled', state: STATE });
  assert.equal(claims.sub, verified.subject);
  assert.equal(claims.organisation_id, A);
  assert.equal(claims.aud, 'scheduled');
  assert.equal(claims.exp - claims.iat, 300);
  // Central's own session is still issued, and the hand-back cookie is cleared.
  assert.ok(cookiesOf(done).some(c => c.startsWith('__Host-titan-central=Y')));
  assert.ok(cookiesOf(done).some(c => c === `${HANDBACK_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`));
  // Another product's secret, another product id, another state or a late check all fail.
  const token = back.searchParams.get(HANDBACK_PARAM);
  assert.equal(verifyCompanyChoice(token, { secret: SECRET_SORTED, issuer: CENTRAL, product: 'scheduled', state: STATE }), null);
  assert.equal(verifyCompanyChoice(token, { secret: SECRET_SCHEDULED, issuer: CENTRAL, product: 'sorted', state: STATE }), null);
  assert.equal(verifyCompanyChoice(token, { secret: SECRET_SCHEDULED, issuer: CENTRAL, product: 'scheduled', state: 'other-nonce-0123456789' }), null);
  assert.equal(verifyCompanyChoice(token, { secret: SECRET_SCHEDULED, issuer: CENTRAL, product: 'scheduled', state: STATE, now: Date.now() + 301_000 }), null);
  const [h, p, s] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), organisation_id: B })).toString('base64url');
  assert.equal(verifyCompanyChoice(`${h}.${forged}.${s}`, { secret: SECRET_SCHEDULED, issuer: CENTRAL, product: 'scheduled', state: STATE }), null);
});

test('several companies: the choice on the list is handed back to the product', async () => {
  const handback = handbackFor();
  const states = new Map();
  const selectionFlow = createCentralSelectionHttp({
    selectionStore: { async save(k, v) { states.set(k, v); }, async consume(k) { const v = states.get(k); states.delete(k); return v ?? null; } },
    origin: CENTRAL, handback, listOrganisations: async () => [{ id: A, name: 'Alpha' }, { id: B, name: 'Bravo' }], recheckCompany: async () => true,
    sessions: { async issue() { return { cookie: `__Host-titan-central=${'Z'.repeat(43)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=28800` }; } },
  });
  const handler = browser({ entries: [{ companyId: A, authorised: true }, { companyId: B, authorised: true }], handback, selectionFlow });
  const started = await start(handler);
  const listPage = await finish(handler, started);
  assert.equal(listPage.status, 200);
  const state = /name="state" value="([^"]+)"/.exec(listPage.body)[1];
  const cookie = [cookieValue(started, '__Host-titan-central-oidc'), cookieValue(started, HANDBACK_COOKIE)].join('; ');
  const res = makeRes();
  await handler({ method: 'POST', url: '/auth/central/select', headers: { origin: CENTRAL, cookie, 'content-type': 'application/x-www-form-urlencoded' },
    async *[Symbol.asyncIterator]() { yield Buffer.from(`state=${state}&organisation_id=${B}`); } }, res);
  assert.equal(res.status, 303);
  const back = new URL(res.headers.location);
  const claims = verifyCompanyChoice(back.searchParams.get(HANDBACK_PARAM), { secret: SECRET_SCHEDULED, issuer: CENTRAL, product: 'scheduled', state: STATE });
  assert.equal(claims.organisation_id, B);
  assert.ok(cookiesOf(res).some(c => c.startsWith(`${HANDBACK_COOKIE}=;`)));
});

test('return_to must be a registered product start URL; anything else is refused before sign-in', async () => {
  const handler = browser();
  for (const query of [
    `?return_to=${encodeURIComponent('https://evil.example/auth/titan/scheduled/start')}`,
    `?return_to=${encodeURIComponent('https://app.scheduledat.work/auth/titan/scheduled/callback')}`,
    `?return_to=${encodeURIComponent(`${RETURN_SCHEDULED}?next=/x`)}`,
    `?return_to=${encodeURIComponent('https://app.skilledat.work/auth/titan/academy/start')}`, // Skilled has no secret here
    `?return_to=${encodeURIComponent(RETURN_SCHEDULED)}&return_to=${encodeURIComponent(RETURN_SCHEDULED)}`,
    `?return_to=${encodeURIComponent(RETURN_SCHEDULED)}&state=short`,
    `?return_to=${encodeURIComponent(RETURN_SCHEDULED)}&organisation_id=${A}`,
    '?state=only-a-state-0123456789', '?&',
  ]) {
    const res = await start(handler, query);
    assert.equal(res.status, 400, query);
    assert.deepEqual(JSON.parse(res.body), { error: 'unexpected_login_parameters' });
  }
  // Without the hand-back, any query is refused, as before.
  const off = await start(browser({ handback: null }));
  assert.equal(off.status, 400);
});

test('no hand-back request, a stale or foreign cookie: the person lands on the launcher as before', async () => {
  const handler = browser();
  const plain = await start(handler, '');
  assert.equal(plain.status, 303);
  assert.ok(cookiesOf(plain).some(c => c.startsWith(`${HANDBACK_COOKIE}=;`)), 'a plain start clears an older request');
  assert.equal((await finish(handler, plain)).headers.location, '/central');
  // A hand-back cookie from another sign-in (another browser binding) does not open.
  const first = await start(handler);
  const second = await start(handler);
  const mixed = makeRes();
  await handler({ method: 'GET', url: '/auth/central/callback?state=s&code=c',
    headers: { cookie: [cookieValue(second, '__Host-titan-central-oidc'), cookieValue(first, HANDBACK_COOKIE)].join('; ') } }, mixed);
  assert.equal(mixed.headers.location, '/central');
  // An expired request is ignored.
  let now = Date.now();
  const clocked = createCompanyHandback({ settings: readCompanyHandbackSettings(ENV, DESTINATIONS), sealer, issuer: CENTRAL, clock: () => now });
  const req = { headers: { cookie: clocked.startCookie({ product: 'scheduled', state: null }, 'b'.repeat(43)).split(';')[0] } };
  assert.match(clocked.location(req, { browserBinding: 'b'.repeat(43), subject: 's', organisationId: A }), /^https:\/\/app\.scheduledat\.work\/auth\/titan\/scheduled\/start\?central_company=/);
  now += 601_000;
  assert.equal(clocked.location(req, { browserBinding: 'b'.repeat(43), subject: 's', organisationId: A }), null);
});

test('a token without state verifies only when the product expects none', () => {
  const token = signCompanyChoice({ secret: SECRET_SORTED, issuer: CENTRAL, product: 'sorted', subject: 'u', organisationId: A });
  assert.ok(verifyCompanyChoice(token, { secret: SECRET_SORTED, issuer: CENTRAL, product: 'sorted' }));
  assert.equal(verifyCompanyChoice(token, { secret: SECRET_SORTED, issuer: CENTRAL, product: 'sorted', state: STATE }), null);
  assert.equal(verifyCompanyChoice(token, { secret: SECRET_SORTED, issuer: 'https://other.example', product: 'sorted' }), null);
  assert.equal(verifyCompanyChoice('a.b', { secret: SECRET_SORTED, issuer: CENTRAL, product: 'sorted' }), null);
});

test('the browser router turns the hand-back on only with TITAN_CENTRAL_HANDBACK_ENABLED=1 and refuses a bad secret', () => {
  const env = {
    TITAN_CENTRAL_BROWSER_ENABLED: '1', TITAN_CENTRAL_BROWSER_ORIGIN: CENTRAL, TITAN_CENTRAL_BROWSER_REDIRECT_URI: `${CENTRAL}/auth/central/callback`,
    TITAN_OIDC_ISSUER: 'https://auth.titanzero.io/oidc', TITAN_OIDC_JWKS_URI: 'https://auth.titanzero.io/oidc/jwks', TITAN_CENTRAL_BROWSER_CLIENT_ID: 'c',
    TITAN_CENTRAL_BROWSER_CLIENT_SECRET: 's', TITAN_OIDC_STATE_KEY: randomBytes(32).toString('base64'),
    TITAN_CENTRAL_SORTED_ORIGIN: DESTINATIONS.sorted, TITAN_CENTRAL_SUPERCHARGED_ORIGIN: DESTINATIONS.supercharged, TITAN_CENTRAL_LMS_ORIGIN: DESTINATIONS.lms,
    TITAN_CENTRAL_SCHEDULED_ORIGIN: DESTINATIONS.scheduled,
  };
  const base = { pool: { connect: async () => ({}) }, getCompanyName: async () => 'Co', verifyIdToken: async () => ({}) };
  assert.ok(createCentralBrowserRouter({ env, ...base }));
  assert.ok(createCentralBrowserRouter({ env: { ...env, ...ENV }, ...base }));
  assert.throws(() => createCentralBrowserRouter({ env: { ...env, TITAN_CENTRAL_HANDBACK_ENABLED: '1' }, ...base }), /needs at least one/);
  assert.throws(() => createCentralBrowserRouter({ env: { ...env, ...ENV, TITAN_CENTRAL_HANDBACK_SECRET_SORTED: 'X'.repeat(64) }, ...base }), /TITAN_CENTRAL_HANDBACK_SECRET_SORTED/);
});
