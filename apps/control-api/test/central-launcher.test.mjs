import test from 'node:test';
import assert from 'node:assert/strict';
import {createCentralLauncherHandler,renderCentralLauncher,validateLauncherDestinations} from '../src/central-launcher.mjs';
const companyId='00000000-0000-4000-8000-000000000001';
const destinations={sorted:'https://sorted.example/',supercharged:'https://supercharged.example/',lms:'https://lms.example/',scheduled:'https://scheduled.example/'};
const products=[{id:'sorted',status:'allowed'},{id:'supercharged',status:'denied'},{id:'lms',status:'unavailable'},{id:'scheduled',status:'denied'},{id:'synced',status:'denied'},{id:'solo',status:'denied'}];
const tail=[{id:'synced',status:'denied'},{id:'solo',status:'denied'}];
const data={authorised:true,company:{id:companyId,name:'Example & Co'},products};
function fakeRes(){return {status:null,headers:null,body:null,writeHead(status,headers){this.status=status;this.headers=headers},end(body){this.body=body}}}
const make = (overrides={}) => createCentralLauncherHandler({resolveSession:async()=>({identityId:'user_1',companyId}),readProducts:async()=>data,destinations,...overrides});
test('renders product decisions from a trusted company scope, not client query parameters',async()=>{
  const res=fakeRes();let scope;
  const handler=make({readProducts:async args=>{scope=args;return data}});
  assert.equal(await handler({url:'/central?company_id=evil',method:'GET'},res),true);
  assert.equal(res.status,200);assert.deepEqual(scope,{identityId:'user_1',companyId});
  assert.match(res.body,/Example &amp; Co/);assert.match(res.body,/Open Sorted/);
  assert.doesNotMatch(res.body,/Open Supercharged|Open LMS|Open Scheduled/);
  assert.match(res.headers['content-security-policy'],/frame-ancestors 'none'/);
  assert.equal(res.headers['cache-control'],'no-store, private');
});
test('unknown paths are not handled',async()=>{const res=fakeRes();assert.equal(await make()({url:'/v1/access/check',method:'GET'},res),false);assert.equal(res.status,null)});
test('missing session fails closed and never reads product access',async()=>{
  let n=0;const res=fakeRes();await make({resolveSession:async()=>null,readProducts:async()=>{n++;return data}})({url:'/central',method:'GET'},res);
  assert.equal(res.status,401);assert.equal(n,0);
});
test('a mismatched company or revoked membership fails closed',async()=>{
  for(const record of [{...data,authorised:false},{...data,company:{...data.company,id:'00000000-0000-4000-8000-000000000002'}}]){
    const res=fakeRes();await make({readProducts:async()=>record})({url:'/central',method:'GET'},res);assert.equal(res.status,403);
  }
});
test('scheduled is rendered as its own product with a distinct decision',async()=>{
  const res=fakeRes();
  const allowedAll=[{id:'sorted',status:'allowed'},{id:'supercharged',status:'allowed'},{id:'lms',status:'allowed'},{id:'scheduled',status:'allowed'},...tail];
  await make({readProducts:async()=>({...data,products:allowedAll})})({url:'/central',method:'GET'},res);
  assert.equal(res.status,200);
  assert.match(res.body,/<h2>Scheduled<\/h2>/);
  assert.match(res.body,/Open Scheduled/);
  assert.match(res.body,/href="https:\/\/scheduled\.example\/"/);
});
test('scheduled navigation is not authorisation: a denied scheduled decision never links',async()=>{
  const res=fakeRes();
  await make({readProducts:async()=>({...data,products:[
    {id:'sorted',status:'allowed'},{id:'supercharged',status:'allowed'},{id:'lms',status:'allowed'},{id:'scheduled',status:'denied'},...tail
  ]})})({url:'/central',method:'GET'},res);
  assert.equal(res.status,200);
  assert.doesNotMatch(res.body,/Open Scheduled|scheduled\.example/);
  assert.match(res.body,/Not included/);
});
test('allowed scheduled without a configured destination is unavailable, not launchable',async()=>{
  const res=fakeRes();
  const {scheduled:_omitted,...withoutScheduled}=destinations;
  await make({destinations:withoutScheduled,readProducts:async()=>({...data,products:[
    {id:'sorted',status:'allowed'},{id:'supercharged',status:'allowed'},{id:'lms',status:'allowed'},{id:'scheduled',status:'allowed'},...tail
  ]})})({url:'/central',method:'GET'},res);
  assert.equal(res.status,200);
  assert.doesNotMatch(res.body,/Open Scheduled/);
  assert.match(res.body,/Access unavailable/);
});
test('a decision list that omits scheduled fails closed',async()=>{
  const res=fakeRes();
  await make({readProducts:async()=>({...data,products:products.filter(p=>p.id!=='scheduled')})})({url:'/central',method:'GET'},res);
  assert.equal(res.status,503);
  assert.doesNotMatch(res.body,/Open /);
});
test('unknown product identifiers are rejected, including non-canonical scheduled spellings',()=>{
  assert.throws(()=>validateLauncherDestinations({scheduled:'https://scheduled.example/',field:'https://field.example/'}),TypeError);
  assert.throws(()=>validateLauncherDestinations({Scheduled:'https://scheduled.example/'}),TypeError);
  assert.throws(()=>renderCentralLauncher({company:{id:companyId,name:'Example'},
    products:[...products.slice(0,3),{id:'Scheduled',status:'allowed'},...tail],destinations}),TypeError);
});
test('malformed decision fails unavailable, never grants',async()=>{
  const res=fakeRes();await make({readProducts:async()=>({...data,products:[...products,{id:'sorted',status:'allowed'}]})})({url:'/central',method:'GET'},res);
  assert.equal(res.status,503);
});
test('errors do not leak secrets or exception internals',async()=>{
  const res=fakeRes();await make({readProducts:async()=>{throw Error('database secret')}})({url:'/central',method:'GET'},res);
  assert.equal(res.status,503);assert.equal(res.body,'Launcher unavailable');
});
test('rejects unsafe, duplicate, and attacker-controlled destinations',()=>{
  for(const bad of ['http://sorted.example/','https://sorted.example/evil','https://evil@sorted.example/','https://sorted.example/?redirect=bad','https://sorted.example/#fragment']){
    assert.throws(()=>validateLauncherDestinations({sorted:bad}),TypeError);
  }
  assert.throws(()=>validateLauncherDestinations({sorted:'https://same.example/',lms:'https://same.example/'}),TypeError);
});
test('escapes untrusted company names',()=>{
  const html=renderCentralLauncher({company:{id:companyId,name:'<img src=x onerror=alert(1)>'},products,destinations});
  assert.doesNotMatch(html,/<img/);assert.match(html,/&lt;img/);
});
test('only GET is supported',async()=>{
  const res=fakeRes();await make()({url:'/central',method:'POST'},res);assert.equal(res.status,405);
});

