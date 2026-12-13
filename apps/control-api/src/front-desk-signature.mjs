/** Front Desk pairing response signer (contract central-pairing/1).
 * Builds the exact body and X-TZFD-* headers that the plugin verifies in
 * TZSEM_Central_Tenant::verify_assertion() (titan-zero-trades-front-desk/titan-zero-scheduling-enquiries-manager/includes/class-tzsem-central-tenant.php).
 * Signature: sha256=<hex> of HMAC-SHA256 over "<timestamp>.<nonce>.<raw body>" with the per-site secret.
 * The caller supplies the eight response fields, including operations. Nothing is defaulted or invented here,
 * except the signing timestamp when the caller does not pass one.
 * Not mounted by server.mjs. Pure function: no I/O, no storage. */
import {createHmac} from 'node:crypto';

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
