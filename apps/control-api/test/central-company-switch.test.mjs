import test from 'node:test';
import assert from 'node:assert/strict';
import {createCentralCompanySwitch,SWITCH_COMPANY_PATH} from '../src/central-company-switch.mjs';
import {createCentralSessionManager} from '../src/central-session.mjs';
import {createCentralBrowserRouter} from '../src/central-browser-router.mjs';
import {renderCentralLauncher} from '../src/central-launcher.mjs';

const ISSUER='https://issuer.example';
const ORIGIN='https://central.example';
const A='00000000-0000-4000-8000-000000000001';
const B='00000000-0000-4000-8000-000000000002';
const C='00000000-0000-4000-8000-000000000003';
const response=()=>({status:0,headers:{},body:'',writeHead(status,headers){this.status=status;this.headers=headers},end(value=''){this.body=value}});
const cookieOf=issued=>issued.cookie.split(';')[0];
const get=(cookie,url=SWITCH_COMPANY_PATH)=>({url,method:'GET',headers:cookie?{cookie}:{}});
function post(cookie,body,{origin=ORIGIN,site='same-origin',url=SWITCH_COMPANY_PATH,type='application/x-www-form-urlencoded'}={}){
  const headers={'content-type':type};
  if(cookie)headers.cookie=cookie;
  if(origin)headers.origin=origin;
  if(site)headers['sec-fetch-site']=site;
  return {url,method:'POST',headers,async *[Symbol.asyncIterator](){yield Buffer.from(body)}};
}
const stateOf=body=>/name="state" value="([^"]+)"/.exec(body)?.[1];

function fixture({members={'user_1':[A,B]},recheck=null,names={[A]:'Alpha & Co',[B]:'<b>Bravo</b>',[C]:'Charlie'}}={}){
  const rows=new Map(),selection=new Map(),rechecks=[];
  const store={
    async insert(r){rows.set(r.digest,r)},
    async find(d){return rows.get(d)??null},
    async delete(d){return rows.delete(d)}
  };
  const sessions=createCentralSessionManager({store});
  const membersOf=subject=>members[subject]??[];
  const selectionStore={async save(k,v){selection.set(k,v)},async consume(k){const v=selection.get(k);selection.delete(k);return v??null}};
  const handler=createCentralCompanySwitch({
    sessions,selectionStore,issuer:ISSUER,origin:ORIGIN,
    listEligibleCompanies:async({issuer,subject})=>issuer===ISSUER?membersOf(subject).map(companyId=>({companyId,authorised:true})):[],
    listOrganisations:async({issuer,subject})=>issuer===ISSUER?membersOf(subject).map(id=>({id,name:names[id]})):[],
    recheckCompany:async({issuer,subject,companyId})=>{rechecks.push({subject,companyId});
      return recheck?recheck({subject,companyId}):issuer===ISSUER&&membersOf(subject).includes(companyId);}
  });
  return {handler,sessions,rows,selection,rechecks,members};
}
async function signIn(f,identityId='user_1',companyId=A){return cookieOf(await f.sessions.issue({identityId,companyId}));}
async function choices(f,cookie){
  const res=response();
  assert.equal(await f.handler(get(cookie),res),true);
  return res;
}

test('switch page lists only the other companies of the signed-in member, escaped, with a one-use state',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const res=await choices(f,cookie);
  assert.equal(res.status,200);
  assert.match(res.headers['content-security-policy'],/form-action 'self'/);
  assert.equal(res.headers['cache-control'],'no-store, private');
  assert.match(res.body,/&lt;b&gt;Bravo&lt;\/b&gt;/);
  assert.doesNotMatch(res.body,/<b>Bravo/);
  assert.doesNotMatch(res.body,new RegExp(A),'the current company is not offered');
  assert.match(res.body,new RegExp('value="'+B+'"'));
  assert.match(res.body,/<legend>/);
  assert.match(res.body,/href="\/central"/);
  const state=stateOf(res.body);
  assert.ok(state);
  assert.deepEqual(f.selection.get(state).organisationIds,[B]);
});

