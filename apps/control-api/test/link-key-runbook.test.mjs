import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// Issue #101: the operator runbook must name every configuration key the link-key loader reads, and hold no key material.
const here = dirname(fileURLToPath(import.meta.url));
const runbook = readFileSync(join(here, '../../../docs/runbooks/LINK_KEY_ROTATION.md'), 'utf8');
const loaderSource = readFileSync(join(here, '../src/link-key-config.mjs'), 'utf8');

/** Environment names the loader reads: every TITAN_LINK_* string literal in its source. */
const codeKeys = [...new Set([...loaderSource.matchAll(/'(TITAN_LINK_[A-Z0-9_]+)'/g)].map(m => m[1]))].sort();
/** Environment names the runbook mentions. */
const runbookKeys = [...new Set([...runbook.matchAll(/\bTITAN_LINK_[A-Z0-9_]+\b/g)].map(m => m[0]))].sort();

test('the loader reads at least the file and inline link key settings', () => {
  assert.deepEqual(codeKeys, ['TITAN_LINK_KEYS_FILE', 'TITAN_LINK_KEYS_JSON']);
});

test('the runbook names every link key setting the loader reads', () => {
  for (const name of codeKeys) {
    assert.ok(runbookKeys.includes(name), `runbook does not name ${name}`);
  }
});

test('the runbook names no link key setting the loader does not read', () => {
  for (const name of runbookKeys) {
    assert.ok(codeKeys.includes(name), `runbook names ${name}, which the loader does not read`);
  }
});

test('the runbook holds no key material', () => {
  // A raw Ed25519 public key is 43 base64url characters; a private JWK member "d" or a PEM block would be key material.
  assert.doesNotMatch(runbook, /[A-Za-z0-9_-]{43}/, 'a 43-character base64url value looks like a key');
  assert.doesNotMatch(runbook, /-----BEGIN /, 'a PEM block must not appear in the runbook');
  assert.doesNotMatch(runbook, /"d"\s*:/, 'a private JWK member must not appear in the runbook');
});
