// PayPal certificate cache (issue #35): fetches only allowed URLs through an injected fetch, keeps only a certificate
// that parses and is valid now, and refuses everything else. No network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PayPalCertificateCache, checkPayPalCertificate } from '../dist/index.js';
import { selfSignedCertificate } from './helpers/self-signed-cert.mjs';

const URL_A = 'https://api.paypal.com/v1/notifications/certs/CERT-aaaa';
const URL_B = 'https://api-m.paypal.com/v1/notifications/certs/CERT-bbbb';
const good = selfSignedCertificate();

function fakeFetch(respond) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const r = await respond(url);
    if (r instanceof Error) throw r;
    return { ok: r.status === 200, status: r.status, text: async () => r.body };
  };
  return { fetch, calls };
}

test('an allowed URL is fetched once with redirects refused, then served from the cache', async () => {
  const f = fakeFetch(() => ({ status: 200, body: good.certificatePem }));
  const cache = new PayPalCertificateCache({ fetch: f.fetch });
  assert.equal(cache.certificateFor(URL_A), undefined);
  assert.deepEqual(await cache.prefetch(URL_A), { ok: true, source: 'fetched' });
  assert.deepEqual(await cache.prefetch(URL_A), { ok: true, source: 'cache' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.redirect, 'error');
  assert.equal(f.calls[0].init.method, 'GET');
  assert.ok(f.calls[0].init.signal instanceof AbortSignal);
  assert.match(cache.certificateFor(URL_A), /^-----BEGIN CERTIFICATE-----/);
  assert.equal(cache.certificateFor(URL_B), undefined);
});

test('concurrent prefetches for one URL share one fetch', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = fakeFetch(async () => { await gate; return { status: 200, body: good.certificatePem }; });
  const cache = new PayPalCertificateCache({ fetch: f.fetch });
  const both = Promise.all([cache.prefetch(URL_A), cache.prefetch(URL_A)]);
  release();
  assert.deepEqual((await both).map((r) => r.ok), [true, true]);
  assert.equal(f.calls.length, 1);
});

test('a URL that is not allowed is never fetched', async () => {
  const f = fakeFetch(() => ({ status: 200, body: good.certificatePem }));
  const cache = new PayPalCertificateCache({ fetch: f.fetch });
  for (const url of ['https://evil.example/v1/notifications/certs/CERT-1', 'http://api.paypal.com/v1/notifications/certs/CERT-1', 'https://api.paypal.com:444/v1/notifications/certs/CERT-1']) {
    assert.deepEqual(await cache.prefetch(url), { ok: false, reason: 'url_not_allowed' });
    assert.equal(cache.certificateFor(url), undefined);
  }
  assert.equal(f.calls.length, 0);
});

test('refused bodies: error status, network failure, not a certificate, too large, wrong key type, not valid now', async () => {
  const expired = selfSignedCertificate({ notBefore: new Date('2020-01-01T00:00:00Z'), notAfter: new Date('2021-01-01T00:00:00Z') });
  const future = selfSignedCertificate({ notBefore: new Date(Date.now() + 86_400_000), notAfter: new Date(Date.now() + 2 * 86_400_000) });
  const ec = selfSignedCertificate({ keyType: 'ec' });
  const cases = [
    [{ status: 404, body: good.certificatePem }, 'fetch_failed'],
    [new Error('network down'), 'fetch_failed'],
    [{ status: 200, body: 'hello' }, 'not_a_certificate'],
    [{ status: 200, body: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' }, 'not_a_certificate'],
    [{ status: 200, body: good.certificatePem + 'x'.repeat(40_000) }, 'not_a_certificate'],
    [{ status: 200, body: ec.certificatePem }, 'not_a_certificate'],
    [{ status: 200, body: expired.certificatePem }, 'not_currently_valid'],
    [{ status: 200, body: future.certificatePem }, 'not_currently_valid'],
  ];
  for (const [response, reason] of cases) {
    const cache = new PayPalCertificateCache({ fetch: fakeFetch(() => response).fetch });
    assert.deepEqual(await cache.prefetch(URL_A), { ok: false, reason }, reason);
    assert.equal(cache.certificateFor(URL_A), undefined, reason);
  }
});

test('a cached certificate is dropped once its cache lifetime or the certificate itself expires', async () => {
  let now = new Date();
  const f = fakeFetch(() => ({ status: 200, body: good.certificatePem }));
  const cache = new PayPalCertificateCache({ fetch: f.fetch, clock: () => now, ttlSeconds: 60 });
  await cache.prefetch(URL_A);
  now = new Date(now.getTime() + 61_000);
  assert.equal(cache.certificateFor(URL_A), undefined, 'ttl passed');
  await cache.prefetch(URL_A);
  assert.equal(f.calls.length, 2);
  now = new Date(Date.now() + 3 * 86_400_000);
  const longCache = new PayPalCertificateCache({ fetch: f.fetch, clock: () => now });
  now = new Date();
  await longCache.prefetch(URL_A);
  now = new Date(Date.now() + 3 * 86_400_000);
  assert.equal(longCache.certificateFor(URL_A), undefined, 'certificate validity passed');
});

test('fetches are capped per minute and the cache holds a bounded number of entries', async () => {
  const now = new Date();
  const f = fakeFetch(() => ({ status: 200, body: good.certificatePem }));
  const cache = new PayPalCertificateCache({ fetch: f.fetch, clock: () => now, maxFetchesPerMinute: 2, maxEntries: 1 });
  assert.equal((await cache.prefetch(URL_A)).ok, true);
  assert.equal((await cache.prefetch(URL_B)).ok, true);
  assert.equal(cache.certificateFor(URL_A), undefined, 'the oldest entry was evicted');
  assert.deepEqual(await cache.prefetch('https://api.paypal.com/v1/notifications/certs/CERT-cccc'), { ok: false, reason: 'rate_limited' });
  assert.equal(f.calls.length, 2);
  assert.throws(() => new PayPalCertificateCache({}), /fetch/);
});

test('checkPayPalCertificate keeps only the first certificate block', () => {
  const other = selfSignedCertificate({ cn: 'second.invalid' });
  const checked = checkPayPalCertificate(good.certificatePem + other.certificatePem, new Date());
  assert.equal(checked.ok, true);
  assert.equal(checked.pem.trim(), good.certificatePem.trim());
});
