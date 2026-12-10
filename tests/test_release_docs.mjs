import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

const APPS = ['Central', 'Scheduled', 'Sorted', 'Skilled', 'Supercharged'];
const STATES = new Set(['yes', 'partial', 'no']);

// Returns the data rows of the first markdown table under the given heading.
function tableRows(markdown, heading) {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => line.trim() === heading);
  assert.notEqual(start, -1, `missing heading ${heading}`);
  const rows = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('## ')) break;
    if (!line.startsWith('|') || /^\|[-| ]+\|$/.test(line)) continue;
    rows.push(line.slice(1, -1).split('|').map((cell) => cell.trim()));
  }
  // First row is the header.
  return rows.slice(1);
}

const matrix = read('docs/release/PRODUCTION_READINESS_MATRIX.md');

test('readiness matrix lists every backend app once, in order', () => {
  const rows = tableRows(matrix, '## Matrix table');
  assert.deepEqual(rows.map((row) => row[0]), APPS);
});

test('readiness matrix state cells use only the allowed values', () => {
  for (const row of tableRows(matrix, '## Matrix table')) {
    for (const cell of row.slice(1, 4)) {
      assert.ok(STATES.has(cell), `${row[0]} has state "${cell}"`);
    }
  }
});

test('a Tested value of yes needs a recorded command or run link', () => {
  for (const row of tableRows(matrix, '## Matrix table')) {
    const [app, , , tested, , evidence] = row;
    if (tested === 'yes') {
      assert.match(evidence, /`[^`]+`|https:\/\//, `${app} claims tested without evidence`);
    }
  }
});

test('readiness matrix does not claim the release is ready', () => {
  assert.match(matrix, /Release status:\s*\*\*NOT READY\.\*\*/);
  for (const row of tableRows(matrix, '## Matrix table')) {
    assert.notEqual(row[3], 'yes', `${row[0]} must not be tested yet`);
  }
});

test('readiness matrix points at the shared PostgreSQL gate script and its test', () => {
  assert.ok(existsSync(resolve(root, 'tools/shared_postgres_acceptance_gate.mjs')));
  assert.ok(existsSync(resolve(root, 'tests/test_shared_postgres_acceptance_gate.mjs')));
  assert.match(matrix, /tools\/shared_postgres_acceptance_gate\.mjs/);
});

const checklist = read('docs/release/STAGING_GO_NO_GO_CHECKLIST.md');

test('staging checklist has 18 numbered pass items in order', () => {
  const items = [...checklist.matchAll(/^- \[( |x)\] \*\*(\d+)\. /gm)];
  assert.deepEqual(items.map((m) => Number(m[2])), Array.from({length: 18}, (_, i) => i + 1));
});

test('a ticked staging checklist item must link its evidence', () => {
  for (const line of checklist.split('\n')) {
    if (/^- \[x\] \*\*\d+\./.test(line)) {
      assert.match(line, /https:\/\/|`[^`]+`/, `ticked without evidence: ${line.slice(0, 60)}`);
    }
  }
});

test('staging checklist is open and states no go decision', () => {
  assert.match(checklist, /Status: \*\*OPEN\.\*\*/);
  assert.match(checklist, /No go decision/);
});

test('every staging checklist item states its automated evidence or owner-only', () => {
  const lines = checklist.split('\n').filter((line) => line.startsWith('  Automated evidence: '));
  assert.equal(lines.length, 18);
  for (const line of lines) {
    assert.match(line, /`[^`]+`|none yet|owner-only/, `no evidence statement: ${line.slice(0, 60)}`);
  }
});

test('every path cited as staging checklist evidence exists in the repository', () => {
  const lines = checklist.split('\n').filter((line) => line.startsWith('  Automated evidence: '));
  for (const line of lines) {
    for (const [, span] of line.matchAll(/`([^`]+)`/g)) {
      if (!/[/.]/.test(span)) continue;
      assert.ok(existsSync(resolve(root, span)), `cited path missing: ${span}`);
    }
  }
});
