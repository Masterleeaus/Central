/** Logto registration plan for Titan Central single sign-on.
 *
 * Pure and offline. Turns one operator config file into the exact Logto objects that Central and each
 * product need: API resources (audiences), sign-in applications, machine-to-machine service clients and
 * their roles. Nothing here talks to Logto; provision.mjs applies the plan.
 *
 * Paths come from the existing contracts, never hand-written:
 *  - product callback  /auth/titan/{applicationId}/callback   (packages/control-plane/src/applications.ts)
 *  - product logout    /auth/titan/{applicationId}/logout     (oidcLogoutPath, deploy/logto-applications.json)
 *  - Central callback  /auth/central/callback                 (apps/control-api/src/central-browser-router.mjs)
 *  - service audience  urn:titan-central:product:{product}    (apps/control-api/src/config-read.mjs productAudience)
 */

/** Canonical product id -> legacy application id and the Central variable names that carry it. */
export const PRODUCTS = Object.freeze({
  sorted: Object.freeze({ appId: 'field', label: 'SortedAt.Work', audienceVar: 'TITAN_FIELD_AUDIENCE', originVar: 'TITAN_FIELD_ORIGIN', launcherVar: 'TITAN_CENTRAL_SORTED_ORIGIN' }),
  supercharged: Object.freeze({ appId: 'desk', label: 'SuperchargedAt.Work', audienceVar: 'TITAN_DESK_AUDIENCE', originVar: 'TITAN_DESK_ORIGIN', launcherVar: 'TITAN_CENTRAL_SUPERCHARGED_ORIGIN' }),
  lms: Object.freeze({ appId: 'academy', label: 'SkilledAt.Work', audienceVar: 'TITAN_ACADEMY_AUDIENCE', originVar: 'TITAN_ACADEMY_ORIGIN', launcherVar: 'TITAN_CENTRAL_LMS_ORIGIN' }),
  scheduled: Object.freeze({ appId: 'scheduled', label: 'ScheduledAt.Work', audienceVar: 'TITAN_SCHEDULED_AUDIENCE', originVar: 'TITAN_SCHEDULED_ORIGIN', launcherVar: 'TITAN_CENTRAL_SCHEDULED_ORIGIN' }),
  // Synced and Solo have no legacy id. Central's access check reads their audience only when the product is also listed
  // in TITAN_BILLING_CANONICAL_GRANTS (apps/control-api/src/access-check-applications.mjs).
  synced: Object.freeze({ appId: 'synced', label: 'SyncedAt.Work', audienceVar: 'TITAN_SYNCED_AUDIENCE', originVar: 'TITAN_SYNCED_ORIGIN', launcherVar: 'TITAN_CENTRAL_SYNCED_ORIGIN' }),
  solo: Object.freeze({ appId: 'solo', label: 'SoloAt.Work', audienceVar: 'TITAN_SOLO_AUDIENCE', originVar: 'TITAN_SOLO_ORIGIN', launcherVar: 'TITAN_CENTRAL_SOLO_ORIGIN' }),
});
/** The three legacy origins must be set together or not at all (docs/PRODUCT_REGISTRY.md). */
export const LEGACY_TRIO = Object.freeze(['sorted', 'supercharged', 'lms']);

export const CENTRAL_CALLBACK_PATH = '/auth/central/callback';
/** Registered post-logout landing for global logout (TITAN_GLOBAL_LOGOUT_POST_URI). */
export const CENTRAL_SIGNED_OUT_PATH = '/auth/titan/signed-out';
export const SERVICE_SCOPE = 'service:call';
/** Scopes on each product's service audience. config:read is the scope deploy/logto-m2m-clients.json declares. */
export const SERVICE_SCOPES = Object.freeze([SERVICE_SCOPE, 'config:read']);
export const MARKER = 'titanCentralKey';

export const userAudience = product => `urn:titan-central:app:${product}`;
export const serviceAudience = product => `urn:titan-central:product:${product}`;
export const callbackPath = appId => `/auth/titan/${appId}/callback`;
export const logoutPath = appId => `/auth/titan/${appId}/logout`;
export const serviceRoleName = product => `titan-${product}-service`;

export class PlanError extends Error {
  constructor(message) { super(message); this.name = 'PlanError'; }
}

const PLACEHOLDER = /REPLACE_ME/;
const BLOCKED_HOSTS = /(^|\.)(github\.com|github\.io|githubusercontent\.com)$/i;

