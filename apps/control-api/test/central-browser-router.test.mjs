import test from 'node:test';
import assert from 'node:assert/strict';
import {createCentralBrowserRouter} from '../src/central-browser-router.mjs';

const A='00000000-0000-4000-8000-000000000001';
const B='00000000-0000-4000-8000-000000000002';
const env={
  TITAN_CENTRAL_BROWSER_ENABLED:'1',
  TITAN_CENTRAL_BROWSER_ORIGIN:'https://central.example/',
  TITAN_CENTRAL_BROWSER_REDIRECT_URI:'https://central.example/auth/central/callback',
  TITAN_CENTRAL_BROWSER_CLIENT_ID:'central-client',
  TITAN_CENTRAL_BROWSER_CLIENT_SECRET:'test-secret',
  TITAN_OIDC_ISSUER:'https://issuer.example',
  TITAN_OIDC_JWKS_URI:'https://issuer.example/jwks',
  TITAN_OIDC_STATE_KEY:Buffer.alloc(32,1).toString('base64'),
  TITAN_CENTRAL_SORTED_ORIGIN:'https://sorted.example/',
  TITAN_CENTRAL_SUPERCHARGED_ORIGIN:'https://supercharged.example/',
  TITAN_CENTRAL_LMS_ORIGIN:'https://lms.example/'
};
const res=()=>({status:0,headers:{},body:'',writeHead(status,headers){this.status=status;this.headers=headers},end(body=''){this.body=body}});
const req=(url,method='GET',headers={})=>({url,method,headers});
function setup({concurrencyLimits,delaySave,envExtra={},lastChoiceStore,centralAdmin}={}){
  const sessions=new Map(),loginState=new Map(),selectionState=new Map(),calls=[];
  let nonce;
  const store={
    async insert(record){sessions.set(record.digest,record)},
    async find(key){return sessions.get(key)??null},
    async delete(key){return sessions.delete(key)}
  };
  const db={async connect(){return {
    async query(sql,args){
      calls.push([sql,args]);
      if(sql.includes('central_eligible_companies'))return {rows:[{organisation_id:A,logto_organisation_id:'logto-a'}]};
      if(sql.includes('FROM titan.identities'))return {rows:[{id:'identity-1',logto_subject:'subject-1',state:'active'}]};
      if(sql.includes('FROM titan.organisations'))return {rows:[{id:A,logto_organisation_id:'logto-a',state:'active'}]};
      if(sql.includes('FROM titan.memberships'))return {rows:[{id:'membership-1',identity_id:'identity-1',organisation_id:A,role:'owner',state:'active',expires_at:null,revision:1}]};
      if(sql.includes('FROM titan.entitlements'))return {rows:[{id:'entitlement-1',organisation_id:A,application_id:args[1],state:'active',features:[],expires_at:null,revision:1}]};
      if(sql.includes('FROM titan.local_account_links'))return {rows:[{id:'link-1',identity_id:'identity-1',organisation_id:A,application_id:args[2],local_user_id:'user',local_account_id:'account',state:'verified',verified_at:new Date(),revision:1}]};
      return {rows:[]};
    },release(){}
  }}};
  const router=createCentralBrowserRouter({
    env:{...env,...envExtra},pool:db,...(lastChoiceStore?{lastChoiceStore}:{}),...(centralAdmin?{centralAdmin}:{}),getCompanyName:async()=> 'Verified & Co',launcherStore:store,
    ...(concurrencyLimits?{concurrencyLimits}:{}),
    stateStore:{async save(key,value){if(delaySave)await delaySave();loginState.set(key,value);nonce=value.nonce},async consume(key){const found=loginState.get(key);loginState.delete(key);return found??null}},
    selectionStore:{async save(key,value){selectionState.set(key,value)},async consume(key){const found=selectionState.get(key);selectionState.delete(key);return found??null}},
    verifyIdToken:async()=>({iss:env.TITAN_OIDC_ISSUER,aud:env.TITAN_CENTRAL_BROWSER_CLIENT_ID,sub:'subject-1',nonce,exp:Math.floor(Date.now()/1000)+300,iat:Math.floor(Date.now()/1000)}),
    fetcher:async(url)=>String(url).includes('.well-known')?{ok:true,text:async()=>JSON.stringify({issuer:env.TITAN_OIDC_ISSUER,authorization_endpoint:'https://issuer.example/authorize',token_endpoint:'https://issuer.example/token'})}:{ok:true,json:async()=>({id_token:'signed-token-mocked',access_token:'access-token',token_type:'Bearer'})}
  });
  return {router,calls,sessions};
}
test('browser feature defaults disabled; invalid flag fails at startup',()=>{
  assert.equal(createCentralBrowserRouter({env:{}}),null);
  assert.equal(createCentralBrowserRouter({env:{TITAN_CENTRAL_BROWSER_ENABLED:'0'}}),null);
  assert.throws(()=>createCentralBrowserRouter({env:{TITAN_CENTRAL_BROWSER_ENABLED:'yes'}}),TypeError);
});
test('enabled mode requires trusted company lookup and exact HTTPS callback',()=>{
  assert.throws(()=>createCentralBrowserRouter({env,pool:{connect:async()=>{}}}),/company name authority/);
  assert.throws(()=>createCentralBrowserRouter({env:{...env,TITAN_CENTRAL_BROWSER_REDIRECT_URI:'https://attacker.example/auth/central/callback'},pool:{connect:async()=>{}},getCompanyName:async()=> 'a'}),/callback mismatch/);
  assert.throws(()=>createCentralBrowserRouter({env:{...env,TITAN_CENTRAL_BROWSER_ORIGIN:'http://central.example/'},pool:{connect:async()=>{}},getCompanyName:async()=> 'a'}),/HTTPS origin/);
});
test('enabled browser router connects OIDC callback, RLS launcher, and durable logout',async()=>{
  const f=setup();
  const anonymous=res();
  assert.equal(await f.router.handler(req('/central'),anonymous),true);
  assert.equal(anonymous.status,401);
  const begin=res();await f.router.handler(req('/auth/central/start'),begin);
  assert.equal(begin.status,303);
  const params=new URL(begin.headers.location).searchParams;
  assert.equal(params.get('redirect_uri'),env.TITAN_CENTRAL_BROWSER_REDIRECT_URI);
  const correlation=begin.headers['set-cookie'].split(';')[0];
  const complete=res();await f.router.handler(req('/auth/central/callback?state='+params.get('state')+'&code=code','GET',{cookie:correlation}),complete);
  assert.equal(complete.status,303);
  const token=complete.headers['set-cookie'][1].split(';')[0];
  const page=res();await f.router.handler(req('/central','GET',{cookie:token}),page);
  assert.equal(page.status,200);
  assert.match(page.body,/Verified &amp; Co/);
  assert.match(page.body,/Sign out of Central/);
  assert.ok(f.calls.some(([sql])=>sql.includes('central_eligible_companies')));
  const logout=res();
  await f.router.handler(req('/auth/central/logout','POST',{origin:'https://central.example',cookie:token,'content-length':'0','sec-fetch-site':'same-origin'}),logout);
  assert.equal(logout.status,303);
  const after=res();await f.router.handler(req('/central','GET',{cookie:token}),after);
  assert.equal(after.status,401);
});
test('unrecognised paths are delegated without response',async()=>{
  const f=setup(),r=res();
  assert.equal(await f.router.handler(req('/v1/access/check'),r),false);
  assert.equal(r.status,0);
});

