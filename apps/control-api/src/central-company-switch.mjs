/** Company switch for the signed-in Central launcher (issue #44, on the #32 selection flow).
 *
 *   GET  /central/switch-company   lists the other companies the signed-in person is a member of.
 *   POST /central/switch-company   switches to one of them and returns to the launcher.
 *
 * Reuses the one-use organisation-selection coordinator, the durable selection store and the trusted company
 * authority. The choice is bound to the current Central session: the stored binding is a digest derived from the
 * session token, so a state issued to one session cannot be completed by another. The chosen company is rechecked
 * against live membership before the switch. The switch itself is sessions.rotate, which deletes the old session
 * and issues a new one; the old company's session is never reused or edited.
 *
 * CSRF: the POST is refused unless Origin is the Central origin and Sec-Fetch-Site is same-origin (the same rule
 * as logout), it has no query string, and it carries the one-use state bound to this session.
 */
import {createHash} from 'node:crypto';
import {createOrganisationSelection} from './organisation-selection.mjs';
import {readSessionCookie} from './central-session.mjs';
import {createLastCompanyChoice,orderByLastChoice,renderCompanyChoices} from './company-last-choice.mjs';

export const SWITCH_COMPANY_PATH='/central/switch-company';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEADERS=Object.freeze({'cache-control':'no-store, private','x-content-type-options':'nosniff','referrer-policy':'no-referrer','x-frame-options':'DENY',
  'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"});
const STYLE='body{font:16px system-ui,sans-serif;background:#17212b;color:#f0f5f9;max-width:640px;margin:6vh auto;padding:24px}fieldset{border:1px solid #607283;border-radius:12px;padding:20px}label{display:block;padding:12px;background:#253849;margin:8px 0;border-radius:8px}button{padding:12px 22px;background:#245f89;color:#fff;border:0;border-radius:8px;cursor:pointer}a{color:#9fd0ff}button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid #78cfa0;outline-offset:3px}';
const escape=x=>String(x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const page=(title,body)=>'<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+title+' · Titan Central</title><style>'+STYLE+'</style></head><body><main>'+body+'<p><a href="/central">Return to products</a></p></main></body></html>';
const html=(res,status,body)=>{res.writeHead(status,{...HEADERS,'content-type':'text/html; charset=utf-8'});res.end(body);};
const text=(res,status,message)=>{res.writeHead(status,{...HEADERS,'content-type':'text/plain; charset=utf-8'});res.end(message);};
/** The selection binding for a session. Derived, so the selection table never holds the session table's digest. */
const bindingFor=token=>createHash('sha256').update('titan:central-company-switch:v1\n'+token).digest('base64url');

async function readForm(req){
  if(!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers?.['content-type']??''))return null;
  let raw='',size=0;
  try{
    for await(const chunk of req){
      size+=Buffer.byteLength(chunk);
      if(size>4096)return null;
      raw+=chunk.toString();
    }
  }catch{return null;}
  const params=new URLSearchParams(raw);
  if([...params.keys()].some(k=>!['state','organisation_id'].includes(k)||params.getAll(k).length!==1))return null;
  const state=params.get('state'),organisationId=params.get('organisation_id');
  return state&&organisationId?{state,organisationId}:null;
}

/** listEligibleCompanies, listOrganisations and recheckCompany are the trusted company authority
 * (createCentralCompanyAuthority). issuer is the configured, verified OIDC issuer: the session stores only the
 * subject, and the authority refuses any other issuer. lastChoiceStore is optional (owner decision 2026-12-13): a
 * completed switch records the new company as the last choice, and the list puts a remembered company first. */
export function createCentralCompanySwitch({sessions,selectionStore,listEligibleCompanies,listOrganisations,recheckCompany,issuer,origin,lastChoiceStore=null,logger=()=>{}}={}){
  let site;
  try{site=new URL(origin);}catch{throw new TypeError('trusted Central origin required');}
  if(site.protocol!=='https:'||site.href!==site.origin+'/'||site.username||site.password||
    typeof sessions?.resolve!=='function'||typeof sessions?.rotate!=='function'||
    typeof selectionStore?.save!=='function'||typeof selectionStore?.consume!=='function'||
    typeof listEligibleCompanies!=='function'||typeof listOrganisations!=='function'||
    typeof recheckCompany!=='function'||typeof issuer!=='string'||!issuer.startsWith('https://'))
    throw new TypeError('trusted company switch dependencies required');
  const audit=(event,fields={})=>{try{logger(event,fields);}catch{/* never alters the response */}};
  const lastChoice=createLastCompanyChoice({store:lastChoiceStore,logger});
  const coordinator=issueSession=>createOrganisationSelection({
    selectionStore,listOrganisations,
    verifySelection:({issuer:i,subject,organisationId})=>recheckCompany({issuer:i,subject,companyId:organisationId}),
    issueSession
  });

  async function show(req,res,session,token){
    let eligible;
    try{eligible=await listEligibleCompanies({issuer,subject:session.identityId});}
    catch{text(res,503,'Company switch unavailable');return;}
    if(!Array.isArray(eligible)||eligible.length>128){text(res,503,'Company switch unavailable');return;}
    const current=session.companyId.toLowerCase();
    const others=[...new Set(eligible.filter(x=>x?.authorised===true&&typeof x.companyId==='string'&&UUID.test(x.companyId))
      .map(x=>x.companyId.toLowerCase()))].filter(id=>id!==current);
    if(others.length===0){
      html(res,200,page('Switch company','<h1>Switch company</h1><p>You have no other company to switch to.</p>'));return;
    }
    const result=await coordinator(async()=>false).begin({issuer,subject:session.identityId,browserBinding:bindingFor(token),allowedCompanyIds:others});
    if(result.status!=='selection_required'){
      if(result.status==='denied'){html(res,200,page('Switch company','<h1>Switch company</h1><p>You have no other company to switch to.</p>'));return;}
      text(res,503,'Company switch unavailable');return;
    }
    // Only companies in the live list can be preselected; the current company is never in it.
    const remembered=lastChoice?await lastChoice.read({issuer,subject:session.identityId}):null;
    const ordered=orderByLastChoice(result.organisations,remembered);
    const choices=renderCompanyChoices(ordered.organisations,ordered.preselectedId,escape);
    html(res,200,page('Switch company','<h1>Switch company</h1><p>Choose the company you want to use. You will be signed in to it and your session for the current company ends.</p><form method="post" action="'+SWITCH_COMPANY_PATH+'"><input type="hidden" name="state" value="'+escape(result.state)+'"><fieldset><legend>Your other companies</legend>'+choices+'</fieldset><p><button type="submit">Switch company</button></p></form>'));
  }

  async function submit(req,res,url){
    // Same rule as logout: both headers are required and a missing one is refused, never defaulted.
    if(url.search||req.headers?.origin!==site.origin||req.headers?.['sec-fetch-site']!=='same-origin'){text(res,403,'Company switch rejected');return;}
    const fields=await readForm(req);
    if(!fields){text(res,400,'Invalid company switch');return;}
    const session=await sessions.resolve(req);
    const token=readSessionCookie(req);
    if(!session||!token){text(res,401,'Sign in required');return;}
    let cookie=null,chosen=null;
    const selection=coordinator(async({issuer:verifiedIssuer,subject,organisationId})=>{
      // The session that started the choice must be the session that finishes it.
      if(subject!==session.identityId)return false;
      const rotated=await sessions.rotate(req,{identityId:subject,companyId:organisationId});
      if(typeof rotated?.cookie!=='string'||!rotated.cookie.startsWith('__Host-titan-central='))return false;
      cookie=rotated.cookie;chosen={issuer:verifiedIssuer,subject,organisationId};return true;
    });
    const result=await selection.complete({...fields,browserBinding:bindingFor(token)});
    if(result.status!=='selected'||!cookie){
      audit('central_company_switch_denied',{reason:result.status});
      text(res,result.status==='unavailable'?503:403,'Company switch rejected');return;
    }
    audit('central_company_switched',{outcome:'allow'});
    // The new company becomes the last choice. A failure is logged as a code and never blocks the switch.
    if(lastChoice&&chosen)await lastChoice.record(chosen);
    res.writeHead(303,{...HEADERS,location:'/central','set-cookie':cookie});
    res.end();
  }

  return async function handleCompanySwitch(req,res){
    let url;
    try{url=new URL(req.url??'/','http://localhost');}catch{return false;}
    if(url.pathname!==SWITCH_COMPANY_PATH)return false;
    try{
      if(req.method==='POST'){await submit(req,res,url);return true;}
      if(req.method!=='GET'){text(res,405,'Method not allowed');return true;}
      if(url.search){text(res,400,'Unexpected parameters');return true;}
      const session=await sessions.resolve(req);
      const token=readSessionCookie(req);
      if(!session||!token||!UUID.test(session.companyId??'')){text(res,401,'Sign in required');return true;}
      await show(req,res,session,token);
    }catch{
      if(!res.headersSent)text(res,503,'Company switch unavailable');
    }
    return true;
  };
}
