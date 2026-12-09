/** Supercharged session adapter (issue #25).
 *
 * Supercharged keeps its own local login. This adapter mounts the generic multi-company OIDC flow for the
 * legacy application id `desk` (Supercharged) only when the caller has resolved the feature flag to exactly
 * `true`. Otherwise it returns null and nothing is mounted, so the original login route stays in charge.
 *
 * Central supplies: a verified issuer and subject (from the OIDC callback), a link lookup for that subject,
 * membership and account checks, and session rotation through the Supercharged session store. Session
 * revocation is checked on every protected request by createSuperchargedSessionGuard. Nothing here reads a
 * browser-supplied tenant or a product cookie.
 */
import {createProductMultiCompanyOidcService} from './product-oidc-selection-service.mjs';
import {createProtectedSessionGuard} from './session-security.mjs';

export const SUPERCHARGED_APPLICATION_ID = 'desk';
const ID = /^[A-Za-z0-9:_-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ORGANISATIONS = 128;

/** Reads the verified-link lookup. A subject with no verified Supercharged link returns []. */
export function createSuperchargedLinkLookup({issuer, linkStore} = {}) {
  if (typeof issuer !== 'string' || issuer.length === 0 || typeof linkStore?.findVerifiedOrganisationIds !== 'function') {
    throw new TypeError('supercharged link lookup requires an issuer and a link store');
  }
  return Object.freeze({
    async findOrganisationIds({issuer: verifiedIssuer, subject} = {}) {
      // Only the configured issuer may resolve links. Any other issuer is refused without touching storage.
      if (verifiedIssuer !== issuer || typeof subject !== 'string' || !ID.test(subject)) return [];
      try {
        // The application is fixed to Supercharged, so a lookup can never return a Sorted or LMS link.
        const ids = await linkStore.findVerifiedOrganisationIds({applicationId: SUPERCHARGED_APPLICATION_ID, subject});
        if (!Array.isArray(ids) || ids.length > MAX_ORGANISATIONS || ids.some(id => typeof id !== 'string' || !UUID.test(id))) return [];
        return [...new Set(ids)];
      } catch {
        // Fail closed: a storage error reads as no eligible company.
        return [];
      }
    }
  });
}

/** Returns null unless `enabled` is exactly true. The caller resolves the feature flag; this adapter never reads it. */
export function createSuperchargedSessionAdapter({
  enabled, issuer, audience, origin, oidcLogin, linkStore, authorise, localAccountActive, listOrganisations,
  rotateAppSession, establishSession, selectionStore, pool, sealer, sessionCookieName, afterLogin, logger,
  rateLimits, concurrencyLimits, clock
} = {}) {
  if (enabled !== true) return null;
  const lookup = createSuperchargedLinkLookup({issuer, linkStore});
  const service = createProductMultiCompanyOidcService({
    applicationId: SUPERCHARGED_APPLICATION_ID, issuer, audience, origin, oidcLogin, pool, sealer,
    findOrganisationIds: lookup.findOrganisationIds, authorise, localAccountActive, listOrganisations,
    rotateAppSession, sessionCookieName, afterLogin, selectionStore, establishSession, logger,
    rateLimits, concurrencyLimits, clock
  });
  return Object.freeze({applicationId: SUPERCHARGED_APPLICATION_ID, handler: service.handler, selectionFlow: service.selectionFlow});
}

/** Per-request guard for Supercharged sessions: revocation generation, access and local account are rechecked. */
export function createSuperchargedSessionGuard(deps = {}) {
  return createProtectedSessionGuard({...deps, applicationId: SUPERCHARGED_APPLICATION_ID});
}
