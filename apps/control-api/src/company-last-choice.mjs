/** Last company chosen at sign-in (owner decision 2026-12-13).
 *
 * When a person belongs to more than one company, the list is still shown and the person still confirms. The
 * company they chose last is put first and preselected, but only when it is in the live membership list being
 * shown: a remembered company the person no longer belongs to is ignored. Exactly one company keeps the existing
 * behaviour (no list), so this module is never consulted there.
 *
 * Storage holds only a domain-separated SHA-256 digest of issuer and subject, the organisation id and updated_at
 * (migration 0042). Reading or writing the memory never blocks sign-in: a failure is logged as a code and ignored.
 */
import {createHash} from 'node:crypto';
import {withTimeout} from './shared-helpers.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT=/^[^\s\x00-\x1f\x7f]{1,256}$/u;
const HASH=/^[0-9a-f]{64}$/;
const validIssuer=value=>{try{const x=new URL(value);return x.protocol==='https:'&&!x.username&&!x.password&&!x.search&&!x.hash;}catch{return false;}};

/** Digest of one signed-in person. The only identity value written to the table. */
export function lastChoiceKey({issuer,subject}={}){
  if(typeof issuer!=='string'||!validIssuer(issuer)||typeof subject!=='string'||!SUBJECT.test(subject))return null;
  return createHash('sha256').update('titan:central-last-company:v1\n'+issuer+'\n'+subject).digest('hex');
}

async function transaction(pool,task){
  const client=await pool.connect();let begun=false;
  try{
    await client.query('BEGIN');begun=true;
    await client.query('SET LOCAL ROLE titan_central_selection');
    await client.query("SET LOCAL statement_timeout = '2000ms'");
    const result=await task(client);
    await client.query('COMMIT');begun=false;
    return result;
  }catch(error){
    if(begun)try{await client.query('ROLLBACK');}catch{/* preserve original */}
    throw error;
  }finally{client.release?.();}
}

/** PostgreSQL store for titan.central_last_company_choices, run as titan_central_selection. */
export function createPostgresLastCompanyChoiceStore({pool}={}){
  if(typeof pool?.connect!=='function')throw new TypeError('trusted last company store dependencies required');
  return Object.freeze({
    async read({issuer,subject}={}){
      const key=lastChoiceKey({issuer,subject});
      if(!key)return null;
      return transaction(pool,async client=>{
        const result=await client.query('SELECT organisation_id FROM titan.central_last_company_choices WHERE person_digest=$1',[key]);
        const id=result.rows[0]?.organisation_id;
        return typeof id==='string'&&UUID.test(id)?id.toLowerCase():null;
      });
    },
    async record({issuer,subject,organisationId}={}){
      const key=lastChoiceKey({issuer,subject});
      if(!key||!HASH.test(key)||typeof organisationId!=='string'||!UUID.test(organisationId))throw new TypeError('invalid last company choice');
      await transaction(pool,client=>client.query(
        'INSERT INTO titan.central_last_company_choices (person_digest,organisation_id,updated_at) VALUES ($1,$2,now()) '+
        'ON CONFLICT (person_digest) DO UPDATE SET organisation_id=EXCLUDED.organisation_id, updated_at=now()',
        [key,organisationId.toLowerCase()]));
    }
  });
}

/** Wraps a store so that it can never block or fail sign-in. Errors and timeouts log a code only. */
export function createLastCompanyChoice({store,logger=()=>{},timeoutMs=2000}={}){
  if(store==null)return null;
  if(typeof store.read!=='function'||typeof store.record!=='function')throw new TypeError('last company store must read and record');
  const log=code=>{try{logger(code,{});}catch{/* never alters the response */}};
  return Object.freeze({
    async read({issuer,subject}){
      try{
        const id=await withTimeout(Promise.resolve().then(()=>store.read({issuer,subject})),timeoutMs);
        return typeof id==='string'&&UUID.test(id)?id.toLowerCase():null;
      }catch{log('last_company_read_failed');return null;}
    },
    async record({issuer,subject,organisationId}){
      try{await withTimeout(Promise.resolve().then(()=>store.record({issuer,subject,organisationId})),timeoutMs);return true;}
      catch{log('last_company_write_failed');return false;}
    }
  });
}

/** Puts the remembered company first and marks it preselected, only if it is in the live list being shown. */
export function orderByLastChoice(organisations,lastId){
  const list=Array.isArray(organisations)?organisations:[];
  const wanted=typeof lastId==='string'?lastId.toLowerCase():null;
  const at=wanted?list.findIndex(x=>typeof x?.id==='string'&&x.id.toLowerCase()===wanted):-1;
  if(at<0)return {organisations:list,preselectedId:null};
  return {organisations:[list[at],...list.slice(0,at),...list.slice(at+1)],preselectedId:list[at].id};
}

/** Radio choices with the remembered company checked and labelled "Last used". escape is the caller's HTML escape. */
export function renderCompanyChoices(organisations,preselectedId,escape){
  return organisations.map(x=>{
    const last=preselectedId!=null&&x.id===preselectedId;
    return '<label><input required type="radio" name="organisation_id" value="'+escape(x.id)+'"'+(last?' checked':'')+'> '+
      escape(x.name)+(last?' <small>(Last used)</small>':'')+'</label>';
  }).join('');
}
