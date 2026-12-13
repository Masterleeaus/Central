/** Customer onboarding routes (issue #41). Off by default: served only when TITAN_ONBOARDING_ENABLED=1, which also
 * needs the operator plane, a database and link key sets (see createOperatorPlane). Unset or 0 answers 404.
 *
 *   POST /v1/onboarding                       owner     start, or return the same onboarding for a repeated request
 *   GET  /v1/onboarding/{id}                  owner     progress, with one structured result per product
 *   POST /v1/onboarding/{id}/owner-proof      owner     record the owner proof: {"evidence":"<JSON text>"}
 *   POST /v1/onboarding/provision             operator  provision, or resume a failed onboarding (same request body)
 *   POST /v1/onboarding/{id}/rollback         operator  revoke what a failed onboarding granted; final
 *
 * The owner is the Logto subject of the verified bearer token, never a body field. Operator authority is checked
 * against Logto on each request by authoriseOperator, as on /v1/admin/. Every write goes through OnboardingService,
 * which changes access only through TrustedProvisioningService. Responses carry codes, never error text.
 */
import { OnboardingError } from '../../../packages/control-plane/dist/index.js';
import { isObject } from './shared-helpers.mjs';

export const ONBOARDING_PREFIX = '/v1/onboarding';
const ONBOARDING_GATE = 'TITAN_ONBOARDING_ENABLED';
const ID = /^\/v1\/onboarding\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\/owner-proof|\/rollback)?$/i;
const MAX_BODY = 32768;
const headers = Object.freeze({ 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' });
const send = (res, status, body) => { res.writeHead(status, headers); res.end(JSON.stringify(body)); };
const bearer = (req) => { const h = req.headers?.authorization; return typeof h === 'string' && /^Bearer [A-Za-z0-9_.-]+$/.test(h) ? h.slice(7) : undefined; };

/** True when TITAN_ONBOARDING_ENABLED=1. Unset, empty or 0 is off. Any other value fails startup. */
export function readOnboardingGate(env) {
  const raw = env[ONBOARDING_GATE];
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error(`invalid ${ONBOARDING_GATE}`);
}

const STATUS = Object.freeze({
  invalid_request: 400, unauthenticated: 401, owner_proof_rejected: 403, not_found: 404,
  idempotency_conflict: 409, invalid_state: 409, rolled_back: 409, stale_revision: 409, duplicate: 409, retry_limit: 409,
});

/** Only what the caller needs. Request digests, proof digests and internal request IDs stay server-side. */
function view(row) {
  return {
    id: row.id, organisationId: row.organisationId, state: row.state, products: [...row.products],
    ownerProved: row.ownerProofDigest !== undefined, failureCode: row.failureCode ?? null,
    rolledBack: row.rolledBackAt !== undefined, revision: row.revision,
    ...(Array.isArray(row.productResults) ? {
      productResults: row.productResults.map((p) => ({ application: p.application, outcome: p.outcome, failureCode: p.failureCode ?? null,
        accountLinkRequired: p.accountLinkRequired, attempts: p.attempts, rolledBack: p.rolledBackAt !== undefined })),
    } : {}),
  };
}

async function readJson(req) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers?.['content-type'] ?? '')) throw Object.assign(new Error('unsupported_media_type'), { status: 415 });
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) throw Object.assign(new Error('payload_too_large'), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
}

export function createOnboardingHandler({ verifyToken, authoriseOperator, service, logger = () => {} } = {}) {
  if (typeof verifyToken !== 'function' || typeof authoriseOperator !== 'function' || typeof service?.start !== 'function') {
    throw new TypeError('onboarding requires token verification, operator authority and the onboarding service');
  }
  const audit = (event, fields = {}) => { try { logger(event, fields); } catch { /* never alters the response */ } };
  return async (req, res) => {
    let url;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { send(res, 400, { error: 'invalid_url' }); return true; }
    const path = url.pathname;
    if (path !== ONBOARDING_PREFIX && !path.startsWith(ONBOARDING_PREFIX + '/')) return false;
    const match = path.match(ID);
    let route;
    if (path === ONBOARDING_PREFIX) route = { name: 'start', method: 'POST', operator: false };
    else if (path === ONBOARDING_PREFIX + '/provision') route = { name: 'provision', method: 'POST', operator: true };
    else if (match && match[2] === undefined) route = { name: 'progress', method: 'GET', operator: false, id: match[1].toLowerCase() };
    else if (match && match[2] === '/owner-proof') route = { name: 'owner_proof', method: 'POST', operator: false, id: match[1].toLowerCase() };
    else if (match && match[2] === '/rollback') route = { name: 'rollback', method: 'POST', operator: true, id: match[1].toLowerCase() };
    else { send(res, 404, { error: 'not_found' }); return true; }
    if (req.method !== route.method) { send(res, 405, { error: 'method_not_allowed' }); return true; }
    if (url.search) { send(res, 400, { error: 'unexpected_query' }); return true; }
    const token = bearer(req);
    if (!token) { send(res, 401, { error: 'unauthenticated' }); return true; }
    let principal;
    try { principal = await verifyToken(token); if (typeof principal?.logtoSubject !== 'string' || !principal.logtoSubject) throw Error('bad principal'); }
    catch { send(res, 401, { error: 'unauthenticated' }); return true; }
    let actor;
    if (route.operator) {
      let allowed;
      try { allowed = await authoriseOperator(principal) === true; } catch { send(res, 503, { error: 'authority_unavailable' }); return true; }
      if (!allowed) { send(res, 403, { error: 'forbidden' }); return true; }
      actor = { logtoSubject: principal.logtoSubject, operatorAuthorityVerified: true };
    }
    const owner = { logtoSubject: principal.logtoSubject, verified: true };
    try {
      let body;
      if (route.name !== 'progress' && route.name !== 'rollback') body = await readJson(req);
      let result;
      switch (route.name) {
        case 'start': result = await service.start(owner, body); break;
        case 'progress': result = await service.progressForOwner(owner, route.id); break;
        case 'owner_proof':
          if (!isObject(body) || Object.keys(body).length !== 1 || typeof body.evidence !== 'string') { send(res, 400, { error: 'invalid_request' }); return true; }
          result = await service.proveOwner(owner, route.id, body.evidence); break;
        case 'provision': result = await service.provision(actor, body); break;
        case 'rollback':
          if (req.headers?.['content-length'] && req.headers['content-length'] !== '0') { send(res, 400, { error: 'unexpected_body' }); return true; }
          result = await service.rollback(actor, route.id); break;
      }
      // Operators see the per-product results with the outcome. The read is scoped to the onboarding's organisation.
      if (route.operator) result = await service.progressForOrganisation(result.organisationId, result.id);
      audit('onboarding_' + route.name, { state: result.state, outcome: 'success' });
      send(res, 200, { onboarding: view(result) });
    } catch (error) {
      if (typeof error?.status === 'number') { send(res, error.status, { error: error.message }); return true; }
      if (error instanceof OnboardingError && Object.hasOwn(STATUS, error.code)) {
        audit('onboarding_' + route.name + '_refused', { code: error.code });
        send(res, STATUS[error.code], { error: error.code });
        return true;
      }
      audit('onboarding_' + route.name + '_failed', { error_class: error?.name });
      send(res, 503, { error: 'onboarding_unavailable' });
    }
    return true;
  };
}
