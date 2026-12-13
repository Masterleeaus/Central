import { type BillingProviderAdapter, type ProviderEvent, type ProviderRequest } from './billing-adapter.js';
import type { SubscriptionSnapshot } from './subscription-model.js';
import { type WebhookVerification } from './webhook-verifier.js';
export declare const PAYPAL_PROVIDER = "paypal";
export declare const PAYPAL_AUTH_ALGORITHM = "SHA256withRSA";
export declare const PAYPAL_CERTIFICATE_HOSTS: readonly string[];
export declare const PAYPAL_DEFAULT_GRACE_DAYS = 7;
export declare const PAYPAL_HEADERS: Readonly<{
    transmissionId: "paypal-transmission-id";
    transmissionTime: "paypal-transmission-time";
    transmissionSig: "paypal-transmission-sig";
    certUrl: "paypal-cert-url";
    authAlgo: "paypal-auth-algo";
}>;
/** CRC-32 of the bytes (a string is taken as UTF-8). Returns an unsigned 32-bit integer. */
export declare function crc32(input: string | Uint8Array): number;
/** True only for an https URL on one of PayPal's API hosts, with no credentials, port, query or fragment, on the
 * certificate path. Anything else is never fetched and never trusted. */
export declare function isAllowedPayPalCertificateUrl(value: unknown): value is string;
export type PayPalPlanMap = Readonly<Record<string, string>> | ReadonlyMap<string, string>;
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
/** Pure mapping from a PayPal subscription (from a webhook or fetched from PayPal's API) to a snapshot.
 *  - ACTIVE in a trial cycle       -> trial, trialEndsAt = next_billing_time
 *  - ACTIVE                        -> active, periodEndsAt = next_billing_time
 *  - ACTIVE with a failed payment, or SUSPENDED -> grace, graceEndsAt = occurredAt + grace period
 *  - CANCELLED                     -> cancelled, accessEndsAt = next_billing_time when present
 *  - EXPIRED                       -> expired
 *  - APPROVAL_PENDING, APPROVED or anything else -> AdapterParseError
 * A PayPal plan id missing from the plan map is an AdapterParseError. A missing next_billing_time for trial or active
 * is left to the state model, which rejects the event. */
export declare function snapshotFromSubscription(subscription: PayPalSubscriptionResource, options: SnapshotFromSubscriptionOptions): SubscriptionSnapshot;
export interface PayPalAdapterOptions {
    /** Synchronous certificate lookup: PEM for an allowed certificate URL, or undefined. Usually PayPalCertificateCache. */
    readonly certificateFor: (url: string) => string | undefined;
    /** PayPal plan id -> catalogue plan id. */
    readonly planMap: PayPalPlanMap;
    /** Grace after a failed payment or a suspension. Default 7 days. */
    readonly gracePeriodDays?: number;
    readonly toleranceSeconds?: number;
    /** PayPal API reader for renewals, usually PayPalApiClient. Without it PAYMENT.SALE.COMPLETED is an invalid payload. */
    readonly api?: {
        getSubscription(subscriptionId: string): Promise<PayPalSubscriptionResource>;
    };
}
export declare const PAYPAL_RENEWAL_EVENT = "PAYMENT.SALE.COMPLETED";
export declare class PayPalBillingAdapter implements BillingProviderAdapter {
    readonly name = "paypal";
    private readonly planMap;
    private readonly gracePeriodDays;
    private readonly tolerance;
    private readonly certificateFor;
    private readonly api;
    constructor(options: PayPalAdapterOptions);
    verify(request: ProviderRequest, secret: string, now: Date): WebhookVerification;
    parse(rawBody: string): ProviderEvent;
    /** parse, plus renewals. For PAYMENT.SALE.COMPLETED: fetch the subscription named by resource.billing_agreement_id
     * and map it. providerEventId is the webhook event id; occurredAt is the later of the event's create_time and the
     * subscription's status_update_time. A subscription PayPal does not know, or one whose custom_id or plan is not
     * usable, is an AdapterParseError. Any fetch failure is a ProviderUnavailableError (the route answers 503). */
    resolve(rawBody: string): Promise<ProviderEvent>;
}
