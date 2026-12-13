/** Front Desk site secret rotation and disconnect (issue #186). Lifecycle: docs/integration/FRONT_DESK_COMPANY_IDENTITY_MAPPING.md
 * section 6. Provisioning and pairing stay in front-desk-pairing.mjs; this module only rotates or revokes a site that
 * already exists. organisationId is the company of the caller, taken from a verified Central session by the caller. The
 * store changes a site only when it is bound to that company, so one company cannot rotate or revoke another's site.
 * Who may call these (owner, operator, or both) is an owner decision. No route is mounted. */
import {createHash,randomBytes} from 'node:crypto';
import {assertCompanyUuid,isSiteId} from './front-desk-company-mapping.mjs';

const sha256=value=>createHash('sha256').update(value,'utf8').digest('hex');
const LIVE=Object.freeze(['provisioned','active']);

function checkArgs(store,method,siteId,organisationId,nowMs){
 if(!store||typeof store[method]!=='function')throw new TypeError('front desk lifecycle store required');
 if(!isSiteId(siteId))throw new TypeError('invalid site id');
 assertCompanyUuid(organisationId);
 if(!Number.isSafeInteger(nowMs)||nowMs<=0)throw new TypeError('invalid time');
}

/** Replaces a site's secret. Returns the new secret ONCE; only its SHA-256 is stored, and the old secret stops working
 * at once (entitlements, pairing signatures and tenant contexts). The binding and its company do not change.
 * Allowed for a provisioned or active site of the same company. Throws when no such site exists. */
export async function rotateSiteSecret({store,siteId,organisationId,nowMs=Date.now(),random=randomBytes}={}){
 checkArgs(store,'rotateSiteSecret',siteId,organisationId,nowMs);
 const secret=random(32).toString('hex');
 const ok=await store.rotateSiteSecret({siteId,organisationId,secretSha256:sha256(secret),nowMs});
 if(!ok)throw new Error('site not rotatable');
 return secret;
}

/** Disconnects a site: status becomes 'revoked', the secret hash is cleared and revoked_at is set. Every check that reads
 * the binding then refuses the site (resolveSiteBinding: revoked_mapping). Local Front Desk rows are not touched.
 * Returns true when a provisioned or active site of this company was revoked, false otherwise (unknown site, another
 * company's site, or already revoked). A revoked site is not reactivated by these functions (recovery is an owner decision). */
export async function revokeSite({store,siteId,organisationId,nowMs=Date.now()}={}){
 checkArgs(store,'revokeSite',siteId,organisationId,nowMs);
 return (await store.revokeSite({siteId,organisationId,nowMs}))===true;
}

/** Placeholder n holds epoch milliseconds. */
const ts=n=>`to_timestamp($${n}::double precision / 1000)`;

/** Postgres store for the two functions above (table titan.front_desk_sites, migrations 0031 and 0032). */
export function createFrontDeskSiteLifecyclePgStore(pool){
 if(!pool?.query)throw new TypeError('pool required');
 return {
  async rotateSiteSecret({siteId,organisationId,secretSha256,nowMs}){
   const result=await pool.query(
    `UPDATE titan.front_desk_sites SET secret_sha256 = $3::text, rotated_at = ${ts(4)}
      WHERE site_id = $1::text AND organisation_id = $2::uuid AND status IN ('provisioned', 'active')`,
    [siteId,organisationId,secretSha256,nowMs]);
   return result.rowCount===1;
  },
  async revokeSite({siteId,organisationId,nowMs}){
   const result=await pool.query(
    `UPDATE titan.front_desk_sites SET status = 'revoked', secret_sha256 = NULL, revoked_at = ${ts(3)}
      WHERE site_id = $1::text AND organisation_id = $2::uuid AND status IN ('provisioned', 'active')`,
    [siteId,organisationId,nowMs]);
   return result.rowCount===1;
  },
 };
}

/** In-memory store with the same contract, over a Map of site rows shaped like findSite's result. Tests only. */
export function createMemorySiteLifecycleStore(sites=new Map()){
 const live=(siteId,organisationId)=>{
  const row=sites.get(siteId);
  return row&&row.organisationId===organisationId&&LIVE.includes(row.status)?row:null;
 };
 return {
  sites,
  async findSite(siteId){const row=sites.get(siteId);return row?{...row}:null;},
  async rotateSiteSecret({siteId,organisationId,secretSha256,nowMs}){
   const row=live(siteId,organisationId);if(!row)return false;
   sites.set(siteId,{...row,secretSha256,rotatedAt:nowMs});return true;
  },
  async revokeSite({siteId,organisationId,nowMs}){
   const row=live(siteId,organisationId);if(!row)return false;
   sites.set(siteId,{...row,status:'revoked',secretSha256:null,revokedAt:nowMs});return true;
  },
 };
}
