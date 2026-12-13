import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createCentralHandler } from './app.mjs';
import { readCanonicalAccessAudiences } from './access-check-applications.mjs';
import { createOidcVerifier } from './oidc.mjs';
import { createJsonLogger } from './structured-log.mjs';
import { insecureLocalhostAllowed } from './endpoint-policy.mjs';
import { createMetrics, pathnameOf, serveMetrics } from './metrics.mjs';
import { createOperatorPlane, loadProductRegistry, readOperatorConfig } from './operator-config.mjs';
import { assertAppRegistrationStartup } from './app-registration-config.mjs';
import { ORGANISATION_CLAIM, COHORT_CLAIM, createConfigReadHandler, createServiceIdentityVerifier, productAudience } from './config-read.mjs';
import { FLAG_DECLARATIONS } from './config-declarations.mjs';
import { FLAG_PRODUCTS, createFlagRegistry, createPostgresFlagStore } from '../../../packages/control-plane/dist/index.js';
import { readServiceDecisionConfig } from './service-decision-config.mjs';
import { createSkilledDecisionHandler } from './service-decision-handler.mjs';
import { createAccessAuditEmitter } from './access-audit.mjs';
import { readAccessAuditSalt } from './access-audit-salt.mjs';
import { readLinkKeySets } from './link-key-config.mjs';
import { readScheduledSettings } from './scheduled-settings.mjs';
import { createConfigDbRuntime } from './config-db-runtime.mjs';
import { createProductionConfigRoute } from './config-production-route.mjs';
import { assertConfigStartup } from './config-startup-guard.mjs';
import { verifyConfigRuntimeReadiness } from './config-runtime-readiness.mjs';
import { closeFailedStartup } from './config-runtime-cleanup.mjs';
import { centralListenPort } from './config-listen-policy.mjs';
import { createServiceLifecycle } from './service-lifecycle.mjs';
import { startOidcStatePruning } from './oidc-state-prune-schedule.mjs';
import { listenCentral } from './service-startup-listener.mjs';
import { createCentralBrowserRouter } from './central-browser-router.mjs';
import { createGlobalLogoutMount, readGlobalLogoutGate } from './global-logout-mount.mjs';
import { createIdTokenVault, createLogoutSessionAuthenticator } from './oidc-id-token-store.mjs';
import { createCentralSessionManager } from './central-session.mjs';
import { createPostgresCentralSessionStore } from './central-session-pg.mjs';
import { createCentralLogoutLoader } from './central-logout-loader.mjs';
import { createCanonicalCompanySource } from './central-shared-bootstrap.mjs';
import { createFrontDeskPairingMount } from './front-desk-pairing-mount.mjs';
import { createPayPalBillingMount } from './paypal-billing-mount.mjs';
import { createPrivacyLedgerMount } from './privacy-ledger-mount.mjs';
import { createSmartTaskMount } from './smart-task-mount.mjs';
const log = createJsonLogger();

/** TITAN_CONFIG_READ_PRODUCTS: comma-separated products allowed to read flags. Unset means the read endpoint is not served. */
export function readConfigProducts(env) {
  const raw = env.TITAN_CONFIG_READ_PRODUCTS;
  if (raw === undefined || raw === '') return [];
  const list = raw.split(',').map(s => s.trim());
  if (list.some(p => !FLAG_PRODUCTS.includes(p)) || new Set(list).size !== list.length) throw new Error('invalid TITAN_CONFIG_READ_PRODUCTS');
  return list;
}

