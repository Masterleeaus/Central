/** Front Desk to Central company identity mapping (issue #186). Contract: docs/integration/FRONT_DESK_COMPANY_IDENTITY_MAPPING.md.
 * A WordPress site stores an integer company_id that is local to that site. A Central company is a canonical UUID.
 * The two are never cast, copied or compared. A request resolves to a Central company only through a site binding
 * (site id to company UUID) and, for a signed request, a verified tenant context. */
import {createHmac,timingSafeEqual} from 'node:crypto';
import {canonicalJson} from '../../../packages/control-plane/dist/index.js';

export const TENANT_CONTEXT_CONTRACT='tzfd-tenant-context/1';
const TENANT_CONTEXT_AUDIENCE='tzfd-front-desk';
const TENANT_CONTEXT_MAX_LIFETIME_SECONDS=300;
const TENANT_CONTEXT_CLOCK_SKEW_MS=60_000;
const MIN_SITE_SECRET_LENGTH=32;

const CONTEXT_FIELDS=['audience','companyId','contract','expiresAt','issuedAt','nonce','scope','siteId'];
/** Scopes a tenant context may carry. Each names one thing the site may ask the hosted adapter to do. The list holds
 * only operations Central already has: 'hosted.request' (the pairing operations example) and 'entitlements.read'
 * (GET /api/tzfd/entitlements). Which scopes each site or plan is granted is an owner decision (contract doc, 5.1). */
export const TENANT_CONTEXT_SCOPES=Object.freeze(['entitlements.read','hosted.request']);
const MAX_SCOPES=TENANT_CONTEXT_SCOPES.length;
const SCOPE_TOKEN_RE=/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID='00000000-0000-0000-0000-000000000000';
const SITE_RE=/^[A-Za-z0-9_.-]{1,64}$/;
const NONCE_RE=/^[0-9a-f]{32}$/;
const SIGNATURE_RE=/^[0-9a-f]{64}$/;
const INSTANT_RE=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const refuse=reason=>Object.freeze({ok:false,reason});

/** Parses a scope string: tokens separated by one space, sorted, no duplicates, at least one. Returns the token list,
 * or null when the string is malformed. It does not check the tokens against TENANT_CONTEXT_SCOPES. */
export function parseScope(value){
 if(typeof value!=='string'||value.length===0||value.length>256)return null;
 const tokens=value.split(' ');
 if(tokens.length>MAX_SCOPES)return null;
 for(let i=0;i<tokens.length;i++){
  if(!SCOPE_TOKEN_RE.test(tokens[i]))return null;
  if(i>0&&tokens[i-1]>=tokens[i])return null;
 }
 return tokens;
}

/** Validates the receiver's own scope settings. Wrong settings are a programming or configuration error, so they throw. */
function receiverScopes(grantedScopes,requiredScope){
 if(!Array.isArray(grantedScopes)||grantedScopes.length===0||
    !grantedScopes.every(scope=>TENANT_CONTEXT_SCOPES.includes(scope)))
  throw new TypeError('granted scopes must be a non-empty list of known tenant context scopes');
 if(!TENANT_CONTEXT_SCOPES.includes(requiredScope)||!grantedScopes.includes(requiredScope))
  throw new TypeError('required scope must be a known scope that the site is granted');
 return new Set(grantedScopes);
}

/** A canonical Central company id: lower-case UUID, not nil. */
export function isCompanyUuid(value){
 return typeof value==='string'&&UUID_RE.test(value)&&value!==NIL_UUID;
}

/** A site-local company id: a JavaScript integer or a string of decimal digits. These are never company ids. */
export function isSiteLocalId(value){
 return (typeof value==='number')||(typeof value==='bigint')||(typeof value==='string'&&/^\d+$/.test(value));
}

export function isSiteId(value){
 return typeof value==='string'&&SITE_RE.test(value);
}

/** Throws unless value is a canonical company UUID. Integers are refused with a specific message. */
export function assertCompanyUuid(value){
 if(isSiteLocalId(value))throw new TypeError('site-local integer is not a Central company id');
 if(!isCompanyUuid(value))throw new TypeError('invalid Central company id');
 return value;
}

/** Verifies a signed tenant context (tzfd-tenant-context/1) for one site. The signature is HMAC-SHA256 hex over the
 * canonical JSON of the context, keyed with that site's secret (the same per-site secret as the pairing, issue #189).
 * Checks run in this order, and the nonce is recorded only after every other check passes:
 * shape, contract, company id, audience, site, signature, scope, time window (skew and maximum lifetime), replay.
 * Scope (least privilege): grantedScopes is what this site is allowed; requiredScope is what this request needs.
 * The context must name only known scopes, all inside grantedScopes, and must include requiredScope.
 * Scope is checked after the signature, so an unsigned caller cannot probe what a site is granted.
 * consumeNonce(key, expiresAt) must return true only when the key was not seen before. */
