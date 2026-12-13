import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash, createHmac } from 'node:crypto';
import { createFrontDeskHandler, createMemoryFrontDeskStore, mintPairingCode, provisionSiteSecret, PAIR_PATH, ENTITLEMENTS_PATH, FRONT_DESK_PLAN_LEVELS } from '../src/front-desk-pairing.mjs';
import { PLAN_CATALOGUE } from '../../../packages/control-plane/dist/plan-catalogue.js';
import { frontDeskPlanLevelForSnapshot } from '../../../packages/control-plane/dist/subscription-model.js';

const COMPANY_A = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const COMPANY_B = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const SITE = 'site-one';
const NOW = Date.parse('2026-06-01T10:00:00.000Z');
const TS = String(Math.floor(NOW / 1000));
const NONCE = 'c'.repeat(32);
const FEATURE = 'https://superchargedat.work/api/ai';
const OPERATIONS = ['chat', 'bookings'];
const LIFETIME = 600;
const sha = (v) => createHash('sha256').update(v).digest('hex');
/** Operator's secret store for the signing step. The pairing store keeps only the hash. Filled by provision() below. */
const vault = new Map();
const secretForSite = async (siteId) => vault.get(siteId) ?? null;

function harness({ ipLimit, siteLimit, now = () => NOW, logs = [], signing } = {}) {
  const store = createMemoryFrontDeskStore();
  const handler = createFrontDeskHandler({
    store, featureEndpoint: FEATURE, clock: now, logger: (event, fields) => logs.push({ event, ...fields }),
    signing: signing === undefined ? { operations: OPERATIONS, secretForSite, lifetimeSeconds: LIFETIME } : signing,
    ...(ipLimit ? { ipLimit } : {}), ...(siteLimit ? { siteLimit } : {}),
  });
  const call = async ({ method = 'POST', url = PAIR_PATH, headers = {}, body = null, ip = '203.0.113.7' } = {}) => {
    const req = {
      method, url, headers: {
        'x-tzfd-contract': url === ENTITLEMENTS_PATH ? 'tzfd-entitlements/1' : 'central-pairing/1', 'x-tzfd-site': SITE,
        'x-tzfd-timestamp': TS, 'x-tzfd-nonce': NONCE, 'content-type': 'application/json', ...headers,
      },
      socket: { remoteAddress: ip },
    };
    // Pairing bodies carry the same nonce as the header unless a test sends a mismatch on purpose.
    const sentBody = body && typeof body === 'object' && 'code' in body && !('nonce' in body) ? { ...body, nonce: req.headers['x-tzfd-nonce'] } : body;
    const payload = sentBody === null ? [] : [Buffer.from(typeof sentBody === 'string' ? sentBody : JSON.stringify(sentBody))];
    req[Symbol.asyncIterator] = () => Readable.from(payload)[Symbol.asyncIterator]();
    const out = { status: null, headers: {}, text: '' };
    const res = {
      headersSent: false,
      writeHead(status, headers) { out.status = status; out.headers = headers; this.headersSent = true; },
      end(text) { out.text = text ?? ''; },
    };
    const handled = await handler(req, res);
    assert.equal(handled, true);
    out.json = out.text ? JSON.parse(out.text) : null;
    return out;
  };
  return { store, call, logs };
}

const pairBody = (code, site = SITE) => ({ contract: 'central-pairing/1', site, code });

/** Operator step: provisions a site for a company and returns the secret the operator would enter in the site's secret store. */
const provision = async (store, organisationId = COMPANY_A, siteId = SITE) => {
  const secret = await provisionSiteSecret({ store, siteId, organisationId });
  vault.set(siteId, secret);
  return secret;
};

async function mint(store, organisationId = COMPANY_A) {
  return mintPairingCode({ store, organisationId, nowMs: NOW, createCode: () => `code-${organisationId.slice(0, 8)}-${Math.random().toString(36).slice(2, 12)}-xyz` });
}

