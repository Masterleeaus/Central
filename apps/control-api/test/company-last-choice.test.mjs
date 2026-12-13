// Last chosen company at sign-in (owner decision 2026-12-13; migration 0042).
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createPostgresLastCompanyChoiceStore,createLastCompanyChoice,lastChoiceKey,orderByLastChoice} from '../src/company-last-choice.mjs';
import {createCentralSelectionHttp} from '../src/central-selection-http.mjs';
import {createCentralSignInService} from '../src/central-sign-in-service.mjs';
import {createCentralCompanySwitch,SWITCH_COMPANY_PATH} from '../src/central-company-switch.mjs';
import {createCentralSessionManager} from '../src/central-session.mjs';
import {createProductSelectionHttp} from '../src/product-selection-http.mjs';

const ISSUER='https://issuer.example';
const ORIGIN='https://central.example';
const SUBJECT='subject-123';
const A='00000000-0000-4000-8000-000000000001',B='00000000-0000-4000-8000-000000000002',C='00000000-0000-4000-8000-000000000003';
const NAMES={[A]:'Alpha & Co',[B]:'Beta Co',[C]:'Charlie Ltd'};
const binding='b'.repeat(43);
const response=()=>({status:0,headers:{},body:'',writeHead(status,headers){this.status=status;this.headers=headers},end(value=''){this.body=value}});
const stateOf=body=>/name="state" value="([^"]+)"/.exec(body)?.[1];
const radios=body=>[...body.matchAll(/<input required type="radio" name="organisation_id" value="([^"]+)"( checked)?>/g)].map(m=>({id:m[1],checked:!!m[2]}));
const memoryStore=(initial={})=>{
  const rows=new Map(Object.entries(initial)),calls=[];
  return {rows,calls,
    async read({issuer,subject}){calls.push('read');return rows.get(issuer+'|'+subject)??null;},
    async record({issuer,subject,organisationId}){calls.push('record');rows.set(issuer+'|'+subject,organisationId);}};
};
const oneUse=()=>{const m=new Map();return {m,async save(k,v){m.set(k,v)},async consume(k){const v=m.get(k);m.delete(k);return v??null}};};
function selectPost(state,organisationId,{cookie='__Host-titan-central-oidc='+binding}={}){
  return {url:'/auth/central/select',method:'POST',headers:{origin:ORIGIN,cookie,'content-type':'application/x-www-form-urlencoded'},
    async *[Symbol.asyncIterator](){yield Buffer.from('state='+state+'&organisation_id='+organisationId)}};
}
function selectionFixture({members=[A,B,C],memory=memoryStore(),logs=[]}={}){
  const issued=[];
  const flow=createCentralSelectionHttp({selectionStore:oneUse(),origin:ORIGIN,lastChoiceStore:memory,logger:(code,fields)=>logs.push([code,fields]),
    listOrganisations:async()=>members.map(id=>({id,name:NAMES[id]})),
    recheckCompany:async({companyId})=>members.includes(companyId),
    sessions:{async issue(record){issued.push(record);return {cookie:'__Host-titan-central='+'A'.repeat(43)+'; Path=/; Secure; HttpOnly; SameSite=Lax'}}}});
  return {flow,issued,memory,logs,members};
}
async function showList(f){
  const res=response();
  await f.flow.begin({issuer:ISSUER,subject:SUBJECT,browserBinding:binding},res);
  assert.equal(res.status,200);
  return res;
}

test('digest key is domain-separated sha256 of issuer and subject, and rejects bad input',()=>{
  const expected=createHash('sha256').update('titan:central-last-company:v1\n'+ISSUER+'\n'+SUBJECT).digest('hex');
  assert.equal(lastChoiceKey({issuer:ISSUER,subject:SUBJECT}),expected);
  assert.notEqual(lastChoiceKey({issuer:'https://other.example',subject:SUBJECT}),expected);
  assert.equal(lastChoiceKey({issuer:'http://issuer.example',subject:SUBJECT}),null);
  assert.equal(lastChoiceKey({issuer:ISSUER,subject:'has space'}),null);
  assert.equal(lastChoiceKey({issuer:ISSUER,subject:''}),null);
});

test('order puts a remembered company first only when it is in the live list',()=>{
  const list=[{id:A,name:'a'},{id:B,name:'b'},{id:C,name:'c'}];
  assert.deepEqual(orderByLastChoice(list,C),{organisations:[list[2],list[0],list[1]],preselectedId:C});
  assert.deepEqual(orderByLastChoice(list,C.toUpperCase()).preselectedId,C);
  assert.deepEqual(orderByLastChoice(list,'00000000-0000-4000-8000-000000000099'),{organisations:list,preselectedId:null});
  assert.deepEqual(orderByLastChoice(list,null),{organisations:list,preselectedId:null});
});