function httpsOrigin(label, value) {
  if (typeof value !== 'string' || PLACEHOLDER.test(value)) throw new PlanError(`${label} is not set`);
  let url;
  try { url = new URL(value); } catch { throw new PlanError(`${label} must be an HTTPS origin`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/' || value.replace(/\/$/, '') !== url.origin) {
    throw new PlanError(`${label} must be an HTTPS origin with no path, port, query or credentials`);
  }
  if (url.hostname === 'localhost' || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(':') || BLOCKED_HOSTS.test(url.hostname)) {
    throw new PlanError(`${label} must be a public DNS name`);
  }
  return url.origin;
}

function sameOriginUri(label, origin, value) {
  if (typeof value !== 'string') throw new PlanError(`${label} must be a URL`);
  let url;
  try { url = new URL(value); } catch { throw new PlanError(`${label} must be a URL`); }
  if (url.origin !== origin || url.username || url.password || url.search || url.hash) {
    throw new PlanError(`${label} must be on ${origin} with no query or fragment`);
  }
  return url.href;
}

/** Validates the operator config and returns the full plan. Throws PlanError with names only, never values of secrets. */
export function buildPlan(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new PlanError('config must be a JSON object');
  const centralOrigin = httpsOrigin('centralOrigin', config.centralOrigin);
  const productsIn = config.products ?? {};
  if (typeof productsIn !== 'object' || Array.isArray(productsIn)) throw new PlanError('products must be an object');
  for (const key of Object.keys(productsIn)) if (!Object.hasOwn(PRODUCTS, key)) throw new PlanError(`unknown product: ${key}`);

  const products = [];
  for (const [product, meta] of Object.entries(PRODUCTS)) {
    const entry = productsIn[product];
    if (entry === undefined || entry === null || entry.enabled === false) continue;
    const origin = httpsOrigin(`products.${product}.origin`, entry.origin);
    const extra = entry.extraRedirectUris ?? [];
    if (!Array.isArray(extra) || extra.length > 5) throw new PlanError(`products.${product}.extraRedirectUris must be a list of at most 5`);
    const redirectUris = [`${origin}${callbackPath(meta.appId)}`, ...extra.map((u, i) => sameOriginUri(`products.${product}.extraRedirectUris[${i}]`, origin, u))];
    products.push({ product, ...meta, origin, redirectUris: [...new Set(redirectUris)], postLogoutRedirectUris: [`${origin}/`, `${origin}${logoutPath(meta.appId)}`] });
  }
  const origins = [centralOrigin, ...products.map(p => p.origin)];
  if (new Set(origins).size !== origins.length) throw new PlanError('Central and every product need their own origin');
  const trio = LEGACY_TRIO.filter(p => products.some(x => x.product === p));
  if (trio.length !== 0 && trio.length !== LEGACY_TRIO.length) {
    throw new PlanError('sorted, supercharged and lms must be configured together (or all left out)');
  }

  const resources = [];
  const applications = [{
    key: 'central', name: 'Titan Central', description: 'Central sign-in and product launcher', type: 'Traditional',
    redirectUris: [`${centralOrigin}${CENTRAL_CALLBACK_PATH}`],
    postLogoutRedirectUris: [`${centralOrigin}/`, `${centralOrigin}${CENTRAL_SIGNED_OUT_PATH}`],
  }];
  const roles = [];
  for (const p of products) {
    resources.push({ key: `app:${p.product}`, name: `${p.label} sign-in`, indicator: userAudience(p.product), scopes: [] });
    resources.push({ key: `service:${p.product}`, name: `${p.label} service calls`, indicator: serviceAudience(p.product), scopes: [...SERVICE_SCOPES] });
    roles.push({ name: serviceRoleName(p.product), description: `${p.label} service client`, scopes: SERVICE_SCOPES.map(scope => ({ indicator: serviceAudience(p.product), scope })) });
    applications.push({
      key: `product:${p.product}`, name: p.label, description: `${p.label} sign-in through Titan Central`, type: 'Traditional',
      redirectUris: p.redirectUris, postLogoutRedirectUris: p.postLogoutRedirectUris,
    });
    applications.push({
      key: `service:${p.product}`, name: `${p.label} service`, description: `${p.label} server-to-server calls to Titan Central`,
      type: 'MachineToMachine', roles: [serviceRoleName(p.product)],
    });
  }
  return Object.freeze({ centralOrigin, products, resources, roles, applications });
}

/** Human-readable plan, safe to print: no secrets exist at this stage. */
export function describePlan(plan) {
  const lines = [`Central: ${plan.centralOrigin}`, ''];
  lines.push('Sign-in applications (Traditional web, confidential, Authorization Code + PKCE):');
  for (const app of plan.applications.filter(a => a.type === 'Traditional')) {
    lines.push(`  - ${app.name}`);
    for (const u of app.redirectUris) lines.push(`      redirect     ${u}`);
    for (const u of app.postLogoutRedirectUris) lines.push(`      after logout ${u}`);
  }
  lines.push('', 'API resources (token audiences):');
  for (const r of plan.resources) lines.push(`  - ${r.indicator}${r.scopes.length ? `  (scope: ${r.scopes.join(', ')})` : ''}`);
  lines.push('', 'Service clients (machine-to-machine):');
  for (const app of plan.applications.filter(a => a.type === 'MachineToMachine')) lines.push(`  - ${app.name}  (role: ${app.roles.join(', ')})`);
  if (!plan.products.length) lines.push('  (none: no products configured)');
  return lines.join('\n');
}
