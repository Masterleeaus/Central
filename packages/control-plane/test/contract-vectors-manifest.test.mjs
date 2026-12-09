// Drift guard for the pinned contract vectors (contracts/vectors/v1, issue #105). Product CI pins MANIFEST.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildVectorManifest, loadVectorSet, VECTOR_DIR, VECTOR_FILES } from '../../../tools/contract-vectors/runner.mjs';

const committed = JSON.parse(readFileSync(new URL('MANIFEST.json', VECTOR_DIR), 'utf8'));
const { version } = loadVectorSet();

test('manifest names the contract and pins the same version as VERSION', () => {
  assert.equal(committed.contract, 'titan-central.vectors');
  assert.equal(committed.contract_version, version);
  assert.match(version, /^\d+\.\d+\.\d+$/);
});

test('manifest lists exactly the vector files and no others', () => {
  assert.deepEqual(Object.keys(committed.files).sort(), [...VECTOR_FILES].sort());
});

test('committed vector files match their manifest digests (fails on drift)', () => {
  assert.deepEqual(buildVectorManifest(), committed);
});
