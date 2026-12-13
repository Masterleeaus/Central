export interface CertificateFetchResponse {
    readonly ok: boolean;
    readonly status: number;
    text(): Promise<string>;
}
export type CertificateFetch = (url: string, init: {
    method: 'GET';
    redirect: 'error';
    signal: AbortSignal;
}) => Promise<CertificateFetchResponse>;
export type CertificatePrefetchResult = {
    ok: true;
    source: 'cache' | 'fetched';
} | {
    ok: false;
    reason: 'url_not_allowed' | 'fetch_failed' | 'rate_limited' | 'not_a_certificate' | 'not_currently_valid';
};
export interface PayPalCertificateCacheOptions {
    fetch: CertificateFetch;
    clock?: () => Date;
    /** Keep a certificate at most this long before fetching it again (it is also dropped when it expires). Default 24 hours. */
    ttlSeconds?: number;
    maxEntries?: number;
    maxBodyBytes?: number;
    timeoutMs?: number;
    maxFetchesPerMinute?: number;
}
/** Checks a PEM body. Returns the first certificate block, or the reason it was refused. */
export declare function checkPayPalCertificate(body: string, now: Date): {
    ok: true;
    pem: string;
    notAfter: number;
} | {
    ok: false;
    reason: 'not_a_certificate' | 'not_currently_valid';
};
export declare class PayPalCertificateCache {
    private readonly options;
    private readonly entries;
    private readonly inFlight;
    private fetchTimes;
    private readonly clock;
    private readonly ttlMs;
    private readonly maxEntries;
    private readonly maxBodyBytes;
    private readonly timeoutMs;
    private readonly maxFetchesPerMinute;
    constructor(options: PayPalCertificateCacheOptions);
    /** Synchronous lookup for PayPalBillingAdapter: the cached PEM if the URL is allowed and the certificate is still valid. */
    certificateFor(url: string): string | undefined;
    /** Makes sure the certificate for an allowed URL is cached. Never throws. */
    prefetch(url: string): Promise<CertificatePrefetchResult>;
    private fetchAndStore;
}
