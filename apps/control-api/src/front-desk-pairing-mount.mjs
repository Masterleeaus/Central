/** Mounts the Front Desk pairing routes (issue #189): POST /api/tzfd/pair and GET /api/tzfd/entitlements.
 * Off unless TITAN_FRONT_DESK_PAIRING_ENABLED=1. When on, every required setting is checked before the service listens,
 * and startup fails with one message naming each missing or invalid setting:
 *   TITAN_FRONT_DESK_FEATURE_ENDPOINT     https URL returned to the plugin (no credentials, port, query or fragment)
 *   TITAN_FRONT_DESK_OPERATIONS           comma-separated operations signed into the pairing response
 *   TITAN_FRONT_DESK_SITE_SECRETS_FILE    JSON file {"<site id>": "<64 hex secret>"}, readable by the service user only
 *   TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS  optional, 1 to 3600, default 600
 * The database is the main Central pool. Startup also checks that the service login can switch to the
 * titan_front_desk_pairing role and reach the three tables (migrations 0031, 0032, 0037, 0044).
 * With TITAN_FRONT_DESK_BILLING_ENABLED=1 (needs TITAN_BILLING_PROVIDER=paypal) the entitlement read also recomputes the
 * site's level from the company's Front Desk subscriptions (front-desk-plan-levels.mjs); startup then checks the
 * titan_front_desk_billing role and the migration 0044 tables too.
 * With TITAN_FRONT_DESK_CHECKOUT_ENABLED=1 (issue #157) POST /api/tzfd/checkout is mounted too. It needs
 * TITAN_FRONT_DESK_BILLING_ENABLED=1 (so a paid plan reaches the site), the PayPal settings of paypal-billing-mount.mjs,
 * and TITAN_FRONT_DESK_SITE_URLS_FILE, a JSON file {"<site id>": "https://<WordPress address>"} that
 * tools/front-desk-sites/cli.mjs keeps. PayPal sends the payer back to <address>/wp-admin/... of that site only. */
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises';
import { createFrontDeskHandler } from './front-desk-pairing.mjs';
import { createFrontDeskPgStore } from './front-desk-pairing-pg.mjs';
import { isSiteId } from './front-desk-company-mapping.mjs';
import { readFrontDeskBillingGate } from './front-desk-plan-levels.mjs';
import { createFrontDeskPlanLevelPgStore } from './front-desk-plan-levels-pg.mjs';
import { readPayPalBillingSettings, checkClientSecretFile, readClientSecret, readBillingProviderGate } from './paypal-billing-mount.mjs';
import { PayPalApiClient, PLAN_CATALOGUE, frontDeskPlanLevel } from '../../../packages/control-plane/dist/index.js';

export const FRONT_DESK_PAIRING_ENABLED_ENV = 'TITAN_FRONT_DESK_PAIRING_ENABLED';
const FEATURE_ENDPOINT_ENV = 'TITAN_FRONT_DESK_FEATURE_ENDPOINT';
const OPERATIONS_ENV = 'TITAN_FRONT_DESK_OPERATIONS';
const SECRETS_FILE_ENV = 'TITAN_FRONT_DESK_SITE_SECRETS_FILE';
const LIFETIME_ENV = 'TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS';
export const FRONT_DESK_CHECKOUT_ENABLED_ENV = 'TITAN_FRONT_DESK_CHECKOUT_ENABLED';
export const SITE_URLS_FILE_ENV = 'TITAN_FRONT_DESK_SITE_URLS_FILE';
const OPERATION_RE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const SECRET_RE = /^[0-9a-f]{64}$/;

/** Reads the feature gate. Unset, empty or '0' is off. '1' is on. Anything else is a configuration error. */
export function readFrontDeskPairingGate(env = {}) {
  const value = env[FRONT_DESK_PAIRING_ENABLED_ENV];
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new TypeError(`invalid ${FRONT_DESK_PAIRING_ENABLED_ENV}: use 1 or 0`);
}

/** Reads the checkout gate. Unset, empty or '0' is off. '1' is on. Anything else is a configuration error. */
export function readFrontDeskCheckoutGate(env = {}) {
  const value = env[FRONT_DESK_CHECKOUT_ENABLED_ENV];
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new TypeError(`invalid ${FRONT_DESK_CHECKOUT_ENABLED_ENV}: use 1 or 0`);
}

/** A site's WordPress address: https, no credentials, query or fragment, an optional path (WordPress in a folder).
 * Returns it without a trailing slash, or null. */
export function siteUrlOf(value) {
  if (typeof value !== 'string' || value.length > 512) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !url.hostname) return null;
  if (!/^[A-Za-z0-9._~/-]*$/.test(url.pathname) || url.pathname.includes('..')) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/** Parses the site addresses file. Returns a Map of site id to address, or throws a message naming no value. */
