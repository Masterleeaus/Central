/** Product service machine-to-machine client mapping (issue #99). Operator configuration, names and IDs only.
 * Each product's client-credentials token must carry its own audience, urn:titan-central:product:<product>, and no
 * other. The client secret never enters this configuration: it lives in the product's secret store (issue #99).
 * The clients themselves are created by the owner in Logto; this module checks the mapping Central expects.
 *
 * Shape: { "sorted": { "clientId": "...", "scopes": ["..."] }, "supercharged": {...}, "lms": {...}, "scheduled": {...} }
 * Optional "audience" in an entry is accepted only when it equals the derived audience. Errors name the rule only. */
import { PRODUCT_IDS } from '../../../packages/control-plane/dist/index.js';

export const PRODUCT_M2M_AUDIENCE_PREFIX = 'urn:titan-central:product:';
const CLIENT_ID = /^[A-Za-z0-9_-]{1,256}$/;
const SCOPE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const PLACEHOLDER = 'REPLACE_ME';
const ENTRY_FIELDS = ['clientId', 'scopes', 'audience'];
const MAX_SCOPES = 8;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The audience a product's service token must carry. */
export function productM2mAudience(product) {
  if (!PRODUCT_IDS.includes(product)) throw new Error('unknown product for service audience');
  return `${PRODUCT_M2M_AUDIENCE_PREFIX}${product}`;
}

/**
 * Validates the product-to-client mapping and returns it frozen, with the audience derived for each product.
 * Every known product needs exactly one client. A client ID may not be reused across products.
 * Any secret-bearing field (for example clientSecret) is refused by name, without echoing its value.
 */
export function validateProductM2mClients(config) {
  if (!isObject(config)) throw new Error('product M2M clients must be an object keyed by product');
  for (const product of Object.keys(config)) {
    if (!PRODUCT_IDS.includes(product)) throw new Error('product M2M clients name an unknown product');
  }
  const ids = new Set();
  const out = {};
  for (const product of PRODUCT_IDS) {
    const entry = config[product];
    if (entry === undefined) throw new Error(`product M2M client missing for ${product}`);
    if (!isObject(entry)) throw new Error(`product M2M client for ${product} must be an object`);
    for (const field of Object.keys(entry)) {
      if (!ENTRY_FIELDS.includes(field)) throw new Error(`product M2M client for ${product} has unknown field "${field}"; secrets belong in the product secret store`);
    }
    const { clientId, scopes, audience } = entry;
    if (typeof clientId !== 'string' || clientId === PLACEHOLDER || !CLIENT_ID.test(clientId)) throw new Error(`product M2M client ID for ${product} is invalid`);
    if (ids.has(clientId)) throw new Error(`product M2M client ID for ${product} is used by another product`);
    ids.add(clientId);
    const derived = productM2mAudience(product);
    if (audience !== undefined && audience !== derived) throw new Error(`product M2M audience for ${product} must be ${derived}`);
    if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > MAX_SCOPES) throw new Error(`product M2M scopes for ${product} must hold 1 to ${MAX_SCOPES} scopes`);
    if (!scopes.every(s => typeof s === 'string' && SCOPE.test(s)) || new Set(scopes).size !== scopes.length) {
      throw new Error(`product M2M scopes for ${product} must be unique lower-case scope names`);
    }
    out[product] = Object.freeze({ product, clientId, audience: derived, scopes: Object.freeze([...scopes]) });
  }
  return Object.freeze(out);
}

/** A token is valid for a product's service calls only when its audience equals that product's audience. */
export function checkProductAudience(clients, product, tokenAudience) {
  if (!PRODUCT_IDS.includes(product) || !clients[product]) return { ok: false, reason: 'unknown_product' };
  if (tokenAudience !== clients[product].audience) return { ok: false, reason: 'untrusted_audience' };
  return { ok: true };
}
