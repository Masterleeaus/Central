/** Shared pieces for the product service routes (privacy ledger, issue #158; smart tasks, issue #159).
 *
 * A product calls these routes with its machine-to-machine token (product-m2m-config.mjs): audience
 * urn:titan-central:product:<product>, issued by the Central Logto tenant, carrying the organisation claim
 * titan_organisation_id. The organisation every route acts for comes from that verified claim, never from the body.
 * A token without the claim, or with a malformed one, is refused.
 */
import { PRODUCT_IDS } from '../../../packages/control-plane/dist/index.js';
import { createOidcVerifier } from './oidc.mjs';
import { insecureLocalhostAllowed } from './endpoint-policy.mjs';
import { productM2mAudience } from './product-m2m-config.mjs';
import { ORGANISATION_CLAIM } from './config-read.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPE = /^[a-z][a-z0-9_.:-]{0,63}$/;
export const SCOPE_CLAIM = 'scope';

/** Product id (PRODUCT_IDS) to the app name the plan catalogue and the privacy ledger use. */
export const PRODUCT_APP_NAMES = Object.freeze({
  sorted: 'sorted', supercharged: 'supercharged', lms: 'skilled', scheduled: 'scheduled', synced: 'synced', solo: 'solo',
});

/** Reads a comma-separated product list. Throws naming the variable only. Returns [] when unset. */
export function readProductList(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === '') return [];
  const list = String(raw).split(',').map((s) => s.trim());
  if (list.some((p) => !PRODUCT_IDS.includes(p)) || new Set(list).size !== list.length) {
    throw new Error(`invalid ${name}: use product ids from ${PRODUCT_IDS.join(', ')}`);
  }
  return list;
}

/** Reads an on/off gate. Unset, empty or '0' is off; '1' is on; anything else throws. */
export function readGate(env, name) {
  const value = env[name];
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new TypeError(`invalid ${name}: use 1 or 0`);
}

/** Maps verified claims to the caller. Throws on a missing or malformed organisation claim. */
export function callerFromVerified(product, verified) {
  const org = verified?.claims?.[ORGANISATION_CLAIM];
  if (typeof org !== 'string' || !UUID.test(org)) throw new Error('organisation claim required');
  const rawScope = verified.claims[SCOPE_CLAIM];
  const scopes = typeof rawScope === 'string' ? rawScope.split(' ').filter((s) => SCOPE.test(s)).slice(0, 32) : [];
  if (typeof verified.logtoSubject !== 'string' || verified.logtoSubject.length < 1) throw new Error('subject required');
  return Object.freeze({ product, app: PRODUCT_APP_NAMES[product] ?? null, organisationId: org.toLowerCase(),
    subject: verified.logtoSubject, scopes: Object.freeze(scopes) });
}

/** verifiers: Map of name -> async (token) => { logtoSubject, claims }. Returns async (token) => caller. The first
 * verifier that accepts the token names the caller. */
export function createCallerVerifier(verifiers) {
  if (!(verifiers instanceof Map) || verifiers.size < 1) throw new Error('at least one service verifier required');
  return async (token) => {
    let lastError;
    for (const [name, verify] of verifiers) {
      let verified;
      try { verified = await verify(token); } catch (error) { lastError = error; continue; }
      return callerFromVerified(name, verified);
    }
    throw lastError ?? new Error('no service audience matched');
  };
}

/** One OIDC verifier per product audience, asking for the organisation and scope claims only. */
export function productTokenVerifiers({ env, products, fetcher }) {
  const { TITAN_OIDC_ISSUER: issuer, TITAN_OIDC_JWKS_URI: jwksUri } = env;
  if (!issuer || !jwksUri) throw new Error('TITAN_OIDC_ISSUER and TITAN_OIDC_JWKS_URI are required for product service routes');
  return new Map(products.map((product) => [product, createOidcVerifier({
    issuer, jwksUri, audience: productM2mAudience(product), allowInsecureLocalhost: insecureLocalhostAllowed(env),
    claimNames: [ORGANISATION_CLAIM, SCOPE_CLAIM], ...(fetcher ? { fetcher } : {}),
  })]));
}

export const bearer = (req) => {
  const h = req.headers?.authorization;
  return typeof h === 'string' && /^Bearer [A-Za-z0-9_.-]{1,8192}$/.test(h) ? h.slice(7) : undefined;
};

/** Reads a JSON object body. Throws Error with message unsupported_media_type, payload_too_large or invalid_json. */
export async function readJsonObject(req, maxBytes = 8192) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers?.['content-type'] ?? '')) throw new Error('unsupported_media_type');
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > maxBytes) throw new Error('payload_too_large'); chunks.push(chunk); }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Error('invalid_json'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_json');
  return value;
}

export const BODY_ERROR_STATUS = Object.freeze({ unsupported_media_type: 415, payload_too_large: 413, invalid_json: 400 });
