// Async privacy ledger (issue #158). No database needed for the main tests: they use the in-memory store, a delayed
// async store and a fake pool for the Postgres adapter. The Postgres round trip runs only with
// PRIVACY_LEDGER_TEST_DATABASE_URL set (migration 0034 applied, titan.organisations present).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createPrivacyLedger,createMemoryStore,verifyReceipt,PRIVACY_PRODUCTS} from '../src/privacy-ledger.mjs';
import {createAsyncPrivacyLedger} from '../src/privacy-ledger-async.mjs';
import {createPrivacyPgStore} from '../src/privacy-ledger-pg.mjs';

const SECRET='r'.repeat(40);
const ORG='org-1',OTHER='org-2';
const CLOCK=()=>'2026-03-01T00:00:00.000Z';
const providers={'example-ai':{purposes:['third_party_ai'],regions:['eu-west-1'],disclosureVersion:'2026-01'},
 'example-voice':{purposes:['telephony'],regions:['eu-west-1','us-east-1'],disclosureVersion:'2026-02'}};
const owner={subject:'usr_owner',role:'owner',scopes:['consent:manage','data:export','data:erase']};
const admin={subject:'usr_admin',role:'admin',scopes:['consent:manage','data:export','data:erase']};
const consentOnlyAdmin={subject:'usr_admin2',role:'admin',scopes:['consent:manage']};
const member={subject:'usr_member',role:'member',scopes:['consent:manage','data:export']};
const asyncLedger=(over={})=>createAsyncPrivacyLedger({secret:SECRET,providers,clock:CLOCK,...over});
const syncLedger=(over={})=>createPrivacyLedger({secret:SECRET,providers,clock:CLOCK,...over});
const grant=(l,over={})=>l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',
 action:'grant',region:'eu-west-1',disclosureVersion:'2026-01',actor:admin,...over});

/** A store whose calls resolve later, so any missing await shows up as a wrong result. */
function delayedStore() {
  const inner=createMemoryStore();
  const wait=()=>new Promise((r)=>setTimeout(r,2));
  return {
    async append(entry){await wait();return inner.append(entry);},
    async list(organisationId){await wait();return inner.list(organisationId);},
  };
}

/** Minimal fake of the pg Pool used by createPrivacyPgStore. It answers the three statements the adapter sends. */
function fakePool() {
  const rows=[];
  const runQuery=async(sql,params=[])=>{
    if(/^\s*INSERT/.test(sql)){rows.push({seq:rows.length+1,organisation_id:params[0],entry:JSON.parse(params[7])});return {rows:[]};}
    if(/count\(\*\)/.test(sql))return {rows:[{n:rows.length}]};
    if(/^\s*SELECT entry/.test(sql))return {rows:rows.filter((r)=>r.organisation_id===params[0]).map((r)=>({entry:r.entry}))};
    return {rows:[]};
  };
  return {
    rows,
    async query(sql,params){return runQuery(sql,params);},
    async connect(){return {query:(sql,params)=>runQuery(sql,params),release(){}};},
  };
}

