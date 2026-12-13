import { type LinkAssertionVerifier } from './link-assertion.js';
import type { OwnerProofVerifier } from './onboarding.js';
/** Returns an OwnerProofVerifier. A rejected or malformed proof returns undefined. Any other failure (for example
 * the nonce store being unavailable) is thrown, so the caller can answer "try again" rather than "rejected". */
export declare function createLinkAssertionOwnerProofVerifier(verifier: LinkAssertionVerifier): OwnerProofVerifier;
