// Cross-product privacy ledger (issue #158). Pure code with an in-memory store; no database, no legal determination.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createPrivacyLedger,createMemoryStore,verifyReceipt,PRIVACY_PRODUCTS} from '../src/privacy-ledger.mjs';

const SECRET='r'.repeat(40);
const ORG='org-1',OTHER='org-2';
const providers={'example-ai':{purposes:['third_party_ai'],regions:['eu-west-1'],disclosureVersion:'2026-01'},
 'example-voice':{purposes:['telephony'],regions:['eu-west-1','us-east-1'],disclosureVersion:'2026-02'}};
const owner={subject:'usr_owner',role:'owner',scopes:['consent:manage','data:export','data:erase']};
const admin={subject:'usr_admin',role:'admin',scopes:['consent:manage','data:export','data:erase']};
const consentOnlyAdmin={subject:'usr_admin2',role:'admin',scopes:['consent:manage']};
const member={subject:'usr_member',role:'member',scopes:['consent:manage','data:export']};
const ledger=(over={})=>createPrivacyLedger({secret:SECRET,providers,clock:()=>'2026-03-01T00:00:00.000Z',...over});
const grant=(l,over={})=>l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',
 action:'grant',region:'eu-west-1',disclosureVersion:'2026-01',actor:admin,...over});

test('a registered provider, a disclosed region and the current version are recorded with a receipt',()=>{
 const l=ledger();const out=grant(l);
 assert.equal(out.ok,true);
 const [entry]=l.store.list(ORG);
 assert.equal(entry.kind,'consent');assert.equal(entry.region,'eu-west-1');assert.equal(entry.actorSubject,'usr_admin');
 assert.equal(verifyReceipt(SECRET,entry),true);
 assert.equal(verifyReceipt('x'.repeat(40),entry),false);
});

test('a grant is refused for an unregistered provider, an undisclosed region or an outdated disclosure',()=>{
 const l=ledger();
 assert.deepEqual(grant(l,{provider:'unknown'}),{ok:false,reason:'provider_not_registered'});
 assert.deepEqual(grant(l,{region:'ap-south-1'}),{ok:false,reason:'region_not_disclosed'});
 assert.deepEqual(grant(l,{disclosureVersion:'2025-09'}),{ok:false,reason:'disclosure_outdated'});
 assert.deepEqual(grant(l,{purpose:'telephony'}),{ok:false,reason:'provider_not_registered'});
 assert.equal(l.store.list(ORG).length,0);
});

test('a member without the consent scope or a non-admin role cannot change consent',()=>{
 const l=ledger();
 assert.deepEqual(grant(l,{actor:member}),{ok:false,reason:'insufficient_role'});
 assert.deepEqual(grant(l,{actor:{subject:'x',role:'manager',scopes:['consent:manage']}}),{ok:false,reason:'insufficient_role'});
 assert.deepEqual(grant(l,{actor:{subject:'x',role:'owner',scopes:[]}}),{ok:false,reason:'missing_scope'});
 assert.equal(l.store.list(ORG).length,0);
});

test('an admin without a data scope cannot open an erasure request',()=>{
 const l=ledger();
 assert.deepEqual(l.requestDataAction({organisationId:ORG,requestId:'req-7',kind:'erase',scope:'site',siteId:'site-1',actor:consentOnlyAdmin}),{ok:false,reason:'missing_scope'});
});