export async function startCentralService({env=process.env, loadPg=()=>import('pg'), fetcher, verifyToken:verifyOverride, logger=log,getCompanyName,createBrowserRouter=createCentralBrowserRouter,frontDeskMountOptions={},billingMountOptions={},privacyLedgerMountOptions={},smartTaskMountOptions={}}={}) {
  const {TITAN_CENTRAL_DATABASE_URL, TITAN_OIDC_ISSUER, TITAN_OIDC_JWKS_URI, TITAN_FIELD_AUDIENCE, TITAN_DESK_AUDIENCE, TITAN_ACADEMY_AUDIENCE}=env;
  if (![TITAN_CENTRAL_DATABASE_URL,TITAN_OIDC_ISSUER,TITAN_OIDC_JWKS_URI,TITAN_FIELD_AUDIENCE,TITAN_DESK_AUDIENCE,TITAN_ACADEMY_AUDIENCE].every(Boolean)) throw Error('missing Central service configuration');
  // Scheduled, Synced and Solo join the access check only when TITAN_BILLING_CANONICAL_GRANTS lists them and their audience is set (default none).
  const audiences={field:TITAN_FIELD_AUDIENCE,desk:TITAN_DESK_AUDIENCE,academy:TITAN_ACADEMY_AUDIENCE,...readCanonicalAccessAudiences(env)};
  // One verifier per app audience; the first that accepts the token supplies principal.audience, which app.mjs then matches against the requested application.
  const verifiers=Object.values(audiences).map(audience=>createOidcVerifier({issuer:TITAN_OIDC_ISSUER,audience,jwksUri:TITAN_OIDC_JWKS_URI,allowInsecureLocalhost:insecureLocalhostAllowed(env)}));
  const verifyToken=verifyOverride??(async token=>{let lastError;for(const verify of verifiers){try{return await verify(token);}catch(e){lastError=e;}}throw lastError??Error('no audience matched');});
  // Decision and failure events feed the metrics counters and then the structured log, unchanged.
  const metrics=createMetrics();
  const auditLog=(event,fields)=>{try{metrics.observeLog(event,fields);}catch{/* metrics never alter a request */}logger(event,fields);};
  // Link assertion keys are validated here, whether or not the operator plane is on: a malformed key fails startup.
  const linkKeySets=readLinkKeySets(env);
  // Scheduled operator settings (default off): a malformed origin or audience fails startup; unset means not configured.
  readScheduledSettings(env);
  // Access-decision audit salt: a malformed value fails startup. Unset keeps the unsalted hash.
  const accessAuditSalt=readAccessAuditSalt(env);
  // Product registry: validated at every startup, so bad product origins stop startup even with the operator plane off.
  const productRegistry=loadProductRegistry(env);
  // App registration mapping (issue #98): checked only when the operator plane is enabled; off means nothing is checked here.
  if(readOperatorConfig(env)) assertAppRegistrationStartup(env);
  assertConfigStartup(env);
  const {Pool}=await loadPg();
  const pool=new Pool({connectionString:TITAN_CENTRAL_DATABASE_URL,max:5,connectionTimeoutMillis:3000,idleTimeoutMillis:10000,application_name:'titan-central-api'});
  let configRuntime, sharedPool, browserRouter, oidcStatePruner;
  let closingRuntime;
  const runtime={close(){
    if(!closingRuntime)closingRuntime=(async()=>{
      const results=await Promise.allSettled([
        Promise.resolve().then(()=>configRuntime?.close?.()),
        Promise.resolve().then(()=>sharedPool?.end?.()),
        Promise.resolve().then(()=>oidcStatePruner?.stop()),
      ]);
      const errors=results.filter(x=>x.status==='rejected').map(x=>x.reason);
      if(errors.length)throw new AggregateError(errors,'Central auxiliary pool close failed');
    })();
    return closingRuntime;
  }};
  try {
  // Feature flags (issue #38): declarations in code, PostgreSQL store on the trusted reader and writer roles.
  const flagRegistry=createFlagRegistry(FLAG_DECLARATIONS);
  const flagStore=createPostgresFlagStore(pool);
  // Operator plane: null unless TITAN_OPERATOR_* is set, in which case /v1/admin/ is mounted. Invalid settings throw here.
  // Support console (issue #39): mounted only when TITAN_SUPPORT_ROLE_IDS and TITAN_SUPPORT_GRANT_KEY are both set.
  let adminHandler, supportHandler, onboardingHandler, centralAdmin;
  try { ({adminHandler,supportHandler,onboardingHandler,centralAdmin}=createOperatorPlane({env,verifyToken,metrics,logger:auditLog,fetcher,flags:{registry:flagRegistry,store:flagStore},productRegistry,pool,linkKeySets})); }
  catch (e) { throw e; }
  // Service read endpoint: one verifier per product audience, each accepting only urn:titan-central:product:<product>.
  const readProducts=readConfigProducts(env);
  const configHandler=readProducts.length ? createConfigReadHandler({
    verifyServiceToken:createServiceIdentityVerifier(new Map(readProducts.map(product=>[product,createOidcVerifier({issuer:TITAN_OIDC_ISSUER,audience:productAudience(product),jwksUri:TITAN_OIDC_JWKS_URI,allowInsecureLocalhost:insecureLocalhostAllowed(env),claimNames:[ORGANISATION_CLAIM,COHORT_CLAIM]})]))),
    registry:flagRegistry,store:flagStore,logger:auditLog,
  }) : undefined;
  const decisionConfig=readServiceDecisionConfig(env);
  const serviceDecisionHandler=decisionConfig?createSkilledDecisionHandler({pool,...decisionConfig,audit:createAccessAuditEmitter({write:(line)=>process.stderr.write(`${line}\n`),salt:accessAuditSalt})}):undefined;
  let configEvaluationHandler, port;
  try {
    port=centralListenPort(env);
    configRuntime=createConfigDbRuntime({env,Pool});
    if (configRuntime) await verifyConfigRuntimeReadiness({runtime:configRuntime,env});
    configEvaluationHandler=createProductionConfigRoute({env,runtime:configRuntime,fetcher,logger:auditLog});
  } catch(error) {
    throw Error('configuration startup failed',{cause:error});
  }
  let nameProvider=getCompanyName;
  if(env.TITAN_CENTRAL_BROWSER_ENABLED==='1'&&!nameProvider){
    const canonical=await createCanonicalCompanySource({legacyUrl:TITAN_CENTRAL_DATABASE_URL,
      sharedUrl:env.TITAN_CENTRAL_SHARED_DATABASE_URL,Pool});
    sharedPool=canonical.sharedPool;
    nameProvider=canonical.getCompanyName;
  }
  // Global logout (issue #6): off unless TITAN_GLOBAL_LOGOUT_ENABLED=1. When on, the sealed ID token vault is built here.
  // createIdTokenVault throws without a valid TITAN_OIDC_STATE_KEY, so an enabled gate with no key fails startup (fail closed).
  const logoutVault=readGlobalLogoutGate(env)?createIdTokenVault({applicationId:'central',env}):null;
  browserRouter=createBrowserRouter({env,pool,getCompanyName:nameProvider,fetcher,logger:auditLog,...(logoutVault?{idTokenVault:logoutVault}:{}),...(centralAdmin?{centralAdmin}:{})});
  const logoutSessions=logoutVault?createCentralSessionManager({store:createPostgresCentralSessionStore({pool}),idTokenVault:logoutVault}):null;
  const authenticateSession=logoutVault?createLogoutSessionAuthenticator({applicationId:'central',vault:logoutVault,
    loadSession:createCentralLogoutLoader({sessionManager:logoutSessions,vault:logoutVault})}):undefined;
  const globalLogout=createGlobalLogoutMount({env,pool,authenticateSession,centralSessions:logoutSessions,logger:auditLog});
  const centralHandler=createCentralHandler({pool,verifyToken,issuer:TITAN_OIDC_ISSUER,audiences,adminHandler:adminHandler??undefined,supportHandler:supportHandler??undefined,onboardingHandler:onboardingHandler??undefined,configHandler,configEvaluationHandler,serviceDecisionHandler,globalLogoutHandler:globalLogout?.logoutHandler,logoutLandingHandler:globalLogout?.landingHandler,logger:auditLog});
  // Front Desk pairing (issue #189): off unless TITAN_FRONT_DESK_PAIRING_ENABLED=1. When on, missing settings, an unsafe
  // secrets file or a database without migration 0037 fail startup here, before the service listens.
  const frontDeskHandler=await createFrontDeskPairingMount({env,pool,logger:auditLog,...frontDeskMountOptions});
  // PayPal billing webhook (issue #35): off unless TITAN_BILLING_PROVIDER=paypal. When on, missing settings or a database
  // without migration 0015 fail startup here, before the service listens.
  const billingHandler=await createPayPalBillingMount({env,pool,logger:auditLog,...billingMountOptions});
  // Privacy ledger (issue #158): off unless TITAN_PRIVACY_LEDGER_ENABLED=1. When on, missing settings or a database
  // without migrations 0034 and 0047 fail startup here, before the service listens.
  const privacyLedgerHandler=await createPrivacyLedgerMount({env,pool,logger:auditLog,fetcher,...privacyLedgerMountOptions});
  // Smart tasks (issue #159): off unless TITAN_SMART_TASKS_ENABLED=1. When on, missing settings or a database without
  // migrations 0040, 0044 and 0047 fail startup here, before the service listens.
  const smartTaskHandler=await createSmartTaskMount({env,pool,logger:auditLog,fetcher,...smartTaskMountOptions});
  const handler=async (req,res)=>{
    res.on('finish',()=>{try{metrics.observeResponse(res.statusCode);}catch{/* ignore */}});
    if (req.method==='GET' && pathnameOf(req)==='/metrics') return serveMetrics(req,res,metrics);
    if(frontDeskHandler && await frontDeskHandler(req,res))return;
    if(billingHandler && await billingHandler(req,res))return;
    if(privacyLedgerHandler && await privacyLedgerHandler(req,res))return;
    if(smartTaskHandler && await smartTaskHandler(req,res))return;
    if(browserRouter && await browserRouter.handler(req,res))return;
    return centralHandler(req,res);
  };
  // Expired login-state rows are pruned on a timer (issue #11). Stopped by runtime.close on shutdown or failed startup.
  oidcStatePruner=startOidcStatePruning({pool,onError:error=>auditLog('oidc_state_prune_failed',{error_class:typeof error?.name==='string'?error.name.slice(0,64):'Error',sqlstate:typeof error?.code==='string'&&/^[0-9A-Z]{5}$/.test(error.code)?error.code:undefined})});
  const server=createServer(handler);
  server.maxConnections=128;
  server.requestTimeout=15000;
  server.headersTimeout=10000;
  server.keepAliveTimeout=5000;
  try{await listenCentral(server,port)}
  catch(error){throw Error('central HTTP listen failed',{cause:error})}
  const lifecycle=createServiceLifecycle({server,pool,runtime});
  return {server,pool,close:lifecycle.close};
  } catch(error) {
    await closeFailedStartup({pool,runtime});
    throw error;
  }
}
// Closes the HTTP server and the database pool on SIGTERM/SIGINT, then exits.
// A second signal after the first is left to the default handler (hard stop).
export function installShutdown(service,{proc=process,exit=(code)=>process.exit(code),timeoutMs=10000,log=console}={}) {
  let closing=false;
  const stop=signal=>{
    if (closing) return;
    closing=true;
    log.log(`${signal} received, closing Titan Central API`);
    const deadline=setTimeout(()=>{log.error('shutdown timed out');exit(1)},timeoutMs);
    service.close().then(()=>{clearTimeout(deadline);exit(0)},e=>{clearTimeout(deadline);log.error(e?.message);exit(1)});
  };
  proc.once('SIGTERM',()=>stop('SIGTERM'));
  proc.once('SIGINT',()=>stop('SIGINT'));
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  startCentralService().then(service=>{console.log('Titan Central API listening on loopback');installShutdown(service)}).catch(e=>{console.error(e.message);process.exitCode=1});
}
