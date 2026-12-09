/** Operator mapping from each legacy application to its Logto audience and OIDC URIs (issue #98). Read at startup
 * from operator configuration only. Names only in errors, never values.
 *   TITAN_FIELD_AUDIENCE, TITAN_DESK_AUDIENCE, TITAN_ACADEMY_AUDIENCE   Logto audience per application
 *   TITAN_FIELD_ORIGIN, TITAN_DESK_ORIGIN, TITAN_ACADEMY_ORIGIN         HTTPS origin per application
 * Redirect URIs and the start and callback paths come from packages/control-plane applications.ts and the
 * registration plans in oidc-registration.ts, never typed by hand. The Logto applications themselves are created by
 * the owner (issue #98); this module only checks what Central expects them to hold. */
import { createTitanOidcRegistrationPlans, oidcCallbackPath, oidcStartPath } from '../../../packages/control-plane/dist/index.js';

export const APP_AUDIENCE_VARIABLES = Object.freeze({ field: 'TITAN_FIELD_AUDIENCE', desk: 'TITAN_DESK_AUDIENCE', academy: 'TITAN_ACADEMY_AUDIENCE' });
export const APP_ORIGIN_VARIABLES = Object.freeze({ field: 'TITAN_FIELD_ORIGIN', desk: 'TITAN_DESK_ORIGIN', academy: 'TITAN_ACADEMY_ORIGIN' });

const APPS = Object.freeze(['field', 'desk', 'academy']);
const LINK_AUDIENCE = 'titan-central';
const PRODUCT_AUDIENCE_PREFIX = 'urn:titan-central:product:';
const PLACEHOLDER = 'REPLACE_ME';

/** An application audience must be a plain string that is not the link audience and not a product service audience. */
export function validateAppAudience(name, value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200 || value !== value.trim() || value === PLACEHOLDER) {
    throw new Error(`${name} must be a non-placeholder audience of at most 200 characters`);
  }
  if (value === LINK_AUDIENCE) throw new Error(`${name} must not equal the link audience`);
  if (value.startsWith(PRODUCT_AUDIENCE_PREFIX)) throw new Error(`${name} must not use a product service audience`);
  return value;
}

/**
 * Builds the registry { field, desk, academy } of { application, audience, origin, startPath, callbackPath,
 * redirectUris, postLogoutRedirectUris }. Throws on the first invalid setting, naming only the variable.
 * Audiences must be distinct, one per application (ADR-005). Origins must be distinct HTTPS origins, which the
 * registration plans check.
 */
export function buildAppRegistration(env) {
  const audiences = {};
  const origins = {};
  for (const app of APPS) {
    const audienceName = APP_AUDIENCE_VARIABLES[app];
    audiences[app] = validateAppAudience(audienceName, env[audienceName]);
    const originName = APP_ORIGIN_VARIABLES[app];
    if (typeof env[originName] !== 'string' || env[originName] === '' || env[originName] === PLACEHOLDER) throw new Error(`${originName} must be set`);
    origins[app] = env[originName];
  }
  if (new Set(APPS.map(app => audiences[app])).size !== APPS.length) throw new Error('application audiences must be distinct, one per application');
  let plans;
  try {
    plans = createTitanOidcRegistrationPlans(origins);
  } catch (e) {
    // The plan builder messages name rules, not values. Keep only the message.
    throw new Error(`application origins are invalid: ${e.message}`);
  }
  const registry = {};
  for (const plan of plans) {
    registry[plan.app] = Object.freeze({
      application: plan.app,
      audience: audiences[plan.app],
      origin: plan.origin,
      startPath: oidcStartPath(plan.app),
      callbackPath: oidcCallbackPath(plan.app),
      redirectUris: Object.freeze([...plan.redirectUris]),
      postLogoutRedirectUris: Object.freeze([...plan.postLogoutRedirectUris]),
    });
  }
  return Object.freeze(registry);
}

/** Exact match only. A different application's callback, a trailing slash, http, a query or another host is refused. */
export function checkRedirectUri(registry, application, redirectUri) {
  if (!APPS.includes(application)) return { ok: false, reason: 'unknown_application' };
  const entry = registry[application];
  if (typeof redirectUri !== 'string' || !entry.redirectUris.includes(redirectUri)) return { ok: false, reason: 'redirect_uri_mismatch' };
  return { ok: true };
}

/** A token is valid for one application only when its audience equals that application's audience. */
export function checkAppAudience(registry, application, tokenAudience) {
  if (!APPS.includes(application)) return { ok: false, reason: 'unknown_application' };
  if (tokenAudience !== registry[application].audience) return { ok: false, reason: 'untrusted_audience' };
  return { ok: true };
}