test('ingestion is allowed only with a current grant, and a withdrawal stops the next step',()=>{
 const l=ledger({productionAttested:true});
 const at={organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',environment:'production'};
 assert.equal(l.decideIngestion(at).reason,'consent_missing');
 grant(l);
 assert.equal(l.decideIngestion(at).allowed,true);
 // Agent run in progress: the step before withdrawal passed, the step after must not.
 assert.equal(l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',action:'withdraw',actor:admin}).ok,true);
 assert.deepEqual(l.decideIngestion(at),{allowed:false,reason:'consent_withdrawn'});
});

test('a grant made under an old disclosure no longer allows ingestion after the provider updates it',()=>{
 const registry={...providers};
 const l=createPrivacyLedger({secret:SECRET,providers:registry});
 grant(l);
 registry['example-ai']={...registry['example-ai'],disclosureVersion:'2026-06'};
 // The ledger reads the registry it was built with, so the change is only visible to a new ledger instance.
 const l2=createPrivacyLedger({secret:SECRET,providers:registry,store:l.store});
 assert.equal(l2.decideIngestion({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai',environment:'staging'}).reason,'disclosure_outdated');
});

test('production ingestion is refused until the release gate is attested, even with consent',()=>{
 const l=ledger();
 grant(l);
 const at={organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'third_party_ai',provider:'example-ai'};
 assert.equal(l.decideIngestion({...at,environment:'production'}).reason,'production_not_attested');
 assert.equal(l.decideIngestion({...at,environment:'staging'}).allowed,true);
});

test('a site erasure fans out to every product and completes only when each one is done',()=>{
 const l=ledger();
 const out=l.requestDataAction({organisationId:ORG,requestId:'req-1',kind:'erase',scope:'site',siteId:'site-1',actor:admin});
 assert.equal(out.ok,true);
 assert.deepEqual(Object.keys(l.getRequest({organisationId:ORG,requestId:'req-1'}).subrequests).sort(),[...PRIVACY_PRODUCTS].sort());
 for(const p of PRIVACY_PRODUCTS.slice(0,-1))assert.equal(l.recordSubrequest({organisationId:ORG,requestId:'req-1',product:p,outcome:'done'}).status,'open');
 assert.equal(l.recordSubrequest({organisationId:ORG,requestId:'req-1',product:PRIVACY_PRODUCTS.at(-1),outcome:'done'}).status,'complete');
});

test('a failed product keeps the request open and writes an exception record',()=>{
 const l=ledger();
 l.requestDataAction({organisationId:ORG,requestId:'req-2',kind:'export',scope:'site',siteId:'site-1',actor:admin});
 assert.equal(l.recordSubrequest({organisationId:ORG,requestId:'req-2',product:'sorted',outcome:'failed'}).status,'open');
 assert.deepEqual(l.exceptions(ORG).map(e=>[e.requestId,e.product]),[['req-2','sorted']]);
 assert.equal(l.getRequest({organisationId:ORG,requestId:'req-2'}).status,'open');
});

test('company-wide erasure needs the owner role; an admin is refused',()=>{
 const l=ledger();
 assert.deepEqual(l.requestDataAction({organisationId:ORG,requestId:'req-3',kind:'erase',scope:'company',actor:admin}),{ok:false,reason:'insufficient_role'});
 assert.equal(l.requestDataAction({organisationId:ORG,requestId:'req-3',kind:'erase',scope:'company',actor:owner}).ok,true);
});

test('a request is tenant-scoped: another organisation cannot read or update it',()=>{
 const l=ledger();
 l.requestDataAction({organisationId:ORG,requestId:'req-4',kind:'export',scope:'site',siteId:'site-1',actor:admin});
 assert.equal(l.getRequest({organisationId:OTHER,requestId:'req-4'}),null);
 assert.deepEqual(l.recordSubrequest({organisationId:OTHER,requestId:'req-4',product:'sorted',outcome:'done'}),{ok:false,reason:'not_found'});
 assert.equal(l.store.list(OTHER).length,0);
});

test('invalid products, duplicate ids and unknown purposes are rejected',()=>{
 const l=ledger();
 assert.equal(l.requestDataAction({organisationId:ORG,requestId:'req-5',kind:'export',scope:'site',siteId:'site-1',actor:admin,products:['crm']}).reason,'invalid_products');
 assert.equal(l.requestDataAction({organisationId:ORG,requestId:'req-6',kind:'export',scope:'site',siteId:'site-1',actor:admin}).ok,true);
 assert.equal(l.requestDataAction({organisationId:ORG,requestId:'req-6',kind:'export',scope:'site',siteId:'site-1',actor:admin}).reason,'duplicate_request');
 assert.equal(l.recordConsent({organisationId:ORG,siteId:'site-1',product:'supercharged',purpose:'advertising',action:'grant',actor:admin}).reason,'invalid_consent');
});

test('the ledger refuses a short receipt secret and a malformed provider registry',()=>{
 assert.throws(()=>createPrivacyLedger({secret:'short'}),/at least 32/);
 assert.throws(()=>createPrivacyLedger({secret:SECRET,providers:{'bad name':{purposes:[],regions:[],disclosureVersion:'1'}}}),/invalid provider/);
 assert.throws(()=>createPrivacyLedger({secret:SECRET,providers:{p:{purposes:['advertising'],regions:[],disclosureVersion:'1'}}}),/unknown purpose/);
});

test('a tampered ledger entry fails receipt verification',()=>{
 const l=ledger();grant(l);
 const [entry]=l.store.list(ORG);
 assert.equal(verifyReceipt(SECRET,{...entry,region:'us-east-1'}),false);
 assert.equal(verifyReceipt(SECRET,{...entry,receipt:undefined}),false);
});

test('an inherited object key is not a registered provider and is refused, not thrown', () => {
 const l = ledger();
 assert.deepEqual(grant(l, { provider: 'constructor' }), { ok: false, reason: 'provider_not_registered' });
 assert.deepEqual(grant(l, { provider: '__proto__' }), { ok: false, reason: 'provider_not_registered' });
 assert.equal(l.store.list(ORG).length, 0);
});

test('an inherited object key is not a subrequest product and writes nothing', () => {
 const l = ledger();
 l.requestDataAction({ organisationId: ORG, requestId: 'req-proto', kind: 'export', scope: 'company', actor: owner });
 const before = l.store.list(ORG).length;
 assert.deepEqual(l.recordSubrequest({ organisationId: ORG, requestId: 'req-proto', product: 'toString', outcome: 'done' }), { ok: false, reason: 'not_found' });
 assert.equal(l.store.list(ORG).length, before);
 assert.equal(l.getRequest({ organisationId: ORG, requestId: 'req-proto' }).status, 'open');
});
