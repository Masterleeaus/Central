/** Front Desk pairing route and per-site entitlement endpoint (issue #189, contract central-pairing/1).
 * POST /api/tzfd/pair binds a provisioned site to a company with a single-use pairing code. It never returns a secret.
 * The operator provisions the per-site secret first (provisionSiteSecret, run by tools/front-desk-sites/cli.mjs).
 * GET /api/tzfd/entitlements returns the plan level of one site, authenticated with that secret: contract
 * tzfd-entitlements/2 (signed, with issued_at and expires_at, issue #156) or, for a plugin that still asks for it,
 * tzfd-entitlements/1 (unsigned, unchanged). The plugin picks the contract with X-TZFD-Contract.
 * POST /api/tzfd/checkout (contract tzfd-checkout/1, issue #157) is handled only when a checkout is configured
 * (TITAN_FRONT_DESK_CHECKOUT_ENABLED=1, front-desk-pairing-mount.mjs). It returns a PayPal approve link and grants
 * nothing: plan_level changes only from the verified PayPal webhook.
 * A successful pairing returns the eight signed fields
 * (central-pairing/1) with X-TZFD-Timestamp, X-TZFD-Nonce and X-TZFD-Signature (front-desk-signature.mjs).
 * Signing needs config: operations (a non-empty list) and secretForSite(siteId). Without both, pairing is refused
 * before any code is consumed (fail closed).
 * Company identity rules: docs/integration/FRONT_DESK_COMPANY_IDENTITY_MAPPING.md (issue #186).
 * Mounted by server.mjs only when TITAN_FRONT_DESK_PAIRING_ENABLED=1 (front-desk-pairing-mount.mjs). */
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {createRateLimiter} from './rate-limit.mjs';
import {isCompanyUuid,isSiteId,planSiteBinding} from './front-desk-company-mapping.mjs';
import {MAX_LIFETIME_SECONDS,signFrontDeskPairingResponse,signFrontDeskEntitlementsResponse,signFrontDeskCheckoutResponse,
 ENTITLEMENTS_CONTRACT_V1,ENTITLEMENTS_CONTRACT_V2,ENTITLEMENTS_LIFETIME_SECONDS,CHECKOUT_CONTRACT} from './front-desk-signature.mjs';
import {effectiveSitePlanLevel,FRONT_DESK_LEVEL_ORDER} from './front-desk-plan-levels.mjs';

export const PAIR_PATH='/api/tzfd/pair';
export const ENTITLEMENTS_PATH='/api/tzfd/entitlements';
export const CHECKOUT_PATH='/api/tzfd/checkout';
const PAIR_CONTRACT='central-pairing/1';
const ENTITLEMENT_CONTRACTS=[ENTITLEMENTS_CONTRACT_V1,ENTITLEMENTS_CONTRACT_V2];
/** WordPress screen the payer comes back to: the plugin's AI Services page (TZSEM_AI_Services_Page::SLUG). */
export const CHECKOUT_RETURN_PATH='/wp-admin/admin.php?page=tzsem-ai-services';
const CHECKOUT_PLAN_RE=/^frontdesk_[a-z0-9_]{1,54}$/;
/** The PayPal webhook reads custom_id with this pattern (paypal-billing-adapter.ts), so checkout refuses any other id. */
const WEBHOOK_ORGANISATION_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CHECKOUT_REPLY_LIFETIME_SECONDS=300;
/** Plan levels the entitlement endpoint returns (migration 0031). Paid levels come from the Front Desk plans in the
 * plan catalogue (frontDeskPlanLevelForSnapshot), written by the billing route when TITAN_FRONT_DESK_BILLING_ENABLED=1
 * (front-desk-plan-levels.mjs, docs/SUBSCRIPTIONS.md). */
