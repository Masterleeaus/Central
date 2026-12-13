/** Builds TITAN_OUTBOX_ROUTES entries for session_revoked, one per product per company.
 *
 * Each product's inbound path is Central's product data (PRODUCT_CENTRAL_ENDPOINTS in
 * packages/control-plane/src/product-endpoints.ts). Each product's origin is the validated product registry origin
 * from central.env (TITAN_FIELD_ORIGIN, TITAN_DESK_ORIGIN, TITAN_ACADEMY_ORIGIN, TITAN_SCHEDULED_ORIGIN,
 * TITAN_SYNCED_ORIGIN, TITAN_SOLO_ORIGIN with TITAN_PRODUCT_TRUSTED_ORIGINS). Secrets are referenced by variable
 * name only (secretEnv), the names tools/logto-provision writes into outbox-worker.env. Nothing here reads a secret.
 *
 * Consumer names are session-revoked-<product>-<company id>: the outbox worker needs them unique across all routes
 * (one URL per consumer name) and allows only a-z, 0-9, '-' and '_'.
 */
import { PRODUCT_CENTRAL_ENDPOINTS, PRODUCT_IDS, sessionRevokedRoute } from '../../packages/control-plane/dist/index.js';
import { loadProductRegistry } from '../../apps/control-api/src/operator-config.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROUTES = 100; // the outbox worker's limit (apps/control-api/src/outbox-worker.mjs)

export class RoutesError extends Error {
  constructor(message) { super(message); this.name = 'RoutesError'; }
}

/** Origins of products whose registry origin is configured. Throws with the registry's message (names only). */
export function productOrigins(env) {
  const registry = loadProductRegistry(env);
  return Object.fromEntries(registry.filter(p => p.serviceOrigin).map(p => [p.id, p.serviceOrigin]));
}

/**
 * companies: company (Central organisation) UUIDs. products: product ids to include, or undefined for every product with
 * a configured origin. existing: the current TITAN_OUTBOX_ROUTES array, or []. Routes in it that this run also builds
 * (same consumer) are replaced; every other route is kept unchanged and first.
 * Returns { routes, added, skipped:[{product, reason}], fanOut } where fanOut says TITAN_OUTBOX_FAN_OUT=1 is needed.
 */
export function buildSessionRevokedRoutes({ companies, products, origins, existing = [] }) {
  if (!Array.isArray(companies) || companies.length === 0) throw new RoutesError('give at least one --company');
  const ids = companies.map(c => String(c).toLowerCase());
  for (const id of ids) if (!UUID.test(id)) throw new RoutesError('every --company must be a company UUID');
  if (new Set(ids).size !== ids.length) throw new RoutesError('a --company is repeated');
  const wanted = products ?? PRODUCT_IDS.filter(p => Object.hasOwn(origins, p));
  for (const p of wanted) if (!PRODUCT_IDS.includes(p)) throw new RoutesError(`unknown product: ${p}`);
  if (!Array.isArray(existing)) throw new RoutesError('TITAN_OUTBOX_ROUTES must be a JSON array');

  const skipped = [];
  const built = [];
  for (const product of wanted) {
    const endpoints = PRODUCT_CENTRAL_ENDPOINTS[product];
    if (!endpoints.sessionRevocationPath) { skipped.push({ product, reason: `no inbound path yet (${endpoints.sessionRevocationSource})` }); continue; }
    if (!Object.hasOwn(origins, product)) { skipped.push({ product, reason: 'no origin configured in central.env' }); continue; }
    for (const company of ids) {
      const route = sessionRevokedRoute(product, origins[product], company);
      built.push({ ...route, eventTypes: [...route.eventTypes] });
    }
  }
  const replaced = new Set(built.map(r => r.consumer));
  const kept = existing.filter(r => !(r && replaced.has(r.consumer)));
  const routes = [...kept, ...built];
  if (routes.length > MAX_ROUTES) throw new RoutesError(`the outbox worker takes at most ${MAX_ROUTES} routes; this would make ${routes.length}`);
  const perTenantType = new Map();
  for (const r of routes) for (const type of r?.eventTypes ?? []) {
    const key = `${String(r.organisationId).toLowerCase()}|${type}`;
    perTenantType.set(key, (perTenantType.get(key) ?? 0) + 1);
  }
  const fanOut = [...perTenantType.values()].some(n => n > 1);
  return { routes, added: built.length, skipped, fanOut };
}
