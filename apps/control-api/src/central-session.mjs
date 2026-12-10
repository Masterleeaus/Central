/**
 * Central-owned opaque browser sessions. This is not an OIDC token or product
 * session; the caller must complete verified OIDC authentication and company
 * selection before issuing one. A durable, atomic session store is required.
 */
import {randomBytes} from 'node:crypto';
import { digest } from './shared-helpers.mjs';

export const CENTRAL_COOKIE='__Host-titan-central';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const SUBJECT=/^[^\s\x00-\x1f\x7f]{1,256}$/u;
const MAX_AGE=8*60*60;
export const sessionCookie=(token,maxAge=MAX_AGE)=>{
  if(token!==''&&!TOKEN.test(token))throw new TypeError('invalid opaque session token');
  if(!Number.isSafeInteger(maxAge)||maxAge<0||maxAge>MAX_AGE)throw new TypeError('invalid session lifetime');
  return `${CENTRAL_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
};
export const clearSessionCookie=()=>sessionCookie('',0);

/** Reject duplicate cookies, oversized headers, malformed values, and
 * ambiguous cookie pairs. Never read a domain-scoped product cookie. */
export function readSessionCookie(req){
  const raw=req?.headers?.cookie;
  if(typeof raw!=='string'||raw.length>8192)return null;
  let found=null;
  for(const entry of raw.split(';')){
    const part=entry.trim();
    const idx=part.indexOf('=');
    if(idx<1)continue;
    if(part.slice(0,idx)!==CENTRAL_COOKIE)continue;
    if(found!==null)return null;
    const token=part.slice(idx+1);
    if(!TOKEN.test(token))return null;
    found=token;
  }
  return found;
}
const validIdentity=x=>typeof x==='string'&&SUBJECT.test(x);
const SEALED_MAX=32768;
const validSealed=x=>x===null||(typeof x==='string'&&x.length>=1&&x.length<=SEALED_MAX);
const validCompany=x=>typeof x==='string'&&UUID.test(x);
const safeRecord=(record,now)=>{
  if(!record||!validIdentity(record.identityId)||!validCompany(record.companyId)||
    !Number.isSafeInteger(record.expiresAt)||record.expiresAt<=now||
    record.expiresAt>now+MAX_AGE*1000||record.revoked===true||!validSealed(record.sealedIdToken??null))return null;
  return {identityId:record.identityId,companyId:record.companyId,sealedIdToken:record.sealedIdToken??null};
};
/**
 * Store contract:
 * insert({digest,identityId,companyId,expiresAt,sealedIdToken}) atomic, unique digest;
 * find(digest) reads authoritative expiry/revocation (not cached in browser);
 * delete(digest) idempotent, including from competing workers;
 * listOrganisations(logtoSubject) returns the live company ids for one subject (global logout, issue #6).
 * Backed by durable shared storage when deployed.
 *
 * idTokenVault (optional, issue #6): when present, issue() seals the sign-in ID token to the new session
 * digest and subject, so global logout can send id_token_hint. Without a vault, no ID token is stored.
 */
export function createCentralSessionManager({store,clock=()=>Date.now(),random=()=>randomBytes(32).toString('base64url'),idTokenVault=null}={}){
  if(!store||typeof store.insert!=='function'||typeof store.find!=='function'||typeof store.delete!=='function'||typeof clock!=='function'||typeof random!=='function')throw new TypeError('durable session store required');
  if(idTokenVault!==null&&(typeof idTokenVault.seal!=='function'||typeof idTokenVault.open!=='function'))throw new TypeError('invalid id token vault');
  // Seals only when a vault is configured and an ID token is supplied; otherwise the session has no sealed token.
  const sealFor=(sessionDigest,identityId,idToken)=>(idTokenVault&&typeof idToken==='string')
    ?idTokenVault.seal({idToken,sessionId:sessionDigest,subject:identityId}):null;
  return Object.freeze({
    async issue({identityId,companyId,idToken}){
      if(!validIdentity(identityId)||!validCompany(companyId))throw new TypeError('verified identity and company required');
      const token=random();
      if(!TOKEN.test(token))throw new TypeError('invalid token generator');
      const expiresAt=clock()+MAX_AGE*1000;
      const d=digest(token);
      await store.insert({digest:d,identityId,companyId,expiresAt,sealedIdToken:sealFor(d,identityId,idToken)});
      return {cookie:sessionCookie(token),expiresAt};
    },
    /** Logout-only view of the caller's session: sessionId is the token digest (never the bearer token). */
    async loadLogoutSession(req){
      const token=readSessionCookie(req);
      if(!token)return null;
      const d=digest(token);
      const record=safeRecord(await store.find(d),clock());
      if(!record||record.sealedIdToken===null)return null;
      if(!idTokenVault)return null;
      return {sessionId:d,logtoSubject:record.identityId,companyId:record.companyId,sealedIdToken:record.sealedIdToken};
    },
    /** Live company ids for one subject across every browser. Empty when the store cannot list them. */
    async companiesFor(identityId){
      if(!validIdentity(identityId))throw new TypeError('verified identity required');
      if(typeof store.listOrganisations!=='function')throw new TypeError('session store cannot list companies');
      const ids=await store.listOrganisations(identityId);
      if(!Array.isArray(ids)||!ids.every(validCompany))throw new Error('invalid company list');
      return [...new Set(ids.map(x=>x.toLowerCase()))];
    },
    /** Global logout (issue #6): revokes every Central browser row for the subject, in any browser. Fails closed. */
    async revokeSubjectSessions(identityId){
      if(!validIdentity(identityId))throw new TypeError('verified identity required');
      if(typeof store.deleteForSubject!=='function')throw new TypeError('session store cannot revoke by subject');
      const removed=await store.deleteForSubject(identityId);
      if(!Number.isSafeInteger(removed)||removed<0)throw new Error('subject revocation not confirmed');
      return removed;
    },
    async resolve(req){
      const token=readSessionCookie(req);
      if(!token)return null;
      const now=clock();
      const record=await store.find(digest(token));
      const safe=safeRecord(record,now);
      return safe?{identityId:safe.identityId,companyId:safe.companyId}:null;
    },
    async revoke(req){
      const token=readSessionCookie(req);
      if(token)await store.delete(digest(token));
      return clearSessionCookie();
    },
    /** Company switching rotates the token; never edits old session in place.
     * A failed old-session revocation fails the operation; caller must not send
     * the replacement cookie. The unissued replacement must also be revoked. */
    async rotate(req,{identityId,companyId}){
      const old=readSessionCookie(req);
      if(!old)throw new Error('session required');
      if(!validIdentity(identityId)||!validCompany(companyId))throw new TypeError('verified identity and company required');
      const existing=safeRecord(await store.find(digest(old)),clock());
      if(!existing||existing.identityId!==identityId)throw new Error('session not authorised');
      if(existing.companyId.toLowerCase()===companyId.toLowerCase())throw new Error('company switch must change company');
      const next=random();
      if(!TOKEN.test(next)||next===old)throw new TypeError('invalid replacement token');
      const expiresAt=clock()+MAX_AGE*1000;
      const nextDigest=digest(next);
      // Re-seal the ID token to the replacement digest; the old sealed value is bound to the old session.
      let sealedIdToken=null;
      if(existing.sealedIdToken!==null){
        if(!idTokenVault)throw new Error('id token vault required for rotation');
        const idToken=idTokenVault.open({sealed:existing.sealedIdToken,sessionId:digest(old),subject:identityId});
        sealedIdToken=idTokenVault.seal({idToken,sessionId:nextDigest,subject:identityId});
      }
      await store.insert({digest:nextDigest,identityId,companyId,expiresAt,sealedIdToken});
      try {
        const deleted=await store.delete(digest(old));
        if(deleted!==true)throw new Error('previous session already consumed');
      } catch(error){
        try {await store.delete(nextDigest);}catch{/* fail closed; do not send new cookie */}
        throw error;
      }
      return {cookie:sessionCookie(next),expiresAt};
    }
  });
}
