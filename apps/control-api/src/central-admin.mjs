/** Central admin page (issue #34, owner decision 2026-12-13). Off unless TITAN_CENTRAL_ADMIN_ENABLED=1.
 *
 *   GET  /central/admin                    company administrators: their current company's people, roles, states and
 *                                          apps, with invite, change role, suspend and remove. The platform owner, when
 *                                          not an administrator of the current company, sees the company list instead.
 *   POST /central/admin                    one action from that page (company administrators only).
 *   GET  /central/admin/companies          platform owner: every company.
 *   GET  /central/admin/companies/{id}     platform owner: one company, read only.
 *
 * Uses the signed-in Central session (the person and their current company). Anyone else gets 403.
 * CSRF: a POST is refused unless Origin is the Central origin, Sec-Fetch-Site is same-origin and there is no query
 * string (the same rule as /central/switch-company and logout). It must also carry the page's form state: sealed with
 * TITAN_OIDC_STATE_KEY, bound to this browser session and to the current company, valid for 10 minutes. The state's
 * random seed decides the provisioning request IDs, so a resubmitted form is answered as already done and never
 * applied twice. organisation_id in the form must be the session's current company: other ids are refused.
 * Every change goes through central-admin-service.mjs, which uses the existing tenant provisioning path.
 */
import {createHash,randomBytes} from 'node:crypto';
import {readSessionCookie} from './central-session.mjs';
import {AdminActionError} from './central-admin-service.mjs';

