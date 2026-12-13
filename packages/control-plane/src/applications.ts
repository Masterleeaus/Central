import type { ApplicationId, CanonicalApplicationId, GrantApplicationId, MembershipRole } from './contracts.js';
export interface ApplicationRegistration<Id extends GrantApplicationId = ApplicationId> {
  id: Id;
  label: string;
  /** Issued by identity provider per app, never reused between applications. */
  oidcClientIdEnv: string;
  callbackPath: string;
  requiredScopes: readonly string[];
  defaultActions: Readonly<Record<MembershipRole, readonly string[]>>;
}
/**
 * OIDC route contract (issue #33). ONE path shape for every application:
 *   start:    GET /auth/titan/{applicationId}/start
 *   callback: GET /auth/titan/{applicationId}/callback   (the registered redirect URI, exact match)
 * The Logto registration plan, the login redirect_uri and the control-api adapter mount all
 * derive from these two functions. Do not hand-write these paths anywhere else.
 */
export function oidcStartPath(id: GrantApplicationId): string { return `/auth/titan/${id}/start`; }
export function oidcCallbackPath(id: GrantApplicationId): string { return `/auth/titan/${id}/callback`; }
const common = ['openid', 'profile', 'email'] as const;
const registry: Record<ApplicationId, ApplicationRegistration> = {
  field: { id: 'field', label: 'Titan Field', oidcClientIdEnv: 'TITAN_FIELD_OIDC_CLIENT_ID', callbackPath: oidcCallbackPath('field'), requiredScopes: common, defaultActions: { owner: ['session:open','session:continue','clients:read','jobs:read','visits:read','team:read'], admin: ['session:open','session:continue','clients:read','jobs:read','visits:read','team:read'], manager: ['session:open','session:continue','clients:read','jobs:read','visits:read'], member: ['session:open','session:continue','jobs:read','visits:read'], learner: [] } },
  desk: { id: 'desk', label: 'Titan Desk', oidcClientIdEnv: 'TITAN_DESK_OIDC_CLIENT_ID', callbackPath: oidcCallbackPath('desk'), requiredScopes: common, defaultActions: { owner: ['session:open','session:continue','communications:read','agents:read'], admin: ['session:open','session:continue','communications:read','agents:read'], manager: ['session:open','session:continue','communications:read'], member: ['session:open','session:continue','communications:read'], learner: [] } },
  academy: { id: 'academy', label: 'Titan Academy', oidcClientIdEnv: 'TITAN_ACADEMY_OIDC_CLIENT_ID', callbackPath: oidcCallbackPath('academy'), requiredScopes: common, defaultActions: { owner: ['session:open','session:continue','courses:read','learners:read','certificates:read'], admin: ['session:open','session:continue','courses:read','learners:read','certificates:read'], manager: ['session:open','session:continue','courses:read','learners:read'], member: ['session:open','session:continue','courses:read','certificates:read'], learner: ['session:open','session:continue','courses:read','certificates:read'] } },
};
export function getApplication(id: ApplicationId): ApplicationRegistration { return registry[id]; }
export function allApplications(): readonly ApplicationRegistration[] { return Object.values(registry); }
/** Post-sign-out landing a product registers next to its callback (deploy/logto-applications.json). */
export function oidcLogoutPath(id: GrantApplicationId): string { return `/auth/titan/${id}/logout`; }
/**
 * Products with no legacy application id (integration before go-live, 2026-12-13). They are granted by plans and carry
 * entitlements, links and session revocations under their canonical id, but the access check route and the legacy
 * OIDC plan stay limited to field, desk and academy (allApplications). Actions: session:open plus the domain
 * capabilities the product registry declares (Scheduled declares bookings:read; Synced and Solo declare none yet).
 * Every role that may open a session may also continue it (session:continue, checked by apps/control-api/src/session-security.mjs).
 */
const canonicalRegistry: Record<CanonicalApplicationId, ApplicationRegistration<CanonicalApplicationId>> = {
  scheduled: { id: 'scheduled', label: 'Titan Scheduled', oidcClientIdEnv: 'TITAN_SCHEDULED_OIDC_CLIENT_ID', callbackPath: oidcCallbackPath('scheduled'), requiredScopes: common, defaultActions: { owner: ['session:open','session:continue','bookings:read'], admin: ['session:open','session:continue','bookings:read'], manager: ['session:open','session:continue','bookings:read'], member: ['session:open','session:continue','bookings:read'], learner: [] } },
  synced: { id: 'synced', label: 'Titan Synced', oidcClientIdEnv: 'TITAN_SYNCED_OIDC_CLIENT_ID', callbackPath: oidcCallbackPath('synced'), requiredScopes: common, defaultActions: { owner: ['session:open','session:continue'], admin: ['session:open','session:continue'], manager: ['session:open','session:continue'], member: ['session:open','session:continue'], learner: [] } },
  solo: { id: 'solo', label: 'Titan Solo', oidcClientIdEnv: 'TITAN_SOLO_OIDC_CLIENT_ID', callbackPath: oidcCallbackPath('solo'), requiredScopes: common, defaultActions: { owner: ['session:open','session:continue'], admin: ['session:open','session:continue'], manager: ['session:open','session:continue'], member: ['session:open','session:continue'], learner: [] } },
};
export const CANONICAL_APPLICATION_IDS: readonly CanonicalApplicationId[] = Object.freeze(['scheduled', 'synced', 'solo'] as CanonicalApplicationId[]);
/** Every application a plan may grant: the three legacy applications, then scheduled, synced and solo. */
export function allGrantApplications(): readonly ApplicationRegistration<GrantApplicationId>[] { return [...Object.values(registry), ...Object.values(canonicalRegistry)]; }
export function getGrantApplication(id: GrantApplicationId): ApplicationRegistration<GrantApplicationId> | undefined {
  return Object.hasOwn(registry, id) ? registry[id as ApplicationId] : Object.hasOwn(canonicalRegistry, id) ? canonicalRegistry[id as CanonicalApplicationId] : undefined;
}
export function makeOidcRedirect(baseUrl: string, appId: ApplicationId): string {
  const url = new URL(baseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('baseUrl must be a HTTPS origin');
  return `${url.origin}${getApplication(appId).callbackPath}`;
}
