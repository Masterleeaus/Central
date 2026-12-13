import test from 'node:test';
import assert from 'node:assert/strict';
import {OPTIONAL_LOGOUT_ORIGIN_ENVS,createGlobalLogoutMount,readGlobalLogoutGate} from '../src/global-logout-mount.mjs';
import {GLOBAL_LOGOUT_PATH} from '../src/oidc-global-logout.mjs';

const POST_URI='https://central.titan.example/auth/titan/logged-out';
const env={
  TITAN_OIDC_ISSUER:'https://auth.titan.example/oidc',
  TITAN_FIELD_ORIGIN:'https://field.titan.example',
  TITAN_DESK_ORIGIN:'https://desk.titan.example',
  TITAN_ACADEMY_ORIGIN:'https://academy.titan.example',
};
const pool={connect:async()=>({query:async()=>({rows:[]}),release(){}})};
const authenticateSession=async()=>null;
const centralSessions={revokeSubjectSessions:async()=>0};
const res=()=>{const r={status:0,headers:{},body:'',writeHead(s,h){r.status=s;Object.assign(r.headers,h);},end(b=''){r.body+=b;}};return r;};

test('gate is off when unset, empty or 0, and nothing is built',()=>{
  for(const value of [undefined,'','0']){
    assert.equal(readGlobalLogoutGate({TITAN_GLOBAL_LOGOUT_ENABLED:value}),false,String(value));
    assert.equal(createGlobalLogoutMount({env:{...env,TITAN_GLOBAL_LOGOUT_ENABLED:value},pool}),null);
  }
});

test('any other gate value is a configuration error',()=>{
  assert.throws(()=>readGlobalLogoutGate({TITAN_GLOBAL_LOGOUT_ENABLED:'true'}),/invalid global logout feature flag/);
  assert.throws(()=>createGlobalLogoutMount({env:{...env,TITAN_GLOBAL_LOGOUT_ENABLED:'yes'},pool,authenticateSession}),/invalid global logout feature flag/);
});

test('enabled gate without a session authenticator fails startup',()=>{
  assert.throws(()=>createGlobalLogoutMount({env:{...env,TITAN_GLOBAL_LOGOUT_ENABLED:'1',TITAN_GLOBAL_LOGOUT_POST_URI:POST_URI},pool,centralSessions}),/session authenticator required/);
});

test('enabled gate requires an exact registered https post-logout URI',()=>{
  const on={...env,TITAN_GLOBAL_LOGOUT_ENABLED:'1'};
  assert.throws(()=>createGlobalLogoutMount({env:on,pool,authenticateSession,centralSessions}),/registered post-logout URIs required/);
  assert.throws(()=>createGlobalLogoutMount({env:{...on,TITAN_GLOBAL_LOGOUT_POST_URI:'http://central.titan.example/auth/titan/logged-out'},pool,authenticateSession,centralSessions}),/registered post-logout URIs required/);
});

test('enabled gate with every origin mounts both routes, and the logout route still refuses GET',async()=>{
  const mount=createGlobalLogoutMount({env:{...env,TITAN_GLOBAL_LOGOUT_ENABLED:'1',TITAN_GLOBAL_LOGOUT_POST_URI:POST_URI},pool,authenticateSession,centralSessions});
  assert.equal(typeof mount.logoutHandler,'function');
  assert.equal(typeof mount.landingHandler,'function');
  const r=res();
  assert.equal(await mount.logoutHandler({url:GLOBAL_LOGOUT_PATH,method:'GET',headers:{}},r),true);
  assert.equal(r.status,405);
  const other=res();
  assert.equal(await mount.logoutHandler({url:'/v1/access/check',method:'GET',headers:{}},other),false);
});

test('enabled gate with a missing application origin fails startup',()=>{
  assert.throws(()=>createGlobalLogoutMount({env:{...env,TITAN_ACADEMY_ORIGIN:undefined,TITAN_GLOBAL_LOGOUT_ENABLED:'1',TITAN_GLOBAL_LOGOUT_POST_URI:POST_URI},pool,authenticateSession,centralSessions}),/origins/);
});

test('a configured Scheduled origin is allowed and a malformed one fails startup',()=>{
  const on={...env,TITAN_GLOBAL_LOGOUT_ENABLED:'1',TITAN_GLOBAL_LOGOUT_POST_URI:POST_URI};
  assert.equal(typeof createGlobalLogoutMount({env:{...on,TITAN_SCHEDULED_ORIGIN:'https://scheduled.titan.example'},pool,authenticateSession,centralSessions}).logoutHandler,'function');
  assert.equal(typeof createGlobalLogoutMount({env:{...on,TITAN_SCHEDULED_ORIGIN:''},pool,authenticateSession,centralSessions}).logoutHandler,'function');
  assert.throws(()=>createGlobalLogoutMount({env:{...on,TITAN_SCHEDULED_ORIGIN:'https://scheduled.titan.example/path'},pool,authenticateSession,centralSessions}),/origins/);
});

test('Synced and Solo origins are optional like Scheduled: unset or empty is skipped, malformed fails startup',()=>{
  const on={...env,TITAN_GLOBAL_LOGOUT_ENABLED:'1',TITAN_GLOBAL_LOGOUT_POST_URI:POST_URI};
  assert.deepEqual([...OPTIONAL_LOGOUT_ORIGIN_ENVS],['TITAN_SCHEDULED_ORIGIN','TITAN_SYNCED_ORIGIN','TITAN_SOLO_ORIGIN']);
  for(const name of ['TITAN_SYNCED_ORIGIN','TITAN_SOLO_ORIGIN']){
    assert.equal(typeof createGlobalLogoutMount({env:{...on,[name]:'https://app.example.test'},pool,authenticateSession,centralSessions}).logoutHandler,'function',name);
    assert.equal(typeof createGlobalLogoutMount({env:{...on,[name]:''},pool,authenticateSession,centralSessions}).logoutHandler,'function',name);
    assert.throws(()=>createGlobalLogoutMount({env:{...on,[name]:'https://app.example.test/path'},pool,authenticateSession,centralSessions}),/origins/,name);
    assert.throws(()=>createGlobalLogoutMount({env:{...on,[name]:'http://app.example.test'},pool,authenticateSession,centralSessions}),/origins/,name);
  }
});

test('a POST from a configured Synced or Solo origin passes the origin check; unset origins stay refused',async()=>{
  const on={...env,TITAN_GLOBAL_LOGOUT_ENABLED:'1',TITAN_GLOBAL_LOGOUT_POST_URI:POST_URI};
  const post=(origin)=>({url:GLOBAL_LOGOUT_PATH,method:'POST',headers:{origin,'sec-fetch-site':'same-site'}});
  const withBoth=createGlobalLogoutMount({env:{...on,TITAN_SYNCED_ORIGIN:'https://synced.titan.example',TITAN_SOLO_ORIGIN:'https://solo.titan.example'},pool,authenticateSession,centralSessions});
  for(const origin of ['https://synced.titan.example','https://solo.titan.example']){
    const r=res();
    assert.equal(await withBoth.logoutHandler(post(origin),r),true);
    // Origin accepted, then the (fake) session lookup finds no session: 401, not 403.
    assert.equal(r.status,401,origin);
  }
  const without=createGlobalLogoutMount({env:on,pool,authenticateSession,centralSessions});
  for(const origin of ['https://synced.titan.example','https://solo.titan.example']){
    const r=res();
    assert.equal(await without.logoutHandler(post(origin),r),true);
    assert.equal(r.status,403,origin);
    assert.match(r.body,/origin_denied/);
  }
});
