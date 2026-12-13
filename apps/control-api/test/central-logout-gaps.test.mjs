// Issue #6 gaps: (1) multi-company selection carries the sealed ID token; (2) global logout revokes every
// Central browser row for the subject. Fakes only; no network, no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createIdTokenVault,createLogoutSessionAuthenticator} from '../src/oidc-id-token-store.mjs';
import {createCentralLogoutLoader} from '../src/central-logout-loader.mjs';
import {createCentralSessionManager} from '../src/central-session.mjs';
import {createCentralSelectionHttp} from '../src/central-selection-http.mjs';
import {createPostgresCompanySelectionStore} from '../src/central-selection-pg.mjs';
import {createPostgresCentralSessionStore} from '../src/central-session-pg.mjs';
import {createGlobalLogout} from '../src/oidc-global-logout.mjs';
import {createStateSealer} from '../src/oidc-state-crypto.mjs';

const KEY=Buffer.alloc(32,7).toString('base64');
const ENV={TITAN_OIDC_STATE_KEY:KEY};
const vault=createIdTokenVault({applicationId:'central',env:ENV});
const TOKEN='eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyXzEifQ.c2ln';
const SUB='user_1';
const OTHER='user_2';
const A='00000000-0000-4000-8000-000000000001';
const B='00000000-0000-4000-8000-000000000002';
const BINDING='b'.repeat(43);
const REG='https://central.example/auth/titan/logged-out';
const ISSUER='https://auth.example/oidc';

const response=()=>({status:0,headers:{},body:'',writeHead(status,headers){this.status=status;this.headers=headers},end(value=''){this.body+=value}});
const postRequest=(body)=>({url:'/auth/central/select',method:'POST',
  headers:{origin:'https://central.example',cookie:'__Host-titan-central-oidc='+BINDING,'content-type':'application/x-www-form-urlencoded'},
  async *[Symbol.asyncIterator](){yield Buffer.from(body)}});

// In-memory Central session rows. Mirrors the PG store contract used by the manager and loader.
function fakeSessionStore(){
  const rows=new Map();
  return {
    rows,
    async insert(row){if(rows.has(row.digest))throw Error('duplicate');rows.set(row.digest,{...row});},
    async find(d){return rows.get(d)??null;},
    async delete(d){return rows.delete(d);},
    async listOrganisations(subject){return [...rows.values()].filter(r=>r.identityId===subject).map(r=>r.companyId);},
    async deleteForSubject(subject){
      let removed=0;
      for(const [d,row] of rows)if(row.identityId===subject){rows.delete(d);removed++;}
      return removed;
    }
  };
}

// In-memory one-use selection state. Same contract as the coordinator's selectionStore.
function fakeSelectionStore(){
  const states=new Map();
  return {
    states,
    async save(key,value){states.set(key,value)},
    async consume(key){const record=states.get(key);states.delete(key);return record??null}
  };
}

const cookieOf=issued=>issued.split(';')[0];

test('multi-company selection seals the sign-in ID token and logout can send it as id_token_hint',async()=>{
  let index=0;
  const tokens=['S'.repeat(43),'T'.repeat(43),'U'.repeat(43)];
  const store=fakeSessionStore();
  const sessions=createCentralSessionManager({store,random:()=>tokens[index++],idTokenVault:vault});
  const selectionStore=fakeSelectionStore();
  const flow=createCentralSelectionHttp({
    selectionStore,origin:'https://central.example',
    listOrganisations:async()=>[{id:A,name:'Alpha'},{id:B,name:'Beta'}],
    recheckCompany:async()=>true,
    sessions
  });

  const begun=response();
  await flow.begin({issuer:ISSUER,subject:SUB,browserBinding:BINDING,allowedCompanyIds:[A,B],idToken:TOKEN},begun);
  assert.equal(begun.status,200);
  const state=/name="state" value="([^"]+)"/.exec(begun.body)[1];

  // The one-use state holds the token only in sealed form inside the selection store.
  const pending=[...selectionStore.states.values()][0];
  assert.equal(pending.idToken,TOKEN);

  const chosen=response();
  await flow.handle(postRequest('state='+state+'&organisation_id='+B),chosen);
  assert.equal(chosen.status,303);
  assert.doesNotMatch(JSON.stringify([...store.rows.values()]),/eyJhbGciOi/);
  const row=[...store.rows.values()][0];
  assert.equal(row.identityId,SUB);
  assert.equal(row.companyId,B);
  assert.equal(vault.open({sealed:row.sealedIdToken,sessionId:[...store.rows.keys()][0],subject:SUB}),TOKEN);

  const cookie=chosen.headers['set-cookie'].find(c=>c.startsWith('__Host-titan-central='));
  const loadSession=createCentralLogoutLoader({sessionManager:sessions,vault});
  const authenticate=createLogoutSessionAuthenticator({applicationId:'central',vault,loadSession});
  const session=await authenticate({headers:{cookie:cookieOf(cookie)}});
  assert.equal(session.idTokenHint,TOKEN);
  assert.deepEqual(session.scopes,[{logtoSubject:SUB,organisationId:B}]);
});