export const FRONT_DESK_PLAN_LEVELS=Object.freeze(['free','assistant','agent_team']);
const PLAN_LEVELS=FRONT_DESK_PLAN_LEVELS;
/** Owner default to confirm: a pairing code is valid for 15 minutes after it is minted. */
const PAIRING_CODE_TTL_SECONDS=900;
const MAX_PAIRING_CODE_TTL_SECONDS=86_400;
const FRESHNESS_MS=300_000;
const MAX_BODY_BYTES=4096;
const CODE_RE=/^[A-Za-z0-9_-]{16,128}$/;
const NONCE_RE=/^[0-9a-f]{32}$/;
const TIMESTAMP_RE=/^\d{10}$/;
const BEARER_RE=/^Bearer ([0-9a-f]{64})$/;

const sha256=value=>createHash('sha256').update(value,'utf8').digest('hex');

/** Signing config. Returns null when operations or secretForSite is missing, so the route refuses to sign. */
function signingFrom(config){
 if(!config||typeof config!=='object')return null;
 const {operations,secretForSite,lifetimeSeconds=600}=config;
 if(!Array.isArray(operations)||operations.length===0||typeof secretForSite!=='function')return null;
 if(!Number.isSafeInteger(lifetimeSeconds)||lifetimeSeconds<1||lifetimeSeconds>MAX_LIFETIME_SECONDS)throw new TypeError('signing lifetime must be 1 to 3600 seconds');
 return {operations:[...operations],secretForSite,lifetimeSeconds};
}
const sha256Buffer=value=>createHash('sha256').update(value,'utf8').digest();

const respond=(res,status,body,extra={})=>{
 res.writeHead(status,{'cache-control':'no-store','content-type':'application/json; charset=utf-8',
  'x-content-type-options':'nosniff',...extra});
 res.end(JSON.stringify(body));
};

const sendSigned=(res,signed)=>{
 res.writeHead(200,{'cache-control':'no-store','content-type':'application/json; charset=utf-8',
  'x-content-type-options':'nosniff',...signed.headers});
 res.end(signed.body);
};

function header(req,name){
 const value=req.headers?.[name];
 return typeof value==='string'?value:undefined;
}

/** Reads the request body and enforces a byte limit. Resolves to the text, or rejects with 'body_too_large'. */
async function readBody(req,limit){
 let total=0;const chunks=[];
 for await(const chunk of req){
  total+=chunk.length;
  if(total>limit)throw Object.assign(new Error('body_too_large'),{code:'body_too_large'});
  chunks.push(chunk);
 }
 return Buffer.concat(chunks).toString('utf8');
}

/** The x-tzfd headers are not signed yet (see docs/audits/2026-12-10-security-review.md, item 2), so each one is
 * treated as untrusted input. A site id made only of dots (".", "..") is refused: it is a path-like value, not a site. */
const isStrictSiteHeader=value=>isSiteId(value)&&!/^\.+$/.test(value);

/** Freshness and header checks shared by the routes. contracts: the accepted X-TZFD-Contract values. Returns an error
 * reason or null. */
function checkSignedHeaders(req,contracts,now){
 if(!contracts.includes(header(req,'x-tzfd-contract')))return 'unsupported_contract';
 if(!isStrictSiteHeader(header(req,'x-tzfd-site')))return 'invalid_site';
 const timestamp=header(req,'x-tzfd-timestamp');
 if(!TIMESTAMP_RE.test(timestamp??'')||Math.abs(Number(timestamp)*1000-now)>FRESHNESS_MS)return 'stale_request';
 if(!NONCE_RE.test(header(req,'x-tzfd-nonce')??''))return 'invalid_nonce';
 return null;
}