test('accepts verified OIDC subjects containing issuer delimiters',async()=>{
 const res=fakeRes();
 await make({resolveSession:async()=>({identityId:'issuer|user:42',companyId})})({url:'/central',method:'GET'},res);
 assert.equal(res.status,200);
});

test('sign-out form and same-origin form policy appear only when logout is mounted',async()=>{
  const res=fakeRes();
  await make({logoutEnabled:true})({url:'/central',method:'GET'},res);
  assert.equal(res.status,200);
  assert.match(res.body,/<form method="post" action="\/auth\/central\/logout">/);
  assert.match(res.body,/Sign out of Central/);
  assert.match(res.headers['content-security-policy'],/form-action 'self'/);
  const without=fakeRes();
  await make()({url:'/central',method:'GET'},without);
  assert.doesNotMatch(without.body,/Sign out of Central/);
  assert.match(without.headers['content-security-policy'],/form-action 'none'/);
});


test('malformed launcher URL cannot throw past HTTP handler',async()=>{
 const res=fakeRes();
 const result=await make()({url:'http://[::1',method:'GET'},res);
 assert.equal(result,true);
 assert.equal(res.status,400);
 assert.equal(res.body,'Invalid URL');
});

test('synced and solo render as their own products and link only when allowed and configured',async()=>{
  const res=fakeRes();
  await make({destinations:{...destinations,synced:'https://app.syncedat.work/'},readProducts:async()=>({...data,products:[
    ...products.slice(0,4),{id:'synced',status:'allowed'},{id:'solo',status:'allowed'}]})})({url:'/central',method:'GET'},res);
  assert.equal(res.status,200);
  assert.match(res.body,/<h2>Synced<\/h2><p>Available<\/p><\/div><a href="https:\/\/app\.syncedat\.work\/"/);
  assert.match(res.body,/<h2>Solo<\/h2><p>Unavailable<\/p>/,'allowed without a destination never links');
  assert.doesNotMatch(res.body,/Open Solo/);
  assert.throws(()=>validateLauncherDestinations({solo:'http://app.soloat.work/'}),TypeError);
  assert.throws(()=>validateLauncherDestinations({synced:'https://same.example/',solo:'https://same.example/'}),TypeError);
});
