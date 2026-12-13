// Shared event signing vector (docs/EVENTS.md, Signing). Central's signer and verifier must reproduce the vector
// exactly, and must refuse every altered form of it. The vector is also the check other products run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { canonicalJson, verifyEnvelopeSignature, resolveRouteKeys, verifySignatureWithKeys } from '../../../packages/control-plane/dist/index.js';

const vector = JSON.parse(readFileSync(new URL('./signing-vector.json', import.meta.url), 'utf8'));
const signedEnvelope = { ...vector.unsigned, signature: vector.signature };
const KEYS = resolveRouteKeys({ consumer: 'vector-consumer', keys: [
  { id: 'vector', secret: vector.secret, notBefore: '2026-01-01T00:00:00Z', notAfter: '2027-01-01T00:00:00Z' },
] });
const NOW = Date.parse('2026-06-01T10:05:00Z');

test('vector contract name and canonical form are fixed', () => {
  assert.equal(vector.contract, 'titan-event-signing/1');
  assert.equal(canonicalJson(vector.unsigned), vector.canonical);
});

test('signer reproduces the vector signature from the unsigned envelope', () => {
  const signature = createHmac('sha256', vector.secret).update(canonicalJson(vector.unsigned), 'utf8').digest('hex');
  assert.equal(signature, vector.signature);
});

test('Central verifier accepts the vector', () => {
  assert.equal(verifyEnvelopeSignature(signedEnvelope, vector.secret), true);
  assert.equal(verifySignatureWithKeys(vector.unsigned, vector.signature, KEYS, NOW), true);
});

test('verifier refuses an altered field, a wrong secret or a malformed signature', () => {
  assert.equal(verifyEnvelopeSignature({ ...signedEnvelope, payload: { ...vector.unsigned.payload, status: 'cancelled' } }, vector.secret), false);
  assert.equal(verifyEnvelopeSignature({ ...signedEnvelope, organisationId: '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2e' }, vector.secret), false);
  assert.equal(verifyEnvelopeSignature(signedEnvelope, 'another-secret-that-is-not-the-vector-0000'), false);
  assert.equal(verifyEnvelopeSignature({ ...signedEnvelope, signature: vector.signature.toUpperCase() }, vector.secret), false);
  assert.equal(verifyEnvelopeSignature({ ...signedEnvelope, signature: vector.signature.slice(0, 63) }, vector.secret), false);
  assert.equal(verifyEnvelopeSignature({ ...vector.unsigned }, vector.secret), false);
});

test('key order and whitespace do not change the signed bytes', () => {
  const reordered = Object.fromEntries(Object.entries(vector.unsigned).reverse());
  assert.equal(canonicalJson(reordered), vector.canonical);
  assert.equal(verifyEnvelopeSignature({ ...reordered, signature: vector.signature }, vector.secret), true);
  assert.ok(!vector.canonical.includes(' ') && !vector.canonical.includes('\n'));
});

test('array order is significant', () => {
  const swapped = { ...vector.unsigned, payload: { ...vector.unsigned.payload, staffIds: ['st-0001', 'st-0002'] } };
  assert.notEqual(canonicalJson(swapped), vector.canonical);
  assert.equal(verifyEnvelopeSignature({ ...swapped, signature: vector.signature }, vector.secret), false);
});