test('same-origin POST switches company: old session revoked, new session for the chosen company',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const state=stateOf((await choices(f,cookie)).body);
  const res=response();
  await f.handler(post(cookie,'state='+state+'&organisation_id='+B),res);
  assert.equal(res.status,303);
  assert.equal(res.headers.location,'/central');
  const next=res.headers['set-cookie'].split(';')[0];
  assert.notEqual(next,cookie);
  assert.equal(await f.sessions.resolve({headers:{cookie}}),null,'the old company session is revoked');
  assert.deepEqual(await f.sessions.resolve({headers:{cookie:next}}),{identityId:'user_1',companyId:B});
  assert.equal(f.rows.size,1);
  assert.deepEqual(f.rechecks,[{subject:'user_1',companyId:B}]);
  // The state is one-use: a replay is refused even with the new session.
  const replay=response();
  await f.handler(post(next,'state='+state+'&organisation_id='+B),replay);
  assert.equal(replay.status,403);
});

test('a company the person is not a member of is refused, even if posted directly',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const state=stateOf((await choices(f,cookie)).body);
  const res=response();
  await f.handler(post(cookie,'state='+state+'&organisation_id='+C),res);
  assert.equal(res.status,403);
  assert.deepEqual(await f.sessions.resolve({headers:{cookie}}),{identityId:'user_1',companyId:A});
  assert.equal(f.rechecks.length,0);
});

test('membership revoked between the page and the POST is refused and the session is kept',async()=>{
  const f=fixture({recheck:()=>false}),cookie=await signIn(f);
  const state=stateOf((await choices(f,cookie)).body);
  const res=response();
  await f.handler(post(cookie,'state='+state+'&organisation_id='+B),res);
  assert.equal(res.status,403);
  assert.equal(res.headers['set-cookie'],undefined);
  assert.deepEqual(await f.sessions.resolve({headers:{cookie}}),{identityId:'user_1',companyId:A});
});

test('a state issued to one session cannot be completed by another person or another session',async()=>{
  const f=fixture({members:{user_1:[A,B],user_2:[A,B]}});
  const mine=await signIn(f,'user_1'),theirs=await signIn(f,'user_2'),myOther=await signIn(f,'user_1');
  const state=stateOf((await choices(f,mine)).body);
  const other=response();
  await f.handler(post(theirs,'state='+state+'&organisation_id='+B),other);
  assert.equal(other.status,403);
  const state2=stateOf((await choices(f,mine)).body);
  const sameUser=response();
  await f.handler(post(myOther,'state='+state2+'&organisation_id='+B),sameUser);
  assert.equal(sameUser.status,403);
  assert.deepEqual(await f.sessions.resolve({headers:{cookie:theirs}}),{identityId:'user_2',companyId:A});
  assert.deepEqual(await f.sessions.resolve({headers:{cookie:mine}}),{identityId:'user_1',companyId:A});
});

test('CSRF: cross-origin, missing Origin, missing or cross-site Sec-Fetch-Site and query strings are refused before any state is used',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const state=stateOf((await choices(f,cookie)).body);
  const body='state='+state+'&organisation_id='+B;
  for(const options of [{origin:'https://attacker.example'},{origin:null},{site:null},{site:'cross-site'},{site:'same-site'},{url:SWITCH_COMPANY_PATH+'?organisation_id='+B}]){
    const res=response();
    await f.handler(post(cookie,body,options),res);
    assert.equal(res.status,403,JSON.stringify(options));
  }
  assert.ok(f.selection.has(state),'refused requests do not consume the state');
  assert.equal(f.rechecks.length,0);
  const ok=response();
  await f.handler(post(cookie,body),ok);
  assert.equal(ok.status,303);
});

test('malformed forms, wrong media type and extra fields are refused',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const state=stateOf((await choices(f,cookie)).body);
  for(const [body,options] of [
    ['state='+state+'&organisation_id='+B+'&subject=user_2',{}],
    ['state='+state,{}],
    ['state='+state+'&organisation_id='+B,{type:'application/json'}],
    ['x'.repeat(5000),{}],
  ]){
    const res=response();
    await f.handler(post(cookie,body,options),res);
    assert.equal(res.status,400);
  }
  assert.deepEqual(await f.sessions.resolve({headers:{cookie}}),{identityId:'user_1',companyId:A});
});

