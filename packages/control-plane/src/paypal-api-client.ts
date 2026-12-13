/** Minimal PayPal REST client (issue #35): an OAuth2 client-credentials token, one read,
 * GET /v1/billing/subscriptions/{id} (renewals, used only after a webhook delivery has passed the signature check), and
 * one write, POST /v1/billing/subscriptions (Front Desk checkout, issue #157: creates a subscription waiting for the
 * payer's approval and returns its approve link; nothing is granted until the verified webhook arrives).
 *
 * - apiBase is exactly https://api-m.paypal.com or https://api-m.sandbox.paypal.com.
 * - A subscription id must match ^I-[A-Za-z0-9]{1,64}$ before any URL is built.
 * - The fetch function is injected (tests never touch the network); every call uses redirect 'error' and a timeout,
 *   and a response body over the size cap is refused.
 * - The token is cached until shortly before it expires. A 401 on the read drops it and tries once more.
 * - Errors carry fixed codes only. No token, secret or response body ever appears in an error message.
 */
import { ProviderUnavailableError } from './billing-adapter.js';

export const PAYPAL_API_BASES: readonly string[] = Object.freeze(['https://api-m.paypal.com', 'https://api-m.sandbox.paypal.com']);
export const PAYPAL_LIVE_API_BASE = 'https://api-m.paypal.com';
export const PAYPAL_SUBSCRIPTION_ID = /^I-[A-Za-z0-9]{1,64}$/;
export const PAYPAL_CLIENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const PAYPAL_CLIENT_SECRET = /^[A-Za-z0-9._~+/=-]{8,512}$/;
const ACCESS_TOKEN = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

export function isAllowedPayPalApiBase(value: unknown): value is string {
  return typeof value === 'string' && PAYPAL_API_BASES.includes(value);
}

export interface PayPalApiResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  readonly body?: unknown;
  text(): Promise<string>;
}
export interface PayPalApiRequestInit {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  redirect: 'error';
  signal: AbortSignal;
}
export type PayPalApiFetch = (url: string, init: PayPalApiRequestInit) => Promise<PayPalApiResponse>;

/** PayPal's web host for the approve link of each API base. */
const APPROVE_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  'https://api-m.paypal.com': 'www.paypal.com',
  'https://api-m.sandbox.paypal.com': 'www.sandbox.paypal.com',
});
const PLAN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const CUSTOM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,108}$/;
const MAX_URL_LENGTH = 2048;

function isPlainHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH) return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.hostname !== '' && u.hash === '';
  } catch { return false; }
}

export interface CreateSubscriptionRequest {
  /** The PayPal plan id (from TITAN_PAYPAL_PLAN_MAP). */
  readonly planId: string;
  /** Central organisation id (lower-case UUID); the webhook reads it back as the subscribing organisation. */
  readonly customId: string;
  /** https addresses PayPal sends the payer back to. A return is never proof of payment. */
  readonly returnUrl: string;
  readonly cancelUrl: string;
  /** PayPal-Request-Id: the same id gives the same subscription, so a retried call does not create a second one. */
  readonly requestId: string;
}

/** PayPal refused the request itself (4xx other than 401), for example an inactive or unknown plan. Not an outage. */
export class PayPalRequestRefusedError extends Error {
  constructor() { super('PayPal refused the request'); this.name = 'PayPalRequestRefusedError'; }
}

/** PayPal answered that the subscription does not exist. */
export class PayPalSubscriptionNotFoundError extends Error {
  constructor() { super('PayPal subscription not found'); this.name = 'PayPalSubscriptionNotFoundError'; }
}

export interface PayPalApiClientOptions {
  apiBase: string;
  clientId: string;
  /** The client secret, or a loader called each time a new token is needed (so a rotated file needs no restart). */
  clientSecret: string | (() => string | Promise<string>);
  fetch: PayPalApiFetch;
  clock?: () => Date;
  /** Default 5000. */
  timeoutMs?: number;
  /** Default 65536. */
  maxBodyBytes?: number;
  /** Stop using a token this many seconds before PayPal says it expires. Default 300. */
  refreshMarginSeconds?: number;
}

