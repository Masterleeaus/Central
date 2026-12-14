/** Front Desk pairing response signer (contract central-pairing/1).
 * Builds the exact body and X-TZFD-* headers that the plugin verifies in
 * TZSEM_Central_Tenant::verify_assertion() (titan-zero-trades-front-desk/titan-zero-scheduling-enquiries-manager/includes/class-tzsem-central-tenant.php).
 * Signature: sha256=<hex> of HMAC-SHA256 over "<timestamp>.<nonce>.<raw body>" with the per-site secret.
 * The caller supplies the eight response fields, including operations. Nothing is defaulted or invented here,
 * except the signing timestamp when the caller does not pass one.
 * Used by front-desk-pairing.mjs. Pure functions: no I/O, no storage. */
import {createHmac,timingSafeEqual} from 'node:crypto';

export const PAIRING_CONTRACT='central-pairing/1';
export const SIGNED_FIELDS=Object.freeze(['contract','site','company_uuid','operations','nonce','issued_at','expires_at','feature_endpoint']);
export const SIGNATURE_HEADERS=Object.freeze({timestamp:'X-TZFD-Timestamp',nonce:'X-TZFD-Nonce',signature:'X-TZFD-Signature'});
/** Plugin limits: TZSEM_Central_Tenant::MIN_SECRET (characters), MAX_BODY_BYTES, MAX_LIFETIME. */
export const MIN_SECRET_LENGTH=32;
export const MAX_BODY_BYTES=8192;
export const MAX_LIFETIME_SECONDS=3600;

const SITE_RE=/^[A-Za-z0-9_.-]{1,64}$/;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID='00000000-0000-0000-0000-000000000000';
const NONCE_RE=/^[0-9a-f]{32}$/;

function requireFields(fields){
  if(fields===null||typeof fields!=='object'||Array.isArray(fields)) throw new TypeError('fields must be an object');
  const keys=Object.keys(fields);
  for(const k of SIGNED_FIELDS){ if(!Object.hasOwn(fields,k)) throw new RangeError(`missing field: ${k}`); }
  for(const k of keys){ if(!SIGNED_FIELDS.includes(k)) throw new RangeError(`unexpected field: ${k}`); }
}

function checkFeatureEndpoint(value){
  if(typeof value!=='string') throw new TypeError('feature_endpoint must be a string');
  let u;
  try{ u=new URL(value); }catch{ throw new RangeError('feature_endpoint is not a URL'); }
  if(u.protocol!=='https:'||u.username||u.password||u.port) throw new RangeError('feature_endpoint must be https with no userinfo or port');
  if(!u.hostname) throw new RangeError('feature_endpoint has no host');
}

/** Validates the eight fields the way the plugin does, so a signed reply is one the plugin will accept. */
export function validatePairingFields(fields){
  requireFields(fields);
  if(fields.contract!==PAIRING_CONTRACT) throw new RangeError('contract must be central-pairing/1');
  if(typeof fields.site!=='string'||!SITE_RE.test(fields.site)) throw new RangeError('site is invalid');
  if(typeof fields.company_uuid!=='string'||!UUID_RE.test(fields.company_uuid)||fields.company_uuid.toLowerCase()===NIL_UUID) throw new RangeError('company_uuid must be a non-nil UUID');
  if(!Array.isArray(fields.operations)||fields.operations.length===0||!fields.operations.every(op=>typeof op==='string')) throw new RangeError('operations must be a non-empty array of strings');
  if(typeof fields.nonce!=='string'||!NONCE_RE.test(fields.nonce)) throw new RangeError('nonce must be 32 lowercase hex characters');
  if(!Number.isSafeInteger(fields.issued_at)||!Number.isSafeInteger(fields.expires_at)) throw new RangeError('issued_at and expires_at must be integers');
  const life=fields.expires_at-fields.issued_at;
  if(life<1||life>MAX_LIFETIME_SECONDS) throw new RangeError('lifetime must be 1 to 3600 seconds');
  checkFeatureEndpoint(fields.feature_endpoint);
}

/** Exact bytes the plugin will verify: the eight fields as compact JSON, in contract order. */
export function encodePairingBody(fields){
  validatePairingFields(fields);
  const ordered={};
  for(const k of SIGNED_FIELDS) ordered[k]=fields[k];
  const body=JSON.stringify(ordered);
  if(Buffer.byteLength(body,'utf8')>MAX_BODY_BYTES) throw new RangeError('body exceeds the plugin limit');
  return body;
}

