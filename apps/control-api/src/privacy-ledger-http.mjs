/** Privacy ledger routes (issue #158). Mounted by privacy-ledger-mount.mjs only when TITAN_PRIVACY_LEDGER_ENABLED=1.
 *
 * Product service token (a product listed in TITAN_PRIVACY_LEDGER_PRODUCTS):
 *   POST /v1/privacy/consents                                  consent grant or withdrawal for one site and purpose
 *   POST /v1/privacy/data-requests/<requestId>/subrequests     this product's result for a data request: done or failed
 *   GET  /v1/privacy/ingestion?siteId=&purpose=&provider=&environment=   may this product send data to the provider?
 * Operator service token (audience TITAN_PRIVACY_LEDGER_OPERATOR_AUDIENCE):
 *   POST /v1/privacy/data-requests                             open an export or erase request across the products
 * Either token:
 *   GET  /v1/privacy/data-requests/<requestId>                 the request and each product's state
 *
 * The organisation always comes from the verified token's organisation claim, never from the body or query, and the
 * product from the token's audience. Consent and data requests name the person who asked (actorSubject); Central looks
 * up that person's role in the organisation (titan.scoped_member_role), and the granular scopes come from the token's
 * scope claim (consent:manage, data:export, data:erase). The ledger's rules apply unchanged (privacy-ledger.mjs):
 * owner or admin for consent and site requests, owner for company-wide requests, registered and current provider
 * disclosures, and production ingestion refused until the owner attests the release gate. Policy and audit code only:
 * nothing here is legal sign-off.
 */
import { bearer, readJsonObject, BODY_ERROR_STATUS } from './service-route-auth.mjs';
import { respond } from './shared-helpers.mjs';

export const OPERATOR_CALLER = 'operator';
const REQUEST = /^\/v1\/privacy\/data-requests\/([A-Za-z0-9:_.-]{1,200})(\/subrequests)?$/;
const PATHS = Object.freeze({ consents: '/v1/privacy/consents', requests: '/v1/privacy/data-requests', ingestion: '/v1/privacy/ingestion' });

const STATUS = Object.freeze({
  invalid_scope: 400, invalid_consent: 400, invalid_request: 400, invalid_products: 400,
  missing_scope: 403, insufficient_role: 403, operator_required: 403, product_required: 403,
  provider_not_registered: 422, region_not_disclosed: 422, disclosure_outdated: 422,
  duplicate_request: 409, not_found: 404,
});
const statusOf = (out, okStatus) => (out.ok ? okStatus : STATUS[out.reason] ?? 400);
const text = (v) => (typeof v === 'string' ? v : undefined);

export function createPrivacyLedgerHandler({ verifyCaller, ledger, memberRole, logger = () => {} } = {}) {
  if (typeof verifyCaller !== 'function' || !ledger || typeof memberRole !== 'function') throw new TypeError('privacy ledger route dependencies required');
  const audit = (fields) => { try { logger('privacy_ledger_route', fields); } catch { /* logging never changes the answer */ } };

  async function actorFor(caller, actorSubject) {
    if (typeof actorSubject !== 'string' || actorSubject.length < 1 || actorSubject.length > 200) return null;
    const role = await memberRole(caller.organisationId, actorSubject);
    return { subject: actorSubject, role: role ?? 'none', scopes: [...caller.scopes] };
  }

  async function route(req, url, caller) {
    const path = url.pathname;
    const isOperator = caller.product === OPERATOR_CALLER;
    const org = caller.organisationId;
    if (path === PATHS.consents) {
      if (req.method !== 'POST') return [405, { error: 'method_not_allowed' }];
      if (isOperator || !caller.app) return [403, { ok: false, reason: 'product_required' }];
      const body = await readJsonObject(req);
      const actor = await actorFor(caller, body.actorSubject);
      if (!actor) return [400, { ok: false, reason: 'invalid_request' }];
      const out = await ledger.recordConsent({ organisationId: org, siteId: text(body.siteId), product: caller.app,
        purpose: text(body.purpose), provider: text(body.provider) ?? null, action: text(body.action),
        region: text(body.region) ?? null, disclosureVersion: text(body.disclosureVersion) ?? null, actor });
      return [statusOf(out, 201), out];
    }
    if (path === PATHS.requests) {
      if (req.method !== 'POST') return [405, { error: 'method_not_allowed' }];
      if (!isOperator) return [403, { ok: false, reason: 'operator_required' }];
      const body = await readJsonObject(req);
      const actor = await actorFor(caller, body.actorSubject);
      if (!actor) return [400, { ok: false, reason: 'invalid_request' }];
      const out = await ledger.requestDataAction({ organisationId: org, requestId: text(body.requestId), kind: text(body.kind),
        scope: text(body.scope), siteId: text(body.siteId), actor, ...(body.products !== undefined ? { products: body.products } : {}) });
      return [statusOf(out, 201), out];
    }
    if (path === PATHS.ingestion) {
      if (req.method !== 'GET') return [405, { error: 'method_not_allowed' }];
      if (isOperator || !caller.app) return [403, { ok: false, reason: 'product_required' }];
      const q = url.searchParams;
      const out = await ledger.decideIngestion({ organisationId: org, siteId: q.get('siteId') ?? undefined, product: caller.app,
        purpose: q.get('purpose') ?? undefined, provider: q.get('provider') ?? undefined, environment: q.get('environment') ?? undefined });
      return [200, out];
    }
    const match = REQUEST.exec(path);
    if (!match) return null;
    const requestId = match[1];
    if (match[2]) {
      if (req.method !== 'POST') return [405, { error: 'method_not_allowed' }];
      if (isOperator || !caller.app) return [403, { ok: false, reason: 'product_required' }];
      const body = await readJsonObject(req);
      const out = await ledger.recordSubrequest({ organisationId: org, requestId, product: caller.app, outcome: text(body.outcome) });
      return [statusOf(out, 200), out];
    }
    if (req.method !== 'GET') return [405, { error: 'method_not_allowed' }];
    const request = await ledger.getRequest({ organisationId: org, requestId });
    return request ? [200, { ok: true, request }] : [404, { ok: false, reason: 'not_found' }];
  }

  return async function handle(req, res) {
    let url;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return false; }
    if (!url.pathname.startsWith('/v1/privacy/')) return false;
    if (url.search && url.pathname !== PATHS.ingestion) { respond(res, 400, { error: 'unexpected_query' }); return true; }
    const token = bearer(req);
    let caller;
    try { if (!token) throw new Error('no token'); caller = await verifyCaller(token); } catch {
      audit({ path: url.pathname.split('/').slice(0, 4).join('/'), outcome: 'unauthenticated' });
      respond(res, 401, { error: 'unauthenticated' }, { 'www-authenticate': 'Bearer' });
      return true;
    }
    try {
      const answer = await route(req, url, caller);
      if (!answer) { respond(res, 404, { error: 'not_found' }); return true; }
      const [status, body] = answer;
      audit({ path: url.pathname.split('/').slice(0, 4).join('/'), caller: caller.product, status, outcome: body.ok === false ? body.reason : 'ok' });
      respond(res, status, body);
    } catch (error) {
      if (BODY_ERROR_STATUS[error?.message]) { respond(res, BODY_ERROR_STATUS[error.message], { error: error.message }); return true; }
      audit({ caller: caller.product, outcome: 'store_unavailable', error_class: String(error?.name ?? 'Error').slice(0, 64) });
      respond(res, 503, { ok: false, reason: 'store_unavailable' });
    }
    return true;
  };
}
