/** Operator (admin) plane configuration. Read from the environment at startup only.
 * Off unless TITAN_OPERATOR_ORGANISATION_ID and TITAN_OPERATOR_ROLE_IDS are both set. Once either is set,
 * every operator setting must be valid or startup throws. Error messages name variables, never values. */
import { createLogtoManagementTokenSupplier, LogtoManagementVerifier, createTitanOidcRegistrationPlans, buildProductRegistry, originsForLegacyIds } from '../../../packages/control-plane/dist/index.js';
import {
  CentralProvisioner, LinkAssertionVerifier, TrustedProvisioningService, verifyLinkCommand,
  createPostgresLinkNonceStore, createPostgresCanonicalResolver,
  OnboardingService, PostgresOnboardingStore, createLinkAssertionOwnerProofVerifier,
} from '../../../packages/control-plane/dist/index.js';
import { createOnboardingHandler, readOnboardingGate } from './onboarding-http.mjs';
import { readScheduledSettings } from './scheduled-settings.mjs';
import { randomUUID } from 'node:crypto';
import { createAdminHandler, createLogtoOperatorAuthoriser, OPERATOR_COMMAND_KINDS } from './admin.mjs';
import { createSupportHandler, createPostgresSupportStore, createSupportOnboardingProgress } from './support.mjs';
import { createProbeProductStatus } from './support-product-status.mjs';
import { findOrganisationById, recordActivityInOwnTransaction } from '../../../packages/control-plane/dist/index.js';
import { readOrganisationAccess, createTenantAdministrationAuthorizer, createPostgresTenantAdministrationStore } from '../../../packages/control-plane/dist/administration.js';
import { timedFetch } from './metrics.mjs';
import { createFlagChangeHandler } from './config-admin.mjs';
import { present } from './shared-helpers.mjs';
import { readCentralAdminGate } from './central-admin.mjs';
import { createCentralAdminService } from './central-admin-service.mjs';
import { createLogtoPeopleClient } from './central-admin-logto.mjs';

const ID = /^[A-Za-z0-9_-]{1,256}$/;
const PLACEHOLDER = 'REPLACE_ME';