test('browser startup validates 256-bit state key from its provided environment',()=>{
  assert.throws(()=>createCentralBrowserRouter({
    env:{...env,TITAN_OIDC_STATE_KEY:'bad'},
    pool:{connect:async()=>{}},
    getCompanyName:async()=> 'Trusted Company'
  }),/base64 encoding of 32 bytes/);
});

test('browser launcher caps OIDC starts and releases capacity after the outstanding request finishes',async()=>{
 let entered,release;
 const started=new Promise(resolve=>entered=resolve);
 const blocked=new Promise(resolve=>release=resolve);
 let saves=0;
 const f=setup({concurrencyLimits:{perKey:1,globalLimit:1},
  delaySave:async()=>{saves++;entered();await blocked}});
 const firstRes=res();
 const first=f.router.handler(req('/auth/central/start'),firstRes);
 await started;
 const denied=res();
 await f.router.handler(req('/auth/central/start'),denied);
 assert.equal(denied.status,429);
 assert.equal(saves,1);
 release();await first;
 assert.equal(firstRes.status,303);
 const next=res();
 await f.router.handler(req('/auth/central/start'),next);
 assert.equal(next.status,303);
 assert.equal(saves,2);
});

test('Central browser origin with non-default port is rejected before registration',()=>{
 assert.throws(()=>createCentralBrowserRouter({
  env:{...env,TITAN_CENTRAL_BROWSER_ORIGIN:'https://central.example:8443/',
   TITAN_CENTRAL_BROWSER_REDIRECT_URI:'https://central.example:8443/auth/central/callback'},
  pool:{connect:async()=>{}},getCompanyName:async()=> 'Company'
 }),/HTTPS origin/);
});