/** Reads a response body, refusing more than `max` bytes. Any read failure is a ProviderUnavailableError. */
async function readCapped(response: PayPalApiResponse, max: number): Promise<string> {
  try { return await readCappedRaw(response, max); } catch (error) {
    if (error instanceof ProviderUnavailableError) throw error;
    throw new ProviderUnavailableError('paypal_api_failed');
  }
}

/** Streams when a web stream is available, so an oversized body is cut off without being read in full. */
async function readCappedRaw(response: PayPalApiResponse, max: number): Promise<string> {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new ProviderUnavailableError('paypal_response_too_large');
  const stream = response.body as { getReader?: () => { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | undefined;
  if (stream && typeof stream.getReader === 'function') {
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > max) { await reader.cancel().catch(() => {}); throw new ProviderUnavailableError('paypal_response_too_large'); }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  }
  const text = await response.text();
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > max) throw new ProviderUnavailableError('paypal_response_too_large');
  return text;
}

function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

export class PayPalApiClient {
  private readonly apiBase: string;
  private readonly clientId: string;
  private readonly loadSecret: () => string | Promise<string>;
  private readonly fetchFn: PayPalApiFetch;
  private readonly clock: () => Date;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly marginMs: number;
  private token: { value: string; until: number } | undefined;
  private pendingToken: Promise<string> | undefined;

  constructor(options: PayPalApiClientOptions) {
    if (!isAllowedPayPalApiBase(options?.apiBase)) throw new Error('PayPal API base must be https://api-m.paypal.com or https://api-m.sandbox.paypal.com');
    if (typeof options.clientId !== 'string' || !PAYPAL_CLIENT_ID.test(options.clientId)) throw new Error('PayPal client id is missing or invalid');
    if (typeof options.fetch !== 'function') throw new Error('a fetch function is required');
    const secret = options.clientSecret;
    if (typeof secret === 'string') {
      if (!PAYPAL_CLIENT_SECRET.test(secret)) throw new Error('PayPal client secret is missing or invalid');
      this.loadSecret = () => secret;
    } else if (typeof secret === 'function') {
      this.loadSecret = secret;
    } else {
      throw new Error('PayPal client secret is missing or invalid');
    }
    this.apiBase = options.apiBase;
    this.clientId = options.clientId;
    this.fetchFn = options.fetch;
    this.clock = options.clock ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.maxBodyBytes = options.maxBodyBytes ?? 65_536;
    this.marginMs = (options.refreshMarginSeconds ?? 300) * 1000;
  }

