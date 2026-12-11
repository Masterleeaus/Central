// Pins the request fields Central accepts and the response fields Central returns on
// POST /v1/integrations/academy/decision, with the Skilled client rule (Skilled HEAD b0a883d,
// apps/backend/src/modules/auth/central-decision-transport.ts) copied for comparison.
// Loopback only, fixture bearer, injected decision function. No live credential.
import test from 'node:test';
import assert from 'node:assert/strict';
import {call,valid,token,issuer,subject,requestId,decision} from './service-decision-harness.mjs';

const REQUEST_FIELDS=['applicationId','issuer','organisationId','requestId','subject'];
const ENVELOPE_FIELDS=['decision','issuer','requestId','subject'];
const DECISION_FIELDS=['allowed','applicationId','entitlementRevision','expiresAt','linkRevision','localAccountId',
 'localUserId','membershipRevision','organisationId'];
const EXPIRES=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function counted(){
 let n=0;
 return {decide:async()=>{n++;return {...decision}},count:()=>n};
}

test('request: exactly the five contract fields are accepted',async()=>{
 assert.deepEqual(Object.keys(valid).sort(),REQUEST_FIELDS);
 const r=await call();
 assert.equal(r.status,200);
});

test('request: any extra field is refused with 400 before a decision is made',async()=>{
 for(const extra of [{email:'a@example.test'},{role:'admin'},{company:'x'},{organisationSlug:'x'}]){
  const c=counted();
  const r=await call({body:{...valid,...extra},decide:c.decide});
  assert.equal(r.status,400,JSON.stringify(extra));
  assert.deepEqual(r.body,{error:'invalid_request'});
  assert.equal(c.count(),0);
 }
});

test('request: each missing field is refused with 400',async()=>{
 for(const field of REQUEST_FIELDS){
  const body={...valid};delete body[field];
  const c=counted();
  const r=await call({body,decide:c.decide});
  assert.equal(r.status,400,field);
  assert.equal(c.count(),0,field);
 }
});

test('request: applicationId must be exactly academy, issuer exactly the configured issuer',async()=>{
 assert.equal((await call({body:{...valid,applicationId:'desk'}})).status,400);
 assert.equal((await call({body:{...valid,applicationId:'Academy'}})).status,400);
 assert.equal((await call({body:{...valid,issuer:'https://other.example.test'}})).status,400);
});

test('request: organisationId must be a Central internal UUID (lowercase or uppercase hex)',async()=>{
 assert.equal((await call({body:{...valid,organisationId:'logto-org-0001'}})).status,400);
 assert.equal((await call({body:{...valid,organisationId:'00000000-0000-4000-8000-00000000000'}})).status,400);
 assert.equal((await call({body:{...valid,organisationId:'00000000-0000-4000-8000-00000000000G'}})).status,400);
 assert.equal((await call({body:{...valid,organisationId:'00000000-0000-4000-8000-000000000001'.toUpperCase()}})).status,200);
});

test('request: requestId is 32 to 128 characters of [A-Za-z0-9_-]',async()=>{
 assert.equal((await call({body:{...valid,requestId:'b'.repeat(31)}})).status,400);
 assert.equal((await call({body:{...valid,requestId:'b'.repeat(32)}})).status,200);
 assert.equal((await call({body:{...valid,requestId:'b'.repeat(128)}})).status,200);
 assert.equal((await call({body:{...valid,requestId:'b'.repeat(129)}})).status,400);
 assert.equal((await call({body:{...valid,requestId:'b'.repeat(31)+'+'}})).status,400);
});

test('request: subject must match [A-Za-z0-9:_-]{1,200}',async()=>{
 assert.equal((await call({body:{...valid,subject:'has space'}})).status,400);
 assert.equal((await call({body:{...valid,subject:''}})).status,400);
});

test('request: non-JSON content type and oversized bodies are refused with 400',async()=>{
 assert.equal((await call({headers:{'content-type':'text/plain'}})).status,400);
 assert.equal((await call({body:JSON.stringify({...valid,pad:'x'.repeat(3000)})})).status,400);
});

test('response: 200 envelope carries exactly issuer, subject, requestId and decision, echoing the request',async()=>{
 const r=await call();
 assert.equal(r.status,200);
 assert.deepEqual(Object.keys(r.body).sort(),ENVELOPE_FIELDS);
 assert.equal(r.body.issuer,issuer);
 assert.equal(r.body.subject,subject);
 assert.equal(r.body.requestId,requestId);
});

