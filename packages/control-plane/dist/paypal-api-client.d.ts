export declare const PAYPAL_API_BASES: readonly string[];
export declare const PAYPAL_LIVE_API_BASE = "https://api-m.paypal.com";
export declare const PAYPAL_SUBSCRIPTION_ID: RegExp;
export declare const PAYPAL_CLIENT_ID: RegExp;
export declare const PAYPAL_CLIENT_SECRET: RegExp;
export declare function isAllowedPayPalApiBase(value: unknown): value is string;
export interface PayPalApiResponse {
    readonly ok: boolean;
    readonly status: number;
    readonly headers?: {
        get(name: string): string | null;
    };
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
/** PayPal answered that the subscription does not exist. */
export declare class PayPalSubscriptionNotFoundError extends Error {
    constructor();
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
export declare class PayPalApiClient {
    private readonly apiBase;
    private readonly clientId;
    private readonly loadSecret;
    private readonly fetchFn;
    private readonly clock;
    private readonly timeoutMs;
    private readonly maxBodyBytes;
    private readonly marginMs;
    private token;
    private pendingToken;
    constructor(options: PayPalApiClientOptions);
    /** Fetches one subscription. Throws PayPalSubscriptionNotFoundError on 404, ProviderUnavailableError on any other
     * failure, and TypeError for an id that is not a PayPal subscription id (no request is made). */
    getSubscription(subscriptionId: string): Promise<Record<string, unknown>>;
    private dropToken;
    private accessToken;
    private requestToken;
    private call;
}