/** Store contract (implemented by the Postgres adapter and by the test fake):
 *  findPairingCode(codeSha256) -> {organisationId, expiresAtMs, consumed} | null
 *  findSite(siteId) -> {siteId, organisationId, status, planLevel, planLevelUntil, secretSha256} | null
 *     planLevelUntil: epoch ms when a paid level ends, or null (migration 0044)
 *  completePairing({codeSha256, siteId, organisationId, secretSha256, nowMs}) -> boolean
 *     atomically: marks the code consumed (only if unconsumed and unexpired), and creates or rotates the site row.
 *     Returns false when the code was used or expired by then, or the site is bound to another company.
 *  recordNonce(key, expiresAtMs) -> boolean  (true only the first time the key is seen)
 * planLevels (optional, TITAN_FRONT_DESK_BILLING_ENABLED=1): refresh({organisationId, siteId, nowMs}) -> level. The
 * entitlement read recomputes the company's level from its Front Desk subscriptions, so a lapsed subscription with no
 * billing event returns the site to 'free'. Without it, or if it fails, a stored level past plan_level_until reads 'free'.
 * checkout (optional, TITAN_FRONT_DESK_CHECKOUT_ENABLED=1; without it POST /api/tzfd/checkout is not handled):
 *  paypalPlanFor(planId) -> PayPal plan id | null   (the one PayPal plan mapped to this frontdesk_* plan)
 *  levelOfPlan(planId) -> 'assistant' | 'agent_team' | null
 *  siteUrlFor(siteId) -> 'https://...' (the site's registered WordPress address, no trailing slash) | null
 *  createSubscription({planId, customId, returnUrl, cancelUrl, requestId}) -> {approveUrl}
 *     throws on failure; an error named PayPalRequestRefusedError is a refusal, anything else an outage. */
