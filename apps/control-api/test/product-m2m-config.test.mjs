import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { validateProductM2mClients, checkProductAudience, productM2mAudience } from '../src/product-m2m-config.mjs';
import { createOidcVerifier } from '../src/oidc.mjs';
import { PRODUCT_IDS } from '../../../packages/control-plane/dist/index.js';

const SECRET = 'super-secret-client-value-123';
const entry = (product, over = {}) => ({ clientId: `${product}-m2m`, scopes: ['read:config'], ...over });
/** All four products, one client each. An override replaces that product's entry. */
const full = (over = {}) => ({ ...Object.fromEntries(PRODUCT_IDS.map(p => [p, entry(p)])), ...over });

test('each product gets exactly one client bound to urn:titan-central:product:<id>', () => {
  const clients = validateProductM2mClients(full());
  for (const product of PRODUCT_IDS) {
    assert.equal(clients[product].audience, `urn:titan-central:product:${product}`);
    assert.equal(clients[product].audience, productM2mAudience(product));
  }
  assert.ok(Object.isFrozen(clients));
});

test('an explicit audience is accepted only when it equals the derived one', () => {
  const ok = validateProductM2mClients(full({ sorted: entry('sorted', { audience: 'urn:titan-central:product:sorted' }) }));
  assert.equal(ok.sorted.audience, 'urn:titan-central:product:sorted');
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { audience: 'urn:titan-central:product:lms' }) })),
    /audience for sorted must be urn:titan-central:product:sorted/);
});

test('a missing product, an unknown product or a non-object entry is refused', () => {
  const { scheduled, ...withoutScheduled } = full();
  assert.throws(() => validateProductM2mClients(withoutScheduled), /product M2M client missing for scheduled/);
  assert.throws(() => validateProductM2mClients({ ...full(), desk: entry('desk') }), /name an unknown product/);
  assert.throws(() => validateProductM2mClients({ ...full(), lms: 'lms-m2m' }), /lms must be an object/);
  assert.throws(() => validateProductM2mClients(null), /must be an object keyed by product/);
});

test('a client secret never enters the mapping: a secret field is refused and its value is not echoed', () => {
  let message = '';
  try {
    validateProductM2mClients(full({ sorted: entry('sorted', { clientSecret: SECRET }) }));
  } catch (e) {
    message = e.message;
  }
  assert.match(message, /has unknown field "clientSecret"; secrets belong in the product secret store/);
  assert.ok(!message.includes(SECRET));
});

test('client IDs must be safe, not placeholders, and unique across products', () => {
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { clientId: 'REPLACE_ME' }) })), /client ID for sorted is invalid/);
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { clientId: 'has space' }) })), /client ID for sorted is invalid/);
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { clientId: '' }) })), /client ID for sorted is invalid/);
  assert.throws(() => validateProductM2mClients(full({ lms: entry('lms', { clientId: 'sorted-m2m' }) })), /client ID for lms is used by another product/);
});

test('scopes: one to eight, unique, lower-case names only', () => {
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { scopes: [] }) })), /must hold 1 to 8 scopes/);
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { scopes: Array(9).fill('a:b') }) })), /must hold 1 to 8 scopes/);
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { scopes: ['a:b', 'a:b'] }) })), /must be unique lower-case scope names/);
  assert.throws(() => validateProductM2mClients(full({ sorted: entry('sorted', { scopes: ['Admin:ALL'] }) })), /must be unique lower-case scope names/);
});

test('a token issued for one product is refused by every other product audience check', () => {
  const clients = validateProductM2mClients(full());
  for (const token of PRODUCT_IDS) {
    for (const target of PRODUCT_IDS) {
      const result = checkProductAudience(clients, target, clients[token].audience);
      assert.equal(result.ok, token === target, `${token} token for ${target}`);
      if (token !== target) assert.equal(result.reason, 'untrusted_audience');
    }
  }
  assert.deepEqual(checkProductAudience(clients, 'desk', clients.sorted.audience), { ok: false, reason: 'unknown_product' });
});

test('a real signed service token for one product is rejected by another product verifier', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const issuer = 'https://issuer.example.test';
  const jwksUri = 'https://issuer.example.test/jwks';
  const fetcher = async () => ({ ok: true, json: async () => ({ keys: [jwk] }) });
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const mint = aud => {
    const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const now = Math.floor(Date.now() / 1000);
    const p = b64({ iss: issuer, aud, sub: 'svc', iat: now, exp: now + 300 });
    return `${h}.${p}.${cryptoSign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
  };
  const clients = validateProductM2mClients(full());
  const sortedVerifier = createOidcVerifier({ issuer, audience: clients.sorted.audience, jwksUri, fetcher, allowInsecureLocalhost: false });
  assert.ok(await sortedVerifier(mint(clients.sorted.audience)));
  await assert.rejects(sortedVerifier(mint(clients.supercharged.audience)));
  await assert.rejects(sortedVerifier(mint(clients.lms.audience)));
});
