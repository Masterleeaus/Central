/** Mounts the smart task routes (issue #159, smart-task-http.mjs). Off unless TITAN_SMART_TASKS_ENABLED=1.
 * When on, every setting is checked before the service listens, and startup fails with one message naming each
 * missing or invalid setting (never a value):
 *   TITAN_SMART_TASKS_PRODUCTS   comma-separated product ids whose service tokens may call the routes
 *                                (sorted, supercharged, lms, scheduled, synced, solo)
 *   TITAN_SMART_TASKS_SCOPES     comma-separated policy scopes a task may name (Front Desk's policy scopes)
 *   TITAN_SMART_TASKS_OUTBOX     optional, 1 or 0 (default 0): copy every task event to titan.outbox_events as
 *                                smart_task_changed in the same transaction (docs/EVENTS.md). Turn it on only once an
 *                                outbox route lists smart_task_changed for the organisation: the publisher keeps a
 *                                tenant's events in order, so an unrouted row holds back that tenant's later events
 *                                (session_revoked included) until it goes dead.
 * Also needs TITAN_OIDC_ISSUER and TITAN_OIDC_JWKS_URI (already required by the service) and the Central database.
 * Startup checks that the service login can switch to titan_smart_tasks and that migrations 0040, 0044 and 0047 are
 * applied. Plan limits are on (createPostgresSmartTaskLimits): a task over the limit is refused. */
import { createSmartTaskOrchestrator } from './smart-task-orchestration.mjs';
import { createPostgresSmartTaskStore, createPostgresSmartTaskLimits, createPostgresMemberRoles } from './smart-task-orchestration-pg.mjs';
import { createSmartTaskHandler } from './smart-task-http.mjs';
import { createCallerVerifier, productTokenVerifiers, readGate, readProductList } from './service-route-auth.mjs';

export const SMART_TASKS_ENABLED_ENV = 'TITAN_SMART_TASKS_ENABLED';
const PRODUCTS_ENV = 'TITAN_SMART_TASKS_PRODUCTS';
const SCOPES_ENV = 'TITAN_SMART_TASKS_SCOPES';
export const SMART_TASKS_OUTBOX_ENV = 'TITAN_SMART_TASKS_OUTBOX';
const SCOPE = /^[A-Za-z0-9:_-]{1,128}$/;

export const readSmartTasksGate = (env = {}) => readGate(env, SMART_TASKS_ENABLED_ENV);

/** Reads and checks the settings. Throws one Error that names every missing or invalid setting. */
export function readSmartTaskSettings(env = {}) {
  const problems = [];
  let products = [];
  try { products = readProductList(env, PRODUCTS_ENV); } catch { products = null; }
  if (!products || products.length === 0) problems.push(`${PRODUCTS_ENV} (comma-separated product ids)`);
  const raw = typeof env[SCOPES_ENV] === 'string' ? env[SCOPES_ENV] : '';
  const scopes = raw.split(',').map((s) => s.trim());
  if (raw === '' || !scopes.every((s) => SCOPE.test(s)) || new Set(scopes).size !== scopes.length || scopes.length > 64) {
    problems.push(`${SCOPES_ENV} (comma-separated policy scopes)`);
  }
  if (!env.TITAN_OIDC_ISSUER || !env.TITAN_OIDC_JWKS_URI) problems.push('TITAN_OIDC_ISSUER and TITAN_OIDC_JWKS_URI');
  let copyToOutbox = false;
  try { copyToOutbox = readGate(env, SMART_TASKS_OUTBOX_ENV); } catch { problems.push(`${SMART_TASKS_OUTBOX_ENV} (1 or 0)`); }
  if (problems.length) {
    throw new Error(`Smart tasks are on (${SMART_TASKS_ENABLED_ENV}=1) but these settings are missing or invalid: ${problems.join('; ')}`);
  }
  return { products, scopes, copyToOutbox };
}

/** Returns the request handler when the gate is on, or null when it is off. Throws (fail closed) on bad settings or a
 * database that is not ready. */
export async function createSmartTaskMount({ env = {}, pool, logger = () => {}, fetcher, verifyCaller,
  createStore = createPostgresSmartTaskStore, createLimits = createPostgresSmartTaskLimits, createRoles = createPostgresMemberRoles } = {}) {
  if (!readSmartTasksGate(env)) return null;
  const settings = readSmartTaskSettings(env);
  if (typeof pool?.connect !== 'function' || typeof pool?.query !== 'function') {
    throw new Error('Smart tasks are on but no Central database pool is available (TITAN_CENTRAL_DATABASE_URL)');
  }
  const memberRoles = createRoles({ pool });
  try { await memberRoles.verifyReady(); } catch (error) {
    throw new Error('Smart tasks: database not ready (apply migrations 0040, 0044 and 0047; the service login needs the titan_smart_tasks role)', { cause: error });
  }
  const orchestrator = createSmartTaskOrchestrator({
    store: createStore({ pool, copyToOutbox: settings.copyToOutbox }),
    limits: createLimits({ pool }),
    // The environment gate above is the switch for this route; the orchestrator itself is always on once mounted.
    isEnabled: async () => true,
  });
  return createSmartTaskHandler({
    verifyCaller: verifyCaller ?? createCallerVerifier(productTokenVerifiers({ env, products: settings.products, fetcher })),
    orchestrator, memberRoles, allowedScopes: settings.scopes, logger,
  });
}
