/** Async privacy ledger (issue #158). Same rules, same results and same receipts as createPrivacyLedger in
 * privacy-ledger.mjs, but store.append and store.list may return promises. Use this with createPrivacyPgStore
 * (privacy-ledger-pg.mjs, migration 0034). The synchronous ledger stays for the in-memory store and its tests.
 * The decision logic is kept in step with the sync ledger; test/privacy-ledger-async.test.mjs runs the same
 * scenarios through both and checks they agree. This is policy and audit code only. It is not legal sign-off.
 *
 * Open data requests are held in process memory, as in the sync ledger. Only ledger entries reach the store. */
import {
  PRIVACY_PRODUCTS, CONSENT_PURPOSES, ACTIONS, valid, signReceipt, authorise, checkSecretAndProviders, createMemoryStore,
} from './privacy-ledger.mjs';

const isoNow = () => new Date().toISOString();

/** Same contract as createPrivacyLedger, with awaited store calls. Returns a Promise for every method. */
export function createAsyncPrivacyLedger({ secret, providers = {}, store = createMemoryStore(), productionAttested = false, clock = isoNow } = {}) {
  checkSecretAndProviders(secret, providers);
  const requests = new Map();

  async function append(organisationId, body) {
    const entry = { ...body, organisationId, occurredAt: clock() };
    entry.receipt = signReceipt(secret, entry);
    await store.append(entry);
    return entry;
  }

  /** Records a grant or withdrawal of one purpose for one site, product and provider. */
  async function recordConsent({ organisationId, siteId, product, purpose, provider, action, region, disclosureVersion, actor }) {
    if (!valid(organisationId) || !valid(siteId)) return { ok: false, reason: 'invalid_scope' };
    if (!PRIVACY_PRODUCTS.includes(product) || !CONSENT_PURPOSES.includes(purpose) || !ACTIONS.has(action)) return { ok: false, reason: 'invalid_consent' };
    const denied = authorise(actor, 'consent:manage');
    if (denied) return { ok: false, reason: denied };
    if (action === 'grant') {
      const p = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
      if (!p || !p.purposes.includes(purpose)) return { ok: false, reason: 'provider_not_registered' };
      if (!p.regions.includes(region)) return { ok: false, reason: 'region_not_disclosed' };
      if (disclosureVersion !== p.disclosureVersion) return { ok: false, reason: 'disclosure_outdated' };
    }
    const entry = await append(organisationId, { kind: 'consent', siteId, product, purpose, provider: provider ?? null,
      region: region ?? null, disclosureVersion: disclosureVersion ?? null, action, actorSubject: actor.subject });
    return { ok: true, receipt: entry.receipt };
  }

  /** Latest decision wins. Production is refused unless the owner has attested the release gate. */
  async function decideIngestion({ organisationId, siteId, product, purpose, provider, environment }) {
    if (environment === 'production' && productionAttested !== true) return { allowed: false, reason: 'production_not_attested' };
    const entries = await store.list(organisationId);
    const latest = entries.filter((e) => e.kind === 'consent' && e.siteId === siteId && e.product === product
      && e.purpose === purpose && e.provider === (provider ?? null)).at(-1);
    if (!latest) return { allowed: false, reason: 'consent_missing' };
    if (latest.action !== 'grant') return { allowed: false, reason: 'consent_withdrawn' };
    const current = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    if (!current || current.disclosureVersion !== latest.disclosureVersion) return { allowed: false, reason: 'disclosure_outdated' };
    return { allowed: true, reason: null };
  }

  /** Opens a data request. Each product gets a pending subrequest, and the request completes only when all of them are done. */
  async function requestDataAction({ organisationId, requestId, kind, scope, siteId, actor, products = PRIVACY_PRODUCTS }) {
    if (!valid(organisationId) || !valid(requestId) || !['export', 'erase'].includes(kind) || !['site', 'company'].includes(scope)) return { ok: false, reason: 'invalid_request' };
    if (scope === 'site' && !valid(siteId)) return { ok: false, reason: 'invalid_scope' };
    if (!Array.isArray(products) || products.length < 1 || !products.every((p) => PRIVACY_PRODUCTS.includes(p))) return { ok: false, reason: 'invalid_products' };
    const denied = authorise(actor, kind === 'export' ? 'data:export' : 'data:erase', { companyWide: scope === 'company' });
    if (denied) return { ok: false, reason: denied };
    const key = `${organisationId}|${requestId}`;
    if (requests.has(key)) return { ok: false, reason: 'duplicate_request' };
    const request = { organisationId, requestId, kind, scope, siteId: scope === 'site' ? siteId : null,
      subrequests: Object.fromEntries(products.map((p) => [p, 'pending'])), status: 'open' };
    requests.set(key, request);
    const entry = await append(organisationId, { kind: 'data_request', requestId, action: kind, scope, siteId: request.siteId,
      products: [...products], actorSubject: actor.subject });
    return { ok: true, receipt: entry.receipt, status: 'open' };
  }

  /** Records one product's result. A failure is written to the exception log and keeps the request open. */
  async function recordSubrequest({ organisationId, requestId, product, outcome }) {
    const request = requests.get(`${organisationId}|${requestId}`);
    if (!request || !Object.hasOwn(request.subrequests, product) || !['done', 'failed'].includes(outcome)) return { ok: false, reason: 'not_found' };
    request.subrequests[product] = outcome;
    await append(organisationId, { kind: outcome === 'done' ? 'subrequest_done' : 'exception', requestId, product });
    const values = Object.values(request.subrequests);
    if (values.every((v) => v === 'done')) request.status = 'complete';
    else if (values.includes('failed')) request.status = 'open';
    return { ok: true, status: request.status };
  }

  /** Tenant-scoped read: another organisation's request id returns null. */
  async function getRequest({ organisationId, requestId }) {
    const request = requests.get(`${organisationId}|${requestId}`);
    return request ? structuredClone(request) : null;
  }

  async function exceptions(organisationId) {
    return (await store.list(organisationId)).filter((e) => e.kind === 'exception');
  }

  return { recordConsent, decideIngestion, requestDataAction, recordSubrequest, getRequest, exceptions, store };
}
