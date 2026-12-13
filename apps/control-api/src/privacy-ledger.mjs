/** Cross-product privacy ledger (issue #158): consent, operator permission, data-request orchestration, signed receipts
 * and an exception log. This is policy and audit code only. It does not make a legal determination, and nothing here
 * is legal sign-off. Production ingestion stays blocked until the owner sets productionAttested after the compliant
 * agreements and data minimisation review have been completed outside this code.
 *
 * Every entry is tenant-scoped (organisationId), append-only and carries an HMAC receipt over its canonical JSON.
 * The store is injected. createMemoryStore is for tests and local use. The PostgreSQL store is privacy-ledger-pg.mjs
 * (migrations 0034 and 0047), used through the async ledger (privacy-ledger-async.mjs) by the route in privacy-ledger-http.mjs. */
import {createHmac, timingSafeEqual} from 'node:crypto';
import {canonicalJson} from '../../../packages/control-plane/dist/outbox.js';

/** Products a ledger entry may name. Migration 0047 widened the table CHECK to synced and solo. */
export const PRIVACY_PRODUCTS = Object.freeze(['sorted', 'supercharged', 'scheduled', 'skilled', 'front_desk', 'synced', 'solo']);
export const CONSENT_PURPOSES = Object.freeze(['third_party_ai', 'telephony']);
const ADMIN_ROLES = new Set(['owner', 'admin']);
const ID = /^[A-Za-z0-9:_.-]{1,200}$/;
export const ACTIONS = new Set(['grant', 'withdraw']);

export const valid = (v) => typeof v === 'string' && ID.test(v);
const isoNow = () => new Date().toISOString();

/** Append-only in-memory store. Entries are copied in and out so callers cannot mutate them. */
export function createMemoryStore() {
  const entries = [];
  return {
    append(entry) { entries.push(structuredClone(entry)); return entries.length; },
    list(organisationId) { return entries.filter((e) => e.organisationId === organisationId).map((e) => structuredClone(e)); },
  };
}

export function signReceipt(secret, entry) {
  const { receipt, ...unsigned } = entry;
  return createHmac('sha256', secret).update(canonicalJson(unsigned)).digest('hex');
}

/** True only when the stored receipt matches the entry body under this secret. */
export function verifyReceipt(secret, entry) {
  if (typeof entry?.receipt !== 'string') return false;
  const a = Buffer.from(entry.receipt), b = Buffer.from(signReceipt(secret, entry));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Shared constructor checks for the sync and async ledgers. Throws TypeError on a bad secret or provider registry. */
export function checkSecretAndProviders(secret, providers) {
  if (typeof secret !== 'string' || secret.length < 32) throw new TypeError('receipt secret must be at least 32 characters');
  for (const [name, p] of Object.entries(providers)) {
    if (!valid(name) || !Array.isArray(p?.purposes) || !Array.isArray(p?.regions) || !valid(p?.disclosureVersion)) throw new TypeError(`invalid provider disclosure: ${name}`);
    if (!p.purposes.every((x) => CONSENT_PURPOSES.includes(x))) throw new TypeError(`unknown purpose for provider: ${name}`);
  }
}

/** Operator authority: role and granular scope both required. Company-wide data actions need the owner role. */
export function authorise(actor, scope, { companyWide = false } = {}) {
  if (!actor || !valid(actor.subject) || !Array.isArray(actor.scopes) || !actor.scopes.includes(scope)) return 'missing_scope';
  if (companyWide ? actor.role !== 'owner' : !ADMIN_ROLES.has(actor.role)) return 'insufficient_role';
  return null;
}

/**
 * providers: operator-supplied disclosure registry, e.g.
 *   { 'example-ai': { purposes: ['third_party_ai'], regions: ['eu-west-1'], disclosureVersion: '2026-01' } }
 * Every consent grant must name a registered provider, a purpose it serves, a listed region and the current disclosure version.
 */
export function createPrivacyLedger({ secret, providers = {}, store = createMemoryStore(), productionAttested = false, clock = isoNow } = {}) {
  checkSecretAndProviders(secret, providers);
  const requests = new Map();

  function append(organisationId, body) {
    const entry = { ...body, organisationId, occurredAt: clock() };
    entry.receipt = signReceipt(secret, entry);
    store.append(entry);
    return entry;
  }

  /** Records a grant or withdrawal of one purpose for one site, product and provider. */
  function recordConsent({ organisationId, siteId, product, purpose, provider, action, region, disclosureVersion, actor }) {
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
    const entry = append(organisationId, { kind: 'consent', siteId, product, purpose, provider: provider ?? null,
      region: region ?? null, disclosureVersion: disclosureVersion ?? null, action, actorSubject: actor.subject });
    return { ok: true, receipt: entry.receipt };
  }

  /** Latest decision wins. Production is refused unless the owner has attested the release gate. */
  function decideIngestion({ organisationId, siteId, product, purpose, provider, environment }) {
    if (environment === 'production' && productionAttested !== true) return { allowed: false, reason: 'production_not_attested' };
    const latest = store.list(organisationId).filter((e) => e.kind === 'consent' && e.siteId === siteId && e.product === product
      && e.purpose === purpose && e.provider === (provider ?? null)).at(-1);
    if (!latest) return { allowed: false, reason: 'consent_missing' };
    if (latest.action !== 'grant') return { allowed: false, reason: 'consent_withdrawn' };
    const current = Object.hasOwn(providers, provider) ? providers[provider] : undefined;
    if (!current || current.disclosureVersion !== latest.disclosureVersion) return { allowed: false, reason: 'disclosure_outdated' };
    return { allowed: true, reason: null };
  }

  /** Opens a data request. Each product gets a pending subrequest, and the request completes only when all of them are done. */
  function requestDataAction({ organisationId, requestId, kind, scope, siteId, actor, products = PRIVACY_PRODUCTS }) {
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
    const receipt = append(organisationId, { kind: 'data_request', requestId, action: kind, scope, siteId: request.siteId,
      products: [...products], actorSubject: actor.subject }).receipt;
    return { ok: true, receipt, status: 'open' };
  }

  /** Records one product's result. A failure is written to the exception log and keeps the request open. */
  function recordSubrequest({ organisationId, requestId, product, outcome }) {
    const request = requests.get(`${organisationId}|${requestId}`);
    if (!request || !Object.hasOwn(request.subrequests, product) || !['done', 'failed'].includes(outcome)) return { ok: false, reason: 'not_found' };
    request.subrequests[product] = outcome;
    append(organisationId, { kind: outcome === 'done' ? 'subrequest_done' : 'exception', requestId, product });
    const values = Object.values(request.subrequests);
    if (values.every((v) => v === 'done')) request.status = 'complete';
    else if (values.includes('failed')) request.status = 'open';
    return { ok: true, status: request.status };
  }

  /** Tenant-scoped read: another organisation's request id returns null. */
  function getRequest({ organisationId, requestId }) {
    const request = requests.get(`${organisationId}|${requestId}`);
    return request ? structuredClone(request) : null;
  }

  function exceptions(organisationId) {
    return store.list(organisationId).filter((e) => e.kind === 'exception');
  }

  return { recordConsent, decideIngestion, requestDataAction, recordSubrequest, getRequest, exceptions, store };
}
