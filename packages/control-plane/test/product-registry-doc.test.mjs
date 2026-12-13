// Keeps docs/PRODUCT_REGISTRY.md in step with the code (issue #29). Parses the two tables in the doc and compares
// them with PRODUCT_DEFINITIONS and LEGACY_TO_PRODUCT. A mismatch fails the build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { LEGACY_FREE_PRODUCTS, LEGACY_TO_PRODUCT, PRODUCT_DEFINITIONS } from '../dist/product-registry.js';

const doc = readFileSync(new URL('../../../docs/PRODUCT_REGISTRY.md', import.meta.url), 'utf8');
const lines = doc.split('\n');

/** Rows of the markdown table that follows a heading, with backticks and surrounding spaces removed. */
function tableAfter(heading) {
  const start = lines.findIndex((line) => line === heading);
  assert.ok(start >= 0, `heading present: ${heading}`);
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|') || line.startsWith('| ---') || line.startsWith('| Product') || line.startsWith('| Legacy (')) continue;
    rows.push(line.split('|').slice(1, -1).map((cell) => cell.trim().replace(/`/g, '')));
  }
  return rows;
}

const productRows = tableAfter('## Canonical products');
const legacyRows = tableAfter('## Legacy-to-canonical mapping');

test('canonical products table has one row per registered product, in the same order', () => {
  assert.equal(productRows.length, PRODUCT_DEFINITIONS.length);
  PRODUCT_DEFINITIONS.forEach((def, i) => {
    const [id, legacy, displayName, repository, audience, contract, tenantKey] = productRows[i];
    assert.equal(id, def.id);
    assert.equal(legacy.startsWith('none') ? null : legacy, def.legacyId, `${def.id} legacy id`);
    assert.equal(displayName, def.displayName);
    assert.equal(repository, `${def.repository.owner}/${def.repository.name}`, `${def.id} repository`);
    assert.equal(audience, def.audience);
    assert.equal(contract, def.contractVersion);
    assert.equal(tenantKey.replace(/ \(assumed\)$/, ''), def.tenantKey.field, `${def.id} tenant key`);
  });
});

test('legacy-to-canonical mapping table matches LEGACY_TO_PRODUCT, plus one row with no legacy id per legacy-free product', () => {
  const none = legacyRows.filter(([legacy]) => legacy === 'none').map(([, canonical]) => canonical);
  assert.deepEqual(none, [...LEGACY_FREE_PRODUCTS]);
  const documented = Object.fromEntries(legacyRows.filter(([legacy]) => legacy !== 'none').map(([legacy, canonical]) => [legacy, canonical]));
  assert.deepEqual(documented, { ...LEGACY_TO_PRODUCT });
});

test('the documented contract version is the one the registry accepts', () => {
  assert.match(doc, /`0\.1\.0-draft`/);
  for (const def of PRODUCT_DEFINITIONS) assert.match(def.contractVersion, /-draft$/, def.id);
});
