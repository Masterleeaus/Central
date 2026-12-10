/** Session loader for global logout (issue #6). Builds loadSession(req) for createLogoutSessionAuthenticator.
 * Reads the Central browser session cookie, then returns the sealed sign-in ID token and every live company
 * the same subject holds, so logout ends all companies (owner decision, option A). Any missing or unopenable
 * value resolves to null, which the logout route answers with 401. No plaintext ID token is returned here. */
export function createCentralLogoutLoader({sessionManager,vault}={}){
  if(typeof sessionManager?.loadLogoutSession!=='function'||typeof sessionManager?.companiesFor!=='function'||typeof vault?.open!=='function')
    throw new TypeError('central logout loader dependencies required');
  return async function loadSession(req){
    const session=await sessionManager.loadLogoutSession(req);
    if(!session)return null;
    // Refuse a stored value that does not open for this session and subject (wrong key, moved row, tampering).
    try{vault.open({sealed:session.sealedIdToken,sessionId:session.sessionId,subject:session.logtoSubject});}
    catch{return null;}
    const companies=new Set(await sessionManager.companiesFor(session.logtoSubject));
    companies.add(session.companyId.toLowerCase());
    return {
      sessionId:session.sessionId,
      logtoSubject:session.logtoSubject,
      scopes:[...companies].map(organisationId=>({logtoSubject:session.logtoSubject,organisationId})),
      sealedIdToken:session.sealedIdToken
    };
  };
}