test('PostgreSQL store writes only the digest, organisation id and time, as the selection role',async()=>{
  const queries=[];
  const pool={async connect(){return {async query(sql,args){queries.push([sql,args]);
    if(sql.startsWith('SELECT'))return {rows:[{organisation_id:B}]};return {rows:[]};},release(){}};}};
  const store=createPostgresLastCompanyChoiceStore({pool});
  await store.record({issuer:ISSUER,subject:SUBJECT,organisationId:B.toUpperCase()});
  assert.equal(await store.read({issuer:ISSUER,subject:SUBJECT}),B);
  assert.ok(queries.some(([sql])=>sql==='SET LOCAL ROLE titan_central_selection'));
  const insert=queries.find(([sql])=>sql.startsWith('INSERT'));
  assert.match(insert[0],/titan\.central_last_company_choices \(person_digest,organisation_id,updated_at\)/);
  assert.deepEqual(insert[1],[lastChoiceKey({issuer:ISSUER,subject:SUBJECT}),B]);
  const everything=JSON.stringify(queries);
  assert.doesNotMatch(everything,new RegExp(SUBJECT),'the raw subject is never sent to the database');
  assert.doesNotMatch(everything,/issuer\.example/,'the raw issuer is never sent to the database');
  await assert.rejects(store.record({issuer:ISSUER,subject:SUBJECT,organisationId:'not-a-uuid'}),TypeError);
  assert.equal(await store.read({issuer:'http://bad',subject:SUBJECT}),null);
  assert.throws(()=>createPostgresLastCompanyChoiceStore({}),TypeError);
});

test('remembered company is listed first, checked and marked Last used; the person still confirms',async()=>{
  const f=selectionFixture({memory:memoryStore({[ISSUER+'|'+SUBJECT]:C})});
  const res=await showList(f);
  assert.deepEqual(radios(res.body),[{id:C,checked:true},{id:A,checked:false},{id:B,checked:false}]);
  assert.match(res.body,/Charlie Ltd <small>\(Last used\)<\/small>/);
  assert.equal((res.body.match(/Last used/g)??[]).length,1);
  assert.equal(f.issued.length,0,'showing the list never signs in');
  assert.deepEqual(f.memory.calls,['read']);
});

test('a remembered company the person no longer belongs to is ignored and nothing is preselected',async()=>{
  const f=selectionFixture({members:[A,B],memory:memoryStore({[ISSUER+'|'+SUBJECT]:C})});
  const res=await showList(f);
  assert.deepEqual(radios(res.body),[{id:A,checked:false},{id:B,checked:false}]);
  assert.doesNotMatch(res.body,/Last used/);
  assert.doesNotMatch(res.body,new RegExp(C));
});

test('a confirmed choice is recorded after the session is issued, and the next list shows it first',async()=>{
  const f=selectionFixture();
  const first=await showList(f);
  assert.deepEqual(radios(first.body).map(x=>x.checked),[false,false,false]);
  const done=response();await f.flow.handle(selectPost(stateOf(first.body),B),done);
  assert.equal(done.status,303);
  assert.deepEqual(f.issued,[{identityId:SUBJECT,companyId:B}]);
  assert.equal(f.memory.rows.get(ISSUER+'|'+SUBJECT),B);
  const next=await showList(f);
  assert.deepEqual(radios(next.body)[0],{id:B,checked:true});
});

test('a refused choice is not recorded',async()=>{
  const f=selectionFixture();
  const page=await showList(f);
  f.members.splice(f.members.indexOf(B),1); // membership removed between list and submit
  const res=response();await f.flow.handle(selectPost(stateOf(page.body),B),res);
  assert.equal(res.status,403);
  assert.equal(f.issued.length,0);
  assert.equal(f.memory.rows.size,0);
  assert.deepEqual(f.memory.calls,['read']);
});

test('failure to read or write the memory never blocks sign-in and logs a code only',async()=>{
  const logs=[];
  const broken={async read(){throw Error('db down '+SUBJECT)},async record(){throw Error('db down '+SUBJECT)}};
  const f=selectionFixture({memory:broken,logs});
  const page=await showList(f);
  assert.equal(radios(page.body).length,3);
  const res=response();await f.flow.handle(selectPost(stateOf(page.body),A),res);
  assert.equal(res.status,303);
  assert.equal(res.headers.location,'/central');
  assert.deepEqual(f.issued,[{identityId:SUBJECT,companyId:A}]);
  assert.deepEqual(logs,[['last_company_read_failed',{}],['last_company_write_failed',{}]]);
  assert.doesNotMatch(JSON.stringify(logs),new RegExp(SUBJECT));
});

