/** Sorted account mapping for Central OIDC sign-in (issue #26).
 * Sorted's legacy application id is `field` (LEGACY_TO_PRODUCT in product-registry.ts).
 * The fixed application id below is never taken from a request, an email or a query parameter.
 * The tenant comes only from Central's verified membership list for the verified subject, and the
 * local account comes only from the application-owned authority decision (CentralAccessService).
 * This module does not mint Sorted sessions. The Sorted session endpoint and its contract live in
 * the Sorted repository and are not part of this change.
 */
import {createVerifiedIdentityResolver} from './oidc-app-session.mjs';

export const SORTED_APPLICATION_ID = 'field';

/**
 * Builds the Sorted resolver. Every check in createVerifiedIdentityResolver applies: membership-bounded
 * organisations, one decision per organisation with the same application and organisation, and a
 * fresh local account check before a session is issued.
 * localAccountActive is required. It is the live check that the Sorted account is still active.
 */
export function createSortedAccountAdapter({issuer, audience, findOrganisationIds, authorise, localAccountActive, clock}={}) {
  if (typeof localAccountActive !== 'function') throw new TypeError('Sorted local account check required');
  const resolveIdentity = createVerifiedIdentityResolver({
    applicationId: SORTED_APPLICATION_ID, issuer, audience, findOrganisationIds, authorise, localAccountActive,
    ...(clock ? {clock} : {}),
  });
  // A caller may name only Sorted. Any other application id is refused, not rewritten.
  const sortedOnly = (input) => input?.applicationId === undefined || input.applicationId === SORTED_APPLICATION_ID;
  return Object.freeze({
    applicationId: SORTED_APPLICATION_ID,
    /** Resolves one verified identity. Multi-organisation identities return selectionRequired, never a guess. */
    resolveIdentity: (input) => sortedOnly(input) ? resolveIdentity({...input, applicationId: SORTED_APPLICATION_ID}) : {authorised: false},
    /** Re-checks one organisation right before a session is rotated. */
    resolveOrganisation: (input) => sortedOnly(input) ? resolveIdentity.resolveOrganisation({...input, applicationId: SORTED_APPLICATION_ID}) : {authorised: false},
  });
}
