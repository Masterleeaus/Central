// Session revocation receiver contract for every product in the canonical registry (issue #102).
// For each product: a signed event for its own application is accepted and ends its sessions; an unsigned,
// forged, wrong-key (wrong audience), wrong-tenant or unsupported-schema event is refused before any effect.
// Fake transaction; no database.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {canonicalJson} from '../../../packages/control-plane/dist/outbox.js';
import {PRODUCT_DEFINITIONS} from '../../../packages/control-plane/dist/index.js';
import {createSessionRevocationReceiver,SESSION_REVOKED_CONSUMERS} from '../src/session-revocation-receiver.mjs';

const ORG='00000000-0000-4000-8000-00000000000a';
const OTHER_ORG='00000000-0000-4000-8000-00000000000b';
const NOW=()=>Date.parse('2026-01-01T00:00:00.000Z');
/** One route key per product, so a key from one product cannot verify at another product's receiver. */
const secretFor=(id)=>(`route-secret-${id}-`).padEnd(48,'x');
const sign=(env,secret)=>{const {signature,...unsigned}=env;return createHmac('sha256',secret).update(canonicalJson(unsigned)).digest('hex');};
const applicationFor=(product)=>product.legacyId??'scheduled';

function envelope(applicationId,over={}){
 const e={eventId:'11111111-1111-4111-8111-111111111111',organisationId:ORG,sourceProduct:'central',eventType:'session_revoked',schemaVersion:1,
  correlationId:'session_revoked',idempotencyKey:`session_revoked:${ORG}:${applicationId}:usr_1:2`,occurredAt:'2026-01-01T00:00:00.000Z',
  payload:{applicationId,logtoSubject:'usr_1',generation:2},...over};
 return e;
}
function signed(env,secret){env.signature=sign(env,secret);return env;}

/** Fake transaction over a Set of (consumer|key), mirroring the primary key on outbox_processed_events. */
function fakeTx(keys=new Set()){return {keys,async query(text,values){
 if(!/titan\.outbox_processed_events/.test(text))throw Error('unexpected SQL');
 const k=`${values[0]}|${values[1]}`;if(keys.has(k))return {rows:[],rowCount:0};keys.add(k);return {rows:[{consumer:values[0]}],rowCount:1};}};}
function recorder(){const calls=[];return {calls,end:async(tx,args)=>{calls.push(args);}};}
const receiverFor=(product,ends)=>createSessionRevocationReceiver({product,organisationId:ORG,secret:secretFor(product),now:NOW,endLocalSessions:ends.end});

test('every registry product has a session revocation receiver contract, and no extra ones', ()=>{
 const registered=PRODUCT_DEFINITIONS.map((p)=>p.id).sort();
 assert.deepEqual(Object.keys(SESSION_REVOKED_CONSUMERS).sort(),registered);
});

test('each receiver maps its registry product to the application id of the product', ()=>{
 for(const product of PRODUCT_DEFINITIONS){
  assert.equal(SESSION_REVOKED_CONSUMERS[product.id],applicationFor(product),product.id);
 }
});

for(const product of PRODUCT_DEFINITIONS){
 const app=applicationFor(product);
 const other=PRODUCT_DEFINITIONS.find((p)=>p.id!==product.id);

 test(`${product.id}: a signed event for its own application is accepted and ends its sessions once`,async()=>{
  const ends=recorder();const keys=new Set();const run=receiverFor(product.id,ends);
  const env=signed(envelope(app),secretFor(product.id));
  assert.equal(await run(fakeTx(keys),env),'processed');
  assert.deepEqual(ends.calls,[{organisationId:ORG,applicationId:app,logtoSubject:'usr_1',generation:2}]);
  assert.equal(await run(fakeTx(keys),env),'duplicate');
  assert.equal(ends.calls.length,1);
 });

 test(`${product.id}: an unsigned event is refused before any effect`,async()=>{
  const ends=recorder();const keys=new Set();const run=receiverFor(product.id,ends);
  const noSignature=envelope(app);
  await assert.rejects(run(fakeTx(keys),noSignature),{code:'invalid_envelope'});
  const emptySignature=signed(envelope(app),secretFor(product.id));emptySignature.signature='';
  await assert.rejects(run(fakeTx(keys),emptySignature),{code:'invalid_envelope'});
  assert.equal(ends.calls.length,0);assert.equal(keys.size,0);
 });

 test(`${product.id}: a forged signature is refused before any effect`,async()=>{
  const ends=recorder();const keys=new Set();const run=receiverFor(product.id,ends);
  const forged=envelope(app);forged.signature='ab'.repeat(32);
  await assert.rejects(run(fakeTx(keys),forged),{code:'bad_signature'});
  assert.equal(ends.calls.length,0);assert.equal(keys.size,0);
 });

 test(`${product.id}: an event signed for another product (wrong audience key) is refused`,async()=>{
  const ends=recorder();const keys=new Set();const run=receiverFor(product.id,ends);
  const wrongAudience=signed(envelope(app),secretFor(other.id));
  await assert.rejects(run(fakeTx(keys),wrongAudience),{code:'bad_signature'});
  assert.equal(ends.calls.length,0);assert.equal(keys.size,0);
 });

 test(`${product.id}: an event for another tenant is refused before any effect`,async()=>{
  const ends=recorder();const keys=new Set();const run=receiverFor(product.id,ends);
  const wrongTenant=signed(envelope(app,{organisationId:OTHER_ORG}),secretFor(product.id));
  await assert.rejects(run(fakeTx(keys),wrongTenant),{code:'tenant_mismatch'});
  assert.equal(ends.calls.length,0);assert.equal(keys.size,0);
 });

 test(`${product.id}: an unsupported schema version is refused with no session end`,async()=>{
  // The fake transaction does not roll back, so the key check is covered by the real transaction in production.
  const ends=recorder();const run=receiverFor(product.id,ends);
  const v2=signed(envelope(app,{schemaVersion:2}),secretFor(product.id));
  await assert.rejects(run(fakeTx(),v2),{code:'unknown_schema_version'});
  assert.equal(ends.calls.length,0);
 });

 test(`${product.id}: a same-tenant event for another application is accepted and ends nothing here`,async()=>{
  const ends=recorder();const otherApp=applicationFor(other);
  const env=signed(envelope(otherApp),secretFor(product.id));
  assert.equal(await receiverFor(product.id,ends)(fakeTx(),env),'processed');
  assert.equal(ends.calls.length,0);
 });
}