test('remember-last-company flag is off by default, strict, and leaves single-company sign-in unchanged',async()=>{
  assert.throws(()=>createCentralBrowserRouter({env:{...env,TITAN_CENTRAL_REMEMBER_LAST_COMPANY:'yes'},pool:{connect:async()=>{}},getCompanyName:async()=> 'a'}),/remember-last-company flag/);
  const used=[];
  const memory={async read(x){used.push(['read',x]);return null},async record(x){used.push(['record',x])}};
  for(const envExtra of [{},{TITAN_CENTRAL_REMEMBER_LAST_COMPANY:'0'},{TITAN_CENTRAL_REMEMBER_LAST_COMPANY:'1'}]){
    const f=setup({envExtra,lastChoiceStore:memory});
    const begin=res();await f.router.handler(req('/auth/central/start'),begin);
    const params=new URL(begin.headers.location).searchParams;
    const correlation=begin.headers['set-cookie'].split(';')[0];
    const complete=res();await f.router.handler(req('/auth/central/callback?state='+params.get('state')+'&code=code','GET',{cookie:correlation}),complete);
    // Exactly one company: no list, straight to the launcher, and the memory is never read or written.
    assert.equal(complete.status,303);
    assert.equal(complete.headers.location,'/central');
  }
  assert.deepEqual(used,[]);
});

