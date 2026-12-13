// Issue #181 task 28: after the PR #49 integration, one startup must keep the main-branch route families
// (product registry, config read, service decision) and the PR #49 browser router mounted together.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:net';
import {startCentralService} from '../src/server.mjs';
import {SKILLED_DECISION_PATH} from '../src/service-decision-handler.mjs';

const SORTED='https://sorted.titanzero.io';
const SUPER='https://supercharged.titanzero.io';
const LMS='https://app.skilledat.work';
const env={
  TITAN_CENTRAL_DATABASE_URL:'postgresql://unit-test.example/central',
  TITAN_OIDC_ISSUER:'https://issuer.example',
  TITAN_OIDC_JWKS_URI:'https://issuer.example/jwks',
  TITAN_FIELD_AUDIENCE:'field-aud',TITAN_DESK_AUDIENCE:'desk-aud',
  TITAN_ACADEMY_AUDIENCE:'academy-aud',
  // Product registry (main branch): origins and allowlist validated at startup.
  TITAN_FIELD_ORIGIN:SORTED,TITAN_DESK_ORIGIN:SUPER,TITAN_ACADEMY_ORIGIN:LMS,
  TITAN_PRODUCT_TRUSTED_ORIGINS:`${SORTED},${SUPER},${LMS}`,
  // Service decision endpoint (main branch) and service config read (main branch).
  TITAN_SKILLED_DECISION_BEARER:'a'.repeat(40),
  TITAN_CONFIG_READ_PRODUCTS:'sorted',
};

async function availablePort(){
  const server=createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}
function fakeDatabase(){
  const stats={ended:0};
  class Pool{
    async query(){return {rows:[]}}
    async connect(){return {async query(){return {rows:[]}},release(){}}}
    async end(){stats.ended++}
  }
  return {stats,loadPg:async()=>({Pool})};
}

test('one startup keeps product registry, service decision, config read and browser router mounted together',async()=>{
  const db=fakeDatabase();let browserCalls=0;
  const port=await availablePort();
  const service=await startCentralService({
    env:{...env,TITAN_CENTRAL_PORT:String(port)},
    loadPg:db.loadPg,verifyToken:async()=>({}),
    createBrowserRouter:()=>({async handler(req,res){
      if(req.url!=='/auth/central/start')return false;
      browserCalls++;res.writeHead(200,{'content-type':'text/plain'});res.end('browser router');return true;
    }}),
  });
  try{
    const browser=await fetch('http://127.0.0.1:'+port+'/auth/central/start');
    assert.equal(browser.status,200);assert.equal(await browser.text(),'browser router');
    assert.equal(browserCalls,1);

    // Each family must answer with its own auth gate, never a 404 from a missing mount.
    for(const [method,path] of [
      ['POST',SKILLED_DECISION_PATH],
      ['GET','/internal/v1/config/flags'],
      ['POST','/v1/access/check'],
      ['GET','/healthz'],
    ]){
      const result=await fetch('http://127.0.0.1:'+port+path,{method,headers:{'content-type':'application/json'},body:method==='POST'?'{}':undefined});
      assert.notEqual(result.status,404,method+' '+path+' must stay mounted');
      await result.text();
    }
  }finally{await service.close()}
  assert.equal(db.stats.ended,1);
});

test('product origins still start when the decision and config routes are off',async()=>{
  const db=fakeDatabase();
  const port=await availablePort();
  const {TITAN_SKILLED_DECISION_BEARER:_d,TITAN_CONFIG_READ_PRODUCTS:_c,...rest}=env;
  const service=await startCentralService({
    env:{...rest,TITAN_CENTRAL_PORT:String(port)},
    loadPg:db.loadPg,verifyToken:async()=>({}),
    createBrowserRouter:()=>({async handler(){return false}}),
  });
  try{
    const decision=await fetch('http://127.0.0.1:'+port+SKILLED_DECISION_PATH,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    assert.equal(decision.status,404,'decision route is off without its bearer');
    await decision.text();
    const config=await fetch('http://127.0.0.1:'+port+'/internal/v1/config/flags');
    assert.equal(config.status,404,'config read route is off without TITAN_CONFIG_READ_PRODUCTS');
    await config.text();
  }finally{await service.close()}
});