export function parseSiteUrls(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('not valid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('must be a JSON object of site id to https address');
  const urls = new Map();
  for (const [siteId, value] of Object.entries(data)) {
    if (!isSiteId(siteId) || /^\.+$/.test(siteId)) throw new Error('holds an invalid site id');
    const url = siteUrlOf(value);
    if (!url) throw new Error('holds an address that is not https with no credentials, query or fragment');
    urls.set(siteId, url);
  }
  return urls;
}

/** frontdesk_* catalogue plan -> the one PayPal plan id mapped to it. Throws when a Front Desk plan is mapped from more
 * than one PayPal plan (checkout would not know which to sell) or when no Front Desk plan is mapped. */
export function frontDeskCheckoutPlans(planMap, catalogue = PLAN_CATALOGUE) {
  const plans = new Map();
  for (const [paypalPlanId, planId] of Object.entries(planMap)) {
    if (!planId.startsWith('frontdesk_') || frontDeskPlanLevel(catalogue, planId) === null) continue;
    if (plans.has(planId)) throw new Error(`Front Desk checkout: ${planId} is mapped from more than one PayPal plan in TITAN_PAYPAL_PLAN_MAP; checkout needs exactly one`);
    plans.set(planId, paypalPlanId);
  }
  if (plans.size === 0) throw new Error('Front Desk checkout: TITAN_PAYPAL_PLAN_MAP maps no frontdesk_* plan');
  return plans;
}

const present = (value) => typeof value === 'string' && value.trim() !== '';

function featureEndpointOf(value) {
  if (!present(value)) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || !url.hostname) return null;
  return url.href;
}

function operationsOf(value) {
  if (!present(value)) return null;
  const list = value.split(',').map((s) => s.trim());
  if (list.some((op) => !OPERATION_RE.test(op)) || new Set(list).size !== list.length) return null;
  return list;
}

