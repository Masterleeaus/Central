// Checks that every cross-product schema (contracts/cross-product/v1, issue #103) has at least one valid and one
// invalid example, and that the checker accepts the valid ones and refuses the invalid ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { checkPayload, CONTRACT_DIR, loadSchema } from './validate.mjs';

const EXAMPLES_DIR = new URL('examples/', CONTRACT_DIR);
const schemaFiles = readdirSync(CONTRACT_DIR).filter((f) => f.endsWith('.schema.json')).sort();
const exampleFiles = readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith('.examples.json')).sort();
const examplesFor = (schemaFile) => schemaFile.replace(/\.schema\.json$/, '.examples.json');
const loadExamples = (file) => JSON.parse(readFileSync(new URL(file, EXAMPLES_DIR), 'utf8'));

test('every schema has an examples file and there are no orphan examples files', () => {
  assert.deepEqual(exampleFiles, schemaFiles.map(examplesFor));
});

for (const schemaFile of schemaFiles) {
  const file = examplesFor(schemaFile);

  test(`${file}: names its schema and has at least one valid and one invalid example`, () => {
    const examples = loadExamples(file);
    assert.equal(examples.schema, schemaFile);
    assert.ok(Array.isArray(examples.valid) && examples.valid.length >= 1, 'valid examples');
    assert.ok(Array.isArray(examples.invalid) && examples.invalid.length >= 1, 'invalid examples');
    for (const ex of [...examples.valid, ...examples.invalid]) {
      assert.equal(typeof ex.name, 'string', 'example name');
      assert.equal(typeof ex.payload, 'object', 'example payload');
    }
    for (const ex of examples.invalid) assert.equal(typeof ex.reason, 'string', `${ex.name}: reason`);
  });

  test(`${file}: the checker accepts every valid example`, () => {
    const schema = loadSchema(schemaFile);
    for (const ex of loadExamples(file).valid) {
      assert.deepEqual(checkPayload(schema, ex.payload), [], ex.name);
    }
  });

  test(`${file}: the checker refuses every invalid example`, () => {
    const schema = loadSchema(schemaFile);
    for (const ex of loadExamples(file).invalid) {
      assert.notDeepEqual(checkPayload(schema, ex.payload), [], ex.name);
    }
  });
}
