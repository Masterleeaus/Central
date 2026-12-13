// Front Desk checkout mount (issue #157): off by default, fail-closed startup checks, and one end-to-end checkout with a
// fake PayPal (token, create subscription) and the in-memory pairing store. No database and no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createFrontDeskPairingMount, readFrontDeskCheckoutGate, parseSiteUrls, siteUrlOf, frontDeskCheckoutPlans,
} from '../src/front-desk-pairing-mount.mjs';
import { createMemoryFrontDeskStore, mintPairingCode, provisionSiteSecret } from '../src/front-desk-pairing.mjs';
import { PLAN_CATALOGUE } from '../../../packages/control-plane/dist/index.js';

const COMPANY = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const SITE = 'site-checkout';
const SANDBOX = 'https://api-m.sandbox.paypal.com';
const PAIRING = {
  TITAN_FRONT_DESK_PAIRING_ENABLED: '1',
  TITAN_FRONT_DESK_FEATURE_ENDPOINT: 'https://superchargedat.work/api/ai',
  TITAN_FRONT_DESK_OPERATIONS: 'hosted.request',
  TITAN_FRONT_DESK_SITE_SECRETS_FILE: '/etc/titan/secrets.json',
};
const PAYPAL = {
  TITAN_BILLING_PROVIDER: 'paypal', TITAN_PAYPAL_WEBHOOK_ID: 'WH-1', TITAN_PAYPAL_API_BASE: SANDBOX,
  TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ 'P-ASSIST': 'frontdesk_assistant_standard', 'P-TEAM': 'frontdesk_agent_team_standard', 'P-SORTED': 'sorted_standard_ai' }),
  TITAN_PAYPAL_CLIENT_ID: 'client-id', TITAN_PAYPAL_CLIENT_SECRET_FILE: '/etc/titan/paypal-secret',
};
const ON = { ...PAIRING, ...PAYPAL, TITAN_FRONT_DESK_BILLING_ENABLED: '1', TITAN_FRONT_DESK_CHECKOUT_ENABLED: '1',
  TITAN_FRONT_DESK_SITE_URLS_FILE: '/etc/titan/site-urls.json' };
const fakePool = () => ({ query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) });
const stat = async () => ({ isFile: () => true, mode: 0o100600 });