test('selection without an ID token still issues a session with no sealed value',async()=>{
  const store=fakeSessionStore();
  const sessions=createCentralSessionManager({store,random:()=>'N'.repeat(43),idTokenVault:vault});
  const selectionStore=fakeSelectionStore();
  const flow=createCentralSelectionHttp({selectionStore,origin:'https://central.example',
    listOrganisations:async()=>[{id:A,name:'Alpha'},{id:B,name:'Beta'}],recheckCompany:async()=>true,sessions});
  const begun=response();
  await flow.begin({issuer:ISSUER,subject:SUB,browserBinding:BINDING,allowedCompanyIds:[A,B]},begun);
  const state=/name="state" value="([^"]+)"/.exec(begun.body)[1];
  const chosen=response();
  await flow.handle(postRequest('state='+state+'&organisation_id='+A),chosen);
  assert.equal(chosen.status,303);
  assert.equal([...store.rows.values()][0].sealedIdToken,null);
});

test('PostgreSQL selection store round-trips the ID token inside the sealed company value',async()=>{
  // Real AES-GCM sealer, so the test can prove the ID token is not stored in plaintext.
  const sealer=createStateSealer({key:Buffer.alloc(32,5)});
  const now=1000000;
  const inserted=[];
  let consumedRows=null;
  const pool={async connect(){return {
    async query(sql,args){
      if(sql.startsWith('INSERT INTO')){inserted.push(args);return {rows:[{state_digest:args[0]}]};}
      if(sql.startsWith('DELETE FROM')&&sql.includes('RETURNING binding_hash'))return {rows:consumedRows};
      return {rows:[]};
    },release(){}
  }}};
  const store=createPostgresCompanySelectionStore({pool,sealer,clock:()=>now});
  const state='S'.repeat(43);
  await store.save(state,{issuer:ISSUER,subject:SUB,bindingHash:'a'.repeat(64),organisationIds:[A,B],idToken:TOKEN,expiresAt:now+300000});
  const args=inserted[0];
  assert.doesNotMatch(args[4],/eyJhbGciOi/);
  assert.doesNotMatch(args[4],/user_1/);
  consumedRows=[{binding_hash:args[1],sealed_issuer:args[2],sealed_subject:args[3],sealed_company_ids:args[4],expires_at:new Date(now+300000)}];
  const pending=await store.consume(state);
  assert.equal(pending.idToken,TOKEN);
  assert.deepEqual(pending.organisationIds,[A,B]);
});

test('PostgreSQL selection store still reads a legacy company-only sealed value with no ID token',async()=>{
  const sealer={seal:(value,aad)=>'seal:'+aad+':'+value,open:(value,aad)=>{
    const prefix='seal:'+aad+':';
    if(!value.startsWith(prefix))throw Error('wrong AAD');
    return value.slice(prefix.length);
  }};
  const now=1000000;
  const state='L'.repeat(43);
  const {digest}=await import('../src/shared-helpers.mjs');
  const key=digest(state);
  const legacy=sealer.seal(JSON.stringify([A,B]),'central_company_selection|'+key+'|companies');
  const sealedIssuer=sealer.seal(ISSUER,'central_company_selection|'+key+'|issuer');
  const sealedSubject=sealer.seal(SUB,'central_company_selection|'+key+'|subject');
  const pool={async connect(){return {
    async query(sql){
      if(sql.startsWith('DELETE FROM')&&sql.includes('RETURNING binding_hash'))
        return {rows:[{binding_hash:'a'.repeat(64),sealed_issuer:sealedIssuer,sealed_subject:sealedSubject,sealed_company_ids:legacy,expires_at:new Date(now+300000)}]};
      return {rows:[]};
    },release(){}
  }}};
  const store=createPostgresCompanySelectionStore({pool,sealer,clock:()=>now});
  const pending=await store.consume(state);
  assert.deepEqual(pending.organisationIds,[A,B]);
  assert.equal('idToken' in pending,false);
});

