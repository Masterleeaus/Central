/** Product-side receiver for the signed session_revoked event (issue #102).
 * Each product runs this on its inbound outbox endpoint. The outbox routes events by tenant, so a product can
 * receive revocations for every application in its organisation; the receiver ignores those for other applications.
 * For its own application it calls endLocalSessions inside the same transaction that records the idempotency key,
 * so a retried delivery ends sessions once and a failed end rolls the key back for a later retry.
 * Products that are not on this repository implement the same contract with their own storage. */
import {handleInbound} from '../../../packages/control-plane/dist/outbox-consumer.js';
import {OutboxError} from '../../../packages/control-plane/dist/outbox.js';

/** Product id -> application id carried in the session_revoked payload. Scheduled, Synced and Solo have no legacy id
 * and use their own. Central emits session_revoked for synced and solo only once they hold entitlements (not yet:
 * see docs/SUBSCRIPTIONS.md); the receiver contract is declared now so each registry product has one. */
export const SESSION_REVOKED_CONSUMERS=Object.freeze({sorted:'field',supercharged:'desk',lms:'academy',scheduled:'scheduled',synced:'synced',solo:'solo'});
const SESSION_REVOKED_EVENT_TYPE='session_revoked';
/** The only envelope schema this receiver understands (session-revocation-event.ts, registry in outbox.ts). */
const SESSION_REVOKED_SCHEMA_VERSION=1;
const ID=/^[A-Za-z0-9:_-]{1,200}$/;

/**
 * product: a key of SESSION_REVOKED_CONSUMERS.
 * organisationId: the tenant this product instance serves; events for any other tenant are rejected by handleInbound.
 * secret or keys: the route key material for this product, as for handleInbound (outbox-consumer.ts).
 * endLocalSessions(tx, {organisationId, applicationId, logtoSubject, generation}): ends the product's local sessions for
 *   that subject whose stored generation is below `generation`, using the caller's transaction.
 */
export function createSessionRevocationReceiver({product,organisationId,secret,keys,endLocalSessions,now}={}) {
  const applicationId=Object.hasOwn(SESSION_REVOKED_CONSUMERS,product)?SESSION_REVOKED_CONSUMERS[product]:undefined;
  if(!applicationId)throw new TypeError('unknown session revocation consumer');
  if(typeof organisationId!=='string'||organisationId.length===0)throw new TypeError('organisation required');
  if(typeof endLocalSessions!=='function')throw new TypeError('endLocalSessions required');
  const consumer={consumer:`session-revoked:${product}`,organisationId,eventTypes:[SESSION_REVOKED_EVENT_TYPE],...(keys?{keys}:{secret}),...(now?{now}:{})};

  const effect=async(tx,envelope)=>{
    // Runs after the signature and tenant checks, inside the transaction: a refusal rolls the idempotency key back.
    if(envelope.schemaVersion!==SESSION_REVOKED_SCHEMA_VERSION)throw new OutboxError('unknown_schema_version','session_revoked schema version is not supported');
    const p=envelope.payload;
    if(p.applicationId!==applicationId)return; // same tenant, another application: nothing to end here
    if(typeof p.logtoSubject!=='string'||!ID.test(p.logtoSubject)||!Number.isSafeInteger(p.generation)||p.generation<1)throw new TypeError('invalid session_revoked payload');
    await endLocalSessions(tx,{organisationId:envelope.organisationId,applicationId,logtoSubject:p.logtoSubject,generation:p.generation});
  };

  /** Returns 'processed' or 'duplicate'. Throws OutboxError for a bad envelope, signature or tenant. */
  return (tx,rawEnvelope)=>handleInbound(tx,consumer,rawEnvelope,effect);
}