test('signed-out requests get 401; other methods 405; query on GET 400; unrelated paths fall through',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const anonymous=response();await f.handler(get(undefined),anonymous);assert.equal(anonymous.status,401);
  const forged=response();await f.handler(get('__Host-titan-central='+'Z'.repeat(43)),forged);assert.equal(forged.status,401);
  const anonymousPost=response();await f.handler(post(undefined,'state='+'s'.repeat(43)+'&organisation_id='+B),anonymousPost);assert.equal(anonymousPost.status,401);
  const put=response();await f.handler({url:SWITCH_COMPANY_PATH,method:'PUT',headers:{cookie}},put);assert.equal(put.status,405);
  const query=response();await f.handler(get(cookie,SWITCH_COMPANY_PATH+'?company='+B),query);assert.equal(query.status,400);
  const other=response();assert.equal(await f.handler(get(cookie,'/central'),other),false);assert.equal(other.status,0);
});

test('a person with one company sees that there is nothing to switch to',async()=>{
  const f=fixture({members:{user_1:[A]}}),cookie=await signIn(f);
  const res=await choices(f,cookie);
  assert.equal(res.status,200);
  assert.match(res.body,/no other company/);
  assert.equal(f.selection.size,0);
});

test('authority failure answers 503 and changes nothing',async()=>{
  const f=fixture(),cookie=await signIn(f);
  const state=stateOf((await choices(f,cookie)).body);
  const broken=createCentralCompanySwitch({sessions:f.sessions,selectionStore:{save:async()=>{},consume:async()=>{throw Error('down')}},issuer:ISSUER,origin:ORIGIN,
    listEligibleCompanies:async()=>{throw Error('down')},listOrganisations:async()=>[],recheckCompany:async()=>true});
  const page=response();await broken(get(cookie),page);assert.equal(page.status,503);
  const res=response();await broken(post(cookie,'state='+state+'&organisation_id='+B),res);assert.equal(res.status,503);
  assert.deepEqual(await f.sessions.resolve({headers:{cookie}}),{identityId:'user_1',companyId:A});
});

test('construction requires trusted dependencies and an HTTPS origin',()=>{
  const deps={sessions:{resolve(){},rotate(){}},selectionStore:{save(){},consume(){}},listEligibleCompanies(){},listOrganisations(){},recheckCompany(){},issuer:ISSUER,origin:ORIGIN};
  assert.doesNotThrow(()=>createCentralCompanySwitch(deps));
  for(const change of [{origin:'http://central.example'},{origin:'https://central.example/path'},{issuer:'http://issuer.example'},{sessions:{resolve(){}}},{recheckCompany:undefined},{selectionStore:{save(){}}}]){
    assert.throws(()=>createCentralCompanySwitch({...deps,...change}),TypeError);
  }
});

test('launcher shows the switch link only when switching is enabled',()=>{
  const products=['sorted','supercharged','lms','scheduled','synced','solo'].map(id=>({id,status:'denied'}));
  const company={id:A,name:'Alpha'};
  assert.match(renderCentralLauncher({company,products,destinations:{},switchEnabled:true}),/href="\/central\/switch-company"/);
  assert.doesNotMatch(renderCentralLauncher({company,products,destinations:{}}),/switch-company/);
});