test('global logout revokes every Central browser row for the subject and leaves other subjects alone',async()=>{
  let index=0;
  const tokens=['1'.repeat(43),'2'.repeat(43),'3'.repeat(43)];
  const store=fakeSessionStore();
  const sessions=createCentralSessionManager({store,random:()=>tokens[index++],idTokenVault:vault});
  await sessions.issue({identityId:SUB,companyId:A,idToken:TOKEN});
  await sessions.issue({identityId:SUB,companyId:B,idToken:TOKEN});
  await sessions.issue({identityId:OTHER,companyId:A,idToken:TOKEN});
  assert.equal(store.rows.size,3);

  const globalLogout=createGlobalLogout({issuer:ISSUER,postLogoutRedirectUris:[REG],
    revocations:{async revokeAll(){return 1}},centralSessions:sessions,randomState:()=>'s'.repeat(43)});
  const result=await globalLogout.logout({idTokenHint:TOKEN,postLogoutRedirectUri:REG,
    scopes:[{logtoSubject:SUB,organisationId:A},{logtoSubject:SUB,organisationId:B}]});
  assert.match(result.location,/^https:\/\/auth\.example\/oidc\/session\/end\?/);
  assert.equal(store.rows.size,1);
  assert.equal([...store.rows.values()][0].identityId,OTHER);
});

test('global logout revokes the subject once even when several scopes name it',async()=>{
  const calls=[];
  const centralSessions={async revokeSubjectSessions(subject){calls.push(subject);return 1}};
  const globalLogout=createGlobalLogout({issuer:ISSUER,postLogoutRedirectUris:[REG],
    revocations:{async revokeAll(){return 1}},centralSessions,randomState:()=>'s'.repeat(43)});
  await globalLogout.logout({idTokenHint:TOKEN,postLogoutRedirectUri:REG,
    scopes:[{logtoSubject:SUB,organisationId:A},{logtoSubject:SUB,organisationId:B}]});
  assert.deepEqual(calls,[SUB]);
});

test('global logout produces no redirect when Central row revocation fails',async()=>{
  const centralSessions={async revokeSubjectSessions(){throw Error('database down')}};
  const globalLogout=createGlobalLogout({issuer:ISSUER,postLogoutRedirectUris:[REG],
    revocations:{async revokeAll(){return 1}},centralSessions,randomState:()=>'s'.repeat(43)});
  await assert.rejects(globalLogout.logout({idTokenHint:TOKEN,postLogoutRedirectUri:REG,
    scopes:[{logtoSubject:SUB,organisationId:A}]}),/database down/);
});

test('global logout refuses an unconfirmed subject revocation count',async()=>{
  const centralSessions={async revokeSubjectSessions(){throw Error('subject revocation not confirmed')}};
  const globalLogout=createGlobalLogout({issuer:ISSUER,postLogoutRedirectUris:[REG],
    revocations:{async revokeAll(){return 1}},centralSessions,randomState:()=>'s'.repeat(43)});
  await assert.rejects(globalLogout.logout({idTokenHint:TOKEN,postLogoutRedirectUri:REG,
    scopes:[{logtoSubject:SUB,organisationId:A}]}),/not confirmed/);
});

test('session manager rejects a store that cannot revoke by subject and a bad count',async()=>{
  const plain=createCentralSessionManager({store:fakeSessionStore(),idTokenVault:vault});
  const noDelete={...fakeSessionStore(),deleteForSubject:undefined};
  const sessions=createCentralSessionManager({store:noDelete,idTokenVault:vault});
  await assert.rejects(sessions.revokeSubjectSessions(SUB),/cannot revoke by subject/);
  const negative=createCentralSessionManager({store:{...fakeSessionStore(),deleteForSubject:async()=>-1},idTokenVault:vault});
  await assert.rejects(negative.revokeSubjectSessions(SUB),/not confirmed/);
  assert.equal(await plain.revokeSubjectSessions(SUB),0);
});

test('PostgreSQL session store deletes by subject with the dedicated role and counts removed rows',async()=>{
  const calls=[];
  const pool={async connect(){return {
    async query(sql,args){
      calls.push({sql,args});
      if(sql.startsWith('DELETE FROM'))return {rows:[{token_digest:'a'.repeat(64)},{token_digest:'b'.repeat(64)}]};
      return {rows:[]};
    },release(){calls.push({sql:'RELEASE'})}
  }}};
  const store=createPostgresCentralSessionStore({pool});
  assert.equal(await store.deleteForSubject(SUB),2);
  assert.equal(calls[1].sql,'SET LOCAL ROLE titan_central_sessions');
  const del=calls.find(c=>c.sql.startsWith('DELETE FROM'));
  assert.match(del.sql,/WHERE logto_subject=\$1/);
  assert.deepEqual(del.args,[SUB]);
  assert.equal(calls.at(-2).sql,'COMMIT');
  await assert.rejects(store.deleteForSubject('bad\nsubject'),/invalid session subject/);
});
