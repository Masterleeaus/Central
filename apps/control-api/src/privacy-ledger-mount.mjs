/** Mounts the privacy ledger routes (issue #158, privacy-ledger-http.mjs). Off unless TITAN_PRIVACY_LEDGER_ENABLED=1.
 * When on, every setting is checked before the service listens, and startup fails with one message naming each
 * missing or invalid setting (never a value):
 *   TITAN_PRIVACY_LEDGER_PRODUCTS           comma-separated product ids whose service tokens may post consent and
 *                                           subrequest results (sorted, supercharged, lms, scheduled, synced, solo)
 *   TITAN_PRIVACY_LEDGER_RECEIPT_SECRET     receipt signing secret, at least 32 characters (from the secret store)
 *   TITAN_PRIVACY_LEDGER_PROVIDERS          optional JSON provider disclosures, e.g.
 *                                           {"example-ai":{"purposes":["third_party_ai"],"regions":["eu-west-1"],"disclosureVersion":"2026-01"}}
 *                                           Unset: no provider is registered, so every consent grant is refused.
 *   TITAN_PRIVACY_LEDGER_OPERATOR_AUDIENCE  optional audience of the operator's service token for data requests.
 *                                           Must not be a product audience. Unset: no one can open a data request.
 * Also needs TITAN_OIDC_ISSUER and TITAN_OIDC_JWKS_URI and the Central database. Startup checks that the service login
 * can switch to titan_privacy_ledger and that migrations 0034 and 0047 are applied.
 * Production ingestion stays refused (productionAttested false): lifting it is a code change after the legal sign-off. */
import { createOidcVerifier } from './oidc.mjs';
import { insecureLocalhostAllowed } from './endpoint-policy.mjs';
import { ORGANISATION_CLAIM } from './config-read.mjs';
import { createAsyncPrivacyLedger } from './privacy-ledger-async.mjs';
import { checkSecretAndProviders } from './privacy-ledger.mjs';
import { createPrivacyPgStore } from './privacy-ledger-pg.mjs';
import { createPrivacyLedgerHandler, OPERATOR_CALLER } from './privacy-ledger-http.mjs';
import { SCOPE_CLAIM, createCallerVerifier, productTokenVerifiers, readGate, readProductList } from './service-route-auth.mjs';

export const PRIVACY_LEDGER_ENABLED_ENV = 'TITAN_PRIVACY_LEDGER_ENABLED';
const PRODUCTS_ENV = 'TITAN_PRIVACY_LEDGER_PRODUCTS';
const SECRET_ENV = 'TITAN_PRIVACY_LEDGER_RECEIPT_SECRET';
const PROVIDERS_ENV = 'TITAN_PRIVACY_LEDGER_PROVIDERS';
const OPERATOR_AUDIENCE_ENV = 'TITAN_PRIVACY_LEDGER_OPERATOR_AUDIENCE';
const AUDIENCE = /^[A-Za-z0-9:_./-]{8,256}$/;

export const readPrivacyLedgerGate = (env = {}) => readGate(env, PRIVACY_LEDGER_ENABLED_ENV);

/** Reads and checks the settings. Throws one Error naming every missing or invalid setting, never a value. */
export function readPrivacyLedgerSettings(env = {}) {
  const problems = [];
  let products = [];
  try { products = readProductList(env, PRODUCTS_ENV); } catch { products = null; }
  if (!products || products.length === 0) problems.push(`${PRODUCTS_ENV} (comma-separated product ids)`);
  const secret = env[SECRET_ENV];
  if (typeof secret !== 'string' || secret.length < 32) problems.push(`${SECRET_ENV} (at least 32 characters)`);
  let providers = {};
  if (env[PROVIDERS_ENV] !== undefined && env[PROVIDERS_ENV] !== '') {
    try {
      providers = JSON.parse(env[PROVIDERS_ENV]);
      if (!providers || typeof providers !== 'object' || Array.isArray(providers)) throw new Error('not an object');
      checkSecretAndProviders('x'.repeat(32), providers);
    } catch { problems.push(`${PROVIDERS_ENV} (JSON object of provider disclosures)`); providers = {}; }
  }
  const operatorAudience = env[OPERATOR_AUDIENCE_ENV] === undefined || env[OPERATOR_AUDIENCE_ENV] === '' ? null : env[OPERATOR_AUDIENCE_ENV];
  if (operatorAudience !== null && (!AUDIENCE.test(operatorAudience) || operatorAudience.startsWith('urn:titan-central:product:'))) {
    problems.push(`${OPERATOR_AUDIENCE_ENV} (an audience that is not a product audience)`);
  }
  if (!env.TITAN_OIDC_ISSUER || !env.TITAN_OIDC_JWKS_URI) problems.push('TITAN_OIDC_ISSUER and TITAN_OIDC_JWKS_URI');
  if (problems.length) {
    throw new Error(`The privacy ledger is on (${PRIVACY_LEDGER_ENABLED_ENV}=1) but these settings are missing or invalid: ${problems.join('; ')}`);
  }
  return { products, secret, providers, operatorAudience };
}

/** Returns the request handler when the gate is on, or null when it is off. Throws (fail closed) on bad settings or a
 * database that is not ready. */
export async function createPrivacyLedgerMount({ env = {}, pool, logger = () => {}, fetcher, verifyCaller, createStore = createPrivacyPgStore } = {}) {
  if (!readPrivacyLedgerGate(env)) return null;
  const settings = readPrivacyLedgerSettings(env);
  if (typeof pool?.connect !== 'function' || typeof pool?.query !== 'function') {
    throw new Error('The privacy ledger is on but no Central database pool is available (TITAN_CENTRAL_DATABASE_URL)');
  }
  const store = createStore(pool);
  try { await store.verifyReady(); } catch (error) {
    throw new Error('Privacy ledger: database not ready (apply migrations 0034 and 0047; the service login needs the titan_privacy_ledger role)', { cause: error });
  }
  let caller = verifyCaller;
  if (!caller) {
    const verifiers = productTokenVerifiers({ env, products: settings.products, fetcher });
    if (settings.operatorAudience) {
      verifiers.set(OPERATOR_CALLER, createOidcVerifier({ issuer: env.TITAN_OIDC_ISSUER, jwksUri: env.TITAN_OIDC_JWKS_URI,
        audience: settings.operatorAudience, allowInsecureLocalhost: insecureLocalhostAllowed(env),
        claimNames: [ORGANISATION_CLAIM, SCOPE_CLAIM], ...(fetcher ? { fetcher } : {}) }));
    }
    caller = createCallerVerifier(verifiers);
  }
  const ledger = createAsyncPrivacyLedger({ secret: settings.secret, providers: settings.providers, store, productionAttested: false });
  return createPrivacyLedgerHandler({ verifyCaller: caller, ledger, memberRole: (org, subject) => store.memberRole(org, subject), logger });
}
