/** Explicitly gated first-party Central browser router.
 * Disabled by default. No user-request data configures product destinations,
 * OIDC issuer/JWKS, company names or the callback. A trusted company-name
 * resolver is required at startup rather than falling back to browser claims.
 */
import {createCentralLauncherService} from './central-launcher-service.mjs';
import {createCentralSignInService} from './central-sign-in-service.mjs';
import {createIdTokenVerifier} from './oidc-id-token.mjs';
import {createStateSealer,parseStateKey} from './oidc-state-crypto.mjs';
import {createConcurrencyLimiter} from './concurrency-limit.mjs';
import {recordActivityInOwnTransaction} from '../../../packages/control-plane/dist/index.js';
import {createCentralCompanyAuthority} from './central-company-authority.mjs';
import {createPostgresCompanySelectionStore} from './central-selection-pg.mjs';
import {createCentralCompanySwitch} from './central-company-switch.mjs';
import {createPostgresLastCompanyChoiceStore} from './company-last-choice.mjs';
import {createCentralAdminPage,readCentralAdminGate} from './central-admin.mjs';
import {validateLauncherDestinations} from './central-launcher.mjs';
import {createCompanyHandback,readCompanyHandbackSettings} from './company-handback.mjs';

function secureOrigin(value){
  if(typeof value!=='string')throw new TypeError('secure Central origin required');
  let parsed;
  try{parsed=new URL(value);}catch{throw new TypeError('invalid Central origin');}
  if(parsed.protocol!=='https:'||parsed.href!==parsed.origin+'/'||parsed.username||parsed.password||parsed.port)
    throw new TypeError('Central browser origin must be an HTTPS origin');
  return parsed.origin;
}
function config(env){
  const enabled=env.TITAN_CENTRAL_BROWSER_ENABLED;
  if(enabled!==undefined&&enabled!=='0'&&enabled!=='1')throw new TypeError('invalid Central browser feature flag');
  if(enabled!=='1')return null;
  // Remember the last chosen company (owner decision 2026-12-13). Off unless '1'; needs migration 0042 first.
  const remember=env.TITAN_CENTRAL_REMEMBER_LAST_COMPANY;
  if(remember!==undefined&&remember!=='0'&&remember!=='1')throw new TypeError('invalid remember-last-company flag');
  const origin=secureOrigin(env.TITAN_CENTRAL_BROWSER_ORIGIN);
  const redirectUri=env.TITAN_CENTRAL_BROWSER_REDIRECT_URI;
  if(redirectUri!==origin+'/auth/central/callback')throw new TypeError('registered Central callback mismatch');
  for(const key of ['TITAN_OIDC_ISSUER','TITAN_OIDC_JWKS_URI','TITAN_CENTRAL_BROWSER_CLIENT_ID',
    'TITAN_CENTRAL_BROWSER_CLIENT_SECRET','TITAN_OIDC_STATE_KEY']){
    if(typeof env[key]!=='string'||!env[key])throw new TypeError('missing Central browser credential or signing state key: '+key);
  }
  const destinations={
    sorted:env.TITAN_CENTRAL_SORTED_ORIGIN,
    supercharged:env.TITAN_CENTRAL_SUPERCHARGED_ORIGIN,
    lms:env.TITAN_CENTRAL_LMS_ORIGIN
  };
  // Optional launcher links (integration before go-live, 2026-12-13). Unset or empty: the card shows, but never links.
  for(const [product,name] of [['scheduled','TITAN_CENTRAL_SCHEDULED_ORIGIN'],['synced','TITAN_CENTRAL_SYNCED_ORIGIN'],['solo','TITAN_CENTRAL_SOLO_ORIGIN']]){
    if(env[name]!==undefined&&env[name]!=='')destinations[product]=env[name];
  }
  // Company hand-back to the product a person came from (company-handback.mjs). Off unless TITAN_CENTRAL_HANDBACK_ENABLED=1.
  const handback=readCompanyHandbackSettings(env,validateLauncherDestinations(destinations));
  // Company admin page (issue #34, owner decision 2026-12-13). Off unless TITAN_CENTRAL_ADMIN_ENABLED=1.
  return {origin,redirectUri,destinations,handback,rememberLastCompany:remember==='1',adminEnabled:readCentralAdminGate(env)};
}
export function createCentralBrowserRouter({env=process.env,pool,getCompanyName,fetcher,
  verifyIdToken,launcherStore,stateStore,selectionStore,lastChoiceStore,logger,activityRecorder,idTokenVault=null,centralAdmin=null,concurrencyLimits={perKey:5,globalLimit:72},clientIp=req=>req.socket?.remoteAddress??'unknown'}={}){
  const settings=config(env);
  if(!settings)return null;
  if(!pool?.connect||typeof getCompanyName!=='function')
    throw new TypeError('trusted Central browser database and company name authority required');
  // The admin page needs the operator plane's admin service (Logto, tenant administrator roles). Fail startup without it.
  if(settings.adminEnabled&&(typeof centralAdmin?.invite!=='function'||typeof centralAdmin?.acceptInvitations!=='function'))
    throw new TypeError('TITAN_CENTRAL_ADMIN_ENABLED requires the operator plane and TITAN_TENANT_ADMIN_ROLE_IDS');
  const sealer=createStateSealer({key:parseStateKey(env.TITAN_OIDC_STATE_KEY)});
  const verifier=verifyIdToken??createIdTokenVerifier({
    issuer:env.TITAN_OIDC_ISSUER,clientId:env.TITAN_CENTRAL_BROWSER_CLIENT_ID,
    jwksUri:env.TITAN_OIDC_JWKS_URI,...(fetcher?{fetcher}:{})
  });
  const launcher=createCentralLauncherService({
    pool,getCompanyName,destinations:settings.destinations,origin:settings.origin,idTokenVault,switchEnabled:true,adminEnabled:settings.adminEnabled,
    ...(launcherStore?{sessionStore:launcherStore}:{})
  });
  // One selection store for sign-in and company switch: both use the same one-use, browser-bound state (issue #32).
  const selections=selectionStore??createPostgresCompanySelectionStore({pool,sealer});
  // One last-choice memory for sign-in and company switch, only when the flag is on.
  const lastChoices=settings.rememberLastCompany?(lastChoiceStore??createPostgresLastCompanyChoiceStore({pool})):null;
  const handback=settings.handback?createCompanyHandback({settings:settings.handback,sealer,issuer:settings.origin}):null;
  const signIn=createCentralSignInService({
    pool,sessions:launcher.sessions,issuer:env.TITAN_OIDC_ISSUER,
    clientId:env.TITAN_CENTRAL_BROWSER_CLIENT_ID,
    clientSecret:env.TITAN_CENTRAL_BROWSER_CLIENT_SECRET,
    redirectUri:settings.redirectUri,
    // Login start refuses any callback other than Central's registered callback on its own origin (issue #33).
    redirectCheck:(uri)=>({ok:uri===settings.origin+'/auth/central/callback'}),
    verifyIdToken:verifier,getCompanyName,enableCompanySelection:true,sealer,
    ...(fetcher?{fetcher}:{}),...(stateStore?{stateStore}:{}),
    selectionStore:selections,...(lastChoices?{lastChoiceStore:lastChoices}:{}),...(logger?{logger}:{}),
    ...(handback?{handback}:{}),
    // Login outcomes go to the activity history (issue #16). Tests may inject a recorder.
    activityRecorder:activityRecorder??((input)=>recordActivityInOwnTransaction(pool,input)),
    // First sign-in accepts the person's own invitations (issue #34), only when the admin page is on.
    ...(settings.adminEnabled?{acceptInvitations:centralAdmin.acceptInvitations}:{})
  });
  // Company switch from the launcher (issue #44): membership-checked choice, then session rotation.
  const authority=createCentralCompanyAuthority({pool,issuer:env.TITAN_OIDC_ISSUER,getCompanyName});
  const switchCompany=createCentralCompanySwitch({
    sessions:launcher.sessions,selectionStore:selections,issuer:env.TITAN_OIDC_ISSUER,origin:settings.origin,
    listEligibleCompanies:authority.listEligibleCompanies,listOrganisations:authority.listOrganisations,
    recheckCompany:authority.recheckCompany,...(lastChoices?{lastChoiceStore:lastChoices}:{}),...(logger?{logger}:{})
  });
  const adminPage=settings.adminEnabled?createCentralAdminPage({
    admin:centralAdmin,sessions:launcher.sessions,sealer,origin:settings.origin,getCompanyName,...(logger?{logger}:{})
  }):null;
  const concurrent=createConcurrencyLimiter(concurrencyLimits);
  return Object.freeze({
    async handler(req,res){
      const guarded=req.url?.startsWith('/auth/central/')||req.url?.startsWith('/central');
      const release=guarded?concurrent.acquire(clientIp(req)):()=>{};
      if(!release){res.writeHead(429,{'cache-control':'no-store','retry-after':'1'});res.end();return true;}
      try{
        if(await signIn.handler(req,res))return true;
        if(await switchCompany(req,res))return true;
        if(adminPage&&await adminPage(req,res))return true;
        return launcher.handler(req,res);
      }finally{release();}
    },
    sessions:launcher.sessions
  });
}