function files(initial) {
  const data = { '/etc/titan/secrets.json': '{}', '/etc/titan/paypal-secret': 'paypal-client-secret-value\n',
    '/etc/titan/site-urls.json': JSON.stringify({ [SITE]: 'https://shop.example/' }), ...initial };
  return { data, readFile: async (path) => { if (!(path in data)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return data[path]; } };
}
function memoryStore() { const s = createMemoryFrontDeskStore(); s.verifyReady = async () => {}; return s; }
const planLevels = (store) => () => ({ verifyReady: async () => {}, refresh: async ({ siteId }) => (await store.findSite(siteId)).planLevel });

function fakePayPal({ createStatus = 201 } = {}) {
  const calls = [];
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) });
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    if (url === `${SANDBOX}/v1/oauth2/token`) return response(200, { access_token: 'A21AAtoken', expires_in: 32400 });
    if (url === `${SANDBOX}/v1/billing/subscriptions`) {
      return response(createStatus, { id: 'I-BW452GLLEP1G', status: 'APPROVAL_PENDING',
        links: [{ rel: 'approve', method: 'GET', href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1' }] });
    }
    return response(404, {});
  };
  return { fetch, calls };
}

test('the checkout gate is off unless 1, and needs pairing on', async () => {
  assert.equal(readFrontDeskCheckoutGate({}), false);
  assert.equal(readFrontDeskCheckoutGate({ TITAN_FRONT_DESK_CHECKOUT_ENABLED: '0' }), false);
  assert.equal(readFrontDeskCheckoutGate({ TITAN_FRONT_DESK_CHECKOUT_ENABLED: '1' }), true);
  assert.throws(() => readFrontDeskCheckoutGate({ TITAN_FRONT_DESK_CHECKOUT_ENABLED: 'yes' }), /use 1 or 0/);
  await assert.rejects(createFrontDeskPairingMount({ env: { TITAN_FRONT_DESK_CHECKOUT_ENABLED: '1' } }), /needs TITAN_FRONT_DESK_PAIRING_ENABLED=1/);
});

test('off by default: pairing on alone does not handle the checkout path', async () => {
  const store = memoryStore();
  const handler = await createFrontDeskPairingMount({ env: PAIRING, pool: fakePool(), readFile: files().readFile, stat, createStore: () => store });
  const res = { headersSent: false, writeHead() { throw new Error('answered'); }, end() {} };
  assert.equal(await handler({ method: 'POST', url: '/api/tzfd/checkout', headers: {}, socket: {} }, res), false);
});

test('checkout on: one error names every missing setting', async () => {
  await assert.rejects(
    createFrontDeskPairingMount({ env: { ...PAIRING, TITAN_FRONT_DESK_CHECKOUT_ENABLED: '1' }, pool: fakePool(), readFile: files().readFile, stat, createStore: memoryStore }),
    (e) => /Front Desk checkout is on/.test(e.message) && /TITAN_BILLING_PROVIDER=paypal/.test(e.message)
      && /TITAN_FRONT_DESK_BILLING_ENABLED=1/.test(e.message) && /TITAN_FRONT_DESK_SITE_URLS_FILE/.test(e.message));
  const noLevels = { ...ON };
  delete noLevels.TITAN_FRONT_DESK_BILLING_ENABLED;
  await assert.rejects(createFrontDeskPairingMount({ env: noLevels, pool: fakePool(), readFile: files().readFile, stat, createStore: memoryStore }),
    (e) => /TITAN_FRONT_DESK_BILLING_ENABLED=1/.test(e.message) && !/TITAN_BILLING_PROVIDER=paypal/.test(e.message));
});

test('checkout on: a broken site addresses file, a group-readable PayPal secret or a doubly mapped plan stops startup', async () => {
  const build = (env, f, s = stat) => createFrontDeskPairingMount({ env, pool: fakePool(), readFile: f.readFile, stat: s,
    createStore: memoryStore, createPlanLevels: () => ({ verifyReady: async () => {} }), fetch: fakePayPal().fetch });
  await assert.rejects(build(ON, files({ '/etc/titan/site-urls.json': '{"site-checkout":"http://shop.example"}' })), /TITAN_FRONT_DESK_SITE_URLS_FILE holds an address/);
  await assert.rejects(build(ON, files({ '/etc/titan/site-urls.json': 'nope' })), /TITAN_FRONT_DESK_SITE_URLS_FILE not valid JSON/);
  await assert.rejects(build(ON, (() => { const f = files(); delete f.data['/etc/titan/site-urls.json']; return f; })()), /TITAN_FRONT_DESK_SITE_URLS_FILE cannot be read/);
  await assert.rejects(build(ON, files(), async () => ({ isFile: () => true, mode: 0o100640 })), /chmod 600/);
  const doubled = { ...ON, TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ 'P-A': 'frontdesk_assistant_standard', 'P-B': 'frontdesk_assistant_standard' }) };
  await assert.rejects(build(doubled, files()), /more than one PayPal plan/);
  const none = { ...ON, TITAN_PAYPAL_PLAN_MAP: JSON.stringify({ 'P-S': 'sorted_standard_ai' }) };
  await assert.rejects(build(none, files()), /maps no frontdesk_\* plan/);
});

test('site addresses: https only, optional folder, no credentials, query or fragment', () => {
  assert.equal(siteUrlOf('https://shop.example/'), 'https://shop.example');
  assert.equal(siteUrlOf('https://shop.example/blog/'), 'https://shop.example/blog');
  assert.equal(siteUrlOf('https://shop.example:8443'), 'https://shop.example:8443');
  for (const bad of ['http://shop.example', 'https://u:p@shop.example', 'https://shop.example/?x=1', 'https://shop.example/#a',
    'https://shop.example/a b', 'javascript:alert(1)', '', 7]) assert.equal(siteUrlOf(bad), null, String(bad));
  assert.throws(() => parseSiteUrls('{"..":"https://shop.example"}'), /invalid site id/);
  assert.deepEqual([...parseSiteUrls('{"a":"https://a.example/"}')], [['a', 'https://a.example']]);
  assert.deepEqual([...frontDeskCheckoutPlans({ 'P-1': 'frontdesk_agent_team_heavy', 'P-2': 'sorted_byo_keys' }, PLAN_CATALOGUE)], [['frontdesk_agent_team_heavy', 'P-1']]);
});

