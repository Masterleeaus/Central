import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRODUCT_IDS } from '../../../packages/control-plane/dist/index.js';
import { productM2mAudience } from '../src/product-m2m-config.mjs';

const FILE = fileURLToPath(new URL('../../../deploy/logto-m2m-clients.json', import.meta.url));
const raw = readFileSync(FILE, 'utf8');
const doc = JSON.parse(raw);

const ENTRY_KEYS = ['label', 'clientName', 'audience', 'scopes', 'secretRef'];
const SCOPE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const SECRET_REF = /^LOGTO_M2M_[A-Z]+_CLIENT_SECRET$/;
const CLIENT_NAME = /^titan-[a-z]+-m2m$/;

test('every product in the product registry has exactly one M2M client entry', () => {
  assert.deepEqual(Object.keys(doc.products).sort(), [...PRODUCT_IDS].sort());
});

test('each entry has only the allowed fields, with the audience derived from the product', () => {
  for (const product of PRODUCT_IDS) {
    const entry = doc.products[product];
    assert.deepEqual(Object.keys(entry).sort(), [...ENTRY_KEYS].sort(), `fields for ${product}`);
    assert.equal(entry.audience, productM2mAudience(product), `audience for ${product}`);
    assert.match(entry.clientName, CLIENT_NAME, `client name for ${product}`);
    assert.ok(Array.isArray(entry.scopes) && entry.scopes.length >= 1 && entry.scopes.length <= 8, `scopes for ${product}`);
    assert.ok(entry.scopes.every(s => SCOPE.test(s)), `scope names for ${product}`);
    assert.equal(new Set(entry.scopes).size, entry.scopes.length, `unique scopes for ${product}`);
    assert.match(entry.secretRef, SECRET_REF, `secret reference name for ${product}`);
  }
});

test('secret reference names are unique across products', () => {
  const refs = PRODUCT_IDS.map(p => doc.products[p].secretRef);
  assert.equal(new Set(refs).size, refs.length);
});

test('the file holds no secret value, client ID or credential-looking field', () => {
  assert.ok(!/client_?id"\s*:/i.test(raw), 'no client ID field');
  assert.ok(!/client_?secret"\s*:/i.test(raw.replace(/LOGTO_M2M_[A-Z]+_CLIENT_SECRET/g, '')), 'no secret field');
  assert.ok(!/(password|token|api[_-]?key)"\s*:/i.test(raw), 'no credential field');
  // Any long opaque run of characters would look like a secret value.
  const opaque = raw.replace(/LOGTO_M2M_[A-Z]+_CLIENT_SECRET/g, '').match(/[A-Za-z0-9_\-]{24,}/g) ?? [];
  assert.deepEqual(opaque, []);
  assert.ok(!raw.includes('REPLACE_ME'));
});
