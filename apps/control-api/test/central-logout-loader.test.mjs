// Issue #6: Central logout session loader. Fakes only; no network, no database.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIdTokenVault,createLogoutSessionAuthenticator} from '../src/oidc-id-token-store.mjs';
import {createCentralLogoutLoader} from '../src/central-logout-loader.mjs';
import {createCentralSessionManager} from '../src/central-session.mjs';

const KEY=Buffer.alloc(32,9).toString('base64');
const ENV={TITAN_OIDC_STATE_KEY:KEY};
const vault=createIdTokenVault({applicationId:'central',env:ENV});
const TOKEN='eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzdWIxIn0.c2ln';
const SUB='logto_user_1';
const CO1='00000000-0000-4000-8000-000000000001';
const CO2='00000000-0000-4000-8000-000000000002';
const TOKENS=['A'.repeat(43),'B'.repeat(43),'C'.repeat(43)];
const request=cookie=>({headers:{cookie}});

function fakeStore(){
  const rows=new Map();
  return {
    rows,
    async insert(row){if(rows.has(row.digest))throw Error('duplicate');rows.set(row.digest,{...row});},
    async find(d){return rows.get(d)??null;},
    async delete(d){return rows.delete(d);},
    async listOrganisations(subject){
      return [...rows.values()].filter(r=>r.identityId===subject).map(r=>r.companyId).sort();
    }
  };
}
function setup(){
  const store=fakeStore();
  let index=0;
  const sessions=createCentralSessionManager({store,random:()=>TOKENS[index++],idTokenVault:vault});
  const loadSession=createCentralLogoutLoader({sessionManager:sessions,vault});
  return {store,sessions,loadSession};
}

test('issue stores a sealed ID token, never the plaintext, and the loader returns every live company',async()=>{
  const {store,sessions,loadSession}=setup();
  const first=await sessions.issue({identityId:SUB,companyId:CO1,idToken:TOKEN});
  await sessions.issue({identityId:SUB,companyId:CO2,idToken:TOKEN});
  assert.doesNotMatch(JSON.stringify([...store.rows.values()]),/eyJhbGciOi/);
  const session=await loadSession(request(first.cookie.split(';')[0]));
  assert.equal(session.logtoSubject,SUB);
  assert.equal(typeof session.sessionId,'string');
  assert.equal(session.sessionId.length,64);
  assert.deepEqual(session.scopes.map(s=>s.organisationId).sort(),[CO1,CO2].sort());
  assert.ok(session.scopes.every(s=>s.logtoSubject===SUB));
  assert.equal(vault.open({sealed:session.sealedIdToken,sessionId:session.sessionId,subject:SUB}),TOKEN);
});

test('the loader output feeds createLogoutSessionAuthenticator and yields the id_token_hint',async()=>{
  const {sessions,loadSession}=setup();
  const {cookie}=await sessions.issue({identityId:SUB,companyId:CO1,idToken:TOKEN});
  const authenticate=createLogoutSessionAuthenticator({applicationId:'central',vault,loadSession});
  const result=await authenticate(request(cookie.split(';')[0]));
  assert.equal(result.idTokenHint,TOKEN);
  assert.deepEqual(result.scopes,[{logtoSubject:SUB,organisationId:CO1}]);
});

test('no cookie, unknown cookie or revoked session resolves to null',async()=>{
  const {sessions,loadSession}=setup();
  const {cookie}=await sessions.issue({identityId:SUB,companyId:CO1,idToken:TOKEN});
  assert.equal(await loadSession(request('')),null);
  assert.equal(await loadSession(request(`__Host-titan-central=${'Z'.repeat(43)}`)),null);
  await sessions.revoke(request(cookie.split(';')[0]));
  assert.equal(await loadSession(request(cookie.split(';')[0])),null);
});

test('a session issued without an ID token cannot be used for global logout',async()=>{
  const {sessions,loadSession}=setup();
  const {cookie}=await sessions.issue({identityId:SUB,companyId:CO1});
  assert.equal(await loadSession(request(cookie.split(';')[0])),null);
});

test('a sealed token moved to another subject or session fails to open, so the loader refuses',async()=>{
  const store=fakeStore();
  let index=0;
  const sessions=createCentralSessionManager({store,random:()=>TOKENS[index++],idTokenVault:vault});
  const {cookie}=await sessions.issue({identityId:SUB,companyId:CO1,idToken:TOKEN});
  const digest=[...store.rows.keys()][0];
  store.rows.get(digest).sealedIdToken=vault.seal({idToken:TOKEN,sessionId:'someoneelse-session',subject:SUB});
  const loadSession=createCentralLogoutLoader({sessionManager:sessions,vault});
  assert.equal(await loadSession(request(cookie.split(';')[0])),null);
});

test('a store that cannot list companies makes the loader fail closed',async()=>{
  const store=fakeStore();delete store.listOrganisations;
  let index=0;
  const sessions=createCentralSessionManager({store,random:()=>TOKENS[index++],idTokenVault:vault});
  const {cookie}=await sessions.issue({identityId:SUB,companyId:CO1,idToken:TOKEN});
  const authenticate=createLogoutSessionAuthenticator({applicationId:'central',vault,loadSession:createCentralLogoutLoader({sessionManager:sessions,vault})});
  assert.equal(await authenticate(request(cookie.split(';')[0])),null);
});

test('rotation re-seals the ID token to the replacement session',async()=>{
  const {store,sessions,loadSession}=setup();
  const first=await sessions.issue({identityId:SUB,companyId:CO1,idToken:TOKEN});
  const next=await sessions.rotate(request(first.cookie.split(';')[0]),{identityId:SUB,companyId:CO2});
  const session=await loadSession(request(next.cookie.split(';')[0]));
  assert.equal(vault.open({sealed:session.sealedIdToken,sessionId:session.sessionId,subject:SUB}),TOKEN);
  assert.equal(store.rows.size,1);
});

test('construction refuses a missing session manager or vault',()=>{
  const {sessions}=setup();
  assert.throws(()=>createCentralLogoutLoader({sessionManager:sessions}),TypeError);
  assert.throws(()=>createCentralLogoutLoader({vault}),TypeError);
});
