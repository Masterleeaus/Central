/** Company hand-back: send a person back to the product they came from, with the company they chose on Central's list.
 *
 * A product that finds several companies for a person sends the browser to
 *   GET <Central>/auth/central/start?return_to=<product origin>/auth/titan/<app id>/start[&state=<product nonce>]
 * return_to must equal, character for character, the hand-back URL of one product: its launcher origin
 * (TITAN_CENTRAL_<PRODUCT>_ORIGIN) plus its sign-in start path (PRODUCT_CENTRAL_ENDPOINTS, the oidcStartPath contract),
 * and that product must have a hand-back secret. Anything else is refused with 400, so this is never an open redirect.
 * state is optional, 16 to 128 characters of A-Z a-z 0-9 _ -, and is returned inside the signed token so the product can
 * bind the answer to its own browser.
 *
 * Central signs the person in as usual. When the company is settled (only one company, or the one chosen on the list),
 * Central issues its own session as before and then answers 303 to
 *   <return_to>?central_company=<token>
 * instead of /central. The token is a compact JWS (HS256, typ JWT) signed with that product's hand-back secret:
 *   iss              Central's browser origin (TITAN_CENTRAL_BROWSER_ORIGIN)
 *   aud              the canonical product id (sorted, supercharged, lms, scheduled, synced, solo)
 *   sub              the person's Logto subject, as verified by Central
 *   organisation_id  the chosen company's Central organisation UUID (the access check's organisation_id)
 *   purpose          "company_choice"
 *   iat, exp         seconds; exp is iat + 300
 *   jti              random, for the product's one-use check
 *   state            only when the product sent one
 * The product verifies the signature with its own secret, iss, aud, purpose, exp, state and, after its own sign-in, that
 * sub equals the signed-in person's subject. The company is a choice, not access: the product still asks the access
 * check for that organisation_id before it opens a session. The browser never chooses the token's content.
 *
 * The request (product, state) is kept between /start and the end of sign-in in a sealed, host-only cookie bound to the
 * same random browser binding as the sign-in itself (AES-GCM with TITAN_OIDC_STATE_KEY, the binding hash as AAD).
 *
 * Off by default: TITAN_CENTRAL_HANDBACK_ENABLED=1 turns it on. Each product that may be handed back to needs
 * its own secret in HANDBACK_SECRET_VARS (64 hex characters; tools/logto-provision generates it and writes the same value
 * into that product's own settings file). Off, /auth/central/start refuses any query, as before.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PRODUCT_CENTRAL_ENDPOINTS } from '../../../packages/control-plane/dist/index.js';

export const HANDBACK_ENABLED_ENV = 'TITAN_CENTRAL_HANDBACK_ENABLED';
/** Central's variable holding each product's hand-back key. Written out so the env template check sees each name. */
export const HANDBACK_SECRET_VARS = Object.freeze({
  sorted: 'TITAN_CENTRAL_HANDBACK_SECRET_SORTED',
  supercharged: 'TITAN_CENTRAL_HANDBACK_SECRET_SUPERCHARGED',
  lms: 'TITAN_CENTRAL_HANDBACK_SECRET_LMS',
  scheduled: 'TITAN_CENTRAL_HANDBACK_SECRET_SCHEDULED',
  synced: 'TITAN_CENTRAL_HANDBACK_SECRET_SYNCED',
  solo: 'TITAN_CENTRAL_HANDBACK_SECRET_SOLO',
});
export const handbackSecretEnv = product => {
  if (!Object.hasOwn(HANDBACK_SECRET_VARS, product)) throw new TypeError('unknown product');
  return HANDBACK_SECRET_VARS[product];
};
export const HANDBACK_COOKIE = '__Host-titan-central-return';
export const HANDBACK_PARAM = 'central_company';
export const HANDBACK_PURPOSE = 'company_choice';
export const HANDBACK_TOKEN_SECONDS = 300;
const COOKIE_SECONDS = 600;
const SECRET = /^[0-9a-f]{64}$/;
const STATE = /^[A-Za-z0-9_-]{16,128}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUBJECT = /^[^\s\x00-\x1f\x7f]{1,256}$/u;
const SEALED = /^v1\.[A-Za-z0-9_-]{20,2048}$/;

const b64 = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

/** Reads the gate and the secrets. destinations: the launcher's validated product origins ({product: 'https://host/'}).
 * Returns null when off, else { products: { <product>: { returnTo, secret } } }. Errors name variables only. */
export function readCompanyHandbackSettings(env = {}, destinations = {}) {
  const gate = env[HANDBACK_ENABLED_ENV];
  if (gate !== undefined && gate !== '' && gate !== '0' && gate !== '1') throw new TypeError(`invalid ${HANDBACK_ENABLED_ENV}: use 1 or 0`);
  if (gate !== '1') return null;
  const products = {};
  for (const [product, endpoints] of Object.entries(PRODUCT_CENTRAL_ENDPOINTS)) {
    const name = handbackSecretEnv(product);
    const secret = env[name];
    if (secret === undefined || secret === '') continue;
    if (!SECRET.test(secret)) throw new TypeError(`${name} must be 64 lowercase hex characters`);
    const origin = destinations[product];
    if (typeof origin !== 'string') throw new TypeError(`${name} is set but the product has no launcher origin (TITAN_CENTRAL_${product.toUpperCase()}_ORIGIN)`);
    products[product] = Object.freeze({ returnTo: new URL(endpoints.companyHandbackPath, origin).href, secret });
  }
  if (Object.keys(products).length === 0) throw new TypeError(`${HANDBACK_ENABLED_ENV}=1 needs at least one TITAN_CENTRAL_HANDBACK_SECRET_<PRODUCT>`);
  const secrets = Object.values(products).map(p => p.secret);
  if (new Set(secrets).size !== secrets.length) throw new TypeError('each TITAN_CENTRAL_HANDBACK_SECRET_<PRODUCT> must be different');
  return Object.freeze({ products: Object.freeze(products) });
}