function lifetimeOf(value) {
  if (value === undefined || value === '') return 600;
  if (!/^\d{1,4}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= 3600 ? n : null;
}

/** Parses the site secrets file. Returns a Map of site id to secret, or throws a message without any secret in it. */
export function parseSiteSecrets(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error('not valid JSON'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('must be a JSON object of site id to secret');
  const secrets = new Map();
  for (const [siteId, secret] of Object.entries(data)) {
    if (!isSiteId(siteId) || /^\.+$/.test(siteId)) throw new Error('holds an invalid site id');
    if (typeof secret !== 'string' || !SECRET_RE.test(secret)) throw new Error('holds a secret that is not 64 lower-case hex characters');
    secrets.set(siteId, secret);
  }
  return secrets;
}

/** Reads and checks the settings. Throws one Error that names every missing or invalid setting, never a value. */
export function readFrontDeskPairingSettings(env = {}) {
  const problems = [];
  const featureEndpoint = featureEndpointOf(env[FEATURE_ENDPOINT_ENV]);
  if (!featureEndpoint) problems.push(`${FEATURE_ENDPOINT_ENV} (https URL, no credentials, port, query or fragment)`);
  const operations = operationsOf(env[OPERATIONS_ENV]);
  if (!operations) problems.push(`${OPERATIONS_ENV} (comma-separated operation names)`);
  const secretsFile = present(env[SECRETS_FILE_ENV]) ? env[SECRETS_FILE_ENV] : null;
  if (!secretsFile) problems.push(`${SECRETS_FILE_ENV} (path to the site secrets JSON file)`);
  const lifetimeSeconds = lifetimeOf(env[LIFETIME_ENV]);
  if (lifetimeSeconds === null) problems.push(`${LIFETIME_ENV} (1 to 3600)`);
  if (problems.length) {
    throw new Error(`Front Desk pairing is on (${FRONT_DESK_PAIRING_ENABLED_ENV}=1) but these settings are missing or invalid: ${problems.join('; ')}`);
  }
  return { featureEndpoint, operations, secretsFile, lifetimeSeconds };
}

/** Returns the request handler when the gate is on, or null when it is off. Throws (fail closed) on any missing setting,
 * an unreadable or malformed secrets file, a secrets file other users can read, or a database that is not ready. */
export async function createFrontDeskPairingMount({ env = {}, pool, logger = () => {}, readFile = fsReadFile, stat = fsStat,
  createStore = createFrontDeskPgStore, createPlanLevels = createFrontDeskPlanLevelPgStore, fetch = globalThis.fetch, clock,
  catalogue = PLAN_CATALOGUE } = {}) {
  if (!readFrontDeskPairingGate(env)) {
    if (readFrontDeskCheckoutGate(env)) throw new Error(`${FRONT_DESK_CHECKOUT_ENABLED_ENV}=1 needs ${FRONT_DESK_PAIRING_ENABLED_ENV}=1`);
    return null;
  }
  const settings = readFrontDeskPairingSettings(env);
  const billingLevels = readFrontDeskBillingGate(env);
  const checkoutOn = readFrontDeskCheckoutGate(env);
  let checkoutSettings;
  if (checkoutOn) {
    const problems = [];
    let paypal;
    if (readBillingProviderGate(env) !== 'paypal') problems.push('TITAN_BILLING_PROVIDER=paypal');
    else { try { paypal = readPayPalBillingSettings(env, catalogue); } catch (error) { problems.push(error.message); } }
    if (!billingLevels) problems.push('TITAN_FRONT_DESK_BILLING_ENABLED=1 (without it a paid plan never reaches the site)');
    const urlsFile = present(env[SITE_URLS_FILE_ENV]) ? env[SITE_URLS_FILE_ENV] : null;
    if (!urlsFile) problems.push(`${SITE_URLS_FILE_ENV} (path to the site addresses JSON file)`);
    if (problems.length) {
      throw new Error(`Front Desk checkout is on (${FRONT_DESK_CHECKOUT_ENABLED_ENV}=1) but these are missing or invalid: ${problems.join('; ')}`);
    }
    checkoutSettings = { paypal, urlsFile, plans: frontDeskCheckoutPlans(paypal.planMap, catalogue) };
  }
  if (typeof pool?.connect !== 'function' || typeof pool?.query !== 'function') {
    throw new Error('Front Desk pairing is on but no Central database pool is available (TITAN_CENTRAL_DATABASE_URL)');
  }
  const loadSecrets = async () => parseSiteSecrets(await readFile(settings.secretsFile, 'utf8'));
  let info;
  try { info = await stat(settings.secretsFile); } catch { throw new Error(`Front Desk pairing: ${SECRETS_FILE_ENV} cannot be read`); }
  if (!info?.isFile?.()) throw new Error(`Front Desk pairing: ${SECRETS_FILE_ENV} is not a file`);
  if ((info.mode & 0o077) !== 0) throw new Error(`Front Desk pairing: ${SECRETS_FILE_ENV} must not be readable or writable by group or other users (chmod 600)`);
  try { await loadSecrets(); } catch (error) {
    throw new Error(`Front Desk pairing: ${SECRETS_FILE_ENV} ${error?.code ? 'cannot be read' : error.message}`);
  }
  const store = createStore(pool);
  try { await store.verifyReady(); } catch (error) {
    throw new Error('Front Desk pairing: database not ready (apply migrations 0031, 0032, 0037 and 0044; the service login needs the titan_front_desk_pairing role)', { cause: error });
  }
  let planLevels;
  if (billingLevels) {
    planLevels = createPlanLevels(pool);
    try { await planLevels.verifyReady(); } catch (error) {
      throw new Error('Front Desk plan levels: database not ready (apply migration 0044; the service login needs the titan_front_desk_billing role)', { cause: error });
    }
  }
  // The file is read again on each lookup, so a rotated secret takes effect without a restart. Any read or parse
  // failure gives no secret, and the route answers 503 without consuming a code.
  const secretForSite = async (siteId) => {
    try { return (await loadSecrets()).get(siteId) ?? null; } catch { return null; }
  };
  let checkout;
  if (checkoutSettings) {
    const { paypal, urlsFile, plans } = checkoutSettings;
    if (typeof fetch !== 'function') throw new Error('Front Desk checkout is on but no fetch function is available');
    await checkClientSecretFile(paypal.clientSecretFile, { stat, readFile });
    const loadUrls = async () => parseSiteUrls(await readFile(urlsFile, 'utf8'));
    try { await loadUrls(); } catch (error) {
      throw new Error(`Front Desk checkout: ${SITE_URLS_FILE_ENV} ${error?.code ? 'cannot be read' : error.message}`);
    }
    const api = new PayPalApiClient({
      apiBase: paypal.apiBase, clientId: paypal.clientId, fetch, ...(clock ? { clock } : {}),
      clientSecret: () => readClientSecret(readFile, paypal.clientSecretFile),
    });
    checkout = {
      paypalPlanFor: (planId) => plans.get(planId) ?? null,
      levelOfPlan: (planId) => (plans.has(planId) ? frontDeskPlanLevel(catalogue, planId) : null),
      // Read on each checkout, so an address the operator adds needs no restart. A broken file gives no address (503).
      siteUrlFor: async (siteId) => { try { return (await loadUrls()).get(siteId) ?? null; } catch { return null; } },
      createSubscription: (request) => api.createSubscription(request),
    };
  }
  return createFrontDeskHandler({
    store, featureEndpoint: settings.featureEndpoint, logger, ...(planLevels ? { planLevels } : {}), ...(checkout ? { checkout } : {}),
    signing: { operations: settings.operations, secretForSite, lifetimeSeconds: settings.lifetimeSeconds },
  });
}
