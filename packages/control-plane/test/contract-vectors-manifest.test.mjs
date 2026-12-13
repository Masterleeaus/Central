// Drift guard for the pinned contract vectors (contracts/vectors/v1, issue #105). Product CI pins MANIFEST.json.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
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

// Scans the directory itself, so a file added to contracts/vectors/v1 without a manifest entry fails here
// even though VECTOR_FILES (a fixed list) would not notice it.
test('every file in contracts/vectors/v1 is listed in the manifest (fails on unlisted file)', () => {
  const onDisk = readdirSync(VECTOR_DIR).filter((name) => statSync(new URL(name, VECTOR_DIR)).isFile()).sort();
  const expected = [...Object.keys(committed.files), 'MANIFEST.json'].sort();
  assert.deepEqual(onDisk, expected, 'vector directory must hold exactly the manifest files plus MANIFEST.json');
});

test('every manifest entry is a file on disk with the pinned digest (fails on missing or mismatched file)', () => {
  const built = buildVectorManifest().files;
  for (const [name, digest] of Object.entries(committed.files)) {
    const actual = built[name];
    assert.ok(actual !== undefined, `${name} is listed in the manifest but is not a known vector file`);
    assert.equal(actual, digest, `${name} digest does not match MANIFEST.json`);
  }
});