// Router mount: the route is served only by the Central browser router, which is off unless TITAN_CENTRAL_BROWSER_ENABLED=1.
const env={
  TITAN_CENTRAL_BROWSER_ENABLED:'1',TITAN_CENTRAL_BROWSER_ORIGIN:ORIGIN+'/',
  TITAN_CENTRAL_BROWSER_REDIRECT_URI:ORIGIN+'/auth/central/callback',
  TITAN_CENTRAL_BROWSER_CLIENT_ID:'central-client',TITAN_CENTRAL_BROWSER_CLIENT_SECRET:'test-secret',
  TITAN_OIDC_ISSUER:ISSUER,TITAN_OIDC_JWKS_URI:ISSUER+'/jwks',TITAN_OIDC_STATE_KEY:Buffer.alloc(32,1).toString('base64'),
  TITAN_CENTRAL_SORTED_ORIGIN:'https://sorted.example/',TITAN_CENTRAL_SUPERCHARGED_ORIGIN:'https://supercharged.example/',TITAN_CENTRAL_LMS_ORIGIN:'https://lms.example/'
};
function routerFixture(memberOf=[A,B]){
  const rows=new Map(),selection=new Map();
  const launcherStore={async insert(r){rows.set(r.digest,r)},async find(d){return rows.get(d)??null},async delete(d){return rows.delete(d)}};
  let scoped=null;
  const pool={async connect(){return {
    async query(sql,args){
      if(sql.includes("set_config('titan.organisation_id'"))scoped=args[0];
      if(sql.includes('central_eligible_companies'))return {rows:memberOf.map((id,i)=>({organisation_id:id,logto_organisation_id:'logto-'+i}))};
      if(sql.includes('FROM titan.identities'))return {rows:[{id:'identity-1',logto_subject:'subject-1',state:'active'}]};
      if(sql.includes('FROM titan.organisations'))return {rows:memberOf.includes(args[0])?[{id:args[0],logto_organisation_id:'logto',state:'active'}]:[]};
      if(sql.includes('FROM titan.memberships'))return {rows:memberOf.includes(args[1])?[{id:'m',identity_id:'identity-1',organisation_id:args[1],role:'member',state:'active',expires_at:null,revision:1}]:[]};
      if(sql.includes('FROM titan.entitlements'))return {rows:[{id:'e',organisation_id:args[0],application_id:args[1],state:'active',features:[],expires_at:null,revision:1}]};
      if(sql.includes('FROM titan.local_account_links'))return {rows:[]};
      return {rows:[]};
    },release(){}}}};
  const router=createCentralBrowserRouter({env,pool,getCompanyName:async c=>'Company '+c.logtoOrganisationId,launcherStore,
    selectionStore:{async save(k,v){selection.set(k,v)},async consume(k){const v=selection.get(k);selection.delete(k);return v??null}},
    verifyIdToken:async()=>{throw Error('not used')}});
  return {router,rows,launcherStore,scoped:()=>scoped};
}
test('Central browser router serves the switch route and the launcher links to it',async()=>{
  const f=routerFixture();
  const sessions=createCentralSessionManager({store:f.launcherStore});
  const cookie=cookieOf(await sessions.issue({identityId:'subject-1',companyId:A}));
  const launcher=response();await f.router.handler({url:'/central',method:'GET',headers:{cookie}},launcher);
  assert.equal(launcher.status,200);
  assert.match(launcher.body,/href="\/central\/switch-company"/);
  const page=response();await f.router.handler(get(cookie),page);
  assert.equal(page.status,200);
  assert.match(page.body,new RegExp('value="'+B+'"'));
  const res=response();
  await f.router.handler(post(cookie,'state='+stateOf(page.body)+'&organisation_id='+B),res);
  assert.equal(res.status,303);
  assert.equal(f.scoped(),B,'membership recheck ran in the chosen company scope');
  const next=res.headers['set-cookie'].split(';')[0];
  assert.deepEqual(await sessions.resolve({headers:{cookie:next}}),{identityId:'subject-1',companyId:B});
  assert.equal(await sessions.resolve({headers:{cookie}}),null);
  const cross=response();
  await f.router.handler(post(next,'state='+'s'.repeat(43)+'&organisation_id='+A,{origin:'https://attacker.example'}),cross);
  assert.equal(cross.status,403);
});
test('the switch route is not served when the Central browser router is off',()=>{
  assert.equal(createCentralBrowserRouter({env:{}}),null);
  assert.equal(createCentralBrowserRouter({env:{TITAN_CENTRAL_BROWSER_ENABLED:'0'}}),null);
});
