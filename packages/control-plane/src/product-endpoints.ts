import type { GrantApplicationId } from './contracts.js';
import { oidcStartPath } from './applications.js';
import { LINK_APPLICATION_TO_PRODUCT, PRODUCT_IDS, type ProductId } from './product-registry.js';
import { SESSION_REVOKED_EVENT } from './session-revocation-event.js';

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

const APPLICATION_OF: Readonly<Record<ProductId, GrantApplicationId>> = Object.freeze(
  Object.fromEntries(Object.entries(LINK_APPLICATION_TO_PRODUCT).map(([app, product]) => [product, app as GrantApplicationId])) as Record<ProductId, GrantApplicationId>,
);

const REVOCATION: Readonly<Record<ProductId, { path: string | null; source: string }>> = {
  sorted: { path: '/api/integrations/central/session-revoked', source: 'Masterleeaus/Sorted apps/web/app/api/integrations/central/session-revoked/route.ts' },
  supercharged: { path: null, source: 'not published by Supercharged yet' },
  lms: { path: '/api/titan/central/outbox', source: 'Masterleeaus/Skilled apps/backend/src/modules/auth/central/central-session-revocation.ts (CENTRAL_OUTBOX_PATH)' },
  scheduled: { path: '/api/central/events', source: 'Masterleeaus/Scheduled core/routes/api.php (CENTRAL_EVENTS_ENABLED)' },
  synced: { path: null, source: 'Synced is not built yet' },
  solo: { path: null, source: 'Solo is not built yet' },
};

export const PRODUCT_CENTRAL_ENDPOINTS: Readonly<Record<ProductId, ProductCentralEndpoints>> = Object.freeze(Object.fromEntries(
  PRODUCT_IDS.map(product => {
    const applicationId = APPLICATION_OF[product];
    const revocation = REVOCATION[product];
    return [product, Object.freeze({
      product,
      applicationId,
      sessionRevocationPath: revocation.path,
      sessionRevocationStatus: revocation.path ? 'confirmed' : 'pending',
      sessionRevocationSource: revocation.source,
      companyHandbackPath: oidcStartPath(applicationId),
    } satisfies ProductCentralEndpoints)];
  }),
) as Record<ProductId, ProductCentralEndpoints>);

/** Outbox worker variable that holds a product's session_revoked route secret (tools/logto-provision writes it). */
export function sessionRevokedSecretEnv(product: ProductId): string {
  if (!(PRODUCT_IDS as readonly string[]).includes(product)) throw new TypeError('unknown product');
  return `TITAN_OUTBOX_SECRET_SESSION_REVOKED_${product.toUpperCase()}`;
}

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
export function sessionRevokedConsumer(product: ProductId, organisationId: string): string {
  return `session-revoked-${product}-${organisationId.toLowerCase()}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The session_revoked route for one product and one company. Throws when the product has no confirmed inbound path,
 * the origin is not a bare HTTPS origin, or the company id is not a UUID. */
export function sessionRevokedRoute(product: ProductId, origin: string, organisationId: string): SessionRevokedRoute {
  const endpoints = (PRODUCT_CENTRAL_ENDPOINTS as Readonly<Record<string, ProductCentralEndpoints>>)[product];
  if (!endpoints || !Object.hasOwn(PRODUCT_CENTRAL_ENDPOINTS, product)) throw new TypeError('unknown product');
  if (!endpoints.sessionRevocationPath) throw new TypeError(`${product} has not published a session revocation path`);
  let url: URL;
  try { url = new URL(origin); } catch { throw new TypeError(`${product} origin must be an HTTPS origin`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/' || origin.replace(/\/$/, '') !== url.origin) {
    throw new TypeError(`${product} origin must be an HTTPS origin`);
  }
  if (typeof organisationId !== 'string' || !UUID.test(organisationId)) throw new TypeError('company id must be a UUID');
  return {
    consumer: sessionRevokedConsumer(product, organisationId),
    organisationId: organisationId.toLowerCase(),
    eventTypes: [SESSION_REVOKED_EVENT.eventType],
    url: `${url.origin}${endpoints.sessionRevocationPath}`,
    secretEnv: sessionRevokedSecretEnv(product),
  };
}
