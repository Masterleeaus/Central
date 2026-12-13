import type { AccessDecision, AccessRequest, CanonicalApplicationId, CentralRepository, GrantApplicationId } from './contracts.js';
/** One audience per application (ADR-005). field, desk and academy are always required. scheduled, synced and solo are
 * optional: an application is accepted only when its audience is given here, so by default they are refused as before. */
export interface TrustConfig {
    expectedIssuer: string;
    audienceByApplication: Readonly<Record<'field' | 'desk' | 'academy', string>> & Readonly<Partial<Record<CanonicalApplicationId, string>>>;
}
/** True when this trust configuration accepts the application: a legacy id, or a canonical id with a configured audience. */
export declare function acceptsApplication(trust: TrustConfig, applicationId: unknown): applicationId is GrantApplicationId;
/** Does not authenticate callers. `principal` MUST come from token-verifying OIDC middleware. */
export declare class CentralAccessService {
    private readonly repository;
    private readonly trust;
    constructor(repository: CentralRepository, trust: TrustConfig);
    authorise(request: AccessRequest): Promise<AccessDecision>;
}
