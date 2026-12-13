/** Explicit Central login composition. Not mounted by the API server.
 * Uses existing tested PKCE/OIDC code and Central's isolated encrypted state.
 * Operator must supply verified issuer, client registration, and live membership
 * resolvers. Application-specific product sessions are never reused.
 */
import {createOidcLogin} from './oidc-login.mjs';
import {createCentralOidcStateStore} from './central-oidc-state-pg.mjs';
import {createCentralOidcBrowserHandler} from './central-oidc-browser.mjs';
import {createCentralCompanyAuthority} from './central-company-authority.mjs';
import {createCentralSelectionHttp} from './central-selection-http.mjs';
import {createPostgresCompanySelectionStore} from './central-selection-pg.mjs';

export function createCentralSignInService({pool,sessions,issuer,clientId,clientSecret,redirectUri,redirectCheck,
  verifyIdToken,listEligibleCompanies,recheckCompany,listOrganisations,getCompanyName,fetcher,stateStore,selectionStore,sealer,clock,
  enableCompanySelection=false,lastChoiceStore=null,handback=null,
  allowInsecureLocalhost=false,logger,activityRecorder=null,acceptInvitations=null}={}){
  const customAuthority=typeof listEligibleCompanies==='function'&&typeof recheckCompany==='function';
  const builtinAuthority=listEligibleCompanies==null&&recheckCompany==null&&typeof getCompanyName==='function';
  if(!pool?.connect||typeof sessions?.issue!=='function'||typeof verifyIdToken!=='function'||(!customAuthority&&!builtinAuthority))
    throw new TypeError('trusted Central sign-in dependencies required');
  let redirect;
  try{redirect=new URL(redirectUri);}catch{throw new TypeError('invalid Central callback URL');}
  if(redirect.pathname!=='/auth/central/callback'||redirect.search||redirect.hash||
    redirect.username||redirect.password||redirect.port||
    !(redirect.protocol==='https:'||(allowInsecureLocalhost&&redirect.protocol==='http:'&&redirect.hostname==='localhost')))
    throw new TypeError('Central redirect URI must match exact callback path');
  const store=stateStore??createCentralOidcStateStore({pool,...(sealer?{sealer}:{}),...(clock?{clock}:{})});
  // redirectCheck is required by createOidcLogin: without a registered-callback check this service does not start.
  const oidcLogin=createOidcLogin({issuer,clientId,clientSecret,redirectUri,redirectCheck,
    loginStore:store,verifyIdToken,allowInsecureLocalhost,
    ...(fetcher?{fetcher}:{}),...(clock?{clock}:{})});
  const authority=builtinAuthority?createCentralCompanyAuthority({pool,issuer,getCompanyName}):null;
  const names=listOrganisations??authority?.listOrganisations;
  if(enableCompanySelection&&typeof names!=='function')throw new TypeError('trusted organisation names required');
  const selectionFlow=enableCompanySelection?createCentralSelectionHttp({
    selectionStore:selectionStore??createPostgresCompanySelectionStore({pool,...(sealer?{sealer}:{}),...(clock?{clock}:{})}),
    listOrganisations:names,recheckCompany:recheckCompany??authority.recheckCompany,
    sessions,origin:redirect.origin,...(handback?{handback}:{}),
    // Optional memory of the last chosen company (owner decision 2026-12-13); never blocks sign-in.
    ...(lastChoiceStore?{lastChoiceStore}:{}),...(logger?{logger}:{})
  }):null;
  const handler=createCentralOidcBrowserHandler({oidcLogin,sessions,selectionFlow,...(handback?{handback}:{}),
    listEligibleCompanies:listEligibleCompanies??authority.listEligibleCompanies,
    recheckCompany:recheckCompany??authority.recheckCompany,allowInsecureLocalhost,
    ...(logger?{logger}:{}),activityRecorder,acceptInvitations});
  return Object.freeze({handler});
}
