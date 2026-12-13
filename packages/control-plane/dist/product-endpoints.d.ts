import type { GrantApplicationId } from './contracts.js';
import { type ProductId } from './product-registry.js';
/**
 * Where each product receives what Central sends it (product connection review, 2026-12-13).
 *
 * sessionRevocationPath: the product's inbound route for signed `session_revoked` outbox events (docs/EVENTS.md).
 *   'confirmed' means read from the product's own code on its Central sign-in branch; 'pending' means the product has not
 *   published one yet, so no route can be generated for it and the operator command says so.
 * companyHandbackPath: where Central sends a person back after they chose a company on Central's list
 *   (docs/CONNECT_YOUR_APPS.md, "Coming back from Central's company list"). It is the product's sign-in start, the one
 *   path shape every application shares (oidcStartPath in applications.ts), so it is derived and never hand-written.
 *
 * Pure data: no network calls and no environment reads. Origins come from operator configuration.
 */
export type EndpointStatus = 'confirmed' | 'pending';
export interface ProductCentralEndpoints {
    product: ProductId;
    /** Application id carried in session_revoked payloads, entitlements and the OIDC paths. */
    applicationId: GrantApplicationId;
    sessionRevocationPath: string | null;
    sessionRevocationStatus: EndpointStatus;
    /** Where the path was read, for the operator. Informational only. */
    sessionRevocationSource: string;
    companyHandbackPath: string;
}
export declare const PRODUCT_CENTRAL_ENDPOINTS: Readonly<Record<ProductId, ProductCentralEndpoints>>;
/** Outbox worker variable that holds a product's session_revoked route secret (tools/logto-provision writes it). */
export declare function sessionRevokedSecretEnv(product: ProductId): string;
/** One TITAN_OUTBOX_ROUTES entry (apps/control-api/src/outbox-worker.mjs), without any secret value. */
export interface SessionRevokedRoute {
    consumer: string;
    organisationId: string;
    eventTypes: readonly string[];
    url: string;
    secretEnv: string;
}
/** Outbox worker consumer name for one product and one company. The worker wants consumer names unique across all
 * routes (one URL each) and made of a-z, 0-9, '-' and '_' only, so the product's own receiver name
 * (`session-revoked:<product>`, which only keys its idempotency table) cannot be reused here. */
export declare function sessionRevokedConsumer(product: ProductId, organisationId: string): string;
/** The session_revoked route for one product and one company. Throws when the product has no confirmed inbound path,
 * the origin is not a bare HTTPS origin, or the company id is not a UUID. */
export declare function sessionRevokedRoute(product: ProductId, origin: string, organisationId: string): SessionRevokedRoute;
