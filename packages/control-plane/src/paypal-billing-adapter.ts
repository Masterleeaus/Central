/** PayPal billing adapter (issue #35). Switched off unless the control API is started with TITAN_BILLING_PROVIDER=paypal.
 *
 * verify: PayPal's offline webhook signature scheme. The signed string is
 *   `<paypal-transmission-id>|<paypal-transmission-time>|<webhook id>|<CRC32 of the raw body, unsigned decimal>`
 * and paypal-transmission-sig is its RSA-SHA256 signature (base64) by the certificate at paypal-cert-url.
 * The certificate is looked up synchronously through `certificateFor`; the caller fetches and caches it beforehand
 * (paypal-certificate-cache.ts). A missing certificate is a rejection. The `secret` argument is the PayPal webhook id.
 *
 * parse: BILLING.SUBSCRIPTION.* events whose resource is a PayPal subscription. Nothing about the payer, card or
 * payment source is read. Mapping rules are in docs/SUBSCRIPTIONS.md ("PayPal").
 *
 * resolve: the lifecycle calls this (after verify) instead of parse. A PAYMENT.SALE.COMPLETED event (a renewal) carries
 * only the subscription id in resource.billing_agreement_id, so the subscription is fetched from PayPal's API through the
 * injected `api` and mapped like a subscription event. Every other event goes to parse unchanged. Without `api`, a
 * renewal is an invalid payload, as before.
 */
import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { AdapterParseError, ProviderUnavailableError, type BillingProviderAdapter, type ProviderEvent, type ProviderRequest } from './billing-adapter.js';
import { PAYPAL_SUBSCRIPTION_ID, PayPalSubscriptionNotFoundError } from './paypal-api-client.js';
import type { SubscriptionSnapshot } from './subscription-model.js';
import { WEBHOOK_TOLERANCE_SECONDS, type WebhookVerification } from './webhook-verifier.js';

export const PAYPAL_PROVIDER = 'paypal';
export const PAYPAL_AUTH_ALGORITHM = 'SHA256withRSA';
export const PAYPAL_CERTIFICATE_HOSTS: readonly string[] = Object.freeze([
  'api.paypal.com', 'api-m.paypal.com', 'api.sandbox.paypal.com', 'api-m.sandbox.paypal.com',
]);
export const PAYPAL_DEFAULT_GRACE_DAYS = 7;
const DAY_MS = 86_400_000;

export const PAYPAL_HEADERS = Object.freeze({
  transmissionId: 'paypal-transmission-id',
  transmissionTime: 'paypal-transmission-time',
  transmissionSig: 'paypal-transmission-sig',
  certUrl: 'paypal-cert-url',
  authAlgo: 'paypal-auth-algo',
});

// CRC-32 (IEEE 802.3, reflected polynomial 0xEDB88320), as PayPal uses for the body checksum.
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of the bytes (a string is taken as UTF-8). Returns an unsigned 32-bit integer. */
export function crc32(input: string | Uint8Array): number {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** PayPal's certificate path, e.g. /v1/notifications/certs/CERT-360caa42-fca2a594-a5cafa77. */
const CERT_PATH = /^\/v1\/notifications\/certs\/[A-Za-z0-9._-]{1,128}$/;

/** True only for an https URL on one of PayPal's API hosts, with no credentials, port, query or fragment, on the
 * certificate path. Anything else is never fetched and never trusted. */
export function isAllowedPayPalCertificateUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 512) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  return url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === ''
    && url.search === '' && url.hash === '' && PAYPAL_CERTIFICATE_HOSTS.includes(url.hostname)
    && CERT_PATH.test(url.pathname) && url.href === value;
}

const TRANSMISSION_ID = /^[A-Za-z0-9-]{1,128}$/;
// ISO 8601 UTC with optional fraction, as PayPal sends it (e.g. 2026-12-13T01:02:03Z).
const TRANSMISSION_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type PayPalPlanMap = Readonly<Record<string, string>> | ReadonlyMap<string, string>;

function toPlanMap(input: PayPalPlanMap): ReadonlyMap<string, string> {
  const entries = input instanceof Map ? [...input.entries()] : Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) throw new Error('PayPal plan map must map at least one PayPal plan id');
  const map = new Map<string, string>();
  for (const [paypalPlanId, planId] of entries) {
    if (!SAFE_ID.test(paypalPlanId)) throw new Error('PayPal plan map holds an invalid PayPal plan id');
    if (/REPLACE/i.test(paypalPlanId)) throw new Error('PayPal plan map still holds a placeholder PayPal plan id');
    if (typeof planId !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(planId)) throw new Error('PayPal plan map holds an invalid catalogue plan id');
    map.set(paypalPlanId, planId);
  }
  return map;
}

