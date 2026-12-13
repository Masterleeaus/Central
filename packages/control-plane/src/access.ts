import type { AccessDecision, AccessRequest, CanonicalApplicationId, CentralRepository, DenialReason, GrantApplicationId, Membership, AppEntitlement } from './contracts.js';
import { getGrantApplication } from './applications.js';
const deny = (reason: DenialReason): AccessDecision => ({ allowed: false, reason });
function validExpiry(expiry: string | undefined, now: string): boolean { return !expiry || (Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) > Date.parse(now)); }
function oneActive<T>(values: readonly T[]): T | undefined { return values.length === 1 ? values[0] : undefined; }
/** One audience per application (ADR-005). field, desk and academy are always required. scheduled, synced and solo are
 * optional: an application is accepted only when its audience is given here, so by default they are refused as before. */
export interface TrustConfig {
  expectedIssuer: string;
  audienceByApplication: Readonly<Record<'field' | 'desk' | 'academy', string>> & Readonly<Partial<Record<CanonicalApplicationId, string>>>;
}
const LEGACY = ['field', 'desk', 'academy'];
const CANONICAL = ['scheduled', 'synced', 'solo'];
/** True when this trust configuration accepts the application: a legacy id, or a canonical id with a configured audience. */
export function acceptsApplication(trust: TrustConfig, applicationId: unknown): applicationId is GrantApplicationId {
  if (typeof applicationId !== 'string') return false;
  if (LEGACY.includes(applicationId)) return true;
  if (!CANONICAL.includes(applicationId) || !Object.hasOwn(trust.audienceByApplication, applicationId)) return false;
  const audience = (trust.audienceByApplication as Readonly<Record<string, unknown>>)[applicationId];
  return typeof audience === 'string' && audience.length > 0;
}
/** Does not authenticate callers. `principal` MUST come from token-verifying OIDC middleware. */
export class CentralAccessService {
  constructor(private readonly repository: CentralRepository, private readonly trust: TrustConfig) {}
  async authorise(request: AccessRequest): Promise<AccessDecision> {
    const {principal, organisationId, applicationId, action} = request;
    const now = request.now ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(now)) || !principal || typeof principal.logtoSubject !== 'string' || !principal.logtoSubject.trim() || !organisationId?.trim() || !action?.trim() || !acceptsApplication(this.trust, applicationId)) return deny('invalid_principal');
    if (principal.issuer !== this.trust.expectedIssuer) return deny('untrusted_issuer');
    if (principal.audience !== this.trust.audienceByApplication[applicationId]) return deny('untrusted_audience');
    if (!Number.isFinite(Date.parse(principal.verifiedAt))) return deny('invalid_principal');
    const identity = await this.repository.identityBySubject(principal.logtoSubject);
    if (!identity || identity.status !== 'active') return deny('identity_inactive');
    const org = await this.repository.organisation(organisationId);
    if (!org || org.status !== 'active') return deny('organisation_inactive');
    const memberships = (await this.repository.memberships(identity.id, organisationId)).filter((m): m is Membership => m.status === 'active');
    const membership = oneActive(memberships);
    if (!membership) return deny(memberships.length ? 'membership_inactive' : 'membership_missing');
    if (!validExpiry(membership.expiresAt, now)) return deny('membership_expired');
    const grants = (await this.repository.entitlements(organisationId, applicationId)).filter((e): e is AppEntitlement => e.status === 'active' || e.status === 'trialing');
    const grant = oneActive(grants);
    if (!grant) return deny('entitlement_missing');
    if (!validExpiry(grant.expiresAt, now)) return deny('entitlement_expired');
    if (!getGrantApplication(applicationId)?.defaultActions[membership.role]?.includes(action)) return deny('role_denied');
    if (!grant.features.includes(action)) return deny('feature_denied');
    const links = await this.repository.localLinks(identity.id, organisationId, applicationId);
    if (links.length > 1) return deny('link_ambiguous');
    const link = links[0];
    if (!link) return deny('link_missing');
    if (link.status !== 'verified') return deny('link_unverified');
    if (!link.localUserId || !link.localAccountId) return deny('link_unverified');
    return {allowed: true,identityId:identity.id,organisationId,applicationId,localUserId:link.localUserId,localAccountId:link.localAccountId,role:membership.role,membershipRevision:membership.revision,entitlementRevision:grant.revision,linkRevision:link.revision};
  }
}
