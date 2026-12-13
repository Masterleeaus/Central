/** Central admin page and service (issue #34, owner decision 2026-12-13). No network and no database: Logto, the
 * session store and PostgreSQL are fakes. The service tests use the real tenant policy, TrustedProvisioningService and
 * CentralProvisioner over a recording pool, so they show the exact SQL the provisioning path would run. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createCentralAdminPage,readCentralAdminGate,ADMIN_PATH} from '../src/central-admin.mjs';
import {createCentralAdminService,normaliseEmail,derivedUuid,AdminActionError} from '../src/central-admin-service.mjs';
import {createLogtoPeopleClient,LogtoPeopleError} from '../src/central-admin-logto.mjs';
import {createCentralSessionManager} from '../src/central-session.mjs';
import {createStateSealer} from '../src/oidc-state-crypto.mjs';
import {createOperatorPlane} from '../src/operator-config.mjs';
import {CentralProvisioner,LogtoAuthorityError,canDelegateRole,ROLE_RANK} from '../../../packages/control-plane/dist/index.js';

const ORIGIN='https://central.example';
const A='00000000-0000-4000-8000-00000000000a';
const B='00000000-0000-4000-8000-00000000000b';
const I_ADMIN='10000000-0000-4000-8000-000000000001';
const I_MEMBER='10000000-0000-4000-8000-000000000002';
const I_PEER='10000000-0000-4000-8000-000000000003';
const I_OTHER='10000000-0000-4000-8000-000000000004';
const M_ADMIN='20000000-0000-4000-8000-000000000001';
const M_MEMBER='20000000-0000-4000-8000-000000000002';
const M_PEER='20000000-0000-4000-8000-000000000003';
const M_OTHER_B='20000000-0000-4000-8000-000000000004';
const M_INVITED='20000000-0000-4000-8000-000000000005';
const ROLE='role_tenant_admin';
const REQ='30000000-0000-4000-8000-000000000001';
const EMAIL='new.person@example.com';

// ---------------------------------------------------------------- service fixture (real policy and provisioner)

function serviceFixture({actorRole='admin',people:peopleOverride={},existing=null,invited=[],logtoFails=false}={}){
  const logtoMembers=new Map([['org_a',new Set(['usr_admin','usr_member','usr_peer'])],['org_b',new Set(['usr_other'])]]);
  const logtoAdmins=new Set(['org_a|usr_admin']);
  const actors={[`usr_admin|${A}`]:{id:M_ADMIN,identityId:I_ADMIN,role:actorRole}};
  const rows={
    [M_ADMIN]:{id:M_ADMIN,organisationId:A,identityId:I_ADMIN,logtoSubject:'usr_admin',role:actorRole,state:'active',revision:1},
    [M_MEMBER]:{id:M_MEMBER,organisationId:A,identityId:I_MEMBER,logtoSubject:'usr_member',role:'member',state:'active',revision:1},
    [M_PEER]:{id:M_PEER,organisationId:A,identityId:I_PEER,logtoSubject:'usr_peer',role:'admin',state:'active',revision:1},
    [M_OTHER_B]:{id:M_OTHER_B,organisationId:B,identityId:I_OTHER,logtoSubject:'usr_other',role:'member',state:'active',revision:1},
    [M_INVITED]:{id:M_INVITED,organisationId:A,identityId:I_OTHER,logtoSubject:'usr_new',role:'member',state:'invited',revision:1},
  };
  const store={
    async actorMembership(subject,org){return actors[`${subject}|${org}`];},
    async membership(id,org){const r=rows[id];return r&&r.organisationId===org?r:undefined;},
  };
  const verifier={
    async assertMembership(user,org){if(logtoFails)throw new Error('management api down');if(!logtoMembers.get(org)?.has(user))throw new LogtoAuthorityError();},
    async assertAnyOrganisationRole(user,org){if(logtoFails)throw new Error('management api down');if(!logtoAdmins.has(`${org}|${user}`))throw new LogtoAuthorityError();},
    async assertIdentity(user){if(typeof user!=='string')throw new LogtoAuthorityError();},
  };
  const identities={[I_ADMIN]:'usr_admin',[I_MEMBER]:'usr_member',[I_PEER]:'usr_peer',[I_OTHER]:'usr_other'};
  const resolve=async(type,id)=>type==='organisation'?{[A]:'org_a',[B]:'org_b'}[id]:identities[id];
  // Recording pool for CentralProvisioner.
  const calls=[];let connects=0;
  const pool={async connect(){connects++;return {async query(q,p){calls.push([q,p]);
    if(q.startsWith('SELECT command_kind'))return {rows:[]};
    if(q.includes('FOR UPDATE OF m')){const r=rows[p[0]];return {rows:r?[{organisation_id:r.organisationId,role:r.role,state:r.state,revision:r.revision,logto_subject:r.logtoSubject}]:[]};}
    if(q.startsWith('INSERT INTO titan.titan_session_revocations'))return {rows:[{generation:1}],rowCount:1};
    if(q.startsWith('INSERT INTO titan.identities')){identities[p[0]]=p[1];return {rows:[{id:p[0]}],rowCount:1};}
    return {rows:[{id:p?.[0]}],rowCount:1};
  },release(){}};}};
  const peopleCalls=[];
  const people={
    async findUserByEmail(email){peopleCalls.push(['find',email]);return existing?.logtoUser?{id:existing.logtoUser}:null;},
    async createUser(email){peopleCalls.push(['create',email]);return 'usr_new';},
    async deleteUser(id){peopleCalls.push(['delete',id]);},
    async isOrganisationMember(user,org){peopleCalls.push(['isMember',user,org]);return logtoMembers.get(org)?.has(user)??false;},
    async addOrganisationMember(org,user){peopleCalls.push(['add',org,user]);logtoMembers.get(org).add(user);},
    async removeOrganisationMember(org,user){peopleCalls.push(['remove',org,user]);logtoMembers.get(org).delete(user);},
    async createInvitation(input){peopleCalls.push(['invite',input]);return 'inv_1';},
    async describeUser(id){return {name:'Name of '+id,email:id+'@example.com'};},
    ...peopleOverride,
  };
  const audits=[],logs=[];
  const reads={
    async organisation(org){
      if(org!==A)return undefined;
      return {organisation:{id:A,logtoOrganisationId:'org_a',state:'active'},
        memberships:Object.values(rows).filter(r=>r.organisationId===A).map(r=>({id:r.id,identityId:r.identityId,logtoSubject:r.logtoSubject,role:r.role,state:r.state,revision:r.revision})),
        entitlements:[{id:'e1',applicationId:'desk',state:'active',features:[],revision:1},{id:'e2',applicationId:'field',state:'paused',features:[],revision:1}],
        links:[{id:'l1',identityId:I_MEMBER,applicationId:'desk',localUserId:'u',localAccountId:'a',state:'verified',revision:1}]};
    },
    async identityAndMemberships(org,subject){
      if(existing?.logtoUser!==subject||!existing.identityId)return {identity:undefined,memberships:[]};
      return {identity:{id:existing.identityId,status:existing.status??'active'},memberships:existing.memberOf===org?[{id:'m'}]:[]};
    },
    async listOrganisations(){return [{id:A,logtoOrganisationId:'org_a',state:'active'},{id:B,logtoOrganisationId:'org_b',state:'active'}];},
    async invitedMemberships(subject){return invited.filter(r=>r.subject===subject);},
  };
  const service=createCentralAdminService({
    verifier,people,administrativeRoleIds:[ROLE],authoriseOperator:async p=>p.logtoSubject==='usr_operator',
    auditRead:async(principal,org)=>{audits.push([principal.logtoSubject,org]);return org===A||org===B?'recorded':'not_found';},
    inviteLink:ORIGIN+'/auth/central/start',resolve,store,provisioner:new CentralProvisioner(pool),reads,
    clock:()=>Date.parse('2026-12-13T00:00:00Z'),logger:(e,f)=>logs.push([e,f]),
  });
  return {service,calls,get connects(){return connects;},peopleCalls,audits,logs,logtoMembers};
}
const isBump=q=>q.startsWith('INSERT INTO titan.titan_session_revocations');
const sql=(f,prefix)=>f.calls.filter(([q])=>q.startsWith(prefix));

test('service: suspend goes through the provisioning path: revision-checked update, sessions revoked for every app, audited',async()=>{
  const f=serviceFixture();
  assert.equal(await f.service.changeMember('usr_admin',{organisationId:A,membershipId:M_MEMBER,expectedRevision:1,state:'suspended'},REQ),'updated');
  assert.deepEqual(sql(f,'UPDATE titan.memberships')[0][1],[M_MEMBER,1,'member','suspended']);
  assert.deepEqual(f.calls.filter(([q])=>isBump(q)).map(([,p])=>[p[0],p[1]]),[['desk','usr_member'],['field','usr_member'],['academy','usr_member'],['scheduled','usr_member']]);
  const audit=sql(f,'INSERT INTO titan.provisioning_audit')[0][1];
  assert.equal(audit[0],REQ);assert.equal(audit[1],'usr_admin');assert.equal(audit[3],'membership_update');
  assert.equal(f.calls.at(-1)[0],'COMMIT');
});

test('service: remove is state revoked on the same path and also revokes sessions',async()=>{
  const f=serviceFixture();
  assert.equal(await f.service.changeMember('usr_admin',{organisationId:A,membershipId:M_MEMBER,expectedRevision:1,state:'revoked'},REQ),'updated');
  assert.deepEqual(sql(f,'UPDATE titan.memberships')[0][1],[M_MEMBER,1,'member','revoked']);
  assert.equal(f.calls.filter(([q])=>isBump(q)).length,4);
  assert.equal(sql(f,'INSERT INTO titan.provisioning_audit').length,1);
});

test('service: role escalation is refused before any write (own rank, owner, a peer, the actor themself)',async()=>{
  for(const [actorRole,membershipId,role] of [['admin',M_MEMBER,'admin'],['admin',M_MEMBER,'owner'],['owner',M_MEMBER,'owner'],['admin',M_PEER,'learner'],['admin',M_ADMIN,'learner']]){
    const f=serviceFixture({actorRole});
    await assert.rejects(f.service.changeMember('usr_admin',{organisationId:A,membershipId,expectedRevision:1,role},REQ),e=>e instanceof AdminActionError&&e.code==='forbidden');
    assert.equal(f.connects,0,`${actorRole} -> ${role} on ${membershipId} wrote nothing`);
  }
  const f=serviceFixture();
  assert.equal(await f.service.changeMember('usr_admin',{organisationId:A,membershipId:M_MEMBER,expectedRevision:1,role:'manager'},REQ),'updated');
});

test('service: another company is refused, by row and by organisation, with no write',async()=>{
  const f=serviceFixture();
  await assert.rejects(f.service.changeMember('usr_admin',{organisationId:A,membershipId:M_OTHER_B,expectedRevision:1,state:'suspended'},REQ),e=>e.code==='forbidden');
  await assert.rejects(f.service.changeMember('usr_admin',{organisationId:B,membershipId:M_OTHER_B,expectedRevision:1,state:'suspended'},REQ),e=>e.code==='forbidden');
  await assert.rejects(f.service.invite('usr_admin',{organisationId:B,email:EMAIL,role:'member'},'seed-seed-seed-seed'),e=>e.code==='forbidden');
  assert.equal(f.connects,0);
  assert.deepEqual(f.peopleCalls,[]);
});

test('service: company administrator check needs Titan owner/admin and the live Logto role',async()=>{
  const f=serviceFixture();
  assert.equal((await f.service.isCompanyAdmin('usr_admin',A)).role,'admin');
  assert.equal(await f.service.isCompanyAdmin('usr_admin',B),undefined);
  assert.equal(await f.service.isCompanyAdmin('usr_member',A),undefined);
  assert.equal(await serviceFixture({actorRole:'manager'}).service.isCompanyAdmin('usr_admin',A),undefined);
  assert.equal(await f.service.isOperator('usr_operator'),true);
  assert.equal(await f.service.isOperator('usr_admin'),false);
});

test('service: invite asks Logto to create, add and email the person, then records identity and invited membership',async()=>{
  const f=serviceFixture();
  assert.deepEqual(await f.service.invite('usr_admin',{organisationId:A,email:'New.Person@Example.com',role:'member'},'seed-seed-seed-seed'),{status:'invited'});
  assert.deepEqual(f.peopleCalls.map(c=>c[0]),['find','create','isMember','add','invite']);
  assert.equal(f.peopleCalls[0][1],EMAIL,'the address is normalised to lower case');
  assert.deepEqual(f.peopleCalls[4][1],{organisationId:'org_a',email:EMAIL,inviterId:'usr_admin',link:ORIGIN+'/auth/central/start',expiresAt:Date.parse('2026-12-13T00:00:00Z')+7*86400000});
  const identity=sql(f,'INSERT INTO titan.identities')[0][1];
  assert.deepEqual(identity,[derivedUuid('invite-identity','seed-seed-seed-seed',A,EMAIL),'usr_new']);
  const membership=sql(f,'INSERT INTO titan.memberships')[0][1];
  assert.deepEqual(membership.slice(1),[identity[0],A,'member','invited']);
  assert.equal(sql(f,'INSERT INTO titan.provisioning_audit').length,2,'identity and membership are both audited');
  assert.ok(!JSON.stringify(f.logs).includes('example.com'),'the email is never logged');
});

test('service: inviting an existing Logto user with a Central identity records only the membership',async()=>{
  const f=serviceFixture({existing:{logtoUser:'usr_other',identityId:I_OTHER,memberOf:B}});
  assert.deepEqual(await f.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'learner'},'seed-seed-seed-seed'),{status:'invited'});
  assert.deepEqual(f.peopleCalls.map(c=>c[0]),['find','isMember','add','invite']);
  assert.equal(sql(f,'INSERT INTO titan.identities').length,0);
  assert.deepEqual(sql(f,'INSERT INTO titan.memberships')[0][1].slice(1),[I_OTHER,A,'learner','invited']);
});

test('service: someone already in the company is not invited again and nothing changes',async()=>{
  const f=serviceFixture({existing:{logtoUser:'usr_member',identityId:I_MEMBER,memberOf:A}});
  assert.deepEqual(await f.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'member'},'seed-seed-seed-seed'),{status:'already_member'});
  assert.deepEqual(f.peopleCalls.map(c=>c[0]),['find']);
  assert.equal(f.connects,0);
});

test('service: Logto failure gives a clear code, undoes what this invite added in Logto and records nothing',async()=>{
  const f=serviceFixture({people:{async createInvitation(){throw new LogtoPeopleError('POST /organization-invitations: Logto answered 501',501);}}});
  await assert.rejects(f.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'member'},'seed-seed-seed-seed'),e=>e instanceof AdminActionError&&e.code==='logto_failed');
  assert.deepEqual(f.peopleCalls.map(c=>c[0]),['find','create','isMember','add','remove','delete']);
  assert.equal(f.connects,0,'nothing is recorded in Central');
  assert.ok(f.logs.some(([e,x])=>e==='central_admin_invite_logto_failed'&&x.status===501));
  const g=serviceFixture({people:{async createUser(){throw new LogtoPeopleError('POST /users: Logto could not be reached');}}});
  await assert.rejects(g.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'member'},'seed-seed-seed-seed'),e=>e.code==='logto_failed');
  assert.equal(g.connects,0);
});

test('service: invite refuses escalation, non-administrators and bad email before touching Logto',async()=>{
  const f=serviceFixture();
  await assert.rejects(f.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'admin'},'seed-seed-seed-seed'),e=>e.code==='forbidden');
  await assert.rejects(f.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'owner'},'seed-seed-seed-seed'),e=>e.code==='forbidden');
  await assert.rejects(f.service.invite('usr_member',{organisationId:A,email:EMAIL,role:'learner'},'seed-seed-seed-seed'),e=>e.code==='forbidden');
  await assert.rejects(f.service.invite('usr_admin',{organisationId:A,email:'not an email',role:'member'},'seed-seed-seed-seed'),e=>e.code==='invalid_email');
  await assert.rejects(f.service.invite('usr_admin',{organisationId:A,email:EMAIL,role:'root'},'seed-seed-seed-seed'),e=>e.code==='invalid_role');
  assert.deepEqual(f.peopleCalls,[]);
  assert.equal(f.connects,0);
});

test('service: first sign-in accepts only the person\'s own invited membership, through provisioning',async()=>{
  const f=serviceFixture({invited:[{subject:'usr_new',membershipId:M_INVITED,organisationId:A,revision:1}]});
  f.logtoMembers.get('org_a').add('usr_new');
  assert.equal(await f.service.acceptInvitations({subject:'usr_new'}),1);
  assert.deepEqual(sql(f,'UPDATE titan.memberships')[0][1],[M_INVITED,1,'member','active']);
  assert.equal(f.calls.filter(([q])=>isBump(q)).length,0,'activation is not a reduction');
  assert.equal(sql(f,'INSERT INTO titan.provisioning_audit')[0][1][1],'usr_new');
  // Someone else's row, an active row, or a person no longer in the Logto organisation is never activated.
  const g=serviceFixture({invited:[{subject:'usr_member',membershipId:M_INVITED,organisationId:A,revision:1},{subject:'usr_member',membershipId:M_MEMBER,organisationId:A,revision:1}]});
  assert.equal(await g.service.acceptInvitations({subject:'usr_member'}),0);
  const h=serviceFixture({invited:[{subject:'usr_new',membershipId:M_INVITED,organisationId:A,revision:1}]});
  assert.equal(await h.service.acceptInvitations({subject:'usr_new'}),0);
  assert.equal(g.connects+h.connects,0);
  // A failing lookup never throws into sign-in.
  const s=createCentralAdminService({verifier:{assertMembership(){},assertAnyOrganisationRole(){},assertIdentity(){}},people:{createInvitation(){}},administrativeRoleIds:[ROLE],
    authoriseOperator:async()=>false,auditRead:async()=>'recorded',inviteLink:ORIGIN+'/auth/central/start',resolve:async()=>undefined,store:{},provisioner:{},
    reads:{async invitedMemberships(){throw new Error('db down');}}});
  assert.equal(await s.acceptInvitations({subject:'usr_new'}),0);
});

test('service: company read is audited first and shows people, roles, states and usable apps',async()=>{
  const f=serviceFixture();
  const view=await f.service.readCompany('usr_admin',A);
  assert.deepEqual(f.audits,[['usr_admin',A]]);
  assert.deepEqual(view.apps.filter(a=>a.available).map(a=>a.name),['Supercharged']);
  const member=view.people.find(p=>p.membershipId===M_MEMBER);
  assert.deepEqual([member.role,member.state,member.canUse,member.notLinked],['member','active',['Supercharged'],[]]);
  const invited=view.people.find(p=>p.membershipId===M_INVITED);
  assert.deepEqual([invited.state,invited.canUse,invited.notLinked],['invited',[],['Supercharged']]);
  assert.equal(view.people.some(p=>p.membershipId===M_OTHER_B),false,'another company\'s people are never in the view');
  assert.equal(view.people.find(p=>p.membershipId===M_ADMIN).self,true);
  assert.equal(await f.service.readCompany('usr_admin','00000000-0000-4000-8000-0000000000ff'),undefined);
});

test('email validation is strict and normalises to lower case',()=>{
  assert.equal(normaliseEmail('Jo.Smith+tag@Example.COM'),'jo.smith+tag@example.com');
  for(const bad of ['', 'a@b', 'no-at-sign.example.com', 'two@@example.com', 'a@b@example.com', ' lead@example.com', 'trail@example.com ',
    'dot.@example.com', '.dot@example.com', 'do..t@example.com', 'q"uote@example.com', 'x@[127.0.0.1]', 'x@exa_mple.com', 'x@-example.com',
    'x@example.c', 'x@example.123', 'line\n@example.com', 'a'.repeat(65)+'@example.com', 'x@'+'a'.repeat(250)+'.com', 'ü@example.com', undefined, 42])
    assert.equal(normaliseEmail(bad),null,String(bad));
});

// ---------------------------------------------------------------- Logto client (no network: injected fetcher)

test('Logto people client: exact email search, invitation body, and errors without the email or body',async()=>{
  const seen=[];
  const fetcher=async(url,init)=>{seen.push([String(url),init]);
    if(String(url).includes('/api/users?'))return new Response(JSON.stringify([{id:'usr_1',primaryEmail:'New.Person@example.com'}]),{status:200});
    if(String(url).endsWith('/api/organization-invitations'))return new Response(JSON.stringify({id:'inv_1'}),{status:201});
    return new Response('{"message":"secret detail new.person@example.com"}',{status:422});
  };
  const client=createLogtoPeopleClient({origin:'https://auth.example',accessToken:async()=>'management-token-123',fetcher});
  assert.deepEqual(await client.findUserByEmail(EMAIL),{id:'usr_1'});
  const search=new URL(seen[0][0]);
  assert.equal(search.searchParams.get('search.primaryEmail'),EMAIL);
  assert.equal(search.searchParams.get('mode.primaryEmail'),'exact');
  assert.equal(await client.createInvitation({organisationId:'org_a',email:EMAIL,inviterId:'usr_admin',link:ORIGIN+'/auth/central/start',expiresAt:1}),'inv_1');
  assert.deepEqual(JSON.parse(seen[1][1].body),{invitee:EMAIL,organizationId:'org_a',inviterId:'usr_admin',expiresAt:1,messagePayload:{link:ORIGIN+'/auth/central/start'}});
  assert.equal(seen[1][1].headers.authorization,'Bearer management-token-123');
  await assert.rejects(client.createUser(EMAIL),e=>e instanceof LogtoPeopleError&&e.status===422&&!e.message.includes('example.com')&&e.message==='POST /users: Logto answered 422');
  assert.throws(()=>createLogtoPeopleClient({origin:'http://auth.example',accessToken:async()=>'x'}),/HTTPS/);
});

// ---------------------------------------------------------------- page fixture (fake service, real session and sealer)

const response=()=>({status:0,headers:{},body:'',headersSent:false,writeHead(status,headers){this.status=status;this.headers=headers;this.headersSent=true},end(value=''){this.body=value}});
const cookieOf=issued=>issued.cookie.split(';')[0];
const get=(cookie,url=ADMIN_PATH)=>({url,method:'GET',headers:cookie?{cookie}:{}});
function post(cookie,fields,{origin=ORIGIN,site='same-origin',url=ADMIN_PATH,type='application/x-www-form-urlencoded'}={}){
  const headers={'content-type':type};
  if(cookie)headers.cookie=cookie;
  if(origin)headers.origin=origin;
  if(site)headers['sec-fetch-site']=site;
  const body=typeof fields==='string'?fields:new URLSearchParams(fields).toString();
  return {url,method:'POST',headers,async *[Symbol.asyncIterator](){yield Buffer.from(body)}};
}
const stateOf=body=>/name="state" value="([^"]+)"/.exec(body)?.[1].replace(/&amp;/g,'&');

function pageFixture({admins={usr_admin:{[A]:'admin'}},operators=['usr_operator'],changeError=null,inviteError=null,now}={}){
  const rows=new Map();
  const sessions=createCentralSessionManager({store:{async insert(r){rows.set(r.digest,r)},async find(d){return rows.get(d)??null},async delete(d){return rows.delete(d)}}});
  const calls=[];
  const view=org=>({organisation:{id:org,logtoOrganisationId:org===A?'org_a':'org_b',state:'active'},
    apps:[{applicationId:'desk',name:'Supercharged',available:true}],truncated:false,
    people:org===A?[
      {membershipId:M_ADMIN,identityId:I_ADMIN,subject:'usr_admin',revision:1,role:'admin',state:'active',name:'Ada <Admin>',email:'ada@example.com',canUse:['Supercharged'],notLinked:[],self:true},
      {membershipId:M_MEMBER,identityId:I_MEMBER,subject:'usr_member',revision:4,role:'member',state:'active',name:'Mo Member',email:'mo@example.com',canUse:[],notLinked:['Supercharged'],self:false},
      {membershipId:M_PEER,identityId:I_PEER,subject:'usr_peer',revision:1,role:'admin',state:'active',name:'Pat Peer',email:'pat@example.com',canUse:[],notLinked:[],self:false},
    ]:[{membershipId:M_OTHER_B,identityId:I_OTHER,subject:'usr_other',revision:1,role:'member',state:'active',name:'Bea Bravo',email:'bea@example.com',canUse:[],notLinked:[],self:false}]});
  const admin={
    async isCompanyAdmin(subject,org){const role=admins[subject]?.[org];return role?{id:'m',identityId:'i',role}:undefined;},
    async isOperator(subject){return operators.includes(subject);},
    async readCompany(subject,org){calls.push(['read',subject,org]);return org===A||org===B?view(org):undefined;},
    async listCompanies(){calls.push(['list']);return {companies:[{id:A,logtoOrganisationId:'org_a',state:'active'},{id:B,logtoOrganisationId:'org_b',state:'suspended'}],truncated:false};},
    async changeMember(...args){calls.push(['change',...args]);if(changeError)throw changeError;return calls.filter(c=>c[0]==='change'&&c[3]===args[2]).length>1?'replayed':'updated';},
    async invite(...args){calls.push(['invite',...args]);if(inviteError)throw inviteError;return {status:'invited'};},
    delegableRoles:role=>['owner','admin','manager','member','learner'].filter(r=>canDelegateRole(role,r)),
    outranks:(a,t)=>ROLE_RANK[t]<ROLE_RANK[a],
  };
  let clock=now??Date.now();
  const logs=[];
  const handler=createCentralAdminPage({admin,sessions,sealer:createStateSealer({key:Buffer.alloc(32,7)}),origin:ORIGIN+'/',
    getCompanyName:async({companyId})=>companyId===A?'Alpha & Co':'Bravo Ltd',clock:()=>clock,logger:(e,f)=>logs.push([e,f])});
  return {handler,sessions,calls,logs,setClock(v){clock=v;}};
}
async function signIn(f,identityId='usr_admin',companyId=A){return cookieOf(await f.sessions.issue({identityId,companyId}));}
async function open(f,cookie,url=ADMIN_PATH){const res=response();assert.equal(await f.handler(get(cookie,url),res),true);return res;}
async function send(f,cookie,fields,options){const res=response();assert.equal(await f.handler(post(cookie,fields,options),res),true);return res;}
const memberForm=(state,extra={})=>({state,action:'suspend',organisation_id:A,membership_id:M_MEMBER,expected_revision:'4',...extra});

test('off by default: the gate is strict and the page only exists when it is 1',()=>{
  assert.equal(readCentralAdminGate({}),false);
  assert.equal(readCentralAdminGate({TITAN_CENTRAL_ADMIN_ENABLED:'0'}),false);
  assert.equal(readCentralAdminGate({TITAN_CENTRAL_ADMIN_ENABLED:'1'}),true);
  assert.throws(()=>readCentralAdminGate({TITAN_CENTRAL_ADMIN_ENABLED:'yes'}),/TITAN_CENTRAL_ADMIN_ENABLED/);
});

test('off by default: turning it on without the browser or the operator plane stops startup',()=>{
  const base={env:{TITAN_CENTRAL_ADMIN_ENABLED:'1'},verifyToken:async()=>({}),metrics:{}};
  assert.throws(()=>createOperatorPlane(base),/TITAN_CENTRAL_BROWSER_ENABLED=1/);
  assert.throws(()=>createOperatorPlane({...base,env:{TITAN_CENTRAL_ADMIN_ENABLED:'1',TITAN_CENTRAL_BROWSER_ENABLED:'1'}}),/operator plane/);
  assert.equal(createOperatorPlane({...base,env:{}}).centralAdmin,null);
});

test('company administrator sees only their own company: people, roles, states and apps, with actions',async()=>{
  const f=pageFixture(),cookie=await signIn(f);
  const res=await open(f,cookie);
  assert.equal(res.status,200);
  assert.match(res.headers['content-security-policy'],/form-action 'self'/);
  assert.equal(res.headers['cache-control'],'no-store, private');
  assert.equal(res.headers['x-frame-options'],'DENY');
  assert.deepEqual(f.calls,[['read','usr_admin',A]]);
  assert.match(res.body,/Alpha &amp; Co/);
  assert.match(res.body,/Ada &lt;Admin&gt;/);
  assert.doesNotMatch(res.body,/Bea Bravo|Bravo Ltd/);
  assert.match(res.body,/Not set up yet: Supercharged/);
  assert.match(res.body,/Send invitation/);
  // An admin may hand out manager, member and learner only.
  assert.match(res.body,/<option value="manager">/);
  assert.doesNotMatch(res.body,/<option value="admin">|<option value="owner">/);
  // No actions on themself or on a peer admin; actions on the member.
  assert.equal((res.body.match(/name="membership_id"/g)??[]).length,3,'three forms (role, suspend, remove) for the one member only');
  assert.doesNotMatch(res.body,new RegExp('value="'+M_PEER+'"'));
  assert.doesNotMatch(res.body,/All companies/);
  assert.ok(stateOf(res.body));
});

test('platform owner sees every company and each one read only',async()=>{
  const f=pageFixture(),cookie=await signIn(f,'usr_operator',A);
  const list=await open(f,cookie);
  assert.equal(list.status,200);
  assert.match(list.body,/All companies/);
  assert.match(list.body,/Alpha &amp; Co/);
  assert.match(list.body,/Bravo Ltd/);
  assert.match(list.body,new RegExp('/central/admin/companies/'+B));
  const other=await open(f,cookie,'/central/admin/companies/'+B);
  assert.equal(other.status,200);
  assert.match(other.body,/Bea Bravo/);
  assert.match(other.body,/Read only view/);
  assert.doesNotMatch(other.body,/<form/);
  assert.deepEqual(f.calls.filter(c=>c[0]==='read'),[['read','usr_operator',B]]);
  // An operator who also administers the current company gets the managed view with a link to all companies.
  const g=pageFixture({admins:{usr_operator:{[A]:'owner'}}}),both=await signIn(g,'usr_operator',A);
  const own=await open(g,both);
  assert.match(own.body,/All companies/);
  assert.match(own.body,/Send invitation/);
});

test('anyone else gets 403, and company administrators cannot open the platform owner views',async()=>{
  const f=pageFixture(),member=await signIn(f,'usr_member',A);
  const res=await open(f,member);
  assert.equal(res.status,403);
  assert.match(res.body,/Only company administrators/);
  const admin=await signIn(f,'usr_admin',A);
  assert.equal((await open(f,admin,'/central/admin/companies')).status,403);
  assert.equal((await open(f,admin,'/central/admin/companies/'+B)).status,403);
  assert.equal(f.calls.filter(c=>c[0]==='read'||c[0]==='list').length,0);
  assert.equal((await open(f,null)).status,401);
  assert.equal((await open(f,admin,ADMIN_PATH+'?notice=<script>')).status,400);
  assert.equal(await f.handler(get(admin,'/central/admins'),response()),false,'other paths are not handled');
});

test('CSRF: wrong or missing Origin, cross-site fetch, a query string, or a bad, foreign or expired state is refused',async()=>{
  const f=pageFixture(),cookie=await signIn(f);
  const state=stateOf((await open(f,cookie)).body);
  for(const options of [{origin:'https://evil.example'},{origin:null},{site:'cross-site'},{site:null},{url:ADMIN_PATH+'?x=1'}])
    assert.equal((await send(f,cookie,memberForm(state),options)).status,403,JSON.stringify(options));
  assert.equal((await send(f,cookie,memberForm('v1.forged'))).status,403);
  // A state issued to another session (even of the same person) is refused.
  const other=await signIn(f);
  const otherState=stateOf((await open(f,other)).body);
  assert.equal((await send(f,cookie,memberForm(otherState))).status,403);
  // Expired after ten minutes.
  f.setClock(Date.now()+11*60*1000);
  assert.equal((await send(f,cookie,memberForm(state))).status,403);
  assert.equal(f.calls.filter(c=>c[0]==='change').length,0);
  // Malformed forms are refused before anything else.
  f.setClock(Date.now());
  assert.equal((await send(f,cookie,memberForm(state,{extra:'1'}))).status,400);
  assert.equal((await send(f,cookie,'state=a&state=b&action=suspend')).status,400);
  assert.equal((await send(f,cookie,memberForm(state),{type:'application/json'})).status,400);
});

test('cross-company ids are refused: the form may only act on the session\'s current company',async()=>{
  const f=pageFixture({admins:{usr_admin:{[A]:'admin',[B]:'admin'}}}),cookie=await signIn(f);
  const state=stateOf((await open(f,cookie)).body);
  const res=await send(f,cookie,memberForm(state,{organisation_id:B,membership_id:M_OTHER_B}));
  assert.equal(res.status,403);
  assert.match(res.body,/only manage the company you are signed in to/);
  assert.equal(f.calls.filter(c=>c[0]==='change').length,0);
  // A state from company A cannot be used after switching the session to company B.
  const inB=await signIn(f,'usr_admin',B);
  assert.equal((await send(f,inB,memberForm(state,{organisation_id:B}))).status,403);
});

test('suspend, remove and role change call the provisioning service once per form; a resubmitted form is not applied twice',async()=>{
  const f=pageFixture(),cookie=await signIn(f);
  const state=stateOf((await open(f,cookie)).body);
  const first=await send(f,cookie,memberForm(state));
  assert.equal(first.status,303);
  assert.equal(first.headers.location,ADMIN_PATH+'?notice=suspended');
  const [,subject,input,requestId]=f.calls.find(c=>c[0]==='change');
  assert.equal(subject,'usr_admin');
  assert.deepEqual(input,{organisationId:A,membershipId:M_MEMBER,expectedRevision:4,state:'suspended'});
  assert.match(requestId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const again=await send(f,cookie,memberForm(state));
  assert.equal(again.headers.location,ADMIN_PATH+'?notice=no_change');
  assert.equal(f.calls.filter(c=>c[0]==='change')[1][3],requestId,'same form, same provisioning request');
  assert.equal((await send(f,cookie,memberForm(state,{action:'remove'}))).headers.location,ADMIN_PATH+'?notice=removed');
  assert.deepEqual(f.calls.at(-1)[2],{organisationId:A,membershipId:M_MEMBER,expectedRevision:4,state:'revoked'});
  assert.equal((await send(f,cookie,{...memberForm(state),action:'role',role:'learner'})).headers.location,ADMIN_PATH+'?notice=role_changed');
  assert.deepEqual(f.calls.at(-1)[2],{organisationId:A,membershipId:M_MEMBER,expectedRevision:4,role:'learner'});
  const shown=await open(f,cookie,ADMIN_PATH+'?notice=suspended');
  assert.match(shown.body,/Their sessions for this company have been ended/);
});

test('a refused escalation or a stale row is explained, not applied',async()=>{
  const f=pageFixture({changeError:new AdminActionError('forbidden')}),cookie=await signIn(f);
  const state=stateOf((await open(f,cookie)).body);
  const res=await send(f,cookie,{...memberForm(state),action:'role',role:'owner'});
  assert.equal(res.status,403);
  assert.match(res.body,/only give roles below your own/);
  const g=pageFixture({changeError:new AdminActionError('revision_conflict')}),c2=await signIn(g);
  assert.equal((await send(g,c2,memberForm(stateOf((await open(g,c2)).body)))).status,409);
});

test('invite: the page passes the email and role to the service with the form seed; Logto failure shows a clear message',async()=>{
  const f=pageFixture(),cookie=await signIn(f);
  const state=stateOf((await open(f,cookie)).body);
  const ok=await send(f,cookie,{state,action:'invite',organisation_id:A,email:EMAIL,role:'member'});
  assert.equal(ok.status,303);
  assert.equal(ok.headers.location,ADMIN_PATH+'?notice=invited');
  const call=f.calls.find(c=>c[0]==='invite');
  assert.equal(call[1],'usr_admin');
  assert.deepEqual(call[2],{organisationId:A,email:EMAIL,role:'member'});
  assert.ok(typeof call[3]==='string'&&call[3].length>=16);
  assert.ok(!JSON.stringify(f.logs).includes(EMAIL),'the email is not logged');
  const g=pageFixture({inviteError:new AdminActionError('logto_failed')}),c2=await signIn(g);
  const failed=await send(g,c2,{state:stateOf((await open(g,c2)).body),action:'invite',organisation_id:A,email:EMAIL,role:'member'});
  assert.equal(failed.status,502);
  assert.match(failed.body,/Logto could not send the invitation, so nothing was saved/);
  const h=pageFixture({inviteError:new AdminActionError('invalid_email')}),c3=await signIn(h);
  assert.equal((await send(h,c3,{state:stateOf((await open(h,c3)).body),action:'invite',organisation_id:A,email:'x',role:'member'})).status,400);
});

test('an unexpected failure answers 503 without detail',async()=>{
  const f=pageFixture({changeError:new Error('database password=hunter2')}),cookie=await signIn(f);
  const res=await send(f,cookie,memberForm(stateOf((await open(f,cookie)).body)));
  assert.equal(res.status,503);
  assert.doesNotMatch(res.body,/hunter2/);
});
