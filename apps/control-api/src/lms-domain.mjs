/** LMS domain model (issue #27). The LMS product was called `academy` in Central. Its product id is `lms`
 * and its legacy application id is `academy` (LEGACY_TO_PRODUCT in product-registry.ts). Records keep the legacy id.
 * A companyRef is Central's organisation identifier (the Logto organisation ID) for one LMS tenant.
 * A user is an LMS identity only when Central has verified the local LMS account for that subject and organisation.
 * Pure module: no database, no network, no environment reads.
 */

export const LMS_PRODUCT_ID = 'lms';
export const LMS_APPLICATION_ID = 'academy';

const ID = /^[A-Za-z0-9:_-]{1,200}$/;
const MAX_TENANTS = 256;

/** Builds the tenant allowlist. An empty or malformed list is refused at configuration time, never read as allow-all. */
export function createLmsTenantAllowlist(companyRefs) {
  if (!Array.isArray(companyRefs) || companyRefs.length < 1 || companyRefs.length > MAX_TENANTS) throw new TypeError('LMS tenant allowlist required');
  if (companyRefs.some((value) => typeof value !== 'string' || !ID.test(value)) || new Set(companyRefs).size !== companyRefs.length) {
    throw new TypeError('LMS tenant allowlist entries must be unique companyRef identifiers');
  }
  return Object.freeze(new Set(companyRefs));
}

/**
 * Maps one Central authority decision to an LMS identity, or null. Refuses any decision that names another
 * application, has no local account, or belongs to a company outside the allowlist.
 * The companyRef is the decision's organisation, which must equal the Central organisation identifier. It is never
 * read from an email, a display name or a request parameter.
 */
export function lmsIdentityFromDecision({decision, issuer, subject, allowlist}) {
  if (!decision || decision.allowed !== true) return null;
  if (decision.applicationId !== LMS_APPLICATION_ID) return null;
  const companyRef = decision.organisationId;
  if (typeof companyRef !== 'string' || !ID.test(companyRef) || !allowlist?.has(companyRef)) return null;
  if (typeof decision.localUserId !== 'string' || !ID.test(decision.localUserId)) return null;
  if (typeof decision.localAccountId !== 'string' || !ID.test(decision.localAccountId)) return null;
  if (typeof issuer !== 'string' || typeof subject !== 'string' || !ID.test(subject)) return null;
  return Object.freeze({
    productId: LMS_PRODUCT_ID,
    applicationId: LMS_APPLICATION_ID,
    issuer,
    subject,
    companyRef,
    localUserId: decision.localUserId,
    localAccountId: decision.localAccountId,
  });
}