export function createFrontDeskHandler({store,featureEndpoint,clock=()=>Date.now(),logger=()=>{},signing:signingConfig,planLevels,checkout,
 ipLimit={limit:20,windowMs:60_000},siteLimit={limit:60,windowMs:60_000}}={}){
 if(!store||typeof store.findPairingCode!=='function'||typeof store.completePairing!=='function'||
    typeof store.findSite!=='function'||typeof store.recordNonce!=='function')throw new TypeError('front desk store required');
 const endpoint=(()=>{try{return new URL(featureEndpoint);}catch{return null;}})();
 if(!endpoint||endpoint.protocol!=='https:'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash)
  throw new TypeError('https feature endpoint required');
 const signing=signingFrom(signingConfig);
 if(checkout!==undefined&&!['paypalPlanFor','levelOfPlan','siteUrlFor','createSubscription'].every(k=>typeof checkout?.[k]==='function'))
  throw new TypeError('front desk checkout needs paypalPlanFor, levelOfPlan, siteUrlFor and createSubscription');
 const ipRate=createRateLimiter({...ipLimit,clock});
 const siteRate=createRateLimiter({...siteLimit,clock});

 async function pair(req,res,now){
  const site=header(req,'x-tzfd-site');
  const reason=checkSignedHeaders(req,[PAIR_CONTRACT],now);
  if(reason){respond(res,400,{error:'invalid_request',reason});return;}
  if(!/^application\/json\b/.test(header(req,'content-type')??'')){respond(res,415,{error:'invalid_request',reason:'content_type'});return;}
  let body;
  try{body=JSON.parse(await readBody(req,MAX_BODY_BYTES));}
  catch(error){
   if(error?.code==='body_too_large'){respond(res,413,{error:'invalid_request',reason:'body_too_large'});return;}
   respond(res,400,{error:'invalid_request',reason:'malformed_body'});return;
  }
  const keys=body&&typeof body==='object'&&!Array.isArray(body)?Object.keys(body).sort():[];
  if(keys.length!==4||keys[0]!=='code'||keys[1]!=='contract'||keys[2]!=='nonce'||keys[3]!=='site'){
   respond(res,400,{error:'invalid_request',reason:'fields'});return;
  }
  if(body.contract!==PAIR_CONTRACT||body.site!==site||body.nonce!==header(req,'x-tzfd-nonce')||typeof body.code!=='string'||!CODE_RE.test(body.code)){
   respond(res,400,{error:'invalid_request',reason:'fields'});return;
  }
  const nonce=header(req,'x-tzfd-nonce');
  const codeHash=sha256(body.code);
  const refused=()=>respond(res,403,{error:'pairing_refused'});
  const code=await store.findPairingCode(codeHash);
  if(!code||code.consumed||!(code.expiresAtMs>now)||!isCompanyUuid(code.organisationId)){
   logger('front_desk_pair',{outcome:'refused',reason:'code'});refused();return;
  }
  const existing=await store.findSite(site);
  // Only a site the operator provisioned can be paired. Pairing never creates a site or a secret.
  if(!existing||existing.status==='revoked'||typeof existing.secretSha256!=='string'){
   logger('front_desk_pair',{outcome:'refused',reason:'not_provisioned'});refused();return;
  }
  // The per-site limit counts only requests that reached a real site with a live code, so strangers cannot use it up.
  if(!siteRate.take(site).allowed){respond(res,429,{error:'rate_limited'},{'retry-after':'60'});return;}
  // A provisioned site is bound to its company from the start, so a code for another company is a company change.
  const bound=existing.status==='provisioned'?'create':planSiteBinding({existing:{status:existing.status,companyId:existing.organisationId},companyId:code.organisationId});
  const decision=existing.status==='provisioned'&&existing.organisationId!==code.organisationId?'company_change_required':bound;
  if(decision==='company_change_required'){
   logger('front_desk_pair',{outcome:'refused',reason:'company_change_required'});
   respond(res,409,{error:'company_change_required'});return;
  }
  // Fail closed: without operations and the site secret nothing is signed, and no code is consumed.
  if(!signing){logger('front_desk_pair',{outcome:'refused',reason:'signing_not_configured'});
   respond(res,503,{error:'unavailable',reason:'signing_not_configured'});return;}
  const secret=await signing.secretForSite(site);
  if(typeof secret!=='string'||sha256(secret)!==existing.secretSha256){
   logger('front_desk_pair',{outcome:'refused',reason:'secret_unavailable'});
   respond(res,503,{error:'unavailable',reason:'secret_unavailable'});return;
  }
  const issuedAt=Math.floor(now/1000);
  let signed;
  try{
   signed=signFrontDeskPairingResponse({secret,timestamp:issuedAt,fields:{contract:PAIR_CONTRACT,site,
    company_uuid:code.organisationId,operations:signing.operations,nonce,issued_at:issuedAt,
    expires_at:issuedAt+signing.lifetimeSeconds,feature_endpoint:endpoint.href}});
  }catch{
   logger('front_desk_pair',{outcome:'refused',reason:'signing_failed'});
   respond(res,503,{error:'unavailable',reason:'signing_failed'});return;
  }
  if(!(await store.recordNonce(`${site}|${nonce}`,now+FRESHNESS_MS))){
   respond(res,409,{error:'replayed'});return;
  }
  const done=await store.completePairing({codeSha256:codeHash,siteId:site,organisationId:code.organisationId,
   secretSha256:existing.secretSha256,nowMs:now});
  if(!done){logger('front_desk_pair',{outcome:'refused',reason:'race'});refused();return;}
  logger('front_desk_pair',{outcome:'paired',decision});
  sendSigned(res,signed);
 }

 /** Bearer check shared by entitlements and checkout. Returns {row, secret} for an active site whose stored hash matches,
  * or null after answering 401. */
 async function authenticate(req,res,site){
  const match=BEARER_RE.exec(header(req,'authorization')??'');
  const row=await store.findSite(site);
  if(!match||!row||row.status!=='active'||typeof row.secretSha256!=='string'||!/^[0-9a-f]{64}$/.test(row.secretSha256)){
   respond(res,401,{error:'unauthenticated'});return null;
  }
  if(!timingSafeEqual(sha256Buffer(match[1]),Buffer.from(row.secretSha256,'hex'))){respond(res,401,{error:'unauthenticated'});return null;}
  return {row,secret:match[1]};
 }

 /** The site's level now: the stored level (free once plan_level_until has passed), recomputed from the company's
  * Front Desk subscriptions when planLevels is configured. Returns {level, row} with the row read after any refresh. */
 async function currentLevel(row,site,now,{reread=false}={}){
  let level=effectiveSitePlanLevel(row,now);
  let current=row;
  if(planLevels){
   try{
    const refreshed=await planLevels.refresh({organisationId:row.organisationId,siteId:site,nowMs:now});
    if(PLAN_LEVELS.includes(refreshed)){
     level=refreshed;
     // The refresh may have moved plan_level_until, so read it again when the caller needs the end.
     if(reread){const again=await store.findSite(site);if(again&&again.status==='active'&&again.organisationId===row.organisationId)current=again;}
    }
   }catch{
    try{logger('front_desk_plan_level',{outcome:'refresh_failed'});}catch{/* logging never alters a request */}
   }
  }
  return {level,row:current};
 }

 async function entitlements(req,res,now){
  const site=header(req,'x-tzfd-site');
  const reason=checkSignedHeaders(req,ENTITLEMENT_CONTRACTS,now);
  if(reason){respond(res,400,{error:'invalid_request',reason});return;}
  const contract=header(req,'x-tzfd-contract');
  if(!ipRate.take(req.socket?.remoteAddress??'unknown').allowed){
   respond(res,429,{error:'rate_limited'},{'retry-after':'60'});return;
  }
  const auth=await authenticate(req,res,site);
  if(!auth)return;
  const {row}=auth;
  // The per-site limit counts only authenticated requests for this site.
  if(!siteRate.take(site).allowed){respond(res,429,{error:'rate_limited'},{'retry-after':'60'});return;}
  const nonce=header(req,'x-tzfd-nonce');
  if(!(await store.recordNonce(`${site}|${nonce}`,now+FRESHNESS_MS))){
   respond(res,409,{error:'replayed'});return;
  }
  if(!PLAN_LEVELS.includes(row.planLevel)){respond(res,503,{error:'entitlement_unavailable'});return;}
  const v2=contract===ENTITLEMENTS_CONTRACT_V2;
  const {level:found,row:latest}=await currentLevel(row,site,now,{reread:v2});
  if(!v2){
   // tzfd-entitlements/1, unchanged for plugins that still ask for it: unsigned, no expiry.
   respond(res,200,{contract:ENTITLEMENTS_CONTRACT_V1,site,plan_level:found},
    {'x-tzfd-timestamp':String(Math.floor(now/1000))});
   return;
  }
  const issuedAt=Math.floor(now/1000);
  let level=found;
  let expiresAt=issuedAt+ENTITLEMENTS_LIFETIME_SECONDS;
  // A paid level is never reported past its end: the reply expires at plan_level_until if that comes first.
  const until=latest.planLevel===level?latest.planLevelUntil:null;
  if(level!=='free'&&Number.isFinite(until)){
   const end=Math.floor(until/1000);
   if(end<=issuedAt)level='free';
   else expiresAt=Math.min(expiresAt,end);
  }
  let reply;
  try{
   reply=signFrontDeskEntitlementsResponse({secret:auth.secret,fields:{contract:ENTITLEMENTS_CONTRACT_V2,site,plan_level:level,
    nonce,issued_at:issuedAt,expires_at:expiresAt}});
  }catch{respond(res,503,{error:'entitlement_unavailable'});return;}
  sendSigned(res,reply);
 }

 async function startCheckout(req,res,now){
  const site=header(req,'x-tzfd-site');
  const reason=checkSignedHeaders(req,[CHECKOUT_CONTRACT],now);
  if(reason){respond(res,400,{error:'invalid_request',reason});return;}
  if(!/^application\/json\b/.test(header(req,'content-type')??'')){respond(res,415,{error:'invalid_request',reason:'content_type'});return;}
  const auth=await authenticate(req,res,site);
  if(!auth)return;
  const {row}=auth;
  if(!siteRate.take(site).allowed){respond(res,429,{error:'rate_limited'},{'retry-after':'60'});return;}
  let body;
  try{body=JSON.parse(await readBody(req,MAX_BODY_BYTES));}
  catch(error){
   if(error?.code==='body_too_large'){respond(res,413,{error:'invalid_request',reason:'body_too_large'});return;}
   respond(res,400,{error:'invalid_request',reason:'malformed_body'});return;
  }
  const nonce=header(req,'x-tzfd-nonce');
  const keys=body&&typeof body==='object'&&!Array.isArray(body)?Object.keys(body).sort():[];
  if(keys.join(',')!=='contract,nonce,plan,site'||body.contract!==CHECKOUT_CONTRACT||body.site!==site||body.nonce!==nonce||
     typeof body.plan!=='string'||!CHECKOUT_PLAN_RE.test(body.plan)){
   respond(res,400,{error:'invalid_request',reason:'fields'});return;
  }
  const log=(outcome,extra={})=>{try{logger('front_desk_checkout',{outcome,plan:body.plan,...extra});}catch{/* never alters a request */}};
  const wanted=checkout.levelOfPlan(body.plan);
  const paypalPlan=checkout.paypalPlanFor(body.plan);
  if(!['assistant','agent_team'].includes(wanted)||typeof paypalPlan!=='string'){
   log('refused',{reason:'plan_not_available'});respond(res,400,{error:'plan_not_available'});return;
  }
  // Recorded before anything else is done, so a replayed request never reaches PayPal.
  if(!(await store.recordNonce(`${site}|${nonce}`,now+FRESHNESS_MS))){respond(res,409,{error:'replayed'});return;}
  const {level:current}=await currentLevel(row,site,now);
  const rank=l=>FRONT_DESK_LEVEL_ORDER.indexOf(l);
  if(rank(wanted)===rank(current)){log('refused',{reason:'plan_already_active'});respond(res,409,{error:'plan_already_active',plan_level:current});return;}
  if(rank(wanted)<rank(current)){log('refused',{reason:'higher_plan_active'});respond(res,409,{error:'higher_plan_active',plan_level:current});return;}
  if(!WEBHOOK_ORGANISATION_RE.test(row.organisationId)){log('refused',{reason:'organisation_id'});respond(res,503,{error:'unavailable',reason:'organisation_id'});return;}
  let siteUrl;
  try{siteUrl=await checkout.siteUrlFor(site);}catch{siteUrl=null;}
  if(typeof siteUrl!=='string'||!/^https:\/\//.test(siteUrl)){
   log('refused',{reason:'site_url_not_registered'});respond(res,503,{error:'unavailable',reason:'site_url_not_registered'});return;
  }
  const back=`${siteUrl}${CHECKOUT_RETURN_PATH}`;
  let created;
  try{
   created=await checkout.createSubscription({planId:paypalPlan,customId:row.organisationId,
    returnUrl:`${back}&tzsem_checkout=return`,cancelUrl:`${back}&tzsem_checkout=cancel`,requestId:sha256(`tzfd-checkout|${site}|${nonce}`)});
  }catch(error){
   if(error?.name==='PayPalRequestRefusedError'){log('refused',{reason:'provider_refused'});respond(res,502,{error:'checkout_refused'});return;}
   log('unavailable');respond(res,503,{error:'unavailable',reason:'payment_provider'},{'retry-after':'60'});return;
  }
  const issuedAt=Math.floor(now/1000);
  let reply;
  try{
   reply=signFrontDeskCheckoutResponse({secret:auth.secret,fields:{contract:CHECKOUT_CONTRACT,site,nonce,issued_at:issuedAt,
    expires_at:issuedAt+CHECKOUT_REPLY_LIFETIME_SECONDS,approve_url:created?.approveUrl}});
  }catch{log('unavailable',{reason:'approve_link'});respond(res,503,{error:'unavailable',reason:'payment_provider'},{'retry-after':'60'});return;}
  // The approve link and PayPal's ids are never logged. A return to the site proves nothing: the level changes only
  // when the verified PayPal webhook arrives.
  log('started');
  sendSigned(res,reply);
 }

 return async(req,res)=>{
  const path=req.url?.split('?')[0];
  if(path!==PAIR_PATH&&path!==ENTITLEMENTS_PATH&&!(checkout&&path===CHECKOUT_PATH))return false;
  const now=clock();
  if(!ipRate.take(req.socket?.remoteAddress??'unknown').allowed){respond(res,429,{error:'rate_limited'},{'retry-after':'60'});return true;}
  const wanted=path===ENTITLEMENTS_PATH?'GET':'POST';
  if(req.method!==wanted){respond(res,405,{error:'method_not_allowed'},{allow:wanted});return true;}
  try{
   if(path===PAIR_PATH)await pair(req,res,now);
   else if(path===ENTITLEMENTS_PATH)await entitlements(req,res,now);
   else await startCheckout(req,res,now);
  }catch{
   if(!res.headersSent)respond(res,503,{error:'unavailable'});
   try{logger('front_desk_route',{path,outcome:'unavailable'});}catch{/* audit failure does not expose secrets */}
  }
  return true;
 };
}

