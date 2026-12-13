// Product-side receiver for session_revoked (issue #102). Fake transaction; no database.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {canonicalJson} from '../../../packages/control-plane/dist/outbox.js';
import {createSessionRevocationReceiver,SESSION_REVOKED_CONSUMERS} from '../src/session-revocation-receiver.mjs';

const ORG='00000000-0000-4000-8000-00000000000a';
const OTHER_ORG='00000000-0000-4000-8000-00000000000b';
const SECRET='s'.repeat(40);
const NOW=()=>Date.parse('2026-01-01T00:00:00.000Z');
const sign=(env,secret=SECRET)=>{const {signature,...u}=env;return createHmac('sha256',secret).update(canonicalJson(u)).digest('hex');};
const envelope=(over={},payload)=>{
 const e={eventId:'11111111-1111-4111-8111-111111111111',organisationId:ORG,sourceProduct:'central',eventType:'session_revoked',schemaVersion:1,
  correlationId:'session_revoked',idempotencyKey:'session_revoked:'+ORG+':desk:usr_1:2',occurredAt:'2026-01-01T00:00:00.000Z',
  payload:payload??{applicationId:'desk',logtoSubject:'usr_1',generation:2},...over};
 e.signature=sign(e);
 return e;
};
/** Fake transaction over a Set of (consumer|key), mirroring the primary key on outbox_processed_events. */
function fakeTx(keys=new Set()){return {keys,async query(text,values){
 if(!/titan\.outbox_processed_events/.test(text))throw Error('unexpected SQL');
 const k=`${values[0]}|${values[1]}`;if(keys.has(k))return {rows:[],rowCount:0};keys.add(k);return {rows:[{consumer:values[0]}],rowCount:1};}};}
function recorder(){const calls=[];return {calls,async end(tx,args){calls.push(args);}};}
const receiver=(product,ends,over={})=>createSessionRevocationReceiver({product,organisationId:ORG,secret:SECRET,now:NOW,endLocalSessions:ends.end,...over});

test('maps every product to its application id, including the legacy-free scheduled, synced and solo',()=>{
 assert.deepEqual({...SESSION_REVOKED_CONSUMERS},{sorted:'field',supercharged:'desk',lms:'academy',scheduled:'scheduled',synced:'synced',solo:'solo'});
});

test('the product whose application matches ends its sessions once; a duplicate does nothing',async()=>{
 const ends=recorder();const keys=new Set();const run=receiver('supercharged',ends);
 assert.equal(await run(fakeTx(keys),envelope()),'processed');
 assert.deepEqual(ends.calls,[{organisationId:ORG,applicationId:'desk',logtoSubject:'usr_1',generation:2}]);
 assert.equal(await run(fakeTx(keys),envelope()),'duplicate');
 assert.equal(ends.calls.length,1);
});

test('the same tenant event for another application is accepted but ends nothing here',async()=>{
 const ends=recorder();
 assert.equal(await receiver('scheduled',ends)(fakeTx(),envelope()),'processed');
 assert.equal(ends.calls.length,0);
});

test('scheduled ends its own application sessions',async()=>{
 const ends=recorder();
 const env=envelope({idempotencyKey:'k-sched'},{applicationId:'scheduled',logtoSubject:'usr_9',generation:4});
 assert.equal(await receiver('scheduled',ends)(fakeTx(),env),'processed');
 assert.deepEqual(ends.calls,[{organisationId:ORG,applicationId:'scheduled',logtoSubject:'usr_9',generation:4}]);
});

test('an event for another tenant is rejected before any effect',async()=>{
 const ends=recorder();const keys=new Set();
 const env={...envelope(),organisationId:OTHER_ORG};env.signature=sign(env);
 await assert.rejects(receiver('sorted',ends)(fakeTx(keys),env),{code:'tenant_mismatch'});
 assert.equal(ends.calls.length,0);assert.equal(keys.size,0);
});

test('a forged or altered event is rejected before any effect',async()=>{
 const ends=recorder();const keys=new Set();
 await assert.rejects(receiver('sorted',ends)(fakeTx(keys),{...envelope(),payload:{applicationId:'field',logtoSubject:'usr_1',generation:9}}),{code:'bad_signature'});
 assert.equal(ends.calls.length,0);assert.equal(keys.size,0);
});

test('an invalid payload throws, so the key is not recorded and a later delivery can retry',async()=>{
 const ends=recorder();const keys=new Set();
 const bad=envelope({idempotencyKey:'k-bad'},{applicationId:'field',logtoSubject:'usr 1',generation:2});
 await assert.rejects(receiver('sorted',ends)(fakeTx(keys),bad),/invalid session_revoked payload/);
 assert.equal(ends.calls.length,0);
});

test('a failing session end propagates so the caller rolls the transaction back',async()=>{
 const ends={end:async()=>{throw Error('store unavailable');}};
 await assert.rejects(receiver('lms',ends)(fakeTx(),envelope({idempotencyKey:'k-lms'},{applicationId:'academy',logtoSubject:'usr_1',generation:2})),/store unavailable/);
});

test('rejects an unknown product and a missing end handler at construction',()=>{
 const ends=recorder();
 assert.throws(()=>receiver('central',ends),/unknown session revocation consumer/);
 assert.throws(()=>createSessionRevocationReceiver({product:'sorted',organisationId:ORG,secret:SECRET}),/endLocalSessions required/);
});

test('an inherited object key is not a product, so the receiver is refused at construction', ()=>{
 const ends=async()=>{};
 for(const product of ['constructor','__proto__','toString']){
  assert.throws(()=>createSessionRevocationReceiver({product,organisationId:ORG,secret:SECRET,endLocalSessions:ends,now:NOW}),{name:'TypeError',message:'unknown session revocation consumer'});
 }
});