function gracePeriodMs(days: unknown): number {
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 90) throw new Error('PayPal grace period must be a whole number of days from 1 to 90');
  return days * DAY_MS;
}

/** PayPal subscription resource fields that the mapping reads. Everything else in the resource is ignored. */
export interface PayPalSubscriptionResource {
  readonly id?: unknown;
  readonly plan_id?: unknown;
  readonly status?: unknown;
  readonly custom_id?: unknown;
  readonly status_update_time?: unknown;
  readonly billing_info?: unknown;
}

export interface SnapshotFromSubscriptionOptions {
  /** PayPal plan id -> catalogue plan id. */
  readonly planMap: PayPalPlanMap;
  /** When the change happened (ISO 8601). The grace window starts here. */
  readonly occurredAt: string;
  /** True for a BILLING.SUBSCRIPTION.PAYMENT.FAILED event: an ACTIVE subscription then enters grace. */
  readonly paymentFailed?: boolean;
  /** Default 7. */
  readonly gracePeriodDays?: number;
}

const isoOrUndefined = (value: unknown, field: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > 64) throw new AdapterParseError(`${field} is not a date`);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new AdapterParseError(`${field} is not a date`);
  return new Date(ms).toISOString();
};

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** A subscription is in its trial while it has a TRIAL cycle and no REGULAR cycle has completed yet. */
function inTrialCycle(billingInfo: Record<string, unknown> | undefined): boolean {
  const executions = billingInfo?.['cycle_executions'];
  if (executions === undefined) return false;
  if (!Array.isArray(executions)) throw new AdapterParseError('cycle_executions is not a list');
  let hasTrial = false;
  let regularStarted = false;
  for (const raw of executions) {
    const cycle = record(raw);
    const tenure = cycle?.['tenure_type'];
    const completed = cycle?.['cycles_completed'] ?? 0;
    if (typeof completed !== 'number' || !Number.isInteger(completed) || completed < 0) throw new AdapterParseError('cycles_completed is invalid');
    if (tenure === 'TRIAL') hasTrial = true;
    else if (tenure === 'REGULAR') { if (completed > 0) regularStarted = true; }
    else throw new AdapterParseError('unknown tenure_type');
  }
  return hasTrial && !regularStarted;
}

/** Pure mapping from a PayPal subscription (from a webhook or fetched from PayPal's API) to a snapshot.
 *  - ACTIVE in a trial cycle       -> trial, trialEndsAt = next_billing_time
 *  - ACTIVE                        -> active, periodEndsAt = next_billing_time
 *  - ACTIVE with a failed payment, or SUSPENDED -> grace, graceEndsAt = occurredAt + grace period
 *  - CANCELLED                     -> cancelled, accessEndsAt = next_billing_time when present
 *  - EXPIRED                       -> expired
 *  - APPROVAL_PENDING, APPROVED or anything else -> AdapterParseError
 * A PayPal plan id missing from the plan map is an AdapterParseError. A missing next_billing_time for trial or active
 * is left to the state model, which rejects the event. */
export function snapshotFromSubscription(subscription: PayPalSubscriptionResource, options: SnapshotFromSubscriptionOptions): SubscriptionSnapshot {
  const planMap = toPlanMap(options.planMap);
  const graceMs = gracePeriodMs(options.gracePeriodDays ?? PAYPAL_DEFAULT_GRACE_DAYS);
  const occurredMs = Date.parse(options.occurredAt);
  if (!Number.isFinite(occurredMs)) throw new AdapterParseError('occurredAt is not a date');
  const paypalPlanId = subscription.plan_id;
  if (typeof paypalPlanId !== 'string' || !SAFE_ID.test(paypalPlanId)) throw new AdapterParseError('plan_id is missing or invalid');
  const planId = planMap.get(paypalPlanId);
  if (planId === undefined) throw new AdapterParseError('PayPal plan is not mapped to a catalogue plan');
  const billingInfo = subscription.billing_info === undefined ? undefined : record(subscription.billing_info);
  if (subscription.billing_info !== undefined && billingInfo === undefined) throw new AdapterParseError('billing_info is not an object');
  const nextBilling = isoOrUndefined(billingInfo?.['next_billing_time'], 'next_billing_time');
  const graceEndsAt = new Date(occurredMs + graceMs).toISOString();
  const base = { planId, addOnIds: [] as string[] };
  switch (subscription.status) {
    case 'ACTIVE':
      if (options.paymentFailed === true) return { ...base, state: 'grace', graceEndsAt };
      if (inTrialCycle(billingInfo)) return { ...base, state: 'trial', ...(nextBilling ? { trialEndsAt: nextBilling } : {}) };
      return { ...base, state: 'active', ...(nextBilling ? { periodEndsAt: nextBilling } : {}) };
    case 'SUSPENDED':
      return { ...base, state: 'grace', graceEndsAt };
    case 'CANCELLED':
      return { ...base, state: 'cancelled', ...(nextBilling ? { accessEndsAt: nextBilling } : {}) };
    case 'EXPIRED':
      return { ...base, state: 'expired' };
    default:
      throw new AdapterParseError('subscription status is not one that changes access');
  }
}

