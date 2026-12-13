/** Owner proof for onboarding (issue #41), built on the link assertion verifier (issue #37, docs/LINKING.md).
 *
 * The evidence is a product-signed link assertion: a product where the owner is signed in states, with its own
 * Ed25519 key, that this Logto subject controls one of its local accounts in this Logto organisation. The verifier
 * is the same LinkAssertionVerifier that guards account links, so it checks the product key, audience, lifetime,
 * subject, organisation and account, rejects email and name claims, and spends the nonce. A proof is therefore
 * single use, and a replay is rejected. No new cryptography is used here.
 *
 * The subject and organisation are never read from the evidence. They come from the authenticated owner and the
 * stored onboarding, and the assertion must match them.
 *
 * Evidence format (JSON text, exact keys):
 *   { "applicationId": "desk" | "field" | "academy" | "scheduled", "localUserId": "...", "localAccountId": "...",
 *     "assertion": "<compact JWS>" }
 * Use a fresh assertion for the proof. An assertion spent here cannot also link an existing account.
 */
import { createHash } from 'node:crypto';
import { LinkAssertionRejected, type LinkAssertionVerifier } from './link-assertion.js';
import type { OwnerProofVerifier } from './onboarding.js';

const APPLICATIONS = new Set(['desk', 'field', 'academy', 'scheduled']);
const KEYS = ['applicationId', 'localUserId', 'localAccountId', 'assertion'];
const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

interface Evidence { applicationId: 'desk' | 'field' | 'academy' | 'scheduled'; localUserId: string; localAccountId: string; assertion: string; }

function parseEvidence(evidence: string): Evidence | undefined {
  let value: unknown;
  try { value = JSON.parse(evidence); } catch { return undefined; }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(v, k))) return undefined;
  const { applicationId, localUserId, localAccountId, assertion } = v;
  if (typeof applicationId !== 'string' || !APPLICATIONS.has(applicationId)) return undefined;
  if (typeof localUserId !== 'string' || !ID.test(localUserId) || typeof localAccountId !== 'string' || !ID.test(localAccountId)) return undefined;
  if (typeof assertion !== 'string' || assertion.length > 4096 || !JWS.test(assertion)) return undefined;
  return { applicationId: applicationId as Evidence['applicationId'], localUserId, localAccountId, assertion };
}

/** Returns an OwnerProofVerifier. A rejected or malformed proof returns undefined. Any other failure (for example
 * the nonce store being unavailable) is thrown, so the caller can answer "try again" rather than "rejected". */
export function createLinkAssertionOwnerProofVerifier(verifier: LinkAssertionVerifier): OwnerProofVerifier {
  if (typeof verifier?.verify !== 'function') throw new TypeError('link assertion verifier required');
  return {
    async verify({ onboardingId, logtoSubject, logtoOrganisationId, evidence }) {
      if (typeof evidence !== 'string' || evidence.length > 8192) return undefined;
      if (typeof logtoSubject !== 'string' || logtoSubject.length === 0 || typeof logtoOrganisationId !== 'string' || logtoOrganisationId.length === 0) return undefined;
      const parsed = parseEvidence(evidence);
      if (!parsed) return undefined;
      let result;
      try {
        result = await verifier.verify(parsed.assertion, {
          applicationId: parsed.applicationId, logtoSubject, logtoOrganisationId,
          localUserId: parsed.localUserId, localAccountId: parsed.localAccountId,
        });
      } catch (error) {
        if (error instanceof LinkAssertionRejected) return undefined;
        throw error;
      }
      // Stored digest: bound to this onboarding, the asserting product and the spent nonce. No token is stored.
      return sha256(['titan:onboarding-owner-proof:v1', onboardingId, result.productId, result.nonce, sha256(parsed.assertion)].join('\n'));
    },
  };
}