export async function verifyTenantContext({context,signature,secret,siteId,now=Date.now(),consumeNonce,grantedScopes,
 requiredScope}={}){
 if(typeof secret!=='string'||secret.length<MIN_SITE_SECRET_LENGTH||typeof consumeNonce!=='function')
  throw new TypeError('site secret and nonce store required');
 const granted=receiverScopes(grantedScopes,requiredScope);
 if(!isSiteId(siteId))return refuse('invalid_site');
 if(!context||typeof context!=='object'||Array.isArray(context))return refuse('invalid_context');
 const fields=Object.keys(context).sort();
 if(fields.length!==CONTEXT_FIELDS.length||fields.some((name,i)=>name!==CONTEXT_FIELDS[i]))return refuse('invalid_context');
 if(CONTEXT_FIELDS.some(name=>name!=='companyId'&&typeof context[name]!=='string'))return refuse('invalid_context');
 if(context.contract!==TENANT_CONTEXT_CONTRACT)return refuse('unsupported_contract');
 if(isSiteLocalId(context.companyId))return refuse('site_local_id_not_company');
 if(!isCompanyUuid(context.companyId))return refuse('invalid_company');
 if(context.audience!==TENANT_CONTEXT_AUDIENCE)return refuse('audience_mismatch');
 if(context.siteId!==siteId)return refuse('site_mismatch');
 if(!NONCE_RE.test(context.nonce))return refuse('invalid_context');
 if(typeof signature!=='string'||!SIGNATURE_RE.test(signature))return refuse('bad_signature');
 const expected=createHmac('sha256',secret).update(canonicalJson(context),'utf8').digest();
 const given=Buffer.from(signature,'hex');
 if(expected.length!==given.length||!timingSafeEqual(expected,given))return refuse('bad_signature');
 const scope=parseScope(context.scope);
 if(!scope)return refuse('invalid_scope');
 if(scope.some(name=>!TENANT_CONTEXT_SCOPES.includes(name)))return refuse('unknown_scope');
 if(scope.some(name=>!granted.has(name)))return refuse('scope_not_granted');
 if(!scope.includes(requiredScope))return refuse('scope_insufficient');
 if(!INSTANT_RE.test(context.issuedAt)||!INSTANT_RE.test(context.expiresAt))return refuse('invalid_context');
 const issued=Date.parse(context.issuedAt);
 const expires=Date.parse(context.expiresAt);
 if(!Number.isFinite(issued)||!Number.isFinite(expires))return refuse('invalid_context');
 if(issued-TENANT_CONTEXT_CLOCK_SKEW_MS>now)return refuse('from_future');
 if(expires<=now)return refuse('expired');
 if(expires<=issued||expires-issued>TENANT_CONTEXT_MAX_LIFETIME_SECONDS*1000)return refuse('lifetime_invalid');
 if(!(await consumeNonce(`${siteId}|${context.nonce}`,context.expiresAt)))return refuse('replayed');
 return Object.freeze({ok:true,companyId:context.companyId,siteId,scope:Object.freeze(scope)});
}

/** Checks one site binding (from Central's store) against the site and, when given, the company being asked for.
 * The company returned is always the binding's UUID. The request never supplies it. */
export function resolveSiteBinding({binding,siteId,companyId}={}){
 if(!isSiteId(siteId))return refuse('invalid_site');
 if(!binding)return refuse('missing_mapping');
 if(binding.siteId!==siteId)return refuse('site_mismatch');
 if(binding.status!=='active'||(binding.revokedAt!=null))return refuse('revoked_mapping');
 if(!isCompanyUuid(binding.companyId))return refuse('invalid_mapping');
 if(companyId!==undefined){
  if(isSiteLocalId(companyId))return refuse('site_local_id_not_company');
  if(!isCompanyUuid(companyId))return refuse('invalid_company');
  if(companyId!==binding.companyId)return refuse('company_mismatch');
 }
 return Object.freeze({ok:true,companyId:binding.companyId,siteId});
}

/** The gate an adapter calls for a request from a site. store.findSiteBinding(siteId) returns the binding or null.
 * presentedCompanyId is optional. If it is an integer, it is refused: it can never select a company. */
export async function resolveRequestCompany({store,siteId,presentedCompanyId}={}){
 if(!isSiteId(siteId))return refuse('invalid_site');
 if(presentedCompanyId!==undefined&&isSiteLocalId(presentedCompanyId))return refuse('site_local_id_not_company');
 const binding=await store.findSiteBinding(siteId);
 return resolveSiteBinding({binding,siteId,companyId:presentedCompanyId});
}

/** Decides what a pairing for companyId does to a site's existing binding (lifecycle rules in the contract doc, section 6).
 * 'create': no active binding, so the site is paired fresh. 'rotate': the site is already active for the same company,
 * so the pairing is a re-pair. The name is kept for the pairing log; a re-pair does not change the site secret. Secret
 * rotation is rotateSiteSecret in front-desk-site-lifecycle.mjs.
 * 'company_change_required': the site is bound to another company, so an owner must disconnect it first. */
export function planSiteBinding({existing,companyId}={}){
 if(!isCompanyUuid(companyId))throw new TypeError('invalid Central company id');
 if(!existing||existing.status!=='active')return 'create';
 if(existing.companyId===companyId)return 'rotate';
 return 'company_change_required';
}
