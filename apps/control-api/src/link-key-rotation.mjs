/** Link-assertion key rotation planner (issue #101). Pure: takes validated key sets and returns new key sets.
 * Nothing here reads the environment, the network or a private key. An operator applies the returned sets through
 * TITAN_LINK_KEYS_FILE or TITAN_LINK_KEYS_JSON and restarts, then runs the next step.
 *
 * Order (docs/LINKING.md, "Keys and rotation"):
 *   1. publishLinkKey: add the new kid with notBefore in the past or near future. Nothing is retired yet.
 *   2. The product switches its kid once the new key is in effect.
 *   3. retireLinkKey: set notAfter on the old kid. Normal retirement needs a successor already in effect and a
 *      notAfter at least LINK_ROTATION_MIN_RETIRE_SECONDS away, so assertions signed under the old kid can still
 *      finish their lifetime (LINK_ASSERTION_MAX_LIFETIME_SECONDS).
 *   compromise: retireLinkKey with { compromise: true } sets notAfter to now. No successor is needed.
 * Every result is checked again by validateLinkKeySets, so a planner cannot produce a configuration the loader would refuse.
 * Errors name the rule and the kid or product only, never a key value. */
import { validateLinkKeySets } from './link-key-config.mjs';
import { LINK_ASSERTION_MAX_LIFETIME_SECONDS } from '../../../packages/control-plane/dist/index.js';

export const LINK_ROTATION_MIN_RETIRE_SECONDS = LINK_ASSERTION_MAX_LIFETIME_SECONDS;
const SOURCE = 'link key rotation';

const fail = (rule) => new Error(`${SOURCE}: ${rule}`);
const cloneSets = (sets) => sets.map(set => ({ productId: set.productId, keys: set.keys.map(key => ({ ...key, jwk: { ...key.jwk } })) }));

function findSet(sets, productId) {
  return sets.find(set => set.productId === productId);
}

/** Adds a new key to a product's set. The key must carry its own kid and notBefore. Returns new validated sets. */
export function publishLinkKey(sets, productId, key) {
  const next = cloneSets(sets);
  let set = findSet(next, productId);
  if (!set) {
    set = { productId, keys: [] };
    next.push(set);
  }
  if (set.keys.some(existing => existing.kid === key?.kid)) throw fail(`kid "${String(key?.kid)}" already exists for ${productId}`);
  set.keys.push(key);
  return validateLinkKeySets(next, SOURCE);
}

/**
 * Sets notAfter on one key so it stops verifying. Returns new validated sets.
 * Options:
 *   now: epoch milliseconds for "now". Defaults to Date.now().
 *   notAfter: RFC 3339 string for the retirement moment. Required unless compromise is set.
 *   compromise: true retires the key at now. It needs no successor, and the caller accepts that links made under
 *     the key stay until reviewed (docs/LINKING.md, "Compromise").
 */
export function retireLinkKey(sets, productId, kid, { now = Date.now(), notAfter, compromise = false } = {}) {
  const next = cloneSets(sets);
  const set = findSet(next, productId);
  if (!set) throw fail(`no key set for ${productId}`);
  const key = set.keys.find(k => k.kid === kid);
  if (!key) throw fail(`unknown kid "${String(kid)}" for ${productId}`);
  if (key.notAfter !== undefined) throw fail(`kid "${kid}" is already retired`);

  if (compromise) {
    key.notAfter = new Date(now).toISOString();
    return validateLinkKeySets(next, SOURCE);
  }

  const retireAt = Date.parse(notAfter);
  if (!Number.isFinite(retireAt)) throw fail('notAfter must be an RFC 3339 time');
  if (retireAt - now < LINK_ROTATION_MIN_RETIRE_SECONDS * 1000) {
    throw fail(`notAfter for "${kid}" must be at least ${LINK_ROTATION_MIN_RETIRE_SECONDS} seconds from now`);
  }
  const successor = set.keys.find(k => k.kid !== kid && k.notAfter === undefined && Date.parse(k.notBefore) <= now);
  if (!successor) throw fail(`${productId} needs a successor key already in effect before "${kid}" is retired`);

  key.notAfter = notAfter;
  return validateLinkKeySets(next, SOURCE);
}
