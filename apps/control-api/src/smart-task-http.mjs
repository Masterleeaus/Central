/** Smart task routes for products (issue #159). Mounted by smart-task-mount.mjs only when TITAN_SMART_TASKS_ENABLED=1.
 *
 *   POST /v1/smart-tasks                     create, then validate against the deployment's allowed policy scopes
 *   GET  /v1/smart-tasks/<taskId>            read one task of the caller's organisation
 *   POST /v1/smart-tasks/<taskId>/approve    approve; the approver must be an active owner or admin of the organisation
 *   POST /v1/smart-tasks/<taskId>/result     executor report: status executing, succeeded, failed or compensated
 *   POST /v1/smart-tasks/<taskId>/escalate   failed -> manual_intervention
 *
 * Every route needs a product service token (service-route-auth.mjs). The organisation comes from the token's
 * organisation claim, never from the body, and the task's app (productId) is the calling product. A body that names
 * another app is refused (product_mismatch). Bodies are JSON objects of at most 8 KiB.
 * The orchestrator (smart-task-orchestration.mjs) keeps its own rules: tenant checks, idempotency, approval expiry,
 * limits (a task over the fair-use line is refused, as built) and "only a succeeded task with a receipt counts".
 */
import { bearer, readJsonObject, BODY_ERROR_STATUS } from './service-route-auth.mjs';
import { respond } from './shared-helpers.mjs';

const BASE = '/v1/smart-tasks';
const ITEM = /^\/v1\/smart-tasks\/([A-Za-z0-9:_-]{1,128})(?:\/(approve|result|escalate))?$/;
const KEY = /^[A-Za-z0-9:_-]{1,120}$/;
export const APPROVER_ROLES = Object.freeze(['owner', 'admin']);
export const RESULT_STATUSES = Object.freeze(['executing', 'succeeded', 'failed', 'compensated']);

/** Refusal code -> HTTP status. Anything not listed is 409. */
const STATUS = Object.freeze({
  feature_disabled: 503, invalid_request: 400, invalid_policy: 400, receipt_required: 400, product_required: 400,
  not_found: 404, scope_not_permitted: 422, approver_not_permitted: 403, product_mismatch: 403,
  daily_limit_reached: 429, monthly_limit_reached: 429,
});
const statusOf = (result, okStatus = 200) => (result.ok ? okStatus : STATUS[result.code] ?? 409);

export function createSmartTaskHandler({ verifyCaller, orchestrator, memberRoles, allowedScopes, logger = () => {} } = {}) {
  if (typeof verifyCaller !== 'function' || !orchestrator || typeof memberRoles?.roleOf !== 'function') {
    throw new TypeError('smart task route dependencies required');
  }
  if (!Array.isArray(allowedScopes) || allowedScopes.length < 1) throw new TypeError('allowed scopes required');
  const scopes = Object.freeze([...allowedScopes]);
  const audit = (fields) => { try { logger('smart_task_route', fields); } catch { /* logging never changes the answer */ } };

  async function create(caller, body) {
    const { taskId, actorId, policy, idempotencyKey } = body;
    if (body.productId !== undefined && body.productId !== caller.app) return { ok: false, code: 'product_mismatch' };
    if (idempotencyKey !== undefined && !(typeof idempotencyKey === 'string' && KEY.test(idempotencyKey))) {
      return { ok: false, code: 'invalid_request' };
    }
    if (policy !== undefined && (policy === null || typeof policy !== 'object' || Array.isArray(policy))) return { ok: false, code: 'invalid_policy' };
    const created = await orchestrator.create({ organisationId: caller.organisationId, taskId, actorId, policy: policy ?? {},
      productId: caller.app, idempotencyKey });
    if (!created.ok) return created;
    // Validation is part of creation: the scopes come from the deployment (Front Desk's policy scopes), not the caller.
    return orchestrator.validate({ organisationId: caller.organisationId, taskId, actorId, allowedScopes: scopes,
      idempotencyKey: idempotencyKey === undefined ? undefined : `v:${idempotencyKey}` });
  }

  async function approve(caller, taskId, body) {
    const { actorId, idempotencyKey } = body;
    if (typeof actorId !== 'string' || actorId.length < 1 || actorId.length > 256) return { ok: false, code: 'invalid_request' };
    const role = await memberRoles.roleOf({ organisationId: caller.organisationId, subject: actorId });
    if (!APPROVER_ROLES.includes(role)) return { ok: false, code: 'approver_not_permitted' };
    return orchestrator.approve({ organisationId: caller.organisationId, taskId, actorId, idempotencyKey });
  }

  async function result(caller, taskId, body) {
    const { actorId, status, receipt, reason, idempotencyKey } = body;
    const scope = { organisationId: caller.organisationId, taskId, actorId, idempotencyKey };
    if (status === 'executing') return orchestrator.start(scope);
    if (status === 'succeeded') return orchestrator.succeed({ ...scope, receipt });
    if (status === 'failed') return orchestrator.fail({ ...scope, reason: typeof reason === 'string' ? reason : undefined });
    if (status === 'compensated') return orchestrator.compensate({ ...scope, receipt });
    return { ok: false, code: 'invalid_request' };
  }

  return async function handle(req, res) {
    let url;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return false; }
    const path = url.pathname;
    const item = ITEM.exec(path);
    if (path !== BASE && !item) return false;
    const command = path === BASE ? 'create' : (item[2] ?? 'read');
    const method = command === 'read' ? 'GET' : 'POST';
    if (req.method !== method) { respond(res, 405, { error: 'method_not_allowed' }, { allow: method }); return true; }
    if (url.search) { respond(res, 400, { error: 'unexpected_query' }); return true; }

    const token = bearer(req);
    let caller;
    try { if (!token) throw new Error('no token'); caller = await verifyCaller(token); } catch {
      audit({ command, outcome: 'unauthenticated' });
      respond(res, 401, { error: 'unauthenticated' }, { 'www-authenticate': 'Bearer' });
      return true;
    }
    let body = {};
    if (method === 'POST') {
      try { body = await readJsonObject(req); } catch (error) {
        respond(res, BODY_ERROR_STATUS[error.message] ?? 400, { error: error.message });
        return true;
      }
    }
    try {
      let out;
      if (command === 'create') out = await create(caller, body);
      else if (command === 'read') {
        const task = await orchestrator.read({ organisationId: caller.organisationId, taskId: item[1] });
        out = task ? { ok: true, task } : { ok: false, code: 'not_found' };
      } else if (command === 'approve') out = await approve(caller, item[1], body);
      else if (command === 'result') out = await result(caller, item[1], body);
      else out = await orchestrator.escalate({ organisationId: caller.organisationId, taskId: item[1], actorId: body.actorId,
        idempotencyKey: body.idempotencyKey });
      audit({ command, product: caller.product, outcome: out.ok ? 'ok' : out.code, replayed: out.replayed === true });
      respond(res, statusOf(out, command === 'create' && !out.replayed ? 201 : 200), out);
    } catch (error) {
      audit({ command, product: caller.product, outcome: 'store_unavailable', error_class: String(error?.name ?? 'Error').slice(0, 64) });
      respond(res, 503, { ok: false, code: 'store_unavailable' });
    }
    return true;
  };
}