test('a memory store that hangs times out instead of holding sign-in',async()=>{
  const logs=[];
  const hang={read:()=>new Promise(()=>{}),record:()=>new Promise(()=>{})};
  const memory=createLastCompanyChoice({store:hang,logger:code=>logs.push(code),timeoutMs:20});
  // The timeout timer is unref'd (a server always has its listening socket); keep this test's loop alive.
  const keepAlive=setTimeout(()=>{},1000);
  try{
    assert.equal(await memory.read({issuer:ISSUER,subject:SUBJECT}),null);
    assert.equal(await memory.record({issuer:ISSUER,subject:SUBJECT,organisationId:A}),false);
  }finally{clearTimeout(keepAlive);}
  assert.deepEqual(logs,['last_company_read_failed','last_company_write_failed']);
  assert.equal(createLastCompanyChoice({store:null}),null);
  assert.throws(()=>createLastCompanyChoice({store:{read(){}}}),TypeError);
});

test('without a memory store the list is unchanged (no preselection)',async()=>{
  const flow=createCentralSelectionHttp({selectionStore:oneUse(),origin:ORIGIN,
    listOrganisations:async()=>[{id:A,name:'a'},{id:B,name:'b'}],recheckCompany:async()=>true,
    sessions:{async issue(){return {cookie:'__Host-titan-central='+'A'.repeat(43)+'; Path=/'}}}});
  const res=response();await flow.begin({issuer:ISSUER,subject:SUBJECT,browserBinding:binding},res);
  assert.deepEqual(radios(res.body),[{id:A,checked:false},{id:B,checked:false}]);
});

test('sign-in service passes the memory to the multi-company list end to end',async()=>{
  const memory=memoryStore({[ISSUER+'|'+SUBJECT]:B});
  const state=new Map(),trace=[];let nonce;
  const NOW=Date.parse('2026-12-13T00:00:00.000Z');
  const service=createCentralSignInService({
    pool:{async connect(){throw Error('injected stores do not touch database')}},
    sessions:{async issue(payload){trace.push(payload);return {cookie:'__Host-titan-central='+'A'.repeat(43)+'; Path=/; Secure; HttpOnly; SameSite=Lax'}}},
    issuer:ISSUER,clientId:'central-client',clientSecret:'unit-test-secret',
    redirectUri:ORIGIN+'/auth/central/callback',redirectCheck:()=>({ok:true}),enableCompanySelection:true,lastChoiceStore:memory,
    verifyIdToken:async()=>({sub:SUBJECT,nonce,iss:ISSUER,aud:'central-client',exp:Math.floor(NOW/1000)+120}),
    listEligibleCompanies:async()=>[{companyId:A,authorised:true},{companyId:B,authorised:true}],
    listOrganisations:async()=>[{id:A,name:'Alpha'},{id:B,name:'Beta'}],
    recheckCompany:async()=>true,
    stateStore:{async save(key,value){state.set(key,value);nonce=value.nonce},async consume(key){const r=state.get(key);state.delete(key);return r??null}},
    selectionStore:oneUse(),
    fetcher:async(url)=>String(url).includes('.well-known')?{ok:true,text:async()=>JSON.stringify({issuer:ISSUER,authorization_endpoint:ISSUER+'/authorize',token_endpoint:ISSUER+'/token'})}:{ok:true,json:async()=>({id_token:'signed-token',access_token:'access-token',token_type:'Bearer'})},
    clock:()=>NOW
  });
  const start=response();await service.handler({method:'GET',url:'/auth/central/start',headers:{}},start);
  const cookie=start.headers['set-cookie'].split(';')[0];
  const oidcState=new URL(start.headers.location).searchParams.get('state');
  const list=response();
  await service.handler({method:'GET',url:'/auth/central/callback?state='+oidcState+'&code=auth-code',headers:{cookie}},list);
  assert.equal(list.status,200);
  assert.deepEqual(radios(list.body),[{id:B,checked:true},{id:A,checked:false}]);
  const chosen=response();await service.handler(selectPost(stateOf(list.body),A,{cookie}),chosen);
  assert.equal(chosen.status,303);
  assert.equal(trace.at(-1).companyId,A);
  assert.equal(memory.rows.get(ISSUER+'|'+SUBJECT),A);
});