/** Operator step: creates a provisioned site and returns its secret ONCE. Only the SHA-256 is stored.
 * The operator enters the secret in the site's secret store. Pairing never creates or returns a secret. */
export async function provisionSiteSecret({store,siteId,organisationId,random=randomBytes}={}){
 if(!isSiteId(siteId))throw new TypeError('invalid site id');
 if(!isCompanyUuid(organisationId))throw new TypeError('invalid Central company id');
 const secret=random(32).toString('hex');
 const ok=await store.provisionSite({siteId,organisationId,secretSha256:sha256(secret)});
 if(!ok)throw new Error('site already provisioned');
 return secret;
}

/** Operator step: issues a new secret for a provisioned or active site of this company and returns it ONCE.
 * Only the SHA-256 is stored, and the old secret stops working at once (entitlements and pairing both check the hash).
 * The operator replaces the secret in the site's secret store and in Central's site secrets file. A revoked site
 * cannot be rotated. */
export async function rotateSiteSecret({store,siteId,organisationId,nowMs=Date.now(),random=randomBytes}={}){
 if(!isSiteId(siteId))throw new TypeError('invalid site id');
 if(!isCompanyUuid(organisationId))throw new TypeError('invalid Central company id');
 if(typeof store?.rotateSiteSecret!=='function')throw new TypeError('front desk store required');
 const secret=random(32).toString('hex');
 const ok=await store.rotateSiteSecret({siteId,organisationId,secretSha256:sha256(secret),nowMs});
 if(!ok)throw new Error('site not found for this company, or revoked');
 return secret;
}

