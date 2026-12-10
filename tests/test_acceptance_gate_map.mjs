import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {REQUIRED_GATES} from '../tools/shared_postgres_acceptance_gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const MAP = 'docs/audits/2026-12-10-acceptance-gate-map.md';

// Reads the map into {id, status, files, tests} per "## SPG-0N" section.
function parseMap(text) {
  const sections = new Map();
  let current = null;
  let mode = null;
  for (const line of text.split('\n')) {
    const heading = line.match(/^## (SPG-\d+)\b/);
    if (heading) {
      current = {id: heading[1], status: null, files: [], tests: []};
      sections.set(heading[1], current);
      mode = null;
      continue;
    }
    if (!current) continue;
    const status = line.match(/^- Status:\s*(\S+)/);
    if (status) {
      current.status = status[1];
      mode = null;
      continue;
    }
    const field = line.match(/^- (Files|Tests|Note):/);
    if (field) {
      mode = field[1] === 'Note' ? null : field[1].toLowerCase();
      continue;
    }
    const item = line.match(/^\s+-\s+(.*)$/);
    if (item && mode) {
      const path = item[1].match(/`([^`]+)`/);
      if (path) current[mode].push(path[1]);
      continue;
    }
    if (line.trim() === '' || line.startsWith('- ')) mode = null;
  }
  return sections;
}

const text = readFileSync(resolve(root, MAP), 'utf8');
const sections = parseMap(text);

test('the map has one section for every gate check in the gate script', () => {
  for (const gate of REQUIRED_GATES) {
    assert.ok(sections.has(gate.id), `${gate.id} has no section in ${MAP}`);
  }
  assert.equal(sections.size, REQUIRED_GATES.length, 'map has a section for an unknown gate id');
});

test('every gate check in the map is marked automated or owner-only', () => {
  for (const gate of REQUIRED_GATES) {
    const section = sections.get(gate.id);
    assert.ok(['automated', 'owner-only'].includes(section.status), `${gate.id} status is "${section.status}"`);
  }
});

test('every gate check names at least one file and one test', () => {
  for (const gate of REQUIRED_GATES) {
    const section = sections.get(gate.id);
    assert.ok(section.files.length > 0, `${gate.id} lists no files`);
    assert.ok(section.tests.length > 0, `${gate.id} lists no tests`);
  }
});

test('every file and test named in the map exists in the repository', () => {
  const missing = [];
  for (const gate of REQUIRED_GATES) {
    const section = sections.get(gate.id);
    for (const path of [...section.files, ...section.tests]) {
      if (!existsSync(resolve(root, path))) {
        missing.push(`${gate.id}: ${path}`);
      }
    }
  }
  assert.deepEqual(missing, [], 'gate check(s) in the map point at a file that does not exist');
});
