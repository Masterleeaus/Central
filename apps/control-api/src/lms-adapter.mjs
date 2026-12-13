/** LMS adapter (issue #27). Turns a Central authority decision into an LMS identity for one allowlisted tenant.
 * `decide` is the same contract as createSkilledDecisionAccess (service-decision-access.mjs): it takes Central's
 * organisation UUID and the verified subject, and returns a decision or null. It is the only source of authority.
 * This adapter adds the tenant allowlist and the LMS identity check. It does not serve HTTP and is not mounted.
 */
import {lmsIdentityFromDecision} from './lms-domain.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[A-Za-z0-9:_-]{1,200}$/;

export function createLmsAdapter({issuer, decide, tenantAllowlist}={}) {
  if (typeof issuer !== 'string' || !issuer.startsWith('https://') || typeof decide !== 'function' || !tenantAllowlist?.has) {
    throw new TypeError('LMS adapter dependencies required');
  }
  return Object.freeze({
    /** Resolves one verified subject for one Central organisation UUID. Returns an LMS identity or null. */
    async resolve({issuer: verifiedIssuer, subject, organisationId}={}) {
      if (verifiedIssuer !== issuer || typeof subject !== 'string' || !ID.test(subject) || typeof organisationId !== 'string' || !UUID.test(organisationId)) return null;
      try {
        const decision = await decide({organisationId, subject});
        return lmsIdentityFromDecision({decision, issuer, subject, allowlist: tenantAllowlist});
      } catch {
        return null;
      }
    },
  });
}