/** Operator step: revokes (disconnects) a provisioned or active site of this company. The secret hash is cleared, so
 * the entitlement endpoint and pairing refuse the site from then on. Revocation is final: the site id cannot be paired
 * or rotated again. */
export async function revokeSite({store,siteId,organisationId,nowMs=Date.now()}={}){
 if(!isSiteId(siteId))throw new TypeError('invalid site id');
 if(!isCompanyUuid(organisationId))throw new TypeError('invalid Central company id');
 if(typeof store?.revokeSite!=='function')throw new TypeError('front desk store required');
 const ok=await store.revokeSite({siteId,organisationId,nowMs});
 if(!ok)throw new Error('site not found for this company, or already revoked');
 return true;
}

/** Mints one single-use pairing code for a business account. Returns the code once; only its hash is stored. */
export async function mintPairingCode({store,organisationId,ttlSeconds=PAIRING_CODE_TTL_SECONDS,nowMs=Date.now(),
 random=randomBytes,createCode}={}){
 if(!isCompanyUuid(organisationId))throw new TypeError('invalid Central company id');
 if(!Number.isSafeInteger(ttlSeconds)||ttlSeconds<60||ttlSeconds>MAX_PAIRING_CODE_TTL_SECONDS)throw new TypeError('invalid pairing code lifetime');
 const code=createCode?createCode():random(24).toString('base64url');
 if(!CODE_RE.test(code))throw new TypeError('invalid pairing code');
 await store.insertPairingCode({codeSha256:sha256(code),organisationId,expiresAtMs:nowMs+ttlSeconds*1000,nowMs});
 return code;
}