export interface PayPalAdapterOptions {
  /** Synchronous certificate lookup: PEM for an allowed certificate URL, or undefined. Usually PayPalCertificateCache. */
  readonly certificateFor: (url: string) => string | undefined;
  /** PayPal plan id -> catalogue plan id. */
  readonly planMap: PayPalPlanMap;
  /** Grace after a failed payment or a suspension. Default 7 days. */
  readonly gracePeriodDays?: number;
  readonly toleranceSeconds?: number;
  /** PayPal API reader for renewals, usually PayPalApiClient. Without it PAYMENT.SALE.COMPLETED is an invalid payload. */
  readonly api?: { getSubscription(subscriptionId: string): Promise<PayPalSubscriptionResource> };
}

const SUBSCRIPTION_EVENT = /^BILLING\.SUBSCRIPTION\.[A-Z_.-]{1,64}$/;
const PAYMENT_FAILED = 'BILLING.SUBSCRIPTION.PAYMENT.FAILED';
export const PAYPAL_RENEWAL_EVENT = 'PAYMENT.SALE.COMPLETED';

/** The later of two optional ISO times, or undefined when both are missing. */
function laterOf(...values: (string | undefined)[]): string | undefined {
  return values.filter((v): v is string => v !== undefined).sort().at(-1);
}

export class PayPalBillingAdapter implements BillingProviderAdapter {
  readonly name = PAYPAL_PROVIDER;
  private readonly planMap: ReadonlyMap<string, string>;
  private readonly gracePeriodDays: number;
  private readonly tolerance: number;
  private readonly certificateFor: (url: string) => string | undefined;
  private readonly api: PayPalAdapterOptions['api'];

  constructor(options: PayPalAdapterOptions) {
    if (typeof options?.certificateFor !== 'function') throw new Error('a PayPal certificate lookup is required');
    this.certificateFor = options.certificateFor;
    this.planMap = toPlanMap(options.planMap);
    this.gracePeriodDays = options.gracePeriodDays ?? PAYPAL_DEFAULT_GRACE_DAYS;
    gracePeriodMs(this.gracePeriodDays);
    this.tolerance = options.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS;
    if (options.api !== undefined && typeof options.api?.getSubscription !== 'function') throw new Error('PayPal api must have getSubscription');
    this.api = options.api;
  }

  verify(request: ProviderRequest, secret: string, now: Date): WebhookVerification {
    if (typeof secret !== 'string' || !SAFE_ID.test(secret)) throw new Error('PayPal webhook id is missing or invalid');
    const h = request.headers;
    const id = h[PAYPAL_HEADERS.transmissionId];
    const time = h[PAYPAL_HEADERS.transmissionTime];
    const sig = h[PAYPAL_HEADERS.transmissionSig];
    const certUrl = h[PAYPAL_HEADERS.certUrl];
    const algo = h[PAYPAL_HEADERS.authAlgo];
    if (!id || !time || !sig || !certUrl || !algo) return { ok: false, code: 'missing_signature' };
    if (algo !== PAYPAL_AUTH_ALGORITHM) return { ok: false, code: 'unsupported_algorithm' };
    if (!TRANSMISSION_ID.test(id) || !TRANSMISSION_TIME.test(time) || sig.length > 2048 || sig.length % 4 !== 0 || !BASE64.test(sig)) {
      return { ok: false, code: 'malformed_signature' };
    }
    if (!isAllowedPayPalCertificateUrl(certUrl)) return { ok: false, code: 'certificate_url_not_allowed' };
    let key: KeyObject | undefined;
    try {
      const pem = this.certificateFor(certUrl);
      if (typeof pem === 'string' && pem.length > 0) key = createPublicKey(pem);
    } catch { key = undefined; }
    if (!key || key.asymmetricKeyType !== 'rsa') return { ok: false, code: 'certificate_unavailable' };

    const signed = `${id}|${time}|${secret}|${crc32(request.rawBody)}`;
    let valid = false;
    try { valid = cryptoVerify('RSA-SHA256', Buffer.from(signed, 'utf8'), key, Buffer.from(sig, 'base64')); } catch { valid = false; }
    if (!valid) return { ok: false, code: 'bad_signature' };

    const timestamp = Math.floor(Date.parse(time) / 1000);
    if (!Number.isFinite(timestamp)) return { ok: false, code: 'malformed_signature' };
    const skew = Math.floor(now.getTime() / 1000) - timestamp;
    if (skew > this.tolerance) return { ok: false, code: 'stale_timestamp' };
    if (skew < -this.tolerance) return { ok: false, code: 'future_timestamp' };
    return { ok: true, timestamp };
  }