test('the async ledger returns the same results and stored entries as the sync ledger for one scenario',async()=>{
 const s=syncLedger({store:createMemoryStore()}), a=asyncLedger({store:createMemoryStore()});
 const run=async(l)=>{
  const out=[];
  out.push(await l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',action:'grant',region:'eu-west-1',disclosureVersion:'2026-01',actor:admin}));
  out.push(await l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',action:'grant',region:'ap-south-1',disclosureVersion:'2026-01',actor:admin}));
  out.push(await l.decideIngestion({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',environment:'staging'}));
  out.push(await l.decideIngestion({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',environment:'production'}));
  out.push(await l.requestDataAction({organisationId:ORG,requestId:'req-1',kind:'erase',scope:'site',siteId:'site-1',actor:admin}));
  out.push(await l.requestDataAction({organisationId:ORG,requestId:'req-1',kind:'erase',scope:'site',siteId:'site-1',actor:admin}));
  out.push(await l.recordSubrequest({organisationId:ORG,requestId:'req-1',product:'sorted',outcome:'failed'}));
  out.push(await l.recordSubrequest({organisationId:ORG,requestId:'req-1',product:'toString',outcome:'done'}));
  out.push(await l.requestDataAction({organisationId:ORG,requestId:'req-2',kind:'erase',scope:'company',actor:admin}));
  out.push(await l.getRequest({organisationId:ORG,requestId:'req-1'}));
  out.push(await l.getRequest({organisationId:OTHER,requestId:'req-1'}));
  out.push(await l.exceptions(ORG));
  out.push(await l.store.list(ORG));
  return out;
 };
 const fromSync=await run(s), fromAsync=await run(a);
 assert.deepEqual(fromAsync,fromSync);
});

test('the async ledger accepts a store that answers later, and reads back what it wrote',async()=>{
 const l=asyncLedger({store:delayedStore(),productionAttested:true});
 const at={organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',environment:'production'};
 assert.equal((await l.decideIngestion(at)).reason,'consent_missing');
 assert.equal((await grant(l)).ok,true);
 assert.equal((await l.decideIngestion(at)).allowed,true);
 await l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',action:'withdraw',actor:admin});
 assert.deepEqual(await l.decideIngestion(at),{allowed:false,reason:'consent_withdrawn'});
 const entries=await l.store.list(ORG);
 assert.equal(entries.length,2);
 assert.equal(entries.every((e)=>verifyReceipt(SECRET,e)),true);
});

test('a consent receipt from the async ledger verifies under the same secret',async()=>{
 const l=asyncLedger();
 const out=await grant(l);
 assert.equal(out.ok,true);
 const [entry]=await l.store.list(ORG);
 assert.equal(entry.receipt,out.receipt);
 assert.equal(verifyReceipt(SECRET,entry),true);
 assert.equal(verifyReceipt('x'.repeat(40),entry),false);
});

test('a grant is refused for an unregistered provider, an undisclosed region or an outdated disclosure',async()=>{
 const l=asyncLedger();
 assert.deepEqual(await grant(l,{provider:'unknown'}),{ok:false,reason:'provider_not_registered'});
 assert.deepEqual(await grant(l,{region:'ap-south-1'}),{ok:false,reason:'region_not_disclosed'});
 assert.deepEqual(await grant(l,{disclosureVersion:'2025-09'}),{ok:false,reason:'disclosure_outdated'});
 assert.deepEqual(await grant(l,{purpose:'telephony'}),{ok:false,reason:'provider_not_registered'});
 assert.deepEqual(await grant(l,{provider:'constructor'}),{ok:false,reason:'provider_not_registered'});
 assert.equal((await l.store.list(ORG)).length,0);
});

test('a member or a non-admin role cannot change consent, and a missing scope is refused',async()=>{
 const l=asyncLedger();
 assert.deepEqual(await grant(l,{actor:member}),{ok:false,reason:'insufficient_role'});
 assert.deepEqual(await grant(l,{actor:{subject:'x',role:'manager',scopes:['consent:manage']}}),{ok:false,reason:'insufficient_role'});
 assert.deepEqual(await grant(l,{actor:{subject:'x',role:'owner',scopes:[]}}),{ok:false,reason:'missing_scope'});
 assert.equal((await l.store.list(ORG)).length,0);
});

test('an admin without a data scope cannot open an erasure request',async()=>{
 const l=asyncLedger();
 assert.deepEqual(await l.requestDataAction({organisationId:ORG,requestId:'req-7',kind:'erase',scope:'site',siteId:'site-1',actor:consentOnlyAdmin}),{ok:false,reason:'missing_scope'});
});

test('production ingestion is refused until the release gate is attested, even with consent',async()=>{
 const l=asyncLedger();
 await grant(l);
 const at={organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai'};
 assert.equal((await l.decideIngestion({...at,environment:'production'})).reason,'production_not_attested');
 assert.equal((await l.decideIngestion({...at,environment:'staging'})).allowed,true);
});

test('a site erasure fans out to every product and completes only when each one is done',async()=>{
 const l=asyncLedger();
 const out=await l.requestDataAction({organisationId:ORG,requestId:'req-1',kind:'erase',scope:'site',siteId:'site-1',actor:admin});
 assert.equal(out.ok,true);
 assert.deepEqual(Object.keys((await l.getRequest({organisationId:ORG,requestId:'req-1'})).subrequests).sort(),[...PRIVACY_PRODUCTS].sort());
 for(const p of PRIVACY_PRODUCTS.slice(0,-1))assert.equal((await l.recordSubrequest({organisationId:ORG,requestId:'req-1',product:p,outcome:'done'})).status,'open');
 assert.equal((await l.recordSubrequest({organisationId:ORG,requestId:'req-1',product:PRIVACY_PRODUCTS.at(-1),outcome:'done'})).status,'complete');
});

test('a failed product keeps the request open and writes an exception record',async()=>{
 const l=asyncLedger();
 await l.requestDataAction({organisationId:ORG,requestId:'req-2',kind:'export',scope:'site',siteId:'site-1',actor:admin});
 assert.equal((await l.recordSubrequest({organisationId:ORG,requestId:'req-2',product:'sorted',outcome:'failed'})).status,'open');
 assert.deepEqual((await l.exceptions(ORG)).map(e=>[e.requestId,e.product]),[['req-2','sorted']]);
 assert.equal((await l.getRequest({organisationId:ORG,requestId:'req-2'})).status,'open');
});

test('company-wide erasure needs the owner role; an admin is refused',async()=>{
 const l=asyncLedger();
 assert.deepEqual(await l.requestDataAction({organisationId:ORG,requestId:'req-3',kind:'erase',scope:'company',actor:admin}),{ok:false,reason:'insufficient_role'});
 assert.equal((await l.requestDataAction({organisationId:ORG,requestId:'req-3',kind:'erase',scope:'company',actor:owner})).ok,true);
});

test('a request is tenant-scoped: another organisation cannot read or update it',async()=>{
 const l=asyncLedger();
 await l.requestDataAction({organisationId:ORG,requestId:'req-4',kind:'export',scope:'site',siteId:'site-1',actor:admin});
 assert.equal(await l.getRequest({organisationId:OTHER,requestId:'req-4'}),null);
 assert.deepEqual(await l.recordSubrequest({organisationId:OTHER,requestId:'req-4',product:'sorted',outcome:'done'}),{ok:false,reason:'not_found'});
 assert.equal((await l.store.list(OTHER)).length,0);
});

test('invalid products, duplicate ids and unknown purposes are rejected',async()=>{
 const l=asyncLedger();
 assert.equal((await l.requestDataAction({organisationId:ORG,requestId:'req-5',kind:'export',scope:'site',siteId:'site-1',actor:admin,products:['crm']})).reason,'invalid_products');
 assert.equal((await l.requestDataAction({organisationId:ORG,requestId:'req-6',kind:'export',scope:'site',siteId:'site-1',actor:admin})).ok,true);
 assert.equal((await l.requestDataAction({organisationId:ORG,requestId:'req-6',kind:'export',scope:'site',siteId:'site-1',actor:admin})).reason,'duplicate_request');
 assert.equal((await l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'advertising',action:'grant',actor:admin})).reason,'invalid_consent');
});

test('the async ledger refuses a short receipt secret and a malformed provider registry at construction',()=>{
 assert.throws(()=>createAsyncPrivacyLedger({secret:'short'}),/at least 32/);
 assert.throws(()=>createAsyncPrivacyLedger({secret:SECRET,providers:{'bad name':{purposes:[],regions:[],disclosureVersion:'1'}}}),/invalid provider/);
 assert.throws(()=>createAsyncPrivacyLedger({secret:SECRET,providers:{p:{purposes:['advertising'],regions:[],disclosureVersion:'1'}}}),/unknown purpose/);
});

test('the Postgres adapter, through the async ledger and a fake pool, round trips signed entries tenant by tenant',async()=>{
 const pool=fakePool();
 const orgUuid=randomUUID(),otherUuid=randomUUID();
 const l=asyncLedger({store:createPrivacyPgStore(pool)});
 const base={siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',region:'eu-west-1',disclosureVersion:'2026-01',actor:admin};
 assert.equal((await l.recordConsent({...base,organisationId:orgUuid,action:'grant'})).ok,true);
 assert.equal((await l.recordConsent({...base,organisationId:orgUuid,action:'withdraw',region:null,disclosureVersion:null})).ok,true);
 const back=await l.store.list(orgUuid);
 assert.equal(back.length,2);
 assert.equal(back.every((e)=>verifyReceipt(SECRET,e)),true);
 assert.deepEqual(await l.store.list(otherUuid),[]);
 assert.deepEqual(await l.decideIngestion({organisationId:orgUuid,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',environment:'staging'}),
   {allowed:false,reason:'consent_withdrawn'});
});

const URL_=process.env.PRIVACY_LEDGER_TEST_DATABASE_URL;
test('the async ledger writes to and reads from the real Postgres table',{skip:URL_?false:'PRIVACY_LEDGER_TEST_DATABASE_URL not set'},async()=>{
 const {default:pg}=await import('pg');
 const pool=new pg.Pool({connectionString:URL_});
 try{
  const org=randomUUID();
  await pool.query("INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ($1, $2, 'active')",[org,`pla-${org}`]);
  const l=asyncLedger({store:createPrivacyPgStore(pool)});
  assert.equal((await grant(l,{organisationId:org})).ok,true);
  const [entry]=await l.store.list(org);
  assert.equal(entry.kind,'consent');
  assert.equal(verifyReceipt(SECRET,entry),true);
 }finally{
  await pool.end();
 }
});
