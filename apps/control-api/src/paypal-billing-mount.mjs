/** Mounts the PayPal billing webhook (issue #35): POST /billing/paypal/webhook.
 * Off unless TITAN_BILLING_PROVIDER=paypal. When on, every setting is checked before the service listens, and startup
 * fails with one message naming each missing or invalid setting (never a value):
 *   TITAN_PAYPAL_WEBHOOK_ID     the webhook id from the PayPal dashboard; it is part of every signed string
 *   TITAN_PAYPAL_PLAN_MAP       JSON object {"<PayPal plan id>": "<catalogue plan id>"}; every value must be a catalogue plan,
 *                               and a PayPal plan id still containing REPLACE (the env.example placeholder) is refused
 *   TITAN_PAYPAL_GRACE_DAYS     optional, 1 to 90, default 7
 *   TITAN_PAYPAL_API_BASE       optional, https://api-m.paypal.com (default) or https://api-m.sandbox.paypal.com
 *   TITAN_PAYPAL_CLIENT_ID      the REST app's client id (renewals read the subscription from PayPal's API)
 *   TITAN_PAYPAL_CLIENT_SECRET_FILE  path to a file holding only the REST app's secret, chmod 600; read again for each
 *                               new token, so a rotation needs no restart
 * The route verifies PayPal's signature (certificate fetched from PayPal's API host and cached), then runs
 * SubscriptionLifecycle with the PostgreSQL billing ledger (migration 0015), the organisation-scoped entitlement reader
 * and CentralProvisioner, which writes entitlements, the provisioning audit row and session revocations together.
 * A PAYMENT.SALE.COMPLETED delivery (a renewal) is verified first, then the subscription is fetched from PayPal's API
 * and applied like a subscription event; a fetch failure answers 503 with retry-after so PayPal redelivers.
 * Logs carry outcome codes only, never the body, headers, tokens or secrets.
 * With TITAN_FRONT_DESK_BILLING_ENABLED=1, a Front Desk plan (frontdesk_*) also sets plan_level on the subscribing
 * company's Front Desk sites through the titan_front_desk_billing role (front-desk-plan-levels-pg.mjs, migration 0044).
 * TITAN_BILLING_CANONICAL_GRANTS (optional, default empty) is a comma-separated list from scheduled, synced and solo.
 * Each one listed has its plans write its entitlement (scheduled_*, synced_*, solo_*); unlisted, those plans record
 * the subscription and change no entitlement, as before. Synced and Solo need migration 0045; startup checks it.
 */
import { readFile as fsReadFile, stat as fsStat } from 'node:fs/promises';
import {
  PayPalBillingAdapter, PayPalCertificateCache, PayPalApiClient, ProviderUnavailableError, isAllowedPayPalApiBase,
  PAYPAL_LIVE_API_BASE, PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET, PostgresBillingLedger, PostgresEntitlementReader, CentralProvisioner,
  SubscriptionLifecycle, PLAN_CATALOGUE, PAYPAL_HEADERS, PAYPAL_AUTH_ALGORITHM, isAllowedPayPalCertificateUrl,
} from '../../../packages/control-plane/dist/index.js';
import { pathnameOf } from './metrics.mjs';
import { readFrontDeskBillingGate } from './front-desk-plan-levels.mjs';
import { createFrontDeskPlanLevelPgStore } from './front-desk-plan-levels-pg.mjs';

export const BILLING_PROVIDER_ENV = 'TITAN_BILLING_PROVIDER';
const WEBHOOK_ID_ENV = 'TITAN_PAYPAL_WEBHOOK_ID';
const PLAN_MAP_ENV = 'TITAN_PAYPAL_PLAN_MAP';
const GRACE_DAYS_ENV = 'TITAN_PAYPAL_GRACE_DAYS';
const API_BASE_ENV = 'TITAN_PAYPAL_API_BASE';
const CLIENT_ID_ENV = 'TITAN_PAYPAL_CLIENT_ID';
const CLIENT_SECRET_FILE_ENV = 'TITAN_PAYPAL_CLIENT_SECRET_FILE';
export const CANONICAL_GRANTS_ENV = 'TITAN_BILLING_CANONICAL_GRANTS';
const CANONICAL_GRANT_IDS = Object.freeze(['scheduled', 'synced', 'solo']);
export const PAYPAL_WEBHOOK_PATH = '/billing/paypal/webhook';
export const MAX_WEBHOOK_BODY_BYTES = 65_536;
const WEBHOOK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PAYPAL_PLAN_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Lifecycle rejections that a redelivery cannot fix. Everything else from the lifecycle is a verification failure.
const PAYLOAD_REJECTIONS = new Set(['invalid_payload', 'transition_not_allowed', 'organisation_mismatch', 'mapping_invalid']);