function logtoId(name, value) {
  if (typeof value !== 'string' || value === PLACEHOLDER || !ID.test(value)) throw new Error(`invalid ${name}`);
  return value;
}
function plainValue(name, value) {
  if (typeof value !== 'string' || value.length === 0 || value === PLACEHOLDER) throw new Error(`${name} must be set`);
  return value;
}
function httpsOrigin(name, value) {
  let url;
  try { url = new URL(plainValue(name, value)); } catch { throw new Error(`invalid ${name}`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error(`invalid ${name}`);
  return url.origin;
}

/** Returns the parsed operator settings, or null when the operator plane is off. */
export function readOperatorConfig(env) {
  const orgRaw = env.TITAN_OPERATOR_ORGANISATION_ID;
  const rolesRaw = env.TITAN_OPERATOR_ROLE_IDS;
  if (!present(orgRaw) && !present(rolesRaw)) return null;
  if (!present(orgRaw) || !present(rolesRaw)) throw new Error('TITAN_OPERATOR_ORGANISATION_ID and TITAN_OPERATOR_ROLE_IDS must be set together');
  const organisationId = logtoId('TITAN_OPERATOR_ORGANISATION_ID', orgRaw);
  if (typeof rolesRaw !== 'string') throw new Error('invalid TITAN_OPERATOR_ROLE_IDS');
  const roleIds = rolesRaw.split(',').map(s => s.trim());
  if (roleIds.length < 1 || roleIds.length > 32 || new Set(roleIds).size !== roleIds.length || !roleIds.every(r => r !== PLACEHOLDER && ID.test(r)))
    throw new Error('invalid TITAN_OPERATOR_ROLE_IDS');
  return { organisationId, roleIds };
}

const TENANT_ADMIN_ROLE_IDS_VARIABLE = 'TITAN_TENANT_ADMIN_ROLE_IDS';

/** Logto organisation role IDs that mark a tenant administrator (issue #34). Owner-provided; never invented here.
 * Returns null when unset or empty, which keeps POST /v1/admin/tenant/provision answering 503 provisioning_disabled.
 * A placeholder or malformed value throws, naming only the variable. Read only when the operator plane is on. */
export function readTenantAdminConfig(env) {
  const raw = env[TENANT_ADMIN_ROLE_IDS_VARIABLE];
  if (!present(raw)) return null;
  if (typeof raw !== 'string' || raw === PLACEHOLDER) throw new Error(`invalid ${TENANT_ADMIN_ROLE_IDS_VARIABLE}`);
  const roleIds = raw.split(',').map(s => s.trim());
  if (roleIds.length < 1 || roleIds.length > 32 || new Set(roleIds).size !== roleIds.length || !roleIds.every(r => r !== PLACEHOLDER && ID.test(r)))
    throw new Error(`invalid ${TENANT_ADMIN_ROLE_IDS_VARIABLE}`);
  return Object.freeze(roleIds);
}

export const SUPPORT_ROLE_IDS_VARIABLE = 'TITAN_SUPPORT_ROLE_IDS';
export const SUPPORT_GRANT_KEY_VARIABLE = 'TITAN_SUPPORT_GRANT_KEY';
export const SUPPORT_PRODUCT_PROBES_VARIABLE = 'TITAN_SUPPORT_PRODUCT_PROBES';
const SUPPORT_GRANT_KEY_MIN_BYTES = 32;

/** TITAN_SUPPORT_PRODUCT_PROBES=1 lets the support overview probe each registered product's health and version
 * endpoints (issues #29 and #39). Unset or 0 keeps product health reported as not_integrated. Any other value throws. */
function readSupportProbeSetting(env) {
  const raw = env[SUPPORT_PRODUCT_PROBES_VARIABLE];
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error(`invalid ${SUPPORT_PRODUCT_PROBES_VARIABLE}`);
}

/** Support console configuration (issue #39). Off unless both variables are set; setting one alone throws.
 * TITAN_SUPPORT_ROLE_IDS: Logto organisation role IDs in the operator organisation, checked on every support request.
 * TITAN_SUPPORT_GRANT_KEY: server secret, at least 32 bytes, that signs short-lived grants. Never logged or returned.
 * TITAN_SUPPORT_PRODUCT_PROBES: optional, 1 to probe product health in the overview. Needs the two variables above.
 * Error messages name variables only, never values. */
export function readSupportConfig(env) {
  const rolesRaw = env[SUPPORT_ROLE_IDS_VARIABLE];
  const keyRaw = env[SUPPORT_GRANT_KEY_VARIABLE];
  const productProbes = readSupportProbeSetting(env);
  if (!present(rolesRaw) && !present(keyRaw)) {
    if (productProbes) throw new Error(`${SUPPORT_PRODUCT_PROBES_VARIABLE} requires ${SUPPORT_ROLE_IDS_VARIABLE} and ${SUPPORT_GRANT_KEY_VARIABLE}`);
    return null;
  }
  if (!present(rolesRaw) || !present(keyRaw)) throw new Error(`${SUPPORT_ROLE_IDS_VARIABLE} and ${SUPPORT_GRANT_KEY_VARIABLE} must be set together`);
  if (typeof rolesRaw !== 'string' || rolesRaw === PLACEHOLDER) throw new Error(`invalid ${SUPPORT_ROLE_IDS_VARIABLE}`);
  const roleIds = rolesRaw.split(',').map(s => s.trim());
  if (roleIds.length < 1 || roleIds.length > 32 || new Set(roleIds).size !== roleIds.length || !roleIds.every(r => r !== PLACEHOLDER && ID.test(r)))
    throw new Error(`invalid ${SUPPORT_ROLE_IDS_VARIABLE}`);
  if (typeof keyRaw !== 'string' || keyRaw === PLACEHOLDER || Buffer.byteLength(keyRaw, 'utf8') < SUPPORT_GRANT_KEY_MIN_BYTES)
    throw new Error(`invalid ${SUPPORT_GRANT_KEY_VARIABLE}`);
  return Object.freeze({ roleIds: Object.freeze(roleIds), grantKey: keyRaw, productProbes });
}

/** Audit recorder for operator organisation reads (issue #34). Writes one activity record in its own transaction,
 * before the read. An unknown organisation returns 'not_found' and writes nothing, because the activity table is
 * keyed by organisation. Any failure throws, and the route then answers 503 with no data. */
export function createOrganisationReadAudit(pool) {
  return async (principal, organisationId) => {
    const org = await findOrganisationById(pool, organisationId);
    if (!org) return 'not_found';
    await recordActivityInOwnTransaction(pool, {
      organisationId: org.id, actorKind: 'subject', actorId: principal.logtoSubject, action: 'organisation.access.read',
      targetType: 'organisation', targetId: org.id, sourceProduct: 'central', outcome: 'success', correlationId: randomUUID(),
      detail: { view: 'access' },
    });
    return 'recorded';
  };
}

/** TITAN_OPERATOR_FLAG_CHANGES=1 enables POST /v1/admin/flags/change. Unset or 0 keeps the route off (404). */
export function readFlagChangeSetting(env) {
  const raw = env.TITAN_OPERATOR_FLAG_CHANGES;
  if (raw === undefined || raw === '' || raw === '0') return false;
  if (raw === '1') return true;
  throw new Error('invalid TITAN_OPERATOR_FLAG_CHANGES');
}

/**
 * Product registry from operator configuration (issue #29). Runs at every startup, so an invalid configuration
 * fails startup even when the operator plane is off. Names only in messages, never values.
 *   TITAN_FIELD_ORIGIN, TITAN_DESK_ORIGIN, TITAN_ACADEMY_ORIGIN: product service origins (legacy variable names,
 *     mapped to Sorted, Supercharged and LMS). Set all three together or none.
 *   TITAN_SCHEDULED_ORIGIN, TITAN_SYNCED_ORIGIN, TITAN_SOLO_ORIGIN: optional service origins of the products with no legacy id.
 *   TITAN_PRODUCT_TRUSTED_ORIGINS: comma-separated operator allowlist. Required whenever an origin is set.
 * With nothing set, the registry is returned with no origins and nothing is validated against the network.
 */
// Synced and Solo (integration before go-live, 2026-12-13) are optional like Scheduled: each must be on the allowlist when set.
const PRODUCT_ORIGIN_VARIABLES = Object.freeze({ sorted: 'TITAN_FIELD_ORIGIN', supercharged: 'TITAN_DESK_ORIGIN', lms: 'TITAN_ACADEMY_ORIGIN', scheduled: 'TITAN_SCHEDULED_ORIGIN', synced: 'TITAN_SYNCED_ORIGIN', solo: 'TITAN_SOLO_ORIGIN' });
const PRODUCT_TRUSTED_ORIGINS_VARIABLE = 'TITAN_PRODUCT_TRUSTED_ORIGINS';
// The three historical OIDC plans remain an atomic group. Scheduled is optional and never enters their legacy plan lookup.
const LEGACY_ORIGIN_NAMES = [PRODUCT_ORIGIN_VARIABLES.sorted, PRODUCT_ORIGIN_VARIABLES.supercharged, PRODUCT_ORIGIN_VARIABLES.lms];

export function loadProductRegistry(env) {
  const serviceOrigins = {};
  for (const [productId, name] of Object.entries(PRODUCT_ORIGIN_VARIABLES)) {
    if (present(env[name])) serviceOrigins[productId] = env[name];
  }
  const legacyOriginCount = ['sorted', 'supercharged', 'lms'].filter(id => Object.hasOwn(serviceOrigins, id)).length;
  const originCount = Object.keys(serviceOrigins).length;
  const trustedRaw = env[PRODUCT_TRUSTED_ORIGINS_VARIABLE];
  if (originCount === 0 && !present(trustedRaw)) return buildProductRegistry({ serviceOrigins: {}, trustedOrigins: [] });
  if (legacyOriginCount !== 0 && legacyOriginCount !== LEGACY_ORIGIN_NAMES.length) {
    throw new Error(`${LEGACY_ORIGIN_NAMES.join(', ')} must be set together`);
  }
  if (!present(trustedRaw)) throw new Error(`${PRODUCT_TRUSTED_ORIGINS_VARIABLE} must be set when product origins are configured`);
  if (typeof trustedRaw !== 'string') throw new Error(`invalid ${PRODUCT_TRUSTED_ORIGINS_VARIABLE}`);
  const trustedOrigins = trustedRaw.split(',').map(s => s.trim());
  if (trustedOrigins.length > 16 || trustedOrigins.some(o => o === '' || o === PLACEHOLDER)) throw new Error(`invalid ${PRODUCT_TRUSTED_ORIGINS_VARIABLE}`);
  try {
    return buildProductRegistry({ serviceOrigins, trustedOrigins });
  } catch (e) {
    // Registry messages name products and rules, never the configured origin values.
    throw new Error(`invalid product origin configuration (${e.code ?? 'unknown'}): ${e.message}`);
  }
}

/** The only write path for operator commands: TrustedProvisioningService, which checks authority, Logto membership,
 * canonical IDs and the link assertion before CentralProvisioner runs. Built only when link keys are configured. */
function createOperatorProvisioning({ pool, logto, linkKeySets }) {
  const assertionVerifier = new LinkAssertionVerifier(linkKeySets, createPostgresLinkNonceStore(pool));
  const authorize = async (actor, command) => actor?.operatorAuthorityVerified === true && OPERATOR_COMMAND_KINDS.includes(command?.kind);
  const service = new TrustedProvisioningService(
    new CentralProvisioner(pool), logto, authorize, createPostgresCanonicalResolver(pool), verifyLinkCommand(assertionVerifier),
  );
  return (actor, context, command) => service.apply(actor, context, command);
}

/** Commands onboarding may send. It creates the identity, organisation and owner membership, grants entitlements,
 * links existing accounts and, on rollback, revokes them. Nothing else. */
export const ONBOARDING_COMMAND_KINDS = Object.freeze(['identity', 'organisation', 'membership', 'entitlement', 'link', 'entitlement_update', 'link_revoke']);

/** Optional onboarding products (issue #41), each off unless that product is configured on Central:
 *   scheduled  TITAN_SCHEDULED_ORIGIN and TITAN_SCHEDULED_AUDIENCE (validated by readScheduledSettings)
 *   synced     TITAN_SYNCED_ORIGIN and TITAN_SYNCED_AUDIENCE
 *   solo       TITAN_SOLO_ORIGIN and TITAN_SOLO_AUDIENCE
 * The Synced and Solo values are validated at startup by the product registry (origins) and the access check
 * (audiences). Onboarding them needs migrations 0045 and 0046. */
export function readOnboardingProductGates(env) {
  return Object.freeze({
    scheduledEnabled: readScheduledSettings(env) !== null,
    syncedEnabled: present(env.TITAN_SYNCED_ORIGIN) && present(env.TITAN_SYNCED_AUDIENCE),
    soloEnabled: present(env.TITAN_SOLO_ORIGIN) && present(env.TITAN_SOLO_AUDIENCE),
  });
}

/** Onboarding service (issue #41) on the trusted provisioning path. The owner proof and account links are both
 * checked by the link assertion verifier, so a proof is a product-signed assertion and its nonce is spent once.
 * Scheduled, Synced and Solo are accepted only when configured (readOnboardingProductGates). An onboarding that reaches
 * the retry cap is logged as onboarding_stuck_failed (ids, products, attempts and failure codes only). */
function createOnboarding({ env, pool, logto, linkKeySets, verifyToken, authoriseOperator, logger }) {
  const gates = readOnboardingProductGates(env);
  const assertionVerifier = new LinkAssertionVerifier(linkKeySets, createPostgresLinkNonceStore(pool));
  const authorize = async (actor, command) => actor?.operatorAuthorityVerified === true && ONBOARDING_COMMAND_KINDS.includes(command?.kind);
  const provisioner = new TrustedProvisioningService(
    new CentralProvisioner(pool, { scheduled: gates.scheduledEnabled, synced: gates.syncedEnabled, solo: gates.soloEnabled }),
    logto, authorize, createPostgresCanonicalResolver(pool), verifyLinkCommand(assertionVerifier),
  );
  const service = new OnboardingService({
    store: new PostgresOnboardingStore(pool), provisioner, ownerProof: createLinkAssertionOwnerProofVerifier(assertionVerifier), ...gates,
    onStuck: onboardingStuckLogger(logger),
  });
  return createOnboardingHandler({ verifyToken, authoriseOperator, service, logger });
}

/** The "onboarding stuck in failed" log line. Carries no names, subjects or error text. */
export function onboardingStuckLogger(logger) {
  return (report) => logger('onboarding_stuck_failed', {
    onboarding_id: report.onboardingId, organisation_id: report.organisationId, max_attempts: report.maxProductAttempts,
    products: report.products.map((p) => `${p.application}:${p.attempts}:${p.failureCode ?? 'none'}`).join(','),
  });
}

/** Tenant mutation path (POST /v1/admin/tenant/provision): membership and membership_update only. The authority is
 * the tenant policy (organisation owner or admin, Titan delegation rule, live Logto membership and administrator role),
 * re-checked inside TrustedProvisioningService before any SQL. Link assertions are never verified on this route. */
function createTenantProvisioning({ pool, logto, administrativeRoleIds }) {
  const resolve = createPostgresCanonicalResolver(pool);
  const authorize = createTenantAdministrationAuthorizer({ verifier: logto, resolve, store: createPostgresTenantAdministrationStore(pool), administrativeRoleIds });
  const refuseLinks = async () => { throw new Error('link commands are not served on the tenant route'); };
  const service = new TrustedProvisioningService(new CentralProvisioner(pool), logto, authorize, resolve, refuseLinks);
  return (actor, context, command) => service.apply(actor, context, command);
}

/** Builds the operator plane: the /v1/admin/ handler and, when TITAN_SUPPORT_* is set, the /v1/support/ handler (issue #39).
 * When TITAN_ONBOARDING_ENABLED=1, also the /v1/onboarding handler (issue #41).
 * Returns { adminHandler, supportHandler, onboardingHandler }. All are null when the operator plane is off (routes stay 404).
 * Both share one Logto management verifier. flags = { registry, store } is required only for the flag-change route.
 * fetcher and metrics are injectable for tests. Logto calls are counted and timed through timedFetch.
 * Provisioning is wired only when both a database pool and link key sets are supplied; otherwise POST
 * /v1/admin/provision answers 503 provisioning_disabled, as it does by default. */
export function createOperatorPlane({ env, verifyToken, metrics, logger = () => {}, fetcher, flags, pool, linkKeySets = null, productRegistry = loadProductRegistry(env) }) {
  const operator = readOperatorConfig(env);
  const support = readSupportConfig(env);
  const onboarding = readOnboardingGate(env);
  const centralAdminEnabled = readCentralAdminGate(env);
  if (centralAdminEnabled && env.TITAN_CENTRAL_BROWSER_ENABLED !== '1') throw new Error('TITAN_CENTRAL_ADMIN_ENABLED requires TITAN_CENTRAL_BROWSER_ENABLED=1');
  if (!operator) {
    if (centralAdminEnabled) throw new Error('TITAN_CENTRAL_ADMIN_ENABLED requires the operator plane');
    if (support) throw new Error(`${SUPPORT_ROLE_IDS_VARIABLE} and ${SUPPORT_GRANT_KEY_VARIABLE} require the operator plane`);
    if (onboarding) throw new Error('TITAN_ONBOARDING_ENABLED requires the operator plane');
    return { adminHandler: null, supportHandler: null, onboardingHandler: null, centralAdmin: null };
  }
  // Onboarding (issue #41) needs a database and link key sets: the owner proof is a product-signed assertion.
  if (onboarding && (!pool || !Array.isArray(linkKeySets) || linkKeySets.length === 0)) {
    throw new Error('TITAN_ONBOARDING_ENABLED requires a database pool and link key sets (TITAN_LINK_KEYS_FILE or TITAN_LINK_KEYS_JSON)');
  }
  const flagChanges = readFlagChangeSetting(env);
  if (flagChanges && !flags) throw new Error('flag registry and store required for TITAN_OPERATOR_FLAG_CHANGES');
  // Origins come only from the validated product registry (loadProductRegistry), never from raw env values here.
  let origins;
  try {
    origins = { ...originsForLegacyIds(productRegistry) };
  } catch {
    throw new Error('operator plane requires TITAN_FIELD_ORIGIN, TITAN_DESK_ORIGIN and TITAN_ACADEMY_ORIGIN to be valid product origins');
  }
  // Fail at startup, before any request, if the registration plans would be invalid.
  createTitanOidcRegistrationPlans(origins);
  const logtoOrigin = httpsOrigin('TITAN_LOGTO_MANAGEMENT_ORIGIN', env.TITAN_LOGTO_MANAGEMENT_ORIGIN);
  let supplier;
  try {
    supplier = createLogtoManagementTokenSupplier({
      issuerOrigin: logtoOrigin,
      clientId: plainValue('TITAN_LOGTO_M2M_CLIENT_ID', env.TITAN_LOGTO_M2M_CLIENT_ID),
      clientSecret: plainValue('TITAN_LOGTO_M2M_CLIENT_SECRET', env.TITAN_LOGTO_M2M_CLIENT_SECRET),
      resource: plainValue('TITAN_LOGTO_MANAGEMENT_RESOURCE', env.TITAN_LOGTO_MANAGEMENT_RESOURCE),
      scope: plainValue('TITAN_LOGTO_MANAGEMENT_SCOPE', env.TITAN_LOGTO_MANAGEMENT_SCOPE),
      fetcher: timedFetch(fetcher ?? fetch, metrics),
    });
  } catch (e) {
    // The underlying validation messages name fields only; they never echo a value.
    throw new Error(`invalid Logto Management API configuration: ${e.message}`);
  }
  const verifier = new LogtoManagementVerifier({ origin: logtoOrigin, accessToken: supplier.accessToken, fetcher: timedFetch(fetcher ?? fetch, metrics) });
  const authoriseOperator = createLogtoOperatorAuthoriser({ verifier, operatorOrganisationId: operator.organisationId, administrativeRoleIds: operator.roleIds });
  // Provisioning is wired only when a database pool and link key sets are both supplied.
  const provision = pool && linkKeySets && linkKeySets.length > 0 ? createOperatorProvisioning({ pool, logto: verifier, linkKeySets }) : undefined;
  const readOrganisation = pool ? (organisationId) => readOrganisationAccess(pool, organisationId) : undefined;
  // Tenant mutations are wired only when tenant-administrator role IDs AND a database pool are configured. Otherwise the route answers 503.
  const tenantRoleIds = readTenantAdminConfig(env);
  if (tenantRoleIds && !pool) throw new Error(`${TENANT_ADMIN_ROLE_IDS_VARIABLE} requires a database pool`);
  const provisionTenant = tenantRoleIds ? createTenantProvisioning({ pool, logto: verifier, administrativeRoleIds: tenantRoleIds }) : undefined;
  if (support && !pool) throw new Error('support console requires a database pool');
  const supportHandler = support ? createSupportHandler({
    verifyToken,
    authoriseSupport: createLogtoOperatorAuthoriser({ verifier, operatorOrganisationId: operator.organisationId, administrativeRoleIds: support.roleIds }),
    store: createPostgresSupportStore(pool),
    grantKey: support.grantKey,
    logger,
    // Off unless TITAN_SUPPORT_PRODUCT_PROBES=1. Probes go only to origins in the validated registry. They use plain
    // fetch, not timedFetch, so they are not counted as Logto calls.
    productStatus: support.productProbes ? createProbeProductStatus({ registry: productRegistry, fetch: fetcher ?? fetch }) : undefined,
    // Central's recorded onboarding progress per product (issue #39), shown as cached. Read-only.
    onboardingProgress: createSupportOnboardingProgress(pool),
  }) : null;
  const adminHandler = createAdminHandler({
    verifyToken, authoriseOperator, provision, provisionTenant, readOrganisation,
    auditRead: pool ? createOrganisationReadAudit(pool) : undefined,
    origins, productRegistry, logger, flagChange: flagChanges ? createFlagChangeHandler(flags) : undefined,
  });
  const onboardingHandler = onboarding
    ? createOnboarding({ env, pool, logto: verifier, linkKeySets, verifyToken, authoriseOperator, logger })
    : null;
  // Central admin page (issue #34, owner decision 2026-12-13): company administrators manage their own people;
  // the platform owner (operator authority) reads every company. Off unless TITAN_CENTRAL_ADMIN_ENABLED=1.
  // Changes use provisionTenant above, so the page has no mutation path of its own.
  let centralAdmin = null;
  if (centralAdminEnabled) {
    if (!pool || !provisionTenant) throw new Error(`TITAN_CENTRAL_ADMIN_ENABLED requires ${TENANT_ADMIN_ROLE_IDS_VARIABLE} and a database pool`);
    centralAdmin = createCentralAdminService({
      pool, verifier, administrativeRoleIds: tenantRoleIds, authoriseOperator, provisionTenant,
      auditRead: createOrganisationReadAudit(pool),
      people: createLogtoPeopleClient({ origin: logtoOrigin, accessToken: supplier.accessToken, fetcher: timedFetch(fetcher ?? fetch, metrics) }),
      // The invitation email links to Central's sign-in. The origin is the validated browser origin.
      inviteLink: `${httpsOrigin('TITAN_CENTRAL_BROWSER_ORIGIN', env.TITAN_CENTRAL_BROWSER_ORIGIN)}/auth/central/start`,
      logger,
    });
  }
  return { adminHandler, supportHandler, onboardingHandler, centralAdmin };
}

/** The /v1/admin/ handler only, or null when the operator plane is off. See createOperatorPlane. */
export function createOperatorAdmin(options) {
  return createOperatorPlane(options).adminHandler;
}