  /** Fetches one subscription. Throws PayPalSubscriptionNotFoundError on 404, ProviderUnavailableError on any other
   * failure, and TypeError for an id that is not a PayPal subscription id (no request is made). */
  async getSubscription(subscriptionId: string): Promise<Record<string, unknown>> {
    if (typeof subscriptionId !== 'string' || !PAYPAL_SUBSCRIPTION_ID.test(subscriptionId)) throw new TypeError('not a PayPal subscription id');
    const url = `${this.apiBase}/v1/billing/subscriptions/${subscriptionId}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const response = await this.call(url, { method: 'GET', headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
      if (response.status === 401 && attempt === 0) { this.dropToken(token); continue; }
      if (response.status === 404) throw new PayPalSubscriptionNotFoundError();
      if (!response.ok) throw new ProviderUnavailableError('paypal_api_failed');
      const body = jsonObject(await readCapped(response, this.maxBodyBytes));
      if (!body) throw new ProviderUnavailableError('paypal_api_failed');
      return body;
    }
    throw new ProviderUnavailableError('paypal_api_failed');
  }

  /** Creates a subscription that waits for the payer's approval, and returns its id and approve link. The approve link
   * must be an https address on PayPal's web host for this API base (www.paypal.com or www.sandbox.paypal.com).
   * Throws TypeError for bad input (no request is made), PayPalRequestRefusedError for a 4xx answer, and
   * ProviderUnavailableError for any other failure. */
  async createSubscription(request: CreateSubscriptionRequest): Promise<{ id: string; approveUrl: string }> {
    const r = request ?? ({} as CreateSubscriptionRequest);
    if (typeof r.planId !== 'string' || !PLAN_ID.test(r.planId)) throw new TypeError('not a PayPal plan id');
    if (typeof r.customId !== 'string' || !CUSTOM_ID.test(r.customId)) throw new TypeError('custom id must be a lower-case organisation UUID');
    if (!isPlainHttpsUrl(r.returnUrl) || !isPlainHttpsUrl(r.cancelUrl)) throw new TypeError('return and cancel addresses must be https');
    if (typeof r.requestId !== 'string' || !REQUEST_ID.test(r.requestId)) throw new TypeError('invalid request id');
    const body = JSON.stringify({
      plan_id: r.planId,
      custom_id: r.customId,
      application_context: {
        user_action: 'SUBSCRIBE_NOW', shipping_preference: 'NO_SHIPPING', return_url: r.returnUrl, cancel_url: r.cancelUrl,
      },
    });
    const url = `${this.apiBase}/v1/billing/subscriptions`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.accessToken();
      const response = await this.call(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`, accept: 'application/json', 'content-type': 'application/json',
          'paypal-request-id': r.requestId, prefer: 'return=representation',
        },
        body,
      });
      if (response.status === 401 && attempt === 0) { this.dropToken(token); continue; }
      if (response.status >= 400 && response.status < 500 && response.status !== 401 && response.status !== 429) throw new PayPalRequestRefusedError();
      if (!response.ok) throw new ProviderUnavailableError('paypal_api_failed');
      const created = jsonObject(await readCapped(response, this.maxBodyBytes));
      const id = created?.['id'];
      if (typeof id !== 'string' || !PAYPAL_SUBSCRIPTION_ID.test(id)) throw new ProviderUnavailableError('paypal_api_failed');
      const links = created?.['links'];
      const approve = Array.isArray(links)
        ? links.find((l: unknown) => l !== null && typeof l === 'object' && (l as Record<string, unknown>)['rel'] === 'approve')
        : undefined;
      const href = approve ? (approve as Record<string, unknown>)['href'] : undefined;
      if (!isPlainHttpsUrl(href) || new URL(href).hostname !== APPROVE_HOSTS[this.apiBase] || new URL(href).port !== '') {
        throw new ProviderUnavailableError('paypal_api_failed');
      }
      return { id, approveUrl: href };
    }
    throw new ProviderUnavailableError('paypal_api_failed');
  }

  private dropToken(value: string): void {
    if (this.token?.value === value) this.token = undefined;
  }

  private async accessToken(): Promise<string> {
    const now = this.clock().getTime();
    if (this.token && now < this.token.until) return this.token.value;
    this.token = undefined;
    if (!this.pendingToken) this.pendingToken = this.requestToken().finally(() => { this.pendingToken = undefined; });
    return this.pendingToken;
  }

  private async requestToken(): Promise<string> {
    let secret: string;
    try { secret = await this.loadSecret(); } catch { throw new ProviderUnavailableError('paypal_secret_unreadable'); }
    if (typeof secret !== 'string' || !PAYPAL_CLIENT_SECRET.test(secret)) throw new ProviderUnavailableError('paypal_secret_unreadable');
    const basic = Buffer.from(`${this.clientId}:${secret}`, 'utf8').toString('base64');
    const response = await this.call(`${this.apiBase}/v1/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials',
    });
    if (!response.ok) throw new ProviderUnavailableError('paypal_token_failed');
    const body = jsonObject(await readCapped(response, this.maxBodyBytes));
    const value = body?.['access_token'];
    const expiresIn = body?.['expires_in'];
    if (typeof value !== 'string' || !ACCESS_TOKEN.test(value)) throw new ProviderUnavailableError('paypal_token_failed');
    if (typeof expiresIn !== 'number' || !Number.isInteger(expiresIn) || expiresIn <= 0) throw new ProviderUnavailableError('paypal_token_failed');
    const until = this.clock().getTime() + Math.max(0, expiresIn * 1000 - this.marginMs);
    // A token that would be stale at once is used for this call only and not cached.
    this.token = until > this.clock().getTime() ? { value, until } : undefined;
    return value;
  }

  private async call(url: string, init: Omit<PayPalApiRequestInit, 'redirect' | 'signal'>): Promise<PayPalApiResponse> {
    try {
      const response = await this.fetchFn(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
      if (!response || typeof response.status !== 'number') throw new Error('no response');
      return response;
    } catch {
      throw new ProviderUnavailableError('paypal_unreachable');
    }
  }
}