test('response: decision carries exactly the eight trusted fields plus expiresAt',async()=>{
 const r=await call();
 assert.deepEqual(Object.keys(r.body.decision).sort(),DECISION_FIELDS);
 assert.equal(r.body.decision.allowed,true);
 assert.equal(r.body.decision.applicationId,'academy');
 for(const k of ['membershipRevision','entitlementRevision','linkRevision']){
  assert.ok(Number.isSafeInteger(r.body.decision[k])&&r.body.decision[k]>=0,k);
 }
});

test('response: decision.organisationId is the Logto organisation ID, not the Central UUID sent in the request',async()=>{
 const r=await call();
 assert.equal(r.body.decision.organisationId,decision.organisationId);
 assert.notEqual(r.body.decision.organisationId,valid.organisationId);
});

test('response: expiresAt is millisecond RFC 3339 UTC, exactly 300 seconds after issue',async()=>{
 const issuedAt=Date.parse('2026-12-11T00:00:00.000Z');
 const r=await call({clock:()=>issuedAt});
 assert.match(r.body.decision.expiresAt,EXPIRES);
 assert.equal(r.body.decision.expiresAt,'2026-12-11T00:05:00.000Z');
});

test('response: headers are application/json; charset=utf-8 with no-store and nosniff',async()=>{
 const r=await call();
 assert.equal(r.headers.get('content-type'),'application/json; charset=utf-8');
 assert.equal(r.headers.get('cache-control'),'no-store');
 assert.equal(r.headers.get('x-content-type-options'),'nosniff');
});

test('status codes: 400 invalid_request, 401 unauthenticated, 403 account_not_authorised, 503 decision_unavailable',async()=>{
 const bad=await call({body:{...valid,extra:1}});
 assert.equal(bad.status,400);
 assert.deepEqual(bad.body,{error:'invalid_request'});
 const unauth=await call({auth:'Bearer '+'x'.repeat(40)});
 assert.equal(unauth.status,401);
 assert.deepEqual(unauth.body,{error:'unauthenticated'});
 const denied=await call({decide:async()=>null});
 assert.equal(denied.status,403);
 assert.deepEqual(denied.body,{error:'account_not_authorised'});
 const down=await call({decide:async()=>{throw new Error('db down')}});
 assert.equal(down.status,503);
 assert.deepEqual(down.body,{error:'decision_unavailable'});
});

test('status codes: GET is 405, a wrong path is not claimed (404), a query string is 400',async()=>{
 const get=await call({method:'GET'});
 assert.equal(get.status,405);
 assert.deepEqual(get.body,{error:'method_not_allowed'});
 const wrong=await call({url:'/internal/academy/access-decision'});
 assert.equal(wrong.status,404);
 const query=await call({url:'/v1/integrations/academy/decision?x=1'});
 assert.equal(query.status,400);
 assert.deepEqual(query.body,{error:'invalid_request'});
});

test('bearer: characters outside [A-Za-z0-9_.-] are refused with 401 before any decision',async()=>{
 let n=0;
 const decide=async()=>{n++;return {...decision}};
 const plus='Bearer '+token.slice(0,-1)+'+';
 const r=await call({auth:plus,decide});
 assert.equal(r.status,401);
 assert.equal(n,0);
});

// Skilled HEAD rules, copied from central-decision-transport.ts for comparison only.
const skilledOrgUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const skilledHeadRefusesOrg=(body,requestedUuid)=>body.decision.organisationId.toLowerCase()!==requestedUuid.toLowerCase();

test('gap: Skilled HEAD refuses a Central allow because decision.organisationId is the Logto ID (Skilled must change)',async()=>{
 const r=await call();
 assert.equal(r.status,200);
 assert.ok(skilledOrgUuid.test(valid.organisationId));
 assert.equal(skilledHeadRefusesOrg(r.body,valid.organisationId),true);
});

test('gap: Skilled HEAD bearer check accepts "+" in the token, Central refuses it (Skilled must change)',async()=>{
 const skilledHeadBearerOk=t=>t.length>=32&&t.length<=1024&&!/[\r\n]/.test(t);
 const t='a'.repeat(31)+'+'+'b'.repeat(8);
 assert.equal(skilledHeadBearerOk(t),true);
 assert.equal((await call({auth:'Bearer '+t})).status,401);
});
