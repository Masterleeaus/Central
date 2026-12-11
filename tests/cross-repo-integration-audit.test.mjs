// Checks that the cross-repo Central integration audit (issue #29) names all four products
// and stays in the agreed plain-list form (no Markdown tables).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOC = join(ROOT, 'docs', 'audits', '2026-12-11-cross-repo-integration.md');
const PRODUCTS = [
  { id: 'Sorted', heading: '## Sorted', repo: 'Masterleeaus/Sorted' },
  { id: 'Supercharged', heading: '## Supercharged', repo: 'Masterleeaus/Supercharged' },
  { id: 'LMS', heading: '## LMS', repo: 'Masterleeaus/Skilled' },
  { id: 'Scheduled', heading: '## Scheduled', repo: 'Masterleeaus/Scheduled' },
];
const INTEGRATION_POINTS = ['Sign-in', 'Entitlement check', 'Logout'];

test('cross-repo audit names all four products with their repositories', () => {
  const text = readFileSync(DOC, 'utf8');
  for (const product of PRODUCTS) {
    assert.ok(text.includes(product.heading), `missing section for ${product.id}`);
    assert.ok(text.includes(product.repo), `missing repository ${product.repo}`);
  }
});

test('cross-repo audit covers the Scheduled Central link package', () => {
  assert.ok(readFileSync(DOC, 'utf8').includes('@scheduled/central-link'));
});

test('cross-repo audit lists each integration point per product', () => {
  const text = readFileSync(DOC, 'utf8');
  for (const point of INTEGRATION_POINTS) {
    const count = text.split(`- ${point}`).length - 1;
    assert.ok(count >= PRODUCTS.length, `expected "${point}" for every product, found ${count}`);
  }
});

test('cross-repo audit is a plain list, not a table', () => {
  const lines = readFileSync(DOC, 'utf8').split('\n');
  assert.equal(lines.filter((line) => line.trimStart().startsWith('|')).length, 0);
});
