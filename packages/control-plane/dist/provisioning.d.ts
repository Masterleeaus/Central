import type { GrantApplicationId, MembershipRole } from './contracts.js';
import type { SqlPool, MemberState, GrantState } from './postgres.js';
/** Application of an entitlement or link. 'scheduled', 'synced' and 'solo' pass validation only on a provisioner built
 * with { scheduled: true }, { synced: true } or { solo: true } respectively; by default each is refused, as before.
 * Synced and Solo need migration 0045 (their CHECK constraints). */
export type ProvisionedApplicationId = GrantApplicationId;
/** Which non-legacy applications a provisioner accepts. Every flag defaults to false. */
export interface ProvisionerOptions {
    scheduled?: boolean;
    synced?: boolean;
    solo?: boolean;
}
export type ProvisioningCommand = {
    kind: 'identity';
    id: string;
    logtoSubject: string;
} | {
    kind: 'organisation';
    id: string;
    logtoOrganisationId: string;
}
/** state 'invited' records an invitation (issue #34): the person becomes active at their first Central sign-in. Default 'active'. */
 | {
    kind: 'membership';
    id: string;
    identityId: string;
    organisationId: string;
    role: MembershipRole;
    state?: 'active' | 'invited';
} | {
    kind: 'entitlement';
    id: string;
    organisationId: string;
    applicationId: ProvisionedApplicationId;
    features: readonly string[];
    expiresAt?: string;
} | {
    kind: 'link';
    id: string;
    identityId: string;
    organisationId: string;
    applicationId: ProvisionedApplicationId;
    localUserId: string;
    localAccountId: string;
    assertion: string;
} | {
    kind: 'link_relink';
    id: string;
    identityId: string;
    organisationId: string;
    applicationId: ProvisionedApplicationId;
    expectedRevision: number;
    localUserId: string;
    localAccountId: string;
    assertion: string;
} | {
    kind: 'membership_update';
    id: string;
    organisationId: string;
    expectedRevision: number;
    role?: MembershipRole;
    state?: MemberState;
} | {
    kind: 'entitlement_update';
    id: string;
    organisationId: string;
    expectedRevision: number;
    state: GrantState;
    features?: readonly string[];
    expiresAt?: string | null;
} | {
    kind: 'link_revoke';
    id: string;
    organisationId: string;
    expectedRevision: number;
} | LinkReviewResolveCommand;
/** Operator resolution of a link_reviews row (issue #37). `id` is the review ID. Identity, organisation and
 * application are cross-checked against the review row, never trusted from the command alone.
 * approved: creates the link, or relinks the existing row for the identity, organisation and application
 * (expectedRevision required for a relink). The review's local account must be the one supplied.
 * rejected: records the decision only; no link is written. Both need a reason. */
export type LinkReviewResolveCommand = {
    kind: 'link_review_resolve';
    id: string;
    identityId: string;
    organisationId: string;
    applicationId: ProvisionedApplicationId;
    reason: string;
} & ({
    decision: 'approved';
    expectedRevision?: number;
    localUserId: string;
    localAccountId: string;
    assertion: string;
} | {
    decision: 'rejected';
});
/** Commands whose link assertion must be verified before they reach CentralProvisioner. */
export type LinkAssertionCommand = Extract<ProvisioningCommand, {
    kind: 'link' | 'link_relink';
}> | Extract<LinkReviewResolveCommand, {
    decision: 'approved';
}>;
/** Why an account link was not written and was recorded for review instead. Fail closed; nothing is auto-resolved. */
export type LinkReviewReason = 'existing_link_other_account' | 'account_claimed_elsewhere' | 'concurrent_conflict';
/** Thrown after the review row and its audit row have committed. The link itself was NOT written. */
export declare class LinkReviewRequired extends Error {
    readonly reason: LinkReviewReason;
    readonly reviewId: string;
    constructor(reason: LinkReviewReason, reviewId: string);
}
export interface ProvisioningContext {
    /** Immutable ID from server-validated management credential; NEVER a header supplied by the browser. */
    actorSubject: string;
    /** Caller-supplied evidence reference for verification with source authority; NOT proof on its own. */
    authorityReference: string;
    requestId: string;
}
/** Exactly one transaction and one audit event per idempotency key.
 * Conflicts never mutate another identity's mapping. Replays return the original result.
 * Reductions of access (suspend, demote, revoke, unlink, relink) bump the session revocation generation
 * in the same transaction as the row change and the audit record.
 * Ambiguous account-link cases commit a review row and an audit row, change no link, and throw LinkReviewRequired.
 */
export declare class CentralProvisioner {
    private readonly pool;
    private readonly apps;
    private readonly sessionApps;
    /** options.scheduled accepts 'scheduled' entitlements and links (migration 0039); options.synced and options.solo accept
     * theirs (migration 0045). Each defaults to false. */
    constructor(pool: SqlPool, options?: ProvisionerOptions);
    apply(context: ProvisioningContext, command: ProvisioningCommand): Promise<'created' | 'updated' | 'replayed'>;
    /** True only when this exact request (same ID and same digest) was already applied. Reads the audit row and
    * writes nothing. TrustedProvisioningService calls it before assertion verification, so an identical retry of an
    * applied resolution is answered 'replayed' without spending a second nonce. A reused ID with another payload throws. */
    wasApplied(context: ProvisioningContext, command: ProvisioningCommand): Promise<boolean>;
}