function switchFixture({members=[A,B,C],memory=memoryStore(),logs=[]}={}){
  const rows=new Map();
  const sessions=createCentralSessionManager({store:{async insert(r){rows.set(r.digest,r)},async find(d){return rows.get(d)??null},async delete(d){return rows.delete(d)}}});
  const handler=createCentralCompanySwitch({sessions,selectionStore:oneUse(),issuer:ISSUER,origin:ORIGIN,lastChoiceStore:memory,logger:(code,fields)=>logs.push([code,fields]),
    listEligibleCompanies:async()=>members.map(companyId=>({companyId,authorised:true})),
    listOrganisations:async()=>members.map(id=>({id,name:NAMES[id]})),
    recheckCompany:async({companyId})=>members.includes(companyId)});
  return {handler,sessions,memory,logs};
}
const switchPost=(cookie,body)=>({url:SWITCH_COMPANY_PATH,method:'POST',headers:{cookie,origin:ORIGIN,'sec-fetch-site':'same-origin','content-type':'application/x-www-form-urlencoded'},
  async *[Symbol.asyncIterator](){yield Buffer.from(body)}});

test('switch-company records the new company as the last choice',async()=>{
  const f=switchFixture();
  const cookie=(await f.sessions.issue({identityId:SUBJECT,companyId:A})).cookie.split(';')[0];
  const page=response();await f.handler({url:SWITCH_COMPANY_PATH,method:'GET',headers:{cookie}},page);
  assert.equal(page.status,200);
  assert.deepEqual(radios(page.body).map(x=>x.id),[B,C]);
  const done=response();await f.handler(switchPost(cookie,'state='+stateOf(page.body)+'&organisation_id='+C),done);
  assert.equal(done.status,303);
  assert.equal(f.memory.rows.get(ISSUER+'|'+SUBJECT),C);
});

test('switch-company list puts a remembered other company first and never preselects the current one',async()=>{
  const f=switchFixture({memory:memoryStore({[ISSUER+'|'+SUBJECT]:C})});
  const cookie=(await f.sessions.issue({identityId:SUBJECT,companyId:A})).cookie.split(';')[0];
  const page=response();await f.handler({url:SWITCH_COMPANY_PATH,method:'GET',headers:{cookie}},page);
  assert.deepEqual(radios(page.body),[{id:C,checked:true},{id:B,checked:false}]);
  const current=switchFixture({memory:memoryStore({[ISSUER+'|'+SUBJECT]:A})});
  const own=(await current.sessions.issue({identityId:SUBJECT,companyId:A})).cookie.split(';')[0];
  const other=response();await current.handler({url:SWITCH_COMPANY_PATH,method:'GET',headers:{cookie:own}},other);
  assert.deepEqual(radios(other.body),[{id:B,checked:false},{id:C,checked:false}]);
});

test('switch-company still switches when the memory write fails, logging a code only',async()=>{
  const logs=[];
  const f=switchFixture({logs,memory:{async read(){return null},async record(){throw Error('down')}}});
  const cookie=(await f.sessions.issue({identityId:SUBJECT,companyId:A})).cookie.split(';')[0];
  const page=response();await f.handler({url:SWITCH_COMPANY_PATH,method:'GET',headers:{cookie}},page);
  const done=response();await f.handler(switchPost(cookie,'state='+stateOf(page.body)+'&organisation_id='+B),done);
  assert.equal(done.status,303);
  assert.ok(logs.some(([code,fields])=>code==='last_company_write_failed'&&Object.keys(fields).length===0));
});

test('product selection flow uses an optional memory the same way',async()=>{
  const memory=memoryStore({[ISSUER+'|'+SUBJECT]:B});
  const productBinding='p'.repeat(43);
  const flow=createProductSelectionHttp({applicationId:'desk',origin:'https://desk.example',selectionStore:oneUse(),lastChoiceStore:memory,
    listOrganisations:async()=>[{id:A,name:'Alpha'},{id:B,name:'Beta'}],
    resolveLocalIdentity:async({organisationId})=>({authorised:true,organisationId,localUserId:'u1',localAccountId:'acc1'}),
    establishSession:async()=>'titan_desk_session='+'S'.repeat(43)+'; Path=/; Secure; HttpOnly; SameSite=Lax'});
  const page=response();await flow.begin({issuer:ISSUER,subject:SUBJECT,browserBinding:productBinding,allowedCompanyIds:[A,B]},page);
  assert.deepEqual(radios(page.body),[{id:B,checked:true},{id:A,checked:false}]);
  const req={url:'/auth/titan/desk/select',method:'POST',headers:{origin:'https://desk.example','sec-fetch-site':'same-origin',
    cookie:'titan_desk_oidc_binding='+productBinding,'content-type':'application/x-www-form-urlencoded'},
    async *[Symbol.asyncIterator](){yield Buffer.from('state='+stateOf(page.body)+'&organisation_id='+A)}};
  const done=response();await flow.handle(req,done);
  assert.equal(done.status,303);
  assert.equal(memory.rows.get(ISSUER+'|'+SUBJECT),A);
});