test('a successful pairing returns the eight signed fields with a signature the plugin can verify, and no secret', async () => {
  const { store, call, logs } = harness();
  const secret = await provision(store);
  const code = await mint(store);
  const res = await call({ body: pairBody(code) });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json).sort(), ['company_uuid', 'contract', 'expires_at', 'feature_endpoint', 'issued_at', 'nonce', 'operations', 'site']);
  assert.equal(res.json.contract, 'central-pairing/1');
  assert.equal(res.json.site, SITE);
  assert.equal(res.json.company_uuid, COMPANY_A);
  assert.deepEqual(res.json.operations, OPERATIONS);
  assert.equal(res.json.nonce, NONCE);
  assert.equal(res.json.issued_at, Number(TS));
  assert.equal(res.json.expires_at, Number(TS) + LIFETIME);
  assert.equal(res.json.feature_endpoint, FEATURE);
  // Body, headers and logs never carry the per-site secret.
  assert.ok(!res.text.includes(secret));
  assert.ok(!JSON.stringify(res.headers).includes(secret));
  assert.equal(res.headers['X-TZFD-Timestamp'], TS);
  assert.equal(res.headers['X-TZFD-Nonce'], NONCE);
  // Verify the signature the way the plugin does: HMAC over "<timestamp>.<nonce>.<raw body>".
  const expected = `sha256=${createHmac('sha256', secret).update(`${TS}.${NONCE}.${res.text}`, 'utf8').digest('hex')}`;
  assert.equal(res.headers['X-TZFD-Signature'], expected);
  assert.match(res.headers['X-TZFD-Signature'], /^sha256=[0-9a-f]{64}$/);
  // Logs never carry the code or the secret.
  const logged = JSON.stringify(logs);
  assert.ok(!logged.includes(code));
  assert.ok(!logged.includes(secret));
  assert.ok(!logged.includes(res.headers['X-TZFD-Signature']));
  // The stored row keeps the operator's secret hash, and the site is now active.
  const stored = await store.findSite(SITE);
  assert.equal(stored.status, 'active');
  assert.equal(stored.secretSha256, sha(secret));
});

test('a used, expired, unknown or malformed code is refused', async () => {
  const { store, call } = harness();
  await provision(store);
  const code = await mint(store);
  assert.equal((await call({ body: pairBody(code) })).status, 200);
  assert.equal((await call({ body: pairBody(code), headers: { 'x-tzfd-nonce': 'd'.repeat(32) } })).status, 403, 'reuse');
  assert.equal((await call({ body: pairBody('unknown-code-0123456789'), headers: { 'x-tzfd-nonce': 'e'.repeat(32) } })).status, 403, 'unknown');
  const expired = await mintPairingCode({ store, organisationId: COMPANY_A, nowMs: NOW - 3_600_000, ttlSeconds: 60, createCode: () => 'expired-code-0123456789' });
  assert.equal((await call({ body: pairBody(expired), headers: { 'x-tzfd-nonce': 'f'.repeat(32) } })).status, 403, 'expired');
  assert.equal((await call({ body: pairBody('short') })).status, 400, 'malformed');
});

test('a site the operator has not provisioned is refused and nothing is created', async () => {
  const { store, call } = harness();
  const code = await mint(store);
  const res = await call({ body: pairBody(code) });
  assert.equal(res.status, 403);
  assert.equal(await store.findSite(SITE), null);
});

test('a code presented for a different site than the one in the body is refused', async () => {
  const { store, call } = harness();
  await provision(store);
  const code = await mint(store);
  const res = await call({ body: pairBody(code, 'site-two'), headers: { 'x-tzfd-site': SITE } });
  assert.equal(res.status, 400);
  assert.equal(res.json.reason, 'fields');
  assert.equal((await store.findSite(SITE)).status, 'provisioned');
});

test('a site provisioned for one company refuses a code for another and keeps its binding', async () => {
  const { store, call } = harness();
  await provision(store, COMPANY_A);
  const other = await mint(store, COMPANY_B);
  const before = await store.findSite(SITE);
  const res = await call({ body: pairBody(other) });
  assert.equal(res.status, 409);
  assert.equal(res.json.error, 'company_change_required');
  assert.deepEqual(await store.findSite(SITE), before);
});