test('end to end: a paired site starts a checkout; PayPal gets the plan, the company and the site address; an outage is 503', async () => {
  const store = memoryStore();
  const f = files();
  const paypal = fakePayPal();
  const handler = await createFrontDeskPairingMount({ env: ON, pool: fakePool(), readFile: f.readFile, stat, createStore: () => store,
    createPlanLevels: planLevels(store), fetch: paypal.fetch });
  const secret = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY });
  const code = await mintPairingCode({ store, organisationId: COMPANY });
  const row = await store.findSite(SITE);
  await store.completePairing({ codeSha256: createHash('sha256').update(code).digest('hex'), siteId: SITE, organisationId: COMPANY, secretSha256: row.secretSha256, nowMs: Date.now() });
  let n = 0;
  const checkout = async (plan) => {
    const nonce = (++n).toString(16).padStart(32, '0');
    const chunks = [Buffer.from(JSON.stringify({ contract: 'tzfd-checkout/1', site: SITE, nonce, plan }))];
    const req = { method: 'POST', url: '/api/tzfd/checkout', socket: { remoteAddress: '198.51.100.9' },
      headers: { 'x-tzfd-contract': 'tzfd-checkout/1', 'x-tzfd-site': SITE, 'x-tzfd-timestamp': String(Math.floor(Date.now() / 1000)),
        'x-tzfd-nonce': nonce, 'content-type': 'application/json', authorization: `Bearer ${secret}` },
      async *[Symbol.asyncIterator]() { yield* chunks; } };
    const out = { status: 0, headers: {}, text: '' };
    const res = { headersSent: false, writeHead(s, h) { out.status = s; out.headers = h; this.headersSent = true; }, end(t) { out.text = t ?? ''; } };
    assert.equal(await handler(req, res), true);
    return out;
  };
  const ok = await checkout('frontdesk_agent_team_standard');
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.text).approve_url, 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-1');
  const create = paypal.calls.find((c) => c.url.endsWith('/v1/billing/subscriptions'));
  const body = JSON.parse(create.body);
  assert.equal(body.plan_id, 'P-TEAM');
  assert.equal(body.custom_id, COMPANY);
  assert.equal(body.application_context.return_url, 'https://shop.example/wp-admin/admin.php?page=tzsem-ai-services&tzsem_checkout=return');
  assert.equal((await store.findSite(SITE)).planLevel, 'free', 'nothing granted by starting a checkout');

  assert.equal((await checkout('sorted_standard_ai')).status, 400, 'not a Front Desk plan');
  f.data['/etc/titan/site-urls.json'] = '{}';
  assert.equal((await checkout('frontdesk_assistant_standard')).status, 503, 'the address is read again on each checkout');
  f.data['/etc/titan/site-urls.json'] = JSON.stringify({ [SITE]: 'https://shop.example' });

  const down = fakePayPal({ createStatus: 503 });
  const downHandler = await createFrontDeskPairingMount({ env: ON, pool: fakePool(), readFile: f.readFile, stat, createStore: () => store,
    createPlanLevels: planLevels(store), fetch: down.fetch });
  const nonce = 'e'.repeat(32);
  const req = { method: 'POST', url: '/api/tzfd/checkout', socket: { remoteAddress: '198.51.100.9' },
    headers: { 'x-tzfd-contract': 'tzfd-checkout/1', 'x-tzfd-site': SITE, 'x-tzfd-timestamp': String(Math.floor(Date.now() / 1000)),
      'x-tzfd-nonce': nonce, 'content-type': 'application/json', authorization: `Bearer ${secret}` },
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ contract: 'tzfd-checkout/1', site: SITE, nonce, plan: 'frontdesk_assistant_standard' })); } };
  const out = { status: 0, headers: {} };
  await downHandler(req, { headersSent: false, writeHead(s, h) { out.status = s; out.headers = h; }, end() {} });
  assert.equal(out.status, 503);
  assert.equal(out.headers['retry-after'], '60');
});
