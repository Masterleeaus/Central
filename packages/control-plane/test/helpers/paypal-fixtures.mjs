// TEST ONLY. Signs PayPal-style webhook deliveries with a throwaway key made at runtime. The webhook id, plan ids and
// organisation ids are fixtures, never real PayPal values.
import { randomUUID, sign } from 'node:crypto';
import { crc32 } from '../../dist/index.js';
import { selfSignedCertificate } from './self-signed-cert.mjs';

export const WEBHOOK_ID = '1JE4291016473214C';
export const CERT_URL = 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-a5cafa77';
export const PAYPAL_PLAN = 'P-5ML4271244454362WXNWU5NQ';
export const PAYPAL_PLAN_MAP = Object.freeze({ [PAYPAL_PLAN]: 'example_field_plus' });
export const ORG = '33333333-3333-4333-8333-333333333333';

/** One signer per test file: a fresh key and certificate, and a delivery builder. */
export function paypalSigner(certOptions) {
  const { privateKey, certificatePem } = selfSignedCertificate(certOptions);
  const deliver = (body, { time = new Date(), webhookId = WEBHOOK_ID, certUrl = CERT_URL, algo = 'SHA256withRSA', id = randomUUID(), key = privateKey, signedBody } = {}) => {
    const rawBody = typeof body === 'string' ? body : JSON.stringify(body);
    const transmissionTime = typeof time === 'string' ? time : time.toISOString().replace(/\.\d{3}Z$/, 'Z');
    const signedString = `${id}|${transmissionTime}|${webhookId}|${crc32(signedBody ?? rawBody)}`;
    const sig = sign('sha256', Buffer.from(signedString, 'utf8'), key).toString('base64');
    return {
      rawBody,
      headers: {
        'paypal-transmission-id': id,
        'paypal-transmission-time': transmissionTime,
        'paypal-transmission-sig': sig,
        'paypal-cert-url': certUrl,
        'paypal-auth-algo': algo,
      },
    };
  };
  return { privateKey, certificatePem, deliver };
}

/** A BILLING.SUBSCRIPTION.* event body around a PayPal subscription resource. Pass null to leave a field out. */
export function subscriptionEvent({
  eventId = `WH-${randomUUID().slice(0, 8).toUpperCase()}`, type = 'BILLING.SUBSCRIPTION.ACTIVATED', createTime = '2026-11-01T00:00:05Z',
  subscriptionId = 'I-BW452GLLEP1G', status = 'ACTIVE', planId = PAYPAL_PLAN, customId = ORG,
  statusUpdateTime = '2026-11-01T00:00:00Z', nextBillingTime = '2026-12-01T10:00:00Z', cycles = [{ tenure_type: 'REGULAR', sequence: 1, cycles_completed: 1 }],
} = {}) {
  const billing_info = { cycle_executions: cycles };
  if (nextBillingTime !== null) billing_info.next_billing_time = nextBillingTime;
  const resource = { id: subscriptionId, plan_id: planId, status, billing_info };
  if (customId !== null) resource.custom_id = customId;
  if (statusUpdateTime !== null) resource.status_update_time = statusUpdateTime;
  const event = { id: eventId, event_type: type, resource_type: 'subscription', resource };
  if (createTime !== null) event.create_time = createTime;
  return event;
}

/** A PAYMENT.SALE.COMPLETED event body (a renewal payment). Only billing_agreement_id is read by the adapter. */
export function saleCompletedEvent({
  eventId = `WH-${randomUUID().slice(0, 8).toUpperCase()}`, createTime = '2026-12-01T10:00:05Z', subscriptionId = 'I-BW452GLLEP1G',
} = {}) {
  const resource = { id: '80021663DE681814L', state: 'completed', amount: { total: '29.00', currency: 'AUD' } };
  if (subscriptionId !== null) resource.billing_agreement_id = subscriptionId;
  const event = { id: eventId, event_type: 'PAYMENT.SALE.COMPLETED', resource_type: 'sale', resource };
  if (createTime !== null) event.create_time = createTime;
  return event;
}

/** A fake PayPal REST API on an injected fetch: the token endpoint and GET /v1/billing/subscriptions/{id}.
 * `subscriptions` maps a subscription id to the resource returned; a missing id answers 404. Records every call. */
export function fakePayPalApi({ subscriptions = {}, base = 'https://api-m.sandbox.paypal.com', expiresIn = 32400, failToken = false, failRead = false, certificate } = {}) {
  const calls = [];
  let issued = 0;
  const response = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', redirect: init.redirect, hasSignal: init.signal instanceof AbortSignal, authorization: init.headers?.authorization, body: init.body });
    if (certificate && url.includes('/v1/notifications/certs/')) return response(200, certificate);
    if (url === `${base}/v1/oauth2/token`) {
      if (failToken) throw new Error('network down');
      issued++;
      return response(200, { access_token: `A21AAtoken${issued}`, token_type: 'Bearer', expires_in: expiresIn });
    }
    const prefix = `${base}/v1/billing/subscriptions/`;
    if (url.startsWith(prefix)) {
      if (failRead) throw new Error('network down');
      const id = url.slice(prefix.length);
      return Object.prototype.hasOwnProperty.call(subscriptions, id) ? response(200, subscriptions[id]) : response(404, { name: 'RESOURCE_NOT_FOUND' });
    }
    return response(404, {});
  };
  return { fetch, calls, apiCalls: () => calls.filter((c) => c.url.startsWith(base)), set: (id, sub) => { subscriptions[id] = sub; } };
}