  parse(rawBody: string): ProviderEvent {
    let body: Record<string, unknown> | undefined;
    try { body = record(JSON.parse(rawBody)); } catch { throw new AdapterParseError('body is not JSON'); }
    if (!body) throw new AdapterParseError('body is not an object');
    const eventId = body['id'];
    const eventType = body['event_type'];
    if (typeof eventId !== 'string' || !SAFE_ID.test(eventId)) throw new AdapterParseError('event id is missing or invalid');
    if (typeof eventType !== 'string' || !SUBSCRIPTION_EVENT.test(eventType)) throw new AdapterParseError('event type is not a subscription event');
    const resource = record(body['resource']);
    if (!resource) throw new AdapterParseError('resource is missing');
    const subscriptionId = resource['id'];
    if (typeof subscriptionId !== 'string' || !SAFE_ID.test(subscriptionId)) throw new AdapterParseError('subscription id is missing or invalid');
    const customId = resource['custom_id'];
    if (typeof customId !== 'string' || !UUID.test(customId)) throw new AdapterParseError('custom_id is not an organisation id');
    // Ordering position: the later of the subscription's status_update_time and the event's create_time. PayPal does not
    // move status_update_time for a failed payment or a plan change, so the event time is needed to order those.
    const statusAt = isoOrUndefined(resource['status_update_time'], 'status_update_time');
    const createdAt = isoOrUndefined(body['create_time'], 'create_time');
    const occurredAt = laterOf(statusAt, createdAt);
    if (!occurredAt) throw new AdapterParseError('event has no time');
    const snapshot = snapshotFromSubscription(resource, {
      planMap: this.planMap, occurredAt, paymentFailed: eventType === PAYMENT_FAILED, gracePeriodDays: this.gracePeriodDays,
    });
    return { provider: PAYPAL_PROVIDER, providerEventId: eventId, subscriptionId, organisationId: customId.toLowerCase(), occurredAt, snapshot };
  }

  /** parse, plus renewals. For PAYMENT.SALE.COMPLETED: fetch the subscription named by resource.billing_agreement_id
   * and map it. providerEventId is the webhook event id; occurredAt is the later of the event's create_time and the
   * subscription's status_update_time. A subscription PayPal does not know, or one whose custom_id or plan is not
   * usable, is an AdapterParseError. Any fetch failure is a ProviderUnavailableError (the route answers 503). */
  async resolve(rawBody: string): Promise<ProviderEvent> {
    let body: Record<string, unknown> | undefined;
    try { body = record(JSON.parse(rawBody)); } catch { throw new AdapterParseError('body is not JSON'); }
    if (body?.['event_type'] !== PAYPAL_RENEWAL_EVENT) return this.parse(rawBody);
    if (!this.api) throw new AdapterParseError('renewal events need the PayPal API client');
    const eventId = body['id'];
    if (typeof eventId !== 'string' || !SAFE_ID.test(eventId)) throw new AdapterParseError('event id is missing or invalid');
    const resource = record(body['resource']);
    if (!resource) throw new AdapterParseError('resource is missing');
    const subscriptionId = resource['billing_agreement_id'];
    if (typeof subscriptionId !== 'string' || !PAYPAL_SUBSCRIPTION_ID.test(subscriptionId)) throw new AdapterParseError('billing_agreement_id is not a subscription id');
    const createdAt = isoOrUndefined(body['create_time'], 'create_time');

    let subscription: PayPalSubscriptionResource;
    try {
      subscription = await this.api.getSubscription(subscriptionId);
    } catch (error) {
      if (error instanceof PayPalSubscriptionNotFoundError) throw new AdapterParseError('PayPal does not know this subscription');
      if (error instanceof ProviderUnavailableError) throw error;
      throw new ProviderUnavailableError('paypal_api_failed');
    }
    const fetched = record(subscription);
    if (!fetched) throw new ProviderUnavailableError('paypal_api_failed');
    if (fetched['id'] !== subscriptionId) throw new AdapterParseError('fetched subscription id does not match');
    const customId = fetched['custom_id'];
    if (typeof customId !== 'string' || !UUID.test(customId)) throw new AdapterParseError('custom_id is not an organisation id');
    const statusAt = isoOrUndefined(fetched['status_update_time'], 'status_update_time');
    const occurredAt = laterOf(statusAt, createdAt);
    if (!occurredAt) throw new AdapterParseError('event has no time');
    const snapshot = snapshotFromSubscription(fetched, { planMap: this.planMap, occurredAt, gracePeriodDays: this.gracePeriodDays });
    return { provider: PAYPAL_PROVIDER, providerEventId: eventId, subscriptionId, organisationId: customId.toLowerCase(), occurredAt, snapshot };
  }
}