// Company admin page (issue #34): off unless TITAN_CENTRAL_ADMIN_ENABLED=1; on, the first sign-in accepts invitations.
async function signInThrough(f){
  const begin=res();await f.router.handler(req('/auth/central/start'),begin);
  const params=new URL(begin.headers.location).searchParams;
  const correlation=begin.headers['set-cookie'].split(';')[0];
  const complete=res();await f.router.handler(req('/auth/central/callback?state='+params.get('state')+'&code=code','GET',{cookie:correlation}),complete);
  assert.equal(complete.status,303);
  return complete.headers['set-cookie'][1].split(';')[0];
}
test('company admin page is off by default: no route, no launcher link, no invitation step at sign-in',async()=>{
  const f=setup();
  const token=await signInThrough(f);
  const admin=res();
  assert.equal(await f.router.handler(req('/central/admin','GET',{cookie:token}),admin),false);
  assert.equal(admin.status,0);
  const page=res();await f.router.handler(req('/central','GET',{cookie:token}),page);
  assert.doesNotMatch(page.body,/Company admin/);
  assert.ok(!f.calls.some(([sql])=>sql.includes('central_invited_memberships')));
  assert.throws(()=>setup({envExtra:{TITAN_CENTRAL_ADMIN_ENABLED:'yes'}}),/TITAN_CENTRAL_ADMIN_ENABLED/);
  assert.throws(()=>setup({envExtra:{TITAN_CENTRAL_ADMIN_ENABLED:'1'}}),/requires the operator plane/);
});
test('company admin page on: invitations are accepted before company discovery, the page is served and linked',async()=>{
  const order=[];
  const centralAdmin={
    async acceptInvitations({subject}){order.push(['accept',subject]);return 1;},
    async invite(){throw new Error('not used');},
    async isCompanyAdmin(subject,org){return subject==='subject-1'&&org===A?{role:'owner'}:undefined;},
    async isOperator(){return false;},
    async readCompany(subject,org){order.push(['read',org]);return {organisation:{id:org,logtoOrganisationId:'logto-a',state:'active'},apps:[],people:[],truncated:false};},
    async listCompanies(){return {companies:[],truncated:false};},
    async changeMember(){throw new Error('not used');},
    delegableRoles:()=>['admin','manager','member','learner'],outranks:()=>true
  };
  const f=setup({envExtra:{TITAN_CENTRAL_ADMIN_ENABLED:'1'},centralAdmin});
  const before=f.calls.length;
  const token=await signInThrough(f);
  assert.deepEqual(order,[['accept','subject-1']]);
  const discovery=f.calls.findIndex(([sql],i)=>i>=before&&sql.includes('central_eligible_companies'));
  assert.ok(discovery>=before,'discovery still runs after acceptance');
  const page=res();await f.router.handler(req('/central','GET',{cookie:token}),page);
  assert.match(page.body,/href="\/central\/admin">Company admin/);
  const admin=res();
  assert.equal(await f.router.handler(req('/central/admin','GET',{cookie:token}),admin),true);
  assert.equal(admin.status,200);
  assert.match(admin.body,/Verified &amp; Co/);
  assert.deepEqual(order.at(-1),['read',A]);
});
test('a failing invitation step never blocks sign-in',async()=>{
  const centralAdmin={async acceptInvitations(){throw new Error('db down');},async invite(){},async isCompanyAdmin(){},async isOperator(){return false;},
    async readCompany(){},async listCompanies(){},async changeMember(){},delegableRoles:()=>[],outranks:()=>false};
  const f=setup({envExtra:{TITAN_CENTRAL_ADMIN_ENABLED:'1'},centralAdmin});
  const token=await signInThrough(f);
  const page=res();await f.router.handler(req('/central','GET',{cookie:token}),page);
  assert.equal(page.status,200);
});

test('optional Scheduled, Synced and Solo launcher origins: unset is fine, a set one must be an HTTPS origin',()=>{
  const base={pool:{connect:async()=>{}},getCompanyName:async()=> 'a'};
  assert.ok(createCentralBrowserRouter({env,...base}));
  assert.ok(createCentralBrowserRouter({env:{...env,TITAN_CENTRAL_SCHEDULED_ORIGIN:'https://app.scheduledat.work',TITAN_CENTRAL_SYNCED_ORIGIN:'https://app.syncedat.work',TITAN_CENTRAL_SOLO_ORIGIN:''},...base}));
  for(const name of ['TITAN_CENTRAL_SCHEDULED_ORIGIN','TITAN_CENTRAL_SYNCED_ORIGIN','TITAN_CENTRAL_SOLO_ORIGIN']){
    assert.throws(()=>createCentralBrowserRouter({env:{...env,[name]:'http://app.example.work'},...base}),/HTTPS origins/,name);
    assert.throws(()=>createCentralBrowserRouter({env:{...env,[name]:'https://sorted.example/'},...base}),/distinct/,name);
  }
});
