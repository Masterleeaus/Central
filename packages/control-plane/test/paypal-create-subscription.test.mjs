// PayPal REST client, Front Desk checkout (issue #157): POST /v1/billing/subscriptions. Input is checked before any
// request, the approve link must be on PayPal's web host for the API base, a 4xx is a refusal and anything else an
// outage. No network: every response comes from a fake fetch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PayPalApiClient, PayPalRequestRefusedError, ProviderUnavailableError } from '../dist/index.js';

const BASE = 'https://api-m.sandbox.paypal.com';
const CLIENT_ID = 'AYSq3RDGsmBLJE-otTkBtM-jBRd1TCQwFf9RGfwddNXWz0uFU9ztymylOhRS';
const SECRET = 'EGnHDxD_qRPdaLdZz8iCr8N7_MzF-YHPTkjs6NKYQvQSBngp4PTTVWkPZRbL';
const ORG = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const REQUEST = {
  planId: 'P-5ML4271244454362WXNWU5NQ', customId: ORG, requestId: 'a'.repeat(64),
  returnUrl: 'https://shop.example/wp-admin/admin.php?page=tzsem-ai-services&tzsem_checkout=return',
  cancelUrl: 'https://shop.example/wp-admin/admin.php?page=tzsem-ai-services&tzsem_checkout=cancel',
};
const APPROVE = 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=BA-2M539689T3856352J';

function fakeApi({ create = () => [201, { id: 'I-BW452GLLEP1G', status: 'APPROVAL_PENDING', links: [{ href: APPROVE, rel: 'approve', method: 'GET' }] }] } = {}) {
  const calls = [];
  let tokens = 0;
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) });
  const fetch = async (url, init) => {
    calls.push({ url, ...init });
    if (url === `${BASE}/v1/oauth2/token`) { tokens++; return response(200, { access_token: `A21AAtoken${tokens}`, expires_in: 32400 }); }
    if (url === `${BASE}/v1/billing/subscriptions` && init.method === 'POST') {
      const result = create(calls.filter((c) => c.url.endsWith('/v1/billing/subscriptions')).length);
      if (result instanceof Error) throw result;
      return response(...result);
    }
    return response(404, {});
  };
  return { fetch, calls, creates: () => calls.filter((c) => c.url.endsWith('/v1/billing/subscriptions')) };
}
const client = (api) => new PayPalApiClient({ apiBase: BASE, clientId: CLIENT_ID, clientSecret: SECRET, fetch: api.fetch });

test('creates a subscription waiting for approval and returns only its id and approve link', async () => {
  const api = fakeApi();
  assert.deepEqual(await client(api).createSubscription(REQUEST), { id: 'I-BW452GLLEP1G', approveUrl: APPROVE });
  const [call] = api.creates();
  assert.equal(call.method, 'POST');
  assert.equal(call.redirect, 'error');
  assert.equal(call.headers['paypal-request-id'], REQUEST.requestId);
  assert.equal(call.headers.authorization, 'Bearer A21AAtoken1');
  const body = JSON.parse(call.body);
  assert.equal(body.plan_id, REQUEST.planId);
  assert.equal(body.custom_id, ORG);
  assert.equal(body.application_context.return_url, REQUEST.returnUrl);
  assert.equal(body.application_context.cancel_url, REQUEST.cancelUrl);
});

test('bad input is refused before any request', async () => {
  const api = fakeApi();
  const c = client(api);
  for (const bad of [
    { planId: 'P-../x' }, { planId: '' }, { customId: ORG.toUpperCase() }, { customId: 'not-a-uuid' },
    { returnUrl: 'http://shop.example/' }, { cancelUrl: 'https://user:pw@shop.example/' }, { returnUrl: 'https://shop.example/#x' },
    { requestId: 'has space' }, { requestId: 'x'.repeat(109) },
  ]) {
    await assert.rejects(c.createSubscription({ ...REQUEST, ...bad }), TypeError, JSON.stringify(bad));
  }
  assert.equal(api.calls.length, 0);
});

test('a 401 refreshes the token once; a 4xx is a refusal; a 5xx, 429, network failure or bad answer is an outage', async () => {
  const retried = fakeApi({ create: (n) => (n === 1 ? [401, {}] : [201, { id: 'I-ABC', links: [{ rel: 'approve', href: APPROVE }] }]) });
  assert.equal((await client(retried).createSubscription(REQUEST)).id, 'I-ABC');
  assert.equal(retried.creates().length, 2);

  await assert.rejects(client(fakeApi({ create: () => [422, { name: 'UNPROCESSABLE_ENTITY' }] })).createSubscription(REQUEST), PayPalRequestRefusedError);
  await assert.rejects(client(fakeApi({ create: () => [400, {}] })).createSubscription(REQUEST), PayPalRequestRefusedError);
  for (const create of [() => [503, {}], () => [429, {}], () => new Error('network down'), () => [401, {}],
    () => [201, { id: 'I-ABC', links: [] }],
    () => [201, { id: 'nope', links: [{ rel: 'approve', href: APPROVE }] }],
    () => [201, { id: 'I-ABC', links: [{ rel: 'approve', href: 'https://www.paypal.com/webapps/billing/subscriptions?ba_token=x' }] }],
    () => [201, { id: 'I-ABC', links: [{ rel: 'approve', href: 'https://evil.example/approve' }] }],
    () => [201, { id: 'I-ABC', links: [{ rel: 'approve', href: 'http://www.sandbox.paypal.com/approve' }] }],
  ]) {
    await assert.rejects(client(fakeApi({ create })).createSubscription(REQUEST), ProviderUnavailableError);
  }
});
