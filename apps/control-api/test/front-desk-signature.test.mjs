import test from 'node:test';
import assert from 'node:assert/strict';
import {
  signFrontDeskPairingResponse, encodePairingBody, validatePairingFields, signPairingBody,
  SIGNED_FIELDS, MAX_BODY_BYTES,
} from '../src/front-desk-signature.mjs';

// TEST-ONLY key. Not a real per-site secret. Fixed so the vector below is reproducible.
const TEST_KEY = 'TEST-ONLY-tzfd-pairing-vector-key-v1';
const FIELDS = Object.freeze({
  contract: 'central-pairing/1',
  site: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  company_uuid: '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d',
  operations: ['hosted.request'],
  nonce: '0123456789abcdef0123456789abcdef',
  issued_at: 1790000000,
  expires_at: 1790000600,
  feature_endpoint: 'https://superchargedat.work/api/ai',
});
const TS = 1790000000;

// Vector produced by this signer. Checked by feeding this body and these headers, with TEST_KEY, to the
// plugin's TZFD_Central_Tenant::verify_assertion() (includes/class-tzfd-central-tenant.php) under PHP CLI:
// it returns ok, reason "verified", and TZFD_Central_Tenant::sign() gives the same signature.
const VECTOR_BODY = '{"contract":"central-pairing/1","site":"a1b2c3d4e5f60718293a4b5c6d7e8f90","company_uuid":"0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d","operations":["hosted.request"],"nonce":"0123456789abcdef0123456789abcdef","issued_at":1790000000,"expires_at":1790000600,"feature_endpoint":"https://superchargedat.work/api/ai"}';
const VECTOR_SIGNATURE = 'sha256=f92f40fc0f2ed3637de04e8bff4596057e2ee8af3e8f1a33de70edd6162f82c4';

test('fixed vector: body and headers match the verified PHP output', () => {
  const r = signFrontDeskPairingResponse({ fields: FIELDS, secret: TEST_KEY, timestamp: TS });
  assert.equal(r.body, VECTOR_BODY);
  assert.deepEqual(r.headers, {
    'X-TZFD-Timestamp': '1790000000',
    'X-TZFD-Nonce': '0123456789abcdef0123456789abcdef',
    'X-TZFD-Signature': VECTOR_SIGNATURE,
  });
});

test('signature is HMAC-SHA256 over timestamp.nonce.raw body', () => {
  const sig = signPairingBody({ secret: TEST_KEY, timestamp: '1790000000', nonce: FIELDS.nonce, body: VECTOR_BODY });
  assert.equal(sig, VECTOR_SIGNATURE);
  assert.notEqual(signPairingBody({ secret: TEST_KEY, timestamp: '1790000001', nonce: FIELDS.nonce, body: VECTOR_BODY }), sig);
  assert.notEqual(signPairingBody({ secret: TEST_KEY, timestamp: '1790000000', nonce: FIELDS.nonce, body: VECTOR_BODY + ' ' }), sig);
});

test('body holds exactly the eight fields, in contract order', () => {
  assert.deepEqual(Object.keys(JSON.parse(encodePairingBody(FIELDS))), [...SIGNED_FIELDS]);
});

test('operations is passed through as the caller gives it', () => {
  const ops = ['hosted.request', 'hosted.status'];
  const body = JSON.parse(encodePairingBody({ ...FIELDS, operations: ops }));
  assert.deepEqual(body.operations, ops);
});

test('timestamp defaults to now in whole seconds', () => {
  const before = Math.floor(Date.now() / 1000);
  const r = signFrontDeskPairingResponse({ fields: FIELDS, secret: TEST_KEY });
  const after = Math.floor(Date.now() / 1000);
  const ts = Number(r.headers['X-TZFD-Timestamp']);
  assert.ok(ts >= before && ts <= after);
});

test('short secret is refused (plugin minimum is 32 bytes)', () => {
  assert.throws(() => signFrontDeskPairingResponse({ fields: FIELDS, secret: 'x'.repeat(31), timestamp: TS }), RangeError);
  assert.throws(() => signFrontDeskPairingResponse({ fields: FIELDS, timestamp: TS }), RangeError);
});

test('missing or extra fields are refused', () => {
  const { operations, ...missing } = FIELDS;
  assert.throws(() => validatePairingFields(missing), /missing field: operations/);
  assert.throws(() => validatePairingFields({ ...FIELDS, secret: 'abc' }), /unexpected field: secret/);
});

test('field rules match the plugin checks', () => {
  const bad = [
    [{ contract: 'central-pairing/0' }, /contract/],
    [{ company_uuid: '00000000-0000-0000-0000-000000000000' }, /company_uuid/],
    [{ company_uuid: 42 }, /company_uuid/],
    [{ operations: [] }, /operations/],
    [{ operations: [7] }, /operations/],
    [{ nonce: 'C'.repeat(32) }, /nonce/],
    [{ nonce: 'abc' }, /nonce/],
    [{ issued_at: '1790000000' }, /integers/],
    [{ expires_at: TS }, /lifetime/],
    [{ expires_at: TS + 3601 }, /lifetime/],
    [{ feature_endpoint: 'http://superchargedat.work/api/ai' }, /https/],
    [{ feature_endpoint: 'https://user@superchargedat.work/api/ai' }, /userinfo/],
    [{ feature_endpoint: 'https://superchargedat.work:8443/api/ai' }, /userinfo or port/],
    [{ site: 'bad site' }, /site/],
  ];
  for (const [patch, re] of bad) {
    assert.throws(() => signFrontDeskPairingResponse({ fields: { ...FIELDS, ...patch }, secret: TEST_KEY, timestamp: TS }), re, JSON.stringify(patch));
  }
});

test('body over the plugin limit is refused', () => {
  const huge = { ...FIELDS, operations: Array.from({ length: 2000 }, (_, i) => `op.${i}`) };
  assert.throws(() => encodePairingBody(huge), /exceeds/);
  assert.ok(MAX_BODY_BYTES === 8192);
});

test('a changed body or header breaks the signature under the plugin scheme', () => {
  const r = signFrontDeskPairingResponse({ fields: FIELDS, secret: TEST_KEY, timestamp: TS });
  const tampered = r.body.replace('hosted.request', 'hosted.admin');
  assert.notEqual(signPairingBody({ secret: TEST_KEY, timestamp: String(TS), nonce: FIELDS.nonce, body: tampered }), r.headers['X-TZFD-Signature']);
});
