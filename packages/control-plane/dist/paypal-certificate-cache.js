/** Fetches and caches PayPal webhook signing certificates (issue #35), so PayPalBillingAdapter can look them up
 * synchronously. Only URLs that pass isAllowedPayPalCertificateUrl are fetched. A fetched body is kept only if its
 * first PEM block parses as an X.509 certificate with an RSA key that is valid now. The fetch function is injected,
 * so tests never touch the network. Fetches are capped per minute, so unsigned deliveries cannot drive many fetches.
 */
import { X509Certificate } from 'node:crypto';
import { isAllowedPayPalCertificateUrl } from './paypal-billing-adapter.js';
const PEM_BLOCK = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/;
function dateOf(cert, field) {
    const typed = cert[`${field}Date`];
    return typed instanceof Date ? typed.getTime() : Date.parse(cert[field]);
}
/** Checks a PEM body. Returns the first certificate block, or the reason it was refused. */
export function checkPayPalCertificate(body, now) {
    const match = PEM_BLOCK.exec(body);
    if (!match)
        return { ok: false, reason: 'not_a_certificate' };
    let cert;
    try {
        cert = new X509Certificate(match[0]);
    }
    catch {
        return { ok: false, reason: 'not_a_certificate' };
    }
    if (cert.publicKey.asymmetricKeyType !== 'rsa')
        return { ok: false, reason: 'not_a_certificate' };
    const from = dateOf(cert, 'validFrom');
    const to = dateOf(cert, 'validTo');
    const t = now.getTime();
    if (!Number.isFinite(from) || !Number.isFinite(to) || t < from || t > to)
        return { ok: false, reason: 'not_currently_valid' };
    return { ok: true, pem: `${match[0]}\n`, notAfter: to };
}
export class PayPalCertificateCache {
    options;
    entries = new Map();
    inFlight = new Map();
    fetchTimes = [];
    clock;
    ttlMs;
    maxEntries;
    maxBodyBytes;
    timeoutMs;
    maxFetchesPerMinute;
    constructor(options) {
        this.options = options;
        if (typeof options?.fetch !== 'function')
            throw new Error('a fetch function is required');
        this.clock = options.clock ?? (() => new Date());
        this.ttlMs = (options.ttlSeconds ?? 86_400) * 1000;
        this.maxEntries = options.maxEntries ?? 16;
        this.maxBodyBytes = options.maxBodyBytes ?? 32_768;
        this.timeoutMs = options.timeoutMs ?? 5_000;
        this.maxFetchesPerMinute = options.maxFetchesPerMinute ?? 10;
    }
    /** Synchronous lookup for PayPalBillingAdapter: the cached PEM if the URL is allowed and the certificate is still valid. */
    certificateFor(url) {
        if (!isAllowedPayPalCertificateUrl(url))
            return undefined;
        const entry = this.entries.get(url);
        if (!entry)
            return undefined;
        const now = this.clock().getTime();
        if (now > entry.until || now > entry.notAfter) {
            this.entries.delete(url);
            return undefined;
        }
        return entry.pem;
    }
    /** Makes sure the certificate for an allowed URL is cached. Never throws. */
    prefetch(url) {
        if (!isAllowedPayPalCertificateUrl(url))
            return Promise.resolve({ ok: false, reason: 'url_not_allowed' });
        if (this.certificateFor(url) !== undefined)
            return Promise.resolve({ ok: true, source: 'cache' });
        const running = this.inFlight.get(url);
        if (running)
            return running;
        const task = this.fetchAndStore(url).finally(() => this.inFlight.delete(url));
        this.inFlight.set(url, task);
        return task;
    }
    async fetchAndStore(url) {
        const now = this.clock().getTime();
        this.fetchTimes = this.fetchTimes.filter(t => now - t < 60_000);
        if (this.fetchTimes.length >= this.maxFetchesPerMinute)
            return { ok: false, reason: 'rate_limited' };
        this.fetchTimes.push(now);
        let body;
        try {
            const response = await this.options.fetch(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs) });
            if (!response.ok)
                return { ok: false, reason: 'fetch_failed' };
            body = await response.text();
        }
        catch {
            return { ok: false, reason: 'fetch_failed' };
        }
        if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > this.maxBodyBytes)
            return { ok: false, reason: 'not_a_certificate' };
        const checked = checkPayPalCertificate(body, this.clock());
        if (!checked.ok)
            return checked;
        if (!this.entries.has(url) && this.entries.size >= this.maxEntries) {
            const oldest = this.entries.keys().next().value;
            if (oldest !== undefined)
                this.entries.delete(oldest);
        }
        this.entries.set(url, { pem: checked.pem, until: this.clock().getTime() + this.ttlMs, notAfter: checked.notAfter });
        return { ok: true, source: 'fetched' };
    }
}
