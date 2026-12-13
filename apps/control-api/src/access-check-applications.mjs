/** Which products with no legacy id the access check accepts (GET /v1/access/check).
 *
 * field, desk and academy are always accepted. scheduled, synced and solo are accepted only when both are true:
 *   - TITAN_BILLING_CANONICAL_GRANTS lists the product (the same gate that lets its plans write entitlements,
 *     paypal-billing-mount.mjs; unset is none), and
 *   - its sign-in audience is set: TITAN_SCHEDULED_AUDIENCE, TITAN_SYNCED_AUDIENCE or TITAN_SOLO_AUDIENCE
 *     (urn:titan-central:app:<product>, written by tools/logto-provision).
 * Either one missing keeps that product refused with 400 invalid_parameters, as before. Off by default.
 *
 * A set audience is checked at startup whether or not the product is listed: it must not be a placeholder, must be at
 * most 200 characters with no surrounding space, and must differ from every other application audience and from the
 * link audience (one audience per app, ADR-005). Errors name variables only, never values.
 */
import { readCanonicalGrants } from './paypal-billing-mount.mjs';
import { present } from './shared-helpers.mjs';

export const CANONICAL_ACCESS_AUDIENCE_VARS = Object.freeze({
  scheduled: 'TITAN_SCHEDULED_AUDIENCE',
  synced: 'TITAN_SYNCED_AUDIENCE',
  solo: 'TITAN_SOLO_AUDIENCE',
});
const LEGACY_AUDIENCE_VARS = Object.freeze(['TITAN_FIELD_AUDIENCE', 'TITAN_DESK_AUDIENCE', 'TITAN_ACADEMY_AUDIENCE']);
const LINK_AUDIENCE = 'titan-central';

/** Returns a frozen { scheduled?, synced?, solo? } of audiences the access check accepts. Throws on an invalid value. */
export function readCanonicalAccessAudiences(env = {}) {
  const grants = readCanonicalGrants(env);
  const seen = new Map(LEGACY_AUDIENCE_VARS.filter(name => present(env[name])).map(name => [env[name], name]));
  const accepted = {};
  for (const [id, name] of Object.entries(CANONICAL_ACCESS_AUDIENCE_VARS)) {
    const value = env[name];
    if (!present(value)) continue;
    if (/REPLACE_ME/.test(value) || value.length > 200 || value !== value.trim()) {
      throw new Error(`${name} must be a non-placeholder audience of at most 200 characters`);
    }
    if (value === LINK_AUDIENCE) throw new Error(`${name} must not equal the link audience`);
    if (seen.has(value)) throw new Error(`${name} must differ from ${seen.get(value)} (one audience per app)`);
    seen.set(value, name);
    if (grants.includes(id)) accepted[id] = value;
  }
  return Object.freeze(accepted);
}