test('re-pairing the same company keeps the provisioned secret, so the entitlement endpoint still accepts it', async () => {
  const { store, call } = harness();
  const secret = await provision(store);
  assert.equal((await call({ body: pairBody(await mint(store)) })).status, 200);
  const second = await call({ body: pairBody(await mint(store)), headers: { 'x-tzfd-nonce': 'b'.repeat(32) } });
  assert.equal(second.status, 200);
  assert.equal((await store.findSite(SITE)).secretSha256, sha(secret));
  const ent = await call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { authorization: `Bearer ${secret}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': '7'.repeat(32) } });
  assert.equal(ent.status, 200);
});

test('provisioning returns a secret once and refuses to provision the same site again', async () => {
  const { store } = harness();
  const secret = await provision(store);
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(await store.findSite(SITE)).includes(secret), 'only the hash is stored');
  await assert.rejects(() => provision(store), /already provisioned/);
  await assert.rejects(() => provisionSiteSecret({ store, siteId: 'bad site id', organisationId: COMPANY_A }), /invalid site id/);
  await assert.rejects(() => provisionSiteSecret({ store, siteId: 'site-x', organisationId: 'not-a-uuid' }), /company id/);
});

test('replayed nonces, stale timestamps, wrong contracts and bad nonces are refused', async () => {
  const { store, call } = harness();
  await provision(store);
  const code = await mint(store);
  assert.equal((await call({ body: pairBody(code), headers: { 'x-tzfd-contract': 'central-pairing/2' } })).status, 400, 'contract');
  assert.equal((await call({ body: pairBody(code), headers: { 'x-tzfd-timestamp': String(Math.floor(NOW / 1000) - 400) } })).status, 400, 'stale');
  assert.equal((await call({ body: pairBody(code), headers: { 'x-tzfd-nonce': 'NOT-HEX' } })).status, 400, 'nonce');
  const first = await mint(store);
  assert.equal((await call({ body: pairBody(first) })).status, 200);
  const second = await mint(store);
  assert.equal((await call({ body: pairBody(second) })).status, 409, 'same nonce again');
});

test('extra fields, bad content type, oversize bodies, and the wrong method are refused', async () => {
  const { store, call } = harness();
  await provision(store);
  const code = await mint(store);
  assert.equal((await call({ body: { ...pairBody(code), secret: 'injected' } })).status, 400);
  assert.equal((await call({ body: pairBody(code), headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await call({ body: 'x'.repeat(5000) })).status, 413);
  assert.equal((await call({ method: 'GET', body: null })).status, 405);
  assert.equal((await call({ body: 'not json' })).status, 400);
});

test('the entitlement endpoint needs the provisioned secret and returns the plan level of that site only', async () => {
  const { store, call } = harness();
  const secret = await provision(store);
  const get = (headers) => call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { 'x-tzfd-site': SITE, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': '1'.repeat(32), ...headers } });
  assert.equal((await get({ authorization: `Bearer ${secret}` })).status, 401, 'not paired yet');
  assert.equal((await call({ body: pairBody(await mint(store)) })).status, 200);
  assert.equal((await get({})).status, 401, 'no secret');
  assert.equal((await get({ authorization: `Bearer ${'0'.repeat(64)}` })).status, 401, 'wrong secret');
  const free = await get({ authorization: `Bearer ${secret}`, 'x-tzfd-nonce': '8'.repeat(32) });
  assert.equal(free.status, 200);
  assert.deepEqual(free.json, { contract: 'tzfd-entitlements/1', site: SITE, plan_level: 'free' });
  store.setPlanLevel(SITE, 'agent_team');
  const agent = await get({ authorization: `Bearer ${secret}`, 'x-tzfd-nonce': '2'.repeat(32) });
  assert.equal(agent.json.plan_level, 'agent_team');
  const otherSite = await get({ authorization: `Bearer ${secret}`, 'x-tzfd-site': 'site-two', 'x-tzfd-nonce': '3'.repeat(32) });
  assert.equal(otherSite.status, 401, 'a secret is valid for its own site only');
});

test('each Front Desk plan maps to a plan level the entitlement endpoint returns, and back to free when access ends', async () => {
  // Owner plans 2026-12-13. Billing does not write plan_level yet (docs/SUBSCRIPTIONS.md); setPlanLevel stands in for it.
  const roomy = { limit: 100, windowMs: 60_000 };
  const { store, call } = harness({ ipLimit: roomy, siteLimit: roomy });
  const secret = await provision(store);
  assert.equal((await call({ body: pairBody(await mint(store)) })).status, 200);
  const frontDeskPlans = Object.keys(PLAN_CATALOGUE.plans).filter(id => id.startsWith('frontdesk_'));
  assert.equal(frontDeskPlans.length, 6);
  let n = 0;
  const get = async () => (await call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { authorization: `Bearer ${secret}`, 'x-tzfd-nonce': (++n).toString(16).padStart(32, 'a') } })).json;
  for (const planId of frontDeskPlans) {
    const paid = frontDeskPlanLevelForSnapshot({ state: 'active', planId, addOnIds: [], periodEndsAt: '2027-01-01T00:00:00.000Z' }, PLAN_CATALOGUE);
    assert.ok(FRONT_DESK_PLAN_LEVELS.includes(paid.planLevel), planId);
    assert.equal(paid.planLevel, planId.startsWith('frontdesk_agent_team_') ? 'agent_team' : 'assistant');
    store.setPlanLevel(SITE, paid.planLevel);
    assert.deepEqual(await get(), { contract: 'tzfd-entitlements/1', site: SITE, plan_level: paid.planLevel }, planId);
    const ended = frontDeskPlanLevelForSnapshot({ state: 'expired', planId, addOnIds: [] }, PLAN_CATALOGUE);
    store.setPlanLevel(SITE, ended.planLevel);
    assert.equal((await get()).plan_level, 'free', `${planId} cancelled returns the site to the free plugin`);
  }
});

test('requests over the per-address limit are refused with 429', async () => {
  const { store, call } = harness({ ipLimit: { limit: 2, windowMs: 60_000 } });
  await provision(store);
  const code = await mint(store);
  await call({ body: pairBody(code) });
  await call({ body: pairBody('x'.repeat(20)), headers: { 'x-tzfd-nonce': '4'.repeat(32) } });
  const third = await call({ body: pairBody('y'.repeat(20)), headers: { 'x-tzfd-nonce': '5'.repeat(32) } });
  assert.equal(third.status, 429);
});

test('a pairing body whose nonce differs from the header is refused', async () => {
  const { store, call } = harness();
  await provision(store);
  const code = await mint(store);
  assert.equal((await call({ body: { ...pairBody(code), nonce: 'd'.repeat(32) } })).status, 400);
});

test('without configured operations the route refuses to sign: 503, no code is used, the site is unchanged', async () => {
  const secret = 'a'.repeat(64);
  const cases = [
    ['no signing config', null],
    ['empty operations', { operations: [], secretForSite: async () => secret, lifetimeSeconds: LIFETIME }],
    ['no operations', { secretForSite: async () => secret, lifetimeSeconds: LIFETIME }],
    ['no secret lookup', { operations: OPERATIONS, lifetimeSeconds: LIFETIME }],
  ];
  for (const [name, signing] of cases) {
    const { store, call } = harness({ signing });
    await provision(store);
    const code = await mint(store);
    const before = await store.findSite(SITE);
    const res = await call({ body: pairBody(code) });
    assert.equal(res.status, 503, name);
    assert.equal(res.json.reason, 'signing_not_configured', name);
    assert.ok(!res.text.includes(secret), name);
    assert.equal((await store.findPairingCode(sha(code))).consumed, false, `${name}: code not consumed`);
    assert.deepEqual(await store.findSite(SITE), before, name);
  }
});

test('a secret that does not match the stored hash is refused before anything is signed or consumed', async () => {
  const { store, call } = harness({ signing: { operations: OPERATIONS, secretForSite: async () => 'b'.repeat(64), lifetimeSeconds: LIFETIME } });
  await provision(store);
  const code = await mint(store);
  const res = await call({ body: pairBody(code) });
  assert.equal(res.status, 503);
  assert.equal(res.json.reason, 'secret_unavailable');
  assert.equal((await store.findPairingCode(sha(code))).consumed, false);
  assert.equal((await store.findSite(SITE)).status, 'provisioned');
});

test('a signing lifetime outside the plugin limit is refused when the handler is built', () => {
  const store = createMemoryFrontDeskStore();
  const signing = { operations: OPERATIONS, secretForSite, lifetimeSeconds: 3601 };
  assert.throws(() => createFrontDeskHandler({ store, featureEndpoint: FEATURE, signing }), /lifetime/);
});

test('a feature endpoint that is not https is refused when the handler is built', () => {
  const store = createMemoryFrontDeskStore();
  assert.throws(() => createFrontDeskHandler({ store, featureEndpoint: 'http://superchargedat.work/api' }), /https feature endpoint/);
  assert.throws(() => createFrontDeskHandler({ store, featureEndpoint: 'https://user@superchargedat.work/' }), /https feature endpoint/);
});

test('routes outside the two paths are not handled', async () => {
  const handler = createFrontDeskHandler({ store: createMemoryFrontDeskStore(), featureEndpoint: FEATURE });
  const res = { headersSent: false, writeHead() {}, end() {} };
  assert.equal(await handler({ method: 'POST', url: '/api/other', headers: {}, socket: {} }, res), false);
});

test('unauthenticated pairing attempts do not use up the per-site limit of a real site', async () => {
  const { store, call } = harness({ siteLimit: { limit: 2, windowMs: 60_000 } });
  await provision(store);
  const code = await mint(store);
  for (let i = 0; i < 3; i += 1) {
    const bad = await call({ body: pairBody(`stranger-code-${i}-0123456789`), ip: `198.51.100.${i + 1}`, headers: { 'x-tzfd-nonce': String(i).repeat(32) } });
    assert.equal(bad.status, 403, `bad code ${i} is refused, not rate limited`);
  }
  const real = await call({ body: pairBody(code), headers: { 'x-tzfd-nonce': 'e'.repeat(32) } });
  assert.equal(real.status, 200, 'the real site can still pair');
});

test('unauthenticated entitlement requests do not use up the per-site limit of a real site', async () => {
  const { store, call } = harness({ siteLimit: { limit: 2, windowMs: 60_000 } });
  const secret = await provision(store);
  assert.equal((await call({ body: pairBody(await mint(store)) })).status, 200);
  for (let i = 0; i < 3; i += 1) {
    const bad = await call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, ip: `198.51.100.${i + 1}`,
      headers: { authorization: `Bearer ${'0'.repeat(64)}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': String(i + 1).repeat(32) } });
    assert.equal(bad.status, 401, `wrong secret ${i} is refused, not rate limited`);
  }
  const real = await call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { authorization: `Bearer ${secret}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': '9'.repeat(32) } });
  assert.equal(real.status, 200, 'the real site still gets its entitlement');
});

test('the per-site limit still applies to authenticated requests for that site', async () => {
  const { store, call } = harness({ siteLimit: { limit: 2, windowMs: 60_000 } });
  const secret = await provision(store);
  assert.equal((await call({ body: pairBody(await mint(store)), headers: { 'x-tzfd-nonce': 'a'.repeat(32) } })).status, 200);
  const get = (nonce) => call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { authorization: `Bearer ${secret}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': nonce } });
  assert.equal((await get('b'.repeat(32))).status, 200);
  assert.equal((await get('c'.repeat(32))).status, 429, 'third authenticated request in the window is limited');
});

test('the per-address limit still applies to unauthenticated entitlement requests', async () => {
  const { store, call } = harness({ ipLimit: { limit: 2, windowMs: 60_000 } });
  await provision(store);
  const get = (nonce) => call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { authorization: `Bearer ${'0'.repeat(64)}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': nonce } });
  await get('1'.repeat(32));
  await get('2'.repeat(32));
  assert.equal((await get('3'.repeat(32))).status, 429);
});

test('a dot-only site id in the x-tzfd-site header is refused as invalid_site on both routes', async () => {
  const { store, call } = harness();
  await provision(store);
  const code = await mint(store);
  for (const site of ['.', '..', '...']) {
    const pair = await call({ body: pairBody(code, site), headers: { 'x-tzfd-site': site, 'x-tzfd-nonce': '6'.repeat(32) } });
    assert.equal(pair.status, 400, `pair refuses site ${site}`);
    assert.equal(pair.json.reason, 'invalid_site');
    const ent = await call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { 'x-tzfd-site': site, authorization: `Bearer ${'0'.repeat(64)}`, 'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-nonce': '7'.repeat(32) } });
    assert.equal(ent.status, 400, `entitlements refuses site ${site}`);
    assert.equal(ent.json.reason, 'invalid_site');
  }
  assert.equal((await store.findPairingCode(sha(code))).consumed, false, 'the code is not spent by a refused request');
});

test('malformed x-tzfd header values are refused with 400 on both routes and nothing is recorded', async () => {
  const { store, call } = harness({ ipLimit: { limit: 1000, windowMs: 60_000 } });
  await provision(store);
  const bad = [
    { 'x-tzfd-site': 'site one' }, { 'x-tzfd-site': '' }, { 'x-tzfd-site': 'site-one, site-one' }, { 'x-tzfd-site': ['site-one', 'site-one'] },
    { 'x-tzfd-timestamp': `+${TS}` }, { 'x-tzfd-timestamp': `${TS}0` }, { 'x-tzfd-timestamp': `${TS}.0` }, { 'x-tzfd-timestamp': '1.7e9' },
    { 'x-tzfd-nonce': 'C'.repeat(32) }, { 'x-tzfd-nonce': 'c'.repeat(31) }, { 'x-tzfd-nonce': ['c'.repeat(32)] },
    { 'x-tzfd-contract': 'central-pairing/1 ' }, { 'x-tzfd-contract': ['central-pairing/1'] },
  ];
  for (const headers of bad) {
    const pair = await call({ body: pairBody(await mint(store), 'site-one'), headers });
    assert.equal(pair.status, 400, `pair refuses ${JSON.stringify(headers)}`);
    const ent = await call({ method: 'GET', url: ENTITLEMENTS_PATH, body: null, headers: { authorization: `Bearer ${'0'.repeat(64)}`, 'x-tzfd-contract': 'tzfd-entitlements/1', ...headers } });
    assert.equal(ent.status, 400, `entitlements refuses ${JSON.stringify(headers)}`);
  }
  assert.equal((await store.findSite(SITE)).status, 'provisioned', 'no malformed request paired the site');
});