/** In-memory store with the same contract as the Postgres adapter. For tests and local runs only. */
export function createMemoryFrontDeskStore(){
 const codes=new Map(),sites=new Map(),nonces=new Set();
 return {
  async insertPairingCode({codeSha256,organisationId,expiresAtMs}){
   if(codes.has(codeSha256))throw new Error('duplicate pairing code');
   codes.set(codeSha256,{organisationId,expiresAtMs,consumed:false,siteId:null});
  },
  async findPairingCode(codeSha256){
   const c=codes.get(codeSha256);
   return c?{organisationId:c.organisationId,expiresAtMs:c.expiresAtMs,consumed:c.consumed}:null;
  },
  async findSite(siteId){
   const s=sites.get(siteId);
   return s?{...s}:null;
  },
  async provisionSite({siteId,organisationId,secretSha256}){
   if(sites.has(siteId))return false;
   sites.set(siteId,{siteId,organisationId,status:'provisioned',planLevel:'free',planLevelUntil:null,secretSha256,pairedAt:null,rotatedAt:null});
   return true;
  },
  async completePairing({codeSha256,siteId,organisationId,secretSha256,nowMs}){
   const c=codes.get(codeSha256);
   if(!c||c.consumed||!(c.expiresAtMs>nowMs))return false;
   const s=sites.get(siteId);
   // Only a provisioned or already paired site of the same company, with the provisioned secret.
   if(!s||s.status==='revoked'||s.organisationId!==organisationId||s.secretSha256!==secretSha256)return false;
   c.consumed=true;c.siteId=siteId;
   sites.set(siteId,{...s,status:'active',pairedAt:s.pairedAt??nowMs});
   return true;
  },
  async revokeSite({siteId,organisationId,nowMs}){
   const s=sites.get(siteId);
   if(!s||s.organisationId!==organisationId||s.status==='revoked')return false;
   sites.set(siteId,{...s,status:'revoked',secretSha256:null,revokedAt:nowMs});
   return true;
  },
  async rotateSiteSecret({siteId,organisationId,secretSha256,nowMs}){
   const s=sites.get(siteId);
   if(!s||s.organisationId!==organisationId||s.status==='revoked'||s.secretSha256===secretSha256)return false;
   sites.set(siteId,{...s,secretSha256,rotatedAt:nowMs});
   return true;
  },
  /** Test store keeps every key. A real store prunes keys after expiresAtMs. */
  async recordNonce(key){
   if(nonces.has(key))return false;
   nonces.add(key);
   return true;
  },
  /** Sets a site's plan level and its end (epoch ms or null), as the billing writer does (front-desk-plan-levels.mjs). */
  setPlanLevel(siteId,planLevel,untilMs=null){
   if(!PLAN_LEVELS.includes(planLevel))throw new TypeError('invalid plan level');
   if(planLevel==='free'&&untilMs!==null)throw new TypeError('free has no end');
   const s=sites.get(siteId);if(!s)throw new TypeError('unknown site');
   s.planLevel=planLevel;s.planLevelUntil=untilMs;
  },
  /** Sites of one company, for the in-memory plan level writer. */
  listOrganisationSites(organisationId){
   return [...sites.values()].filter((s)=>s.organisationId===organisationId).map((s)=>({...s}));
  },
 };
}