/** Reads the provider gate. Unset or empty is off. 'paypal' is on. Anything else is a configuration error. */
export function readBillingProviderGate(env = {}) {
  const value = env[BILLING_PROVIDER_ENV];
  if (value === undefined || value === '') return null;
  if (value === 'paypal') return 'paypal';
  throw new TypeError(`invalid ${BILLING_PROVIDER_ENV}: the only supported provider is paypal`);
}

function planMapOf(value, catalogue) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let data;
  try { data = JSON.parse(value); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const entries = Object.entries(data);
  if (entries.length === 0) return null;
  for (const [paypalPlanId, planId] of entries) {
    if (!PAYPAL_PLAN_RE.test(paypalPlanId) || typeof planId !== 'string') return null;
    if (/REPLACE/i.test(paypalPlanId)) return 'placeholder';
    if (!Object.prototype.hasOwnProperty.call(catalogue.plans, planId)) return null;
  }
  return Object.freeze(Object.fromEntries(entries));
}

function graceDaysOf(value) {
  if (value === undefined || value === '') return 7;
  if (!/^\d{1,2}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= 90 ? n : null;
}

/** Reads TITAN_BILLING_CANONICAL_GRANTS: unset or empty is none. Each entry must be scheduled, synced or solo, once. */
export function readCanonicalGrants(env = {}) {
  const raw = env[CANONICAL_GRANTS_ENV];
  if (raw === undefined || raw === '') return Object.freeze([]);
  const ids = String(raw).split(',').map(s => s.trim());
  if (ids.some(id => !CANONICAL_GRANT_IDS.includes(id)) || new Set(ids).size !== ids.length) {
    throw new TypeError(`invalid ${CANONICAL_GRANTS_ENV}: a comma-separated list of distinct ids from ${CANONICAL_GRANT_IDS.join(', ')}`);
  }
  return Object.freeze(CANONICAL_GRANT_IDS.filter(id => ids.includes(id)));
}

/** Checks that titan.entitlements accepts every listed canonical application (migrations 0039 and 0045). Writes nothing. */
export async function verifyCanonicalGrantsReady(pool, grants) {
  if (grants.length === 0) return;
  const conn = await pool.connect();
  try {
    const result = await conn.query(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = 'titan.entitlements'::regclass AND conname = 'entitlements_application_id_check'");
    const def = String(result.rows?.[0]?.def ?? '');
    const missing = grants.filter(id => !def.includes(`'${id}'`));
    if (missing.length) throw new Error(`titan.entitlements does not accept ${missing.join(', ')}`);
  } finally {
    conn.release?.();
  }
}

/** Reads and checks the settings. Throws one Error that names every missing or invalid setting, never a value. */
export function readPayPalBillingSettings(env = {}, catalogue = PLAN_CATALOGUE) {
  const problems = [];
  const webhookId = typeof env[WEBHOOK_ID_ENV] === 'string' && WEBHOOK_ID_RE.test(env[WEBHOOK_ID_ENV]) ? env[WEBHOOK_ID_ENV] : null;
  if (!webhookId) problems.push(`${WEBHOOK_ID_ENV} (the PayPal webhook id)`);
  const planMap = planMapOf(env[PLAN_MAP_ENV], catalogue);
  if (planMap === 'placeholder') problems.push(`${PLAN_MAP_ENV} (a PayPal plan id still contains REPLACE: put the real PayPal plan ids in)`);
  else if (!planMap) problems.push(`${PLAN_MAP_ENV} (JSON object of PayPal plan id to a catalogue plan id)`);
  const gracePeriodDays = graceDaysOf(env[GRACE_DAYS_ENV]);
  if (gracePeriodDays === null) problems.push(`${GRACE_DAYS_ENV} (1 to 90)`);
  const rawBase = env[API_BASE_ENV];
  const apiBase = rawBase === undefined || rawBase === '' ? PAYPAL_LIVE_API_BASE : (isAllowedPayPalApiBase(rawBase) ? rawBase : null);
  if (!apiBase) problems.push(`${API_BASE_ENV} (https://api-m.paypal.com or https://api-m.sandbox.paypal.com)`);
  const clientId = typeof env[CLIENT_ID_ENV] === 'string' && PAYPAL_CLIENT_ID.test(env[CLIENT_ID_ENV]) ? env[CLIENT_ID_ENV] : null;
  if (!clientId) problems.push(`${CLIENT_ID_ENV} (the PayPal REST app client id)`);
  const clientSecretFile = typeof env[CLIENT_SECRET_FILE_ENV] === 'string' && env[CLIENT_SECRET_FILE_ENV].startsWith('/') ? env[CLIENT_SECRET_FILE_ENV] : null;
  if (!clientSecretFile) problems.push(`${CLIENT_SECRET_FILE_ENV} (absolute path to the file holding the PayPal REST app secret)`);
  if (problems.length) {
    throw new Error(`PayPal billing is on (${BILLING_PROVIDER_ENV}=paypal) but these settings are missing or invalid: ${problems.join('; ')}`);
  }
  return { webhookId, planMap, gracePeriodDays, apiBase, clientId, clientSecretFile };
}

/** Reads the client secret from its file: the whole file, less one trailing newline. Throws a message without the value. */
export async function readClientSecret(readFile, path) {
  let text;
  try { text = await readFile(path, 'utf8'); } catch { throw new Error(`${CLIENT_SECRET_FILE_ENV} cannot be read`); }
  const secret = typeof text === 'string' ? text.replace(/\r?\n$/, '') : '';
  if (!PAYPAL_CLIENT_SECRET.test(secret)) throw new Error(`${CLIENT_SECRET_FILE_ENV} does not hold a PayPal client secret`);
  return secret;
}

/** Startup check of the secret file: a regular file, not readable or writable by group or other users, with a secret in it. */
export async function checkClientSecretFile(path, { stat = fsStat, readFile = fsReadFile } = {}) {
  let info;
  try { info = await stat(path); } catch { throw new Error(`PayPal billing: ${CLIENT_SECRET_FILE_ENV} cannot be read`); }
  if (!info?.isFile?.()) throw new Error(`PayPal billing: ${CLIENT_SECRET_FILE_ENV} is not a file`);
  if ((info.mode & 0o077) !== 0) throw new Error(`PayPal billing: ${CLIENT_SECRET_FILE_ENV} must not be readable or writable by group or other users (chmod 600)`);
  try { await readClientSecret(readFile, path); } catch (error) { throw new Error(`PayPal billing: ${error.message}`); }
}

/** Checks that the service login can use the billing tables as titan_trusted_writer (migration 0015). Writes nothing. */
export async function verifyBillingTablesReady(pool) {
  const conn = await pool.connect();
  try {
    await conn.query('BEGIN');
    try {
      await conn.query('SET LOCAL ROLE titan_trusted_writer');
      await conn.query('SELECT 1 FROM titan.billing_events LIMIT 0');
      await conn.query('SELECT 1 FROM titan.billing_subscriptions LIMIT 0');
    } finally {
      await conn.query('ROLLBACK');
    }
  } finally {
    conn.release?.();
  }
}

class BodyTooLarge extends Error {}
async function readRawBody(req, limit) {
  const declared = Number(req.headers?.['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new BodyTooLarge();
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new BodyTooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
function send(res, status, body, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}
const errorClass = (error) => (typeof error?.name === 'string' ? error.name.slice(0, 64) : 'Error');

/** Builds the request handler. Returns true when it answered the request. */
export function createPayPalWebhookHandler({ lifecycle, certificates, logger = () => {} }) {
  const log = (outcome, code) => { try { logger('billing_webhook', { provider: 'paypal', outcome, ...(code ? { code } : {}) }); } catch { /* logging never alters a request */ } };
  return async function paypalWebhook(req, res) {
    if (pathnameOf(req) !== PAYPAL_WEBHOOK_PATH) return false;
    if (req.method !== 'POST') { send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' }); return true; }
    let rawBody;
    try {
      rawBody = utf8.decode(await readRawBody(req, MAX_WEBHOOK_BODY_BYTES));
    } catch (error) {
      if (error instanceof BodyTooLarge) { log('rejected', 'body_too_large'); send(res, 413, { error: 'body_too_large' }); return true; }
      log('rejected', 'invalid_payload'); send(res, 400, { error: 'invalid_payload' }); return true;
    }
    const headers = {};
    for (const name of Object.values(PAYPAL_HEADERS)) {
      const value = req.headers?.[name];
      headers[name] = typeof value === 'string' ? value : undefined;
    }
    // Fetch the signing certificate only for a delivery that names an allowed URL and the one supported algorithm.
    const certUrl = headers[PAYPAL_HEADERS.certUrl];
    if (headers[PAYPAL_HEADERS.authAlgo] === PAYPAL_AUTH_ALGORITHM && isAllowedPayPalCertificateUrl(certUrl)) {
      const fetched = await certificates.prefetch(certUrl);
      if (!fetched.ok && (fetched.reason === 'fetch_failed' || fetched.reason === 'rate_limited')) {
        log('unavailable', `certificate_${fetched.reason}`);
        send(res, 503, { error: 'temporarily_unavailable' }, { 'retry-after': '60' });
        return true;
      }
    }
    let outcome;
    try {
      outcome = await lifecycle.handle({ rawBody, headers });
    } catch (error) {
      if (error instanceof ProviderUnavailableError) {
        // PayPal's API could not be read (renewal). Nothing was recorded; PayPal redelivers.
        log('unavailable', /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'provider_unavailable');
        send(res, 503, { error: 'temporarily_unavailable' }, { 'retry-after': '60' });
        return true;
      }
      // The event stays pending and PayPal redelivers it.
      log('failed', errorClass(error));
      send(res, 500, { error: 'processing_failed' });
      return true;
    }
    if (outcome.status === 'rejected') {
      const status = PAYLOAD_REJECTIONS.has(outcome.code) ? 400 : 401;
      log('rejected', outcome.code);
      send(res, status, { error: status === 401 ? 'signature_rejected' : 'rejected', code: outcome.code });
      return true;
    }
    log(outcome.status);
    send(res, 200, { status: outcome.status });
    return true;
  };
}

/** Returns the request handler when TITAN_BILLING_PROVIDER=paypal, or null when billing is off. Throws (fail closed) on
 * any missing or invalid setting, a client secret file that is unreadable, empty or readable by other users, a missing
 * database pool or a database without migration 0015. */
export async function createPayPalBillingMount({ env = {}, pool, logger = () => {}, fetch = globalThis.fetch, clock,
  catalogue = PLAN_CATALOGUE, verifyReady = verifyBillingTablesReady, createLifecycle, readFile = fsReadFile, stat = fsStat,
  createFrontDeskPlanLevels = createFrontDeskPlanLevelPgStore, verifyCanonicalReady = verifyCanonicalGrantsReady } = {}) {
  if (readBillingProviderGate(env) === null) return null;
  const settings = readPayPalBillingSettings(env, catalogue);
  const frontDeskBilling = readFrontDeskBillingGate(env);
  const canonicalGrants = readCanonicalGrants(env);
  if (typeof pool?.connect !== 'function') {
    throw new Error('PayPal billing is on but no Central database pool is available (TITAN_CENTRAL_DATABASE_URL)');
  }
  if (typeof fetch !== 'function') throw new Error('PayPal billing is on but no fetch function is available');
  await checkClientSecretFile(settings.clientSecretFile, { stat, readFile });
  try { await verifyReady(pool); } catch (error) {
    throw new Error('PayPal billing: database not ready (apply migration 0015; the service login needs the titan_trusted_writer role)', { cause: error });
  }
  try { await verifyCanonicalReady(pool, canonicalGrants); } catch (error) {
    throw new Error(`${CANONICAL_GRANTS_ENV}: database not ready (apply migrations 0039 and 0045)`, { cause: error });
  }
  let frontDeskPlanLevels;
  if (frontDeskBilling) {
    frontDeskPlanLevels = createFrontDeskPlanLevels(pool, clock ? { clock: () => clock().getTime() } : {});
    try { await frontDeskPlanLevels.verifyReady(); } catch (error) {
      throw new Error('Front Desk plan levels: database not ready (apply migration 0044; the service login needs the titan_front_desk_billing role)', { cause: error });
    }
  }
  const certificates = new PayPalCertificateCache({ fetch, ...(clock ? { clock } : {}) });
  const api = new PayPalApiClient({
    apiBase: settings.apiBase, clientId: settings.clientId, fetch, ...(clock ? { clock } : {}),
    clientSecret: () => readClientSecret(readFile, settings.clientSecretFile),
  });
  const adapter = new PayPalBillingAdapter({
    certificateFor: (url) => certificates.certificateFor(url), planMap: settings.planMap, gracePeriodDays: settings.gracePeriodDays, api,
  });
  const options = {
    adapter, secret: settings.webhookId, catalogue,
    ledger: new PostgresBillingLedger(pool),
    entitlements: new PostgresEntitlementReader(pool),
    provisioning: new CentralProvisioner(pool, Object.fromEntries(canonicalGrants.map(id => [id, true]))),
    canonicalGrants,
    ...(clock ? { clock } : {}),
    ...(frontDeskPlanLevels ? { frontDeskPlanLevels } : {}),
  };
  const lifecycle = createLifecycle ? createLifecycle(options) : new SubscriptionLifecycle(options);
  return createPayPalWebhookHandler({ lifecycle, certificates, logger });
}