export const ADMIN_PATH='/central/admin';
const COMPANIES_PATH='/central/admin/companies';
const COMPANY_PATH=/^\/central\/admin\/companies\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATE_TTL_MS=10*60*1000;
const AAD='titan:central-admin-form:v1';
const ROLE_LABEL=Object.freeze({owner:'Owner',admin:'Admin',manager:'Manager',member:'Member',learner:'Learner'});
const STATE_LABEL=Object.freeze({active:'Active',invited:'Invited',suspended:'Suspended',revoked:'Removed'});
const NOTICES=Object.freeze({
  invited:'Invitation sent. Logto has emailed a sign-up link. The person shows as Invited until they first sign in.',
  already_member:'That person already has a membership in this company. Nothing was changed.',
  role_changed:'Role changed.',suspended:'Person suspended. Their sessions for this company have been ended.',
  removed:'Person removed. Their sessions for this company have been ended.',no_change:'That change was already made. Nothing else was changed.'
});
const ERRORS=Object.freeze({
  invalid_email:[400,'Enter one valid email address, for example name@example.com.'],
  invalid_role:[400,'Choose one of the roles shown.'],
  invalid_request:[400,'That form was not complete. Reload the page and try again.'],
  forbidden:[403,'You cannot make that change. You can only manage people with a lower role than yours, and only give roles below your own.'],
  person_blocked:[403,'That person is blocked in Titan. Ask the platform owner to look at their account.'],
  revision_conflict:[409,'Someone else changed this person a moment ago. Reload the page and try again.'],
  not_found:[404,'This company could not be found.'],
  logto_failed:[502,'Logto could not send the invitation, so nothing was saved. Try again later. If it keeps failing, ask the platform owner to check the Logto email connector.'],
  record_failed:[503,'The invitation email was sent, but Central could not save it. Try again with the same email address.']
});
const HEADERS=Object.freeze({'cache-control':'no-store, private','x-content-type-options':'nosniff','referrer-policy':'no-referrer','x-frame-options':'DENY',
  'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"});
const STYLE='body{font:16px system-ui,sans-serif;background:#17212b;color:#f0f5f9;max-width:980px;margin:4vh auto;padding:24px}'
  +'h1{font-size:1.8rem}h2{font-size:1.25rem;margin-top:32px}table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:10px 8px;border-bottom:1px solid #465b6b;vertical-align:top}'
  +'fieldset{border:1px solid #607283;border-radius:12px;padding:16px}label{display:block;margin:8px 0}input,select{font:inherit;padding:8px;border-radius:6px;border:1px solid #607283;background:#253849;color:#f0f5f9}'
  +'button{padding:9px 16px;background:#245f89;color:#fff;border:0;border-radius:8px;cursor:pointer;margin:2px 0}button.danger{background:#8a2d2d}form.inline{display:inline-block;margin:0 6px 6px 0}'
  +'.notice{background:#1f4a35;padding:12px;border-radius:8px}.muted{color:#aab7c3}a{color:#9fd0ff}'
  +'button:focus-visible,a:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #78cfa0;outline-offset:3px}';
const escape=x=>String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const page=(title,body)=>'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+escape(title)+' · Titan Central</title><style>'+STYLE+'</style></head><body><main>'+body+'<p><a href="/central">Return to products</a></p></main></body></html>';
const html=(res,status,body)=>{res.writeHead(status,{...HEADERS,'content-type':'text/html; charset=utf-8'});res.end(body);};
const message=(res,status,title,text)=>html(res,status,page(title,'<h1>'+escape(title)+'</h1><p>'+escape(text)+'</p><p><a href="'+ADMIN_PATH+'">Back to company admin</a></p>'));
/** The form-state binding for a session. Derived, so the form never carries the session token or its stored digest. */
const bindingFor=token=>createHash('sha256').update('titan:central-admin:v1\n'+token).digest('base64url');

/** TITAN_CENTRAL_ADMIN_ENABLED: unset or 0 is off, 1 is on, anything else stops startup. */
export function readCentralAdminGate(env){
  const raw=env.TITAN_CENTRAL_ADMIN_ENABLED;
  if(raw===undefined||raw===''||raw==='0')return false;
  if(raw==='1')return true;
  throw new TypeError('invalid TITAN_CENTRAL_ADMIN_ENABLED');
}

const FIELDS=Object.freeze({
  invite:['state','action','organisation_id','email','role'],
  role:['state','action','organisation_id','membership_id','expected_revision','role'],
  suspend:['state','action','organisation_id','membership_id','expected_revision'],
  remove:['state','action','organisation_id','membership_id','expected_revision']
});
async function readForm(req){
  if(!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers?.['content-type']??''))return null;
  let raw='',size=0;
  try{for await(const chunk of req){size+=Buffer.byteLength(chunk);if(size>4096)return null;raw+=chunk.toString();}}catch{return null;}
  const params=new URLSearchParams(raw);
  const action=params.get('action');
  if(!Object.hasOwn(FIELDS,action??''))return null;
  const allowed=FIELDS[action];
  if([...params.keys()].some(k=>!allowed.includes(k)||params.getAll(k).length!==1)||allowed.some(k=>!params.has(k)))return null;
  return Object.fromEntries(allowed.map(k=>[k,params.get(k)]));
}

/**
 * admin: createCentralAdminService. sessions: the Central session manager. sealer: createStateSealer (TITAN_OIDC_STATE_KEY).
 * origin: the Central HTTPS origin. getCompanyName: the trusted company name provider.
 */
export function createCentralAdminPage({admin,sessions,sealer,origin,getCompanyName,clock=()=>Date.now(),random=()=>randomBytes(24).toString('base64url'),logger=()=>{}}={}){
  let site;
  try{site=new URL(origin);}catch{throw new TypeError('trusted Central origin required');}
  if(site.protocol!=='https:'||site.href!==site.origin+'/'||typeof sessions?.resolve!=='function'||typeof sealer?.seal!=='function'||typeof sealer?.open!=='function'||
    typeof getCompanyName!=='function'||['isCompanyAdmin','isOperator','readCompany','listCompanies','changeMember','invite','delegableRoles','outranks'].some(k=>typeof admin?.[k]!=='function'))
    throw new TypeError('trusted Central admin dependencies required');
  const audit=(event,fields={})=>{try{logger(event,fields);}catch{/* never alters the response */}};

  const issueState=(token,companyId)=>sealer.seal(JSON.stringify({b:bindingFor(token),o:companyId.toLowerCase(),s:random(),e:clock()+STATE_TTL_MS}),AAD);
  function openState(value,token,companyId){
    if(typeof value!=='string'||value.length>2048)return null;
    let parsed;
    try{parsed=JSON.parse(sealer.open(value,AAD));}catch{return null;}
    if(parsed?.b!==bindingFor(token)||parsed?.o!==companyId.toLowerCase()||!Number.isSafeInteger(parsed?.e)||parsed.e<=clock()||typeof parsed?.s!=='string'||parsed.s.length<16)return null;
    return parsed;
  }
  async function companyName(organisation){
    try{
      const name=await getCompanyName({companyId:organisation.id,logtoOrganisationId:organisation.logtoOrganisationId});
      if(typeof name==='string'&&name.trim()&&name.length<=160&&!/[\x00-\x1f\x7f]/.test(name))return name.trim();
    }catch{/* fall back to the id */}
    return 'Company '+organisation.id;
  }
  const personLabel=p=>(p.name?escape(p.name):'<span class="muted">Name not available</span>')+(p.email?'<br><span class="muted">'+escape(p.email)+'</span>':'')+(p.self?' <span class="muted">(you)</span>':'');
  const appsCell=p=>(p.canUse.length?'Can use: '+escape(p.canUse.join(', ')):'<span class="muted">No apps yet</span>')
    +(p.notLinked.length?'<br><span class="muted">Not set up yet: '+escape(p.notLinked.join(', '))+'</span>':'');
  const hidden=(name,value)=>'<input type="hidden" name="'+name+'" value="'+escape(value)+'">';
  const roleOptions=(roles,current)=>roles.filter(r=>r!==current).map(r=>'<option value="'+r+'">'+ROLE_LABEL[r]+'</option>').join('');

  function renderCompany({name,view,manage,state,notice,operatorLink}){
    const companyAppsLine=view.apps.filter(a=>a.available).map(a=>a.name);
    let body='<h1>'+escape(name)+'</h1><p class="muted">'+(manage?'Company admin':'Read only view for the platform owner')+'</p>';
    if(notice)body+='<p class="notice" role="status">'+escape(NOTICES[notice])+'</p>';
    if(operatorLink)body+='<p><a href="'+COMPANIES_PATH+'">All companies</a></p>';
    body+='<p>Apps this company has: '+(companyAppsLine.length?escape(companyAppsLine.join(', ')):'none')+'</p>';
    const delegable=manage?admin.delegableRoles(manage.role):[];
    const common=manage?hidden('state',state)+hidden('organisation_id',view.organisation.id):'';
    body+='<h2>People</h2><table><thead><tr><th scope="col">Person</th><th scope="col">Role</th><th scope="col">State</th><th scope="col">Apps</th>'+(manage?'<th scope="col">Actions</th>':'')+'</tr></thead><tbody>';
    for(const p of view.people){
      let actions='';
      if(manage){
        const allowed=!p.self&&p.state!=='revoked'&&admin.outranks(manage.role,p.role);
        if(allowed){
          const target=common+hidden('membership_id',p.membershipId)+hidden('expected_revision',String(p.revision));
          const options=roleOptions(delegable,p.role);
          if(options)actions+='<form class="inline" method="post" action="'+ADMIN_PATH+'">'+target+hidden('action','role')+'<label>New role <select name="role">'+options+'</select></label><button type="submit">Change role</button></form>';
          if(p.state==='active'||p.state==='invited')actions+='<form class="inline" method="post" action="'+ADMIN_PATH+'">'+target+hidden('action','suspend')+'<button type="submit">Suspend</button></form>';
          actions+='<form class="inline" method="post" action="'+ADMIN_PATH+'">'+target+hidden('action','remove')+'<button type="submit" class="danger">Remove</button></form>';
        }else actions='<span class="muted">No changes available</span>';
      }
      body+='<tr><td>'+personLabel(p)+'</td><td>'+escape(ROLE_LABEL[p.role]??p.role)+'</td><td>'+escape(STATE_LABEL[p.state]??p.state)+'</td><td>'+appsCell(p)+'</td>'+(manage?'<td>'+actions+'</td>':'')+'</tr>';
    }
    if(view.people.length===0)body+='<tr><td colspan="'+(manage?5:4)+'">No people yet.</td></tr>';
    body+='</tbody></table>';
    if(view.truncated)body+='<p class="muted">Only the first 200 people are shown.</p>';
    if(manage&&delegable.length){
      body+='<h2>Invite someone</h2><form method="post" action="'+ADMIN_PATH+'">'+common+hidden('action','invite')
        +'<fieldset><legend>New person</legend><label>Email address <input type="email" name="email" required maxlength="254" autocomplete="off"></label>'
        +'<label>Role <select name="role">'+roleOptions(delegable,null)+'</select></label>'
        +'<p class="muted">Logto emails them a sign-up link. They set up their own sign-in; nobody sets a password here.</p>'
        +'<button type="submit">Send invitation</button></fieldset></form>';
    }
    return page(name,body);
  }

  async function showOwnCompany(req,res,url,session,token){
    const notice=url.searchParams.get('notice');
    if([...url.searchParams.keys()].some(k=>k!=='notice')||url.searchParams.getAll('notice').length>1||(notice!==null&&!Object.hasOwn(NOTICES,notice))){
      message(res,400,'Company admin','Unexpected parameters.');return;
    }
    const manage=await admin.isCompanyAdmin(session.identityId,session.companyId);
    const operator=await admin.isOperator(session.identityId);
    if(!manage){
      if(operator){await showCompanyList(res);return;}
      audit('central_admin_denied',{reason:'not_admin'});
      message(res,403,'Company admin','Only company administrators can open this page.');return;
    }
    const view=await admin.readCompany(session.identityId,session.companyId);
    if(!view){message(res,404,'Company admin','This company could not be found.');return;}
    html(res,200,renderCompany({name:await companyName(view.organisation),view,manage,state:issueState(token,session.companyId),notice,operatorLink:operator}));
  }

  async function showCompanyList(res){
    const {companies,truncated}=await admin.listCompanies();
    const items=[];
    for(const c of companies)items.push('<li><a href="'+COMPANIES_PATH+'/'+escape(c.id.toLowerCase())+'">'+escape(await companyName(c))+'</a>'+(c.state!=='active'?' <span class="muted">('+escape(c.state)+')</span>':'')+'</li>');
    html(res,200,page('All companies','<h1>All companies</h1><p class="muted">Platform owner view. Each company opens read only.</p>'
      +(items.length?'<ul>'+items.join('')+'</ul>':'<p>No companies yet.</p>')+(truncated?'<p class="muted">Only the first 500 companies are shown.</p>':'')));
  }

  async function operatorView(res,session,companyId){
    if(!await admin.isOperator(session.identityId)){
      audit('central_admin_denied',{reason:'not_operator'});
      message(res,403,'All companies','Only the platform owner can see every company.');return;
    }
    if(!companyId){await showCompanyList(res);return;}
    const view=await admin.readCompany(session.identityId,companyId);
    if(!view){message(res,404,'Company','This company could not be found.');return;}
    html(res,200,renderCompany({name:await companyName(view.organisation),view,manage:null,state:null,notice:null,operatorLink:true}));
  }

  async function submit(req,res,url){
    if(url.search||req.headers?.origin!==site.origin||req.headers?.['sec-fetch-site']!=='same-origin'){
      audit('central_admin_denied',{reason:'csrf'});message(res,403,'Company admin','This request was refused. Use the buttons on the company admin page.');return;
    }
    const form=await readForm(req);
    if(!form){message(res,400,'Company admin','That form was not complete. Reload the page and try again.');return;}
    const session=await sessions.resolve(req);
    const token=readSessionCookie(req);
    if(!session||!token||!UUID.test(session.companyId??'')){message(res,401,'Company admin','Sign in again to continue.');return;}
    const state=openState(form.state,token,session.companyId);
    if(!state){audit('central_admin_denied',{reason:'state'});message(res,403,'Company admin','This page has expired. Reload it and try again.');return;}
    // Cross-company ids are refused: the form may only act on the session's current company.
    if(typeof form.organisation_id!=='string'||form.organisation_id.toLowerCase()!==session.companyId.toLowerCase()){
      audit('central_admin_denied',{reason:'cross_company'});message(res,403,'Company admin','You can only manage the company you are signed in to.');return;
    }
    const organisationId=session.companyId.toLowerCase();
    let notice;
    try{
      if(form.action==='invite'){
        const result=await admin.invite(session.identityId,{organisationId,email:form.email,role:form.role},state.s);
        notice=result.status==='already_member'?'already_member':'invited';
      }else{
        const expectedRevision=/^[1-9][0-9]{0,14}$/.test(form.expected_revision)?Number(form.expected_revision):NaN;
        const change=form.action==='role'?{role:form.role}:{state:form.action==='suspend'?'suspended':'revoked'};
        const requestId=deriveRequest(state.s,form.action,form.membership_id,form.expected_revision,form.role??'');
        const result=await admin.changeMember(session.identityId,{organisationId,membershipId:form.membership_id?.toLowerCase(),expectedRevision,...change},requestId);
        notice=result==='replayed'?'no_change':form.action==='role'?'role_changed':form.action==='suspend'?'suspended':'removed';
      }
    }catch(e){
      if(e instanceof AdminActionError&&Object.hasOwn(ERRORS,e.code)){
        audit('central_admin_action_refused',{action:form.action,code:e.code});
        const [status,text]=ERRORS[e.code];message(res,status,'Company admin',text);return;
      }
      throw e;
    }
    audit('central_admin_action',{action:form.action,outcome:notice});
    res.writeHead(303,{...HEADERS,location:ADMIN_PATH+'?notice='+notice});
    res.end();
  }

  return async function handleCentralAdmin(req,res){
    let url;
    try{url=new URL(req.url??'/','http://localhost');}catch{return false;}
    const company=url.pathname.match(COMPANY_PATH);
    if(url.pathname!==ADMIN_PATH&&url.pathname!==COMPANIES_PATH&&!company)return false;
    try{
      if(url.pathname===ADMIN_PATH&&req.method==='POST'){await submit(req,res,url);return true;}
      if(req.method!=='GET'){message(res,405,'Company admin','Method not allowed.');return true;}
      if(url.pathname!==ADMIN_PATH&&url.search){message(res,400,'Company admin','Unexpected parameters.');return true;}
      const session=await sessions.resolve(req);
      const token=readSessionCookie(req);
      if(!session||!token||!UUID.test(session.companyId??'')){message(res,401,'Company admin','Sign in to Titan Central first.');return true;}
      if(url.pathname===ADMIN_PATH)await showOwnCompany(req,res,url,session,token);
      else await operatorView(res,session,company?company[1].toLowerCase():null);
    }catch(e){
      audit('central_admin_failed',{error_class:e?.name});
      if(!res.headersSent)message(res,503,'Company admin','Company admin is unavailable right now. Try again later.');
    }
    return true;
  };
}
/** Provisioning request ID for one change from one page load. Same form resubmitted: same ID, so it applies once. */
function deriveRequest(seed,...parts){
  const h=createHash('sha256').update(['titan:central-admin-request:v1',seed,...parts].join('\n')).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-4${h.slice(13,16)}-${'89ab'[parseInt(h[16],16)%4]}${h.slice(17,20)}-${h.slice(20,32)}`;
}