/** Signs a company choice token. Exported for tests and as the reference for products. */
export function signCompanyChoice({ secret, issuer, product, subject, organisationId, state, now = Date.now(), jti = randomBytes(16).toString('base64url') }) {
  const iat = Math.floor(now / 1000);
  const payload = { iss: issuer, aud: product, sub: subject, organisation_id: organisationId.toLowerCase(), purpose: HANDBACK_PURPOSE,
    iat, exp: iat + HANDBACK_TOKEN_SECONDS, jti, ...(state ? { state } : {}) };
  const input = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`;
  return `${input}.${createHmac('sha256', Buffer.from(secret, 'hex')).update(input).digest('base64url')}`;
}

/** Reference verification, the same checks every product makes. Returns the payload or null. The secret is the 64 hex
 * characters of the product's hand-back key, used as 32 raw bytes. */
export function verifyCompanyChoice(token, { secret, issuer, product, state, now = Date.now() }) {
  if (typeof token !== 'string' || token.length > 4096 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return null;
  const [h, p, s] = token.split('.');
  const expected = createHmac('sha256', Buffer.from(secret, 'hex')).update(`${h}.${p}`).digest();
  const given = Buffer.from(s, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let header, payload;
  try { header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')); payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')); } catch { return null; }
  const t = Math.floor(now / 1000);
  if (header?.alg !== 'HS256' || payload?.iss !== issuer || payload.aud !== product || payload.purpose !== HANDBACK_PURPOSE) return null;
  if (!Number.isSafeInteger(payload.exp) || !Number.isSafeInteger(payload.iat) || payload.exp <= t || payload.iat > t + 60) return null;
  if (typeof payload.sub !== 'string' || !SUBJECT.test(payload.sub) || typeof payload.organisation_id !== 'string' || !UUID.test(payload.organisation_id)) return null;
  if ((state ?? null) !== (payload.state ?? null)) return null;
  return payload;
}

/** The hand-back used by Central's sign-in. settings from readCompanyHandbackSettings; sealer from oidc-state-crypto. */
export function createCompanyHandback({ settings, sealer, issuer, clock = () => Date.now() } = {}) {
  if (!settings?.products || typeof sealer?.seal !== 'function' || typeof sealer?.open !== 'function') throw new TypeError('trusted hand-back dependencies required');
  let site;
  try { site = new URL(issuer); } catch { throw new TypeError('Central origin required'); }
  if (site.protocol !== 'https:' || site.href !== `${site.origin}/`) throw new TypeError('Central origin required');
  const byReturn = new Map(Object.entries(settings.products).map(([product, value]) => [value.returnTo, product]));
  const aad = binding => `central_handback|${createHash('sha256').update(binding).digest('hex')}`;
  const cookie = (value, age) => `${HANDBACK_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${age}`;
  const readCookie = req => {
    const raw = req?.headers?.cookie;
    if (typeof raw !== 'string' || raw.length > 8192) return null;
    let found = null;
    for (const item of raw.split(';')) {
      const part = item.trim(), i = part.indexOf('=');
      if (i < 1 || part.slice(0, i) !== HANDBACK_COOKIE) continue;
      if (found !== null) return null;
      found = part.slice(i + 1);
    }
    return found !== null && SEALED.test(found) ? found : null;
  };
  return Object.freeze({
    clearCookie: () => cookie('', 0),
    /** Parses the /auth/central/start query. Returns { request } for a valid hand-back, {} for no query, or null. */
    parseStart(searchParams) {
      const keys = [...searchParams.keys()];
      if (keys.length === 0) return {};
      if (keys.some(k => !['return_to', 'state'].includes(k) || searchParams.getAll(k).length !== 1)) return null;
      const product = byReturn.get(searchParams.get('return_to'));
      const state = searchParams.get('state');
      if (!product || (state !== null && !STATE.test(state))) return null;
      return { request: { product, state } };
    },
    /** The sealed request cookie, bound to this sign-in's browser binding. */
    startCookie(request, browserBinding) {
      const value = sealer.seal(JSON.stringify({ p: request.product, s: request.state ?? null, e: clock() + COOKIE_SECONDS * 1000 }), aad(browserBinding));
      return cookie(value, COOKIE_SECONDS);
    },
    /** After the session is issued: the product location with a signed company choice, or null to go to /central. */
    location(req, { browserBinding, subject, organisationId }) {
      const sealed = readCookie(req);
      if (!sealed || typeof browserBinding !== 'string' || !SUBJECT.test(subject ?? '') || !UUID.test(organisationId ?? '')) return null;
      let data;
      try { data = JSON.parse(sealer.open(sealed, aad(browserBinding))); } catch { return null; }
      const target = settings.products[data?.p];
      if (!Object.hasOwn(settings.products, data?.p ?? '') || !target || !Number.isSafeInteger(data.e) || data.e <= clock()) return null;
      if (data.s !== null && (typeof data.s !== 'string' || !STATE.test(data.s))) return null;
      const token = signCompanyChoice({ secret: target.secret, issuer: site.origin, product: data.p, subject, organisationId, state: data.s, now: clock() });
      const url = new URL(target.returnTo);
      url.searchParams.set(HANDBACK_PARAM, token);
      return url.href;
    },
  });
}
