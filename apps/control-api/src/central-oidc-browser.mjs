/** Central OIDC browser callback. The injected OIDC login is responsible for
 * durable one-use PKCE state, signed ID-token verification and nonce checking.
 * No public route is mounted until the host integrates this handler explicitly.
 */
import {randomBytes,randomUUID} from 'node:crypto';
import {isSecureEndpoint,insecureLocalhostAllowed} from './endpoint-policy.mjs';
import {createRateLimiter} from './rate-limit.mjs';
import {createConcurrencyLimiter} from './concurrency-limit.mjs';
import {clearSessionCookie} from './central-session.mjs';
import { withTimeout } from './shared-helpers.mjs';
const BINDING='__Host-titan-central-oidc';
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const headers={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
const cookie=(value,age)=>BINDING+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+age;
const clearBinding=()=>cookie('',0);
// Activity history (issue #16, on the #36 recorder). Only login outcomes with a known company are recorded.
// Denials before a company is chosen have no trusted organisation, so they are not written (see docs/RETENTION.md section 6).
const ACTIVITY_TIMEOUT_MS=2000;
const INVITE_TIMEOUT_MS=8000;
export function centralLoginActivityInput({companyId,outcome,reason}){
  const allowed=outcome==='success';
  return {
    organisationId:companyId,
    actorKind:'service',
    actorId:'central-oidc-login',
    action:allowed?'login.succeeded':'login.denied',
    targetType:'organisation',
    targetId:companyId,
    sourceProduct:'central',
    outcome:allowed?'success':'denied',
    correlationId:`login-${randomUUID()}`,
    detail:allowed
      ?{decision:'allow',reason:'allowed',status:303}
      :{decision:'deny',reason,status:403},
  };
}
const respond=(res,status,error,cookies)=>{
  res.writeHead(status,{...headers,'content-type':'application/json; charset=utf-8',...(cookies?{'set-cookie':cookies}:{})});
  res.end(JSON.stringify({error}));
};
function readBinding(req){
  const raw=req?.headers?.cookie;
  if(typeof raw!=='string'||raw.length>8192)return null;
  let found=null;
  for(const item of raw.split(';')){
    const part=item.trim(),i=part.indexOf('=');
    if(i<1||part.slice(0,i)!==BINDING)continue;
    const value=part.slice(i+1);
    if(found!==null||!TOKEN.test(value))return null;
    found=value;
  }
  return found;
}
function eligibleCompanyIds(entries){
  if(!Array.isArray(entries)||entries.length>128)return null;
  const seen=new Set(),eligible=[];
  for(const item of entries){
    if(!item||typeof item.companyId!=='string'||!UUID.test(item.companyId)||
      typeof item.authorised!=='boolean'||seen.has(item.companyId))return null;
    seen.add(item.companyId);
    if(item.authorised)eligible.push(item.companyId);
  }
  return eligible;
}
/** listEligibleCompanies and recheckCompany MUST query authoritative membership
 * records, not browser claims or cached profile metadata. Multi-company users
 * fail closed until issue #32's explicit selection handshake is implemented.
 */
/** handback (optional, company-handback.mjs): when given, /auth/central/start also takes return_to and state, and a
 * finished sign-in returns to that product with a signed company choice instead of /central. Without it, any query on
 * /auth/central/start is refused, as before. */
export function createCentralOidcBrowserHandler({oidcLogin,sessions,listEligibleCompanies,recheckCompany,selectionFlow,handback=null,
  allowInsecureLocalhost=insecureLocalhostAllowed(),clientIp=req=>req.socket?.remoteAddress??'unknown',
  logger=()=>{},activityRecorder=null,acceptInvitations=null,concurrencyLimits={perKey:3,globalLimit:48},rateLimits={ip:{limit:30,windowMs:60000},subject:{limit:10,windowMs:60000}}}={}){
  if(typeof oidcLogin?.begin!=='function'||typeof oidcLogin?.complete!=='function'||
    typeof sessions?.issue!=='function'||typeof listEligibleCompanies!=='function'||typeof recheckCompany!=='function')
    throw new TypeError('trusted central OIDC dependencies required');
  if(acceptInvitations!==null&&typeof acceptInvitations!=='function')throw new TypeError('invalid invitation acceptance');
  if(handback!==null&&(typeof handback?.parseStart!=='function'||typeof handback?.startCookie!=='function'||
    typeof handback?.location!=='function'||typeof handback?.clearCookie!=='function'))throw new TypeError('invalid company hand-back');
  const ipLimiter=createRateLimiter(rateLimits.ip);
  const subjectLimiter=createRateLimiter(rateLimits.subject);
  const concurrent=createConcurrencyLimiter(concurrencyLimits);
  const audit=(event,fields={})=>{try{logger(event,fields);}catch{/* never log sensitive tokens */}};
  // Never throws. A recording failure is logged (error class only) and the login response is unchanged (fail open, fail visible).
  const recordLogin=async(input)=>{
    if(typeof activityRecorder!=='function')return;
    try{await withTimeout(Promise.resolve().then(()=>activityRecorder(input)),ACTIVITY_TIMEOUT_MS);}
    catch(error){audit('central_login_activity_failed',{error_class:error?.message==='timeout'?'RecordTimeout':(error?.name??'Error'),outcome:input.outcome});}
  };
  const execute=async function handleCentralOidc(req,res){
    let url;
    try{url=new URL(req.url??'/','http://localhost');}catch{respond(res,400,'invalid_url');return true;}
    if(url.pathname==='/auth/central/select'&&selectionFlow)return selectionFlow.handle(req,res);
    const start=url.pathname==='/auth/central/start';
    const callback=url.pathname==='/auth/central/callback';
    if(!start&&!callback)return false;
    if(req.method!=='GET'){respond(res,405,'method_not_allowed');return true;}
    if(!ipLimiter.take(clientIp(req)).allowed){respond(res,429,'rate_limited');return true;}
    if(start){
      let returnRequest=null;
      if(url.search){
        // Only a company hand-back request (return_to of a registered product, optional state) is accepted.
        const parsed=handback?handback.parseStart(url.searchParams):null;
        if(!parsed?.request){respond(res,400,'unexpected_login_parameters');return true;}
        returnRequest=parsed.request;
      }
      try{
        const binding=randomBytes(32).toString('base64url');
        const result=await oidcLogin.begin({browserBinding:binding});
        const auth=new URL(result.authorizationUrl);
        if(!isSecureEndpoint(auth.href,allowInsecureLocalhost))throw Error('invalid_authorization_url');
        const cookies=[cookie(binding,600)];
        // A plain start clears any earlier hand-back request, so an old one is never answered by a new sign-in.
        if(handback)cookies.push(returnRequest?handback.startCookie(returnRequest,binding):handback.clearCookie());
        res.writeHead(303,{...headers,location:auth.href,'set-cookie':cookies.length===1?cookies[0]:cookies});
        res.end();
        if(returnRequest)audit('central_handback_requested',{product:returnRequest.product});
      }catch{audit('central_login_start_failed');respond(res,503,'login_unavailable');}
      return true;
    }
    const cleared=[clearBinding(),clearSessionCookie(),...(handback?[handback.clearCookie()]:[])];
    const fail=(status,reason)=>{audit('central_login_denied',{reason});respond(res,status,reason,cleared);};
    const params=url.searchParams;
    if([...params.keys()].some(k=>!['state','code','error','error_description'].includes(k)||params.getAll(k).length!==1)){
      fail(400,'invalid_callback');return true;
    }
    if(params.has('error')){fail(401,'identity_provider_rejected');return true;}
    const browserBinding=readBinding(req),state=params.get('state'),code=params.get('code');
    if(!browserBinding||!state||!code||state.length>256||code.length>4096){
      fail(400,'invalid_callback');return true;
    }
    try{
      const verified=await oidcLogin.complete({state,code,browserBinding});
      if(typeof verified?.subject!=='string'||!verified.subject||typeof verified.issuer!=='string'||!verified.issuer)
        throw Error('invalid_identity');
      if(!subjectLimiter.take(verified.subject).allowed){fail(429,'rate_limited');return true;}
      const identity={issuer:verified.issuer,subject:verified.subject};
      // Issue #34: a first sign-in turns the person's own invited memberships into active ones (Central admin page).
      // Only when the admin page is on. Never blocks sign-in: a failure is logged as a code and the invite stays open.
      if(acceptInvitations){
        try{await withTimeout(Promise.resolve().then(()=>acceptInvitations({subject:verified.subject})),INVITE_TIMEOUT_MS);}
        catch(error){audit('central_invite_accept_failed',{error_class:error?.message==='timeout'?'AcceptTimeout':(error?.name??'Error')});}
      }
      const eligible=await listEligibleCompanies(identity);
      const companyIds=eligibleCompanyIds(eligible);
      const companyId=companyIds?.length===1?companyIds[0]:null;
      if(!companyId){
        if(companyIds?.length>1&&selectionFlow){
          await selectionFlow.begin({...identity,browserBinding,allowedCompanyIds:companyIds,idToken:verified.idToken},res);
          return true;
        }
        fail(403,'company_selection_required');return true;
      }
      if(await recheckCompany({...identity,companyId})!==true){
        await recordLogin(centralLoginActivityInput({companyId,outcome:'denied',reason:'company_access_denied'}));
        fail(403,'company_access_denied');return true;
      }
      const issued=await sessions.issue({identityId:verified.subject,companyId,idToken:verified.idToken});
      if(typeof issued?.cookie!=='string'||!issued.cookie.startsWith('__Host-titan-central='))throw Error('invalid_session');
      await recordLogin(centralLoginActivityInput({companyId,outcome:'success'}));
      // Company hand-back: back to the product that asked, with a signed company choice. Otherwise the launcher.
      const back=handback?handback.location(req,{browserBinding,subject:verified.subject,organisationId:companyId}):null;
      res.writeHead(303,{...headers,location:back??'/central','set-cookie':[clearBinding(),issued.cookie,...(handback?[handback.clearCookie()]:[])]});
      res.end();
      audit('central_login_succeeded',{outcome:'allow',...(back?{handback:true}:{})});
    }catch{fail(401,'login_failed');}
    return true;
  };
  return async(req,res)=>{
    const guarded=req.url?.startsWith('/auth/central/');
    const release=guarded?concurrent.acquire(clientIp(req)):()=>{};
    if(!release){respond(res,429,'rate_limited');return true;}
    try{return await execute(req,res);}
    finally{release();}
  };
}