/** sha256=<hex> over "<timestamp>.<nonce>.<body>", as TZSEM_Central_Tenant::sign() computes it. */
export function signPairingBody({secret,timestamp,nonce,body}){
  if(typeof secret!=='string'||Buffer.byteLength(secret,'utf8')<MIN_SECRET_LENGTH) throw new RangeError('per-site secret must be at least 32 bytes');
  if(!/^[0-9]{1,11}$/.test(String(timestamp))) throw new RangeError('timestamp must be whole seconds');
  if(typeof nonce!=='string'||!NONCE_RE.test(nonce)) throw new RangeError('nonce must be 32 lowercase hex characters');
  const mac=createHmac('sha256',secret).update(`${timestamp}.${nonce}.${body}`,'utf8').digest('hex');
  return `sha256=${mac}`;
}

/**
 * Builds a signed pairing reply.
 * @param {object} args
 * @param {object} args.fields   The eight response fields (operations included, supplied by the caller).
 * @param {string} args.secret   Per-site secret, at least 32 bytes. Never sent in the body or headers.
 * @param {number} [args.timestamp] Signing time in Unix seconds. Defaults to now. The plugin accepts +/-300 s.
 * @returns {{body: string, headers: Record<string,string>}}
 */
export function signFrontDeskPairingResponse({fields,secret,timestamp=Math.floor(Date.now()/1000)}={}){
  const body=encodePairingBody(fields);
  const ts=String(timestamp);
  const nonce=fields.nonce;
  const signature=signPairingBody({secret,timestamp:ts,nonce,body});
  return {
    body,
    headers:{
      [SIGNATURE_HEADERS.timestamp]:ts,
      [SIGNATURE_HEADERS.nonce]:nonce,
      [SIGNATURE_HEADERS.signature]:signature,
    },
  };
}

/* ---- Signed entitlements reply (contract tzfd-entitlements/2, issue #156) and checkout reply (tzfd-checkout/1, #157).
 * Same scheme as the pairing reply: sha256=<hex> HMAC-SHA256 over "<timestamp>.<nonce>.<body>" with the per-site
 * secret, sent as X-TZFD-Timestamp, X-TZFD-Nonce and X-TZFD-Signature. The nonce is the request's own nonce, so a reply
 * answers exactly one request and cannot be replayed to another. */
export const ENTITLEMENTS_CONTRACT_V1='tzfd-entitlements/1';
export const ENTITLEMENTS_CONTRACT_V2='tzfd-entitlements/2';
export const ENTITLEMENTS_V2_FIELDS=Object.freeze(['contract','site','plan_level','nonce','issued_at','expires_at']);
/** A signed entitlements reply is good for at most this long, and never past the paid level's end. */
export const ENTITLEMENTS_LIFETIME_SECONDS=300;
export const CHECKOUT_CONTRACT='tzfd-checkout/1';
export const CHECKOUT_FIELDS=Object.freeze(['contract','site','nonce','issued_at','expires_at','approve_url']);
const ENTITLEMENT_LEVELS=Object.freeze(['free','assistant','agent_team']);
const FRESHNESS_SECONDS=300;

function orderedBody(fields,order){
  if(fields===null||typeof fields!=='object'||Array.isArray(fields)) throw new TypeError('fields must be an object');
  for(const k of order){ if(!Object.hasOwn(fields,k)) throw new RangeError(`missing field: ${k}`); }
  for(const k of Object.keys(fields)){ if(!order.includes(k)) throw new RangeError(`unexpected field: ${k}`); }
  if(typeof fields.site!=='string'||!SITE_RE.test(fields.site)) throw new RangeError('site is invalid');
  if(typeof fields.nonce!=='string'||!NONCE_RE.test(fields.nonce)) throw new RangeError('nonce must be 32 lowercase hex characters');
  if(!Number.isSafeInteger(fields.issued_at)||!Number.isSafeInteger(fields.expires_at)) throw new RangeError('issued_at and expires_at must be integers');
  const ordered={};
  for(const k of order) ordered[k]=fields[k];
  const body=JSON.stringify(ordered);
  if(Buffer.byteLength(body,'utf8')>MAX_BODY_BYTES) throw new RangeError('body exceeds the plugin limit');
  return body;
}

function signed(body,secret,timestamp,nonce){
  const ts=String(timestamp);
  return {body,headers:{[SIGNATURE_HEADERS.timestamp]:ts,[SIGNATURE_HEADERS.nonce]:nonce,
    [SIGNATURE_HEADERS.signature]:signPairingBody({secret,timestamp:ts,nonce,body})}};
}

/** Exact bytes of a tzfd-entitlements/2 reply: the six fields as compact JSON, in contract order. */
export function encodeEntitlementsBody(fields){
  if(fields?.contract!==ENTITLEMENTS_CONTRACT_V2) throw new RangeError('contract must be tzfd-entitlements/2');
  if(!ENTITLEMENT_LEVELS.includes(fields.plan_level)) throw new RangeError('plan_level is invalid');
  const body=orderedBody(fields,ENTITLEMENTS_V2_FIELDS);
  const life=fields.expires_at-fields.issued_at;
  if(life<1||life>ENTITLEMENTS_LIFETIME_SECONDS) throw new RangeError('lifetime must be 1 to 300 seconds');
  return body;
}

