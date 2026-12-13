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
export declare function oidcStartPath(id: GrantApplicationId): string;
export declare function oidcCallbackPath(id: GrantApplicationId): string;
export declare function getApplication(id: ApplicationId): ApplicationRegistration;
export declare function allApplications(): readonly ApplicationRegistration[];
/** Post-sign-out landing a product registers next to its callback (deploy/logto-applications.json). */
export declare function oidcLogoutPath(id: GrantApplicationId): string;
export declare const CANONICAL_APPLICATION_IDS: readonly CanonicalApplicationId[];
/** Every application a plan may grant: the three legacy applications, then scheduled, synced and solo. */
export declare function allGrantApplications(): readonly ApplicationRegistration<GrantApplicationId>[];
export declare function getGrantApplication(id: GrantApplicationId): ApplicationRegistration<GrantApplicationId> | undefined;
export declare function makeOidcRedirect(baseUrl: string, appId: ApplicationId): string;