/** Builds a signed tzfd-entitlements/2 reply. Returns {body, headers}. */
export function signFrontDeskEntitlementsResponse({fields,secret,timestamp=fields?.issued_at}={}){
  return signed(encodeEntitlementsBody(fields),secret,timestamp,fields.nonce);
}

/** Builds a signed tzfd-checkout/1 reply. approve_url must be an https PayPal address. Returns {body, headers}. */
export function signFrontDeskCheckoutResponse({fields,secret,timestamp=fields?.issued_at}={}){
  if(fields?.contract!==CHECKOUT_CONTRACT) throw new RangeError('contract must be tzfd-checkout/1');
  let u;
  try{ u=new URL(fields.approve_url); }catch{ throw new RangeError('approve_url is not a URL'); }
  if(u.protocol!=='https:'||u.username||u.password||u.port||(u.hostname!=='www.paypal.com'&&u.hostname!=='www.sandbox.paypal.com'))
    throw new RangeError('approve_url must be an https PayPal address');
  const body=orderedBody(fields,CHECKOUT_FIELDS);
  const life=fields.expires_at-fields.issued_at;
  if(life<1||life>MAX_LIFETIME_SECONDS) throw new RangeError('lifetime must be 1 to 3600 seconds');
  return signed(body,secret,timestamp,fields.nonce);
}

const lower=(headers,name)=>{
  if(!headers||typeof headers!=='object')return undefined;
  for(const [k,v] of Object.entries(headers)) if(k.toLowerCase()===name.toLowerCase()) return typeof v==='string'?v:undefined;
  return undefined;
};

/** Reference check of a tzfd-entitlements/2 reply, the steps the plugin should take (tests use it too).
 * Returns {ok:true, planLevel, expiresAt} or {ok:false, reason}. Nothing is trusted before the signature matches.
 * @param {object} args
 * @param {string} args.body       Raw reply body.
 * @param {object} args.headers    Reply headers (any case).
 * @param {string} args.secret     The per-site secret the request was sent with.
 * @param {string} args.site       This site's id.
 * @param {string} args.nonce      The nonce this site sent with the request.
 * @param {number} args.nowSeconds Unix seconds now. */
export function verifyFrontDeskEntitlementsResponse({body,headers,secret,site,nonce,nowSeconds}={}){
  const fail=reason=>({ok:false,reason});
  if(typeof body!=='string'||body===''||Buffer.byteLength(body,'utf8')>MAX_BODY_BYTES) return fail('body');
  const ts=lower(headers,SIGNATURE_HEADERS.timestamp);
  const sig=lower(headers,SIGNATURE_HEADERS.signature);
  if(lower(headers,SIGNATURE_HEADERS.nonce)!==nonce||typeof nonce!=='string'||!NONCE_RE.test(nonce)) return fail('nonce');
  if(typeof ts!=='string'||!/^[0-9]{1,11}$/.test(ts)||typeof sig!=='string'||!/^sha256=[0-9a-f]{64}$/.test(sig)) return fail('headers');
  let expected;
  try{ expected=signPairingBody({secret,timestamp:ts,nonce,body}); }catch{ return fail('secret'); }
  if(!timingSafeEqual(Buffer.from(expected),Buffer.from(sig))) return fail('signature');
  if(!Number.isSafeInteger(nowSeconds)||Math.abs(Number(ts)-nowSeconds)>FRESHNESS_SECONDS) return fail('stale');
  let data;
  try{ data=JSON.parse(body); }catch{ return fail('body'); }
  if(!data||typeof data!=='object'||Array.isArray(data)) return fail('body');
  const keys=Object.keys(data);
  if(keys.length!==ENTITLEMENTS_V2_FIELDS.length||!ENTITLEMENTS_V2_FIELDS.every(k=>keys.includes(k))) return fail('fields');
  if(data.contract!==ENTITLEMENTS_CONTRACT_V2) return fail('contract');
  if(data.site!==site) return fail('site');
  if(data.nonce!==nonce) return fail('nonce');
  if(!ENTITLEMENT_LEVELS.includes(data.plan_level)) return fail('plan_level');
  if(!Number.isSafeInteger(data.issued_at)||!Number.isSafeInteger(data.expires_at)) return fail('times');
  const life=data.expires_at-data.issued_at;
  if(life<1||life>ENTITLEMENTS_LIFETIME_SECONDS) return fail('times');
  if(data.issued_at>nowSeconds+FRESHNESS_SECONDS) return fail('times');
  if(!(data.expires_at>nowSeconds)) return fail('expired');
  return {ok:true,planLevel:data.plan_level,expiresAt:data.expires_at};
}
