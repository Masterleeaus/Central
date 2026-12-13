// Keeps docs/SMART_TASKS.md in step with smart-task-orchestration.mjs (issue #159): contract version, states, moves
// and refusal codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SMART_TASK_CONTRACT_VERSION, SMART_TASK_EDGES, SMART_TASK_STATES } from '../src/smart-task-orchestration.mjs';
import { SMART_TASK_LIMIT_CODES, SMART_TASK_LIMIT_TIME_ZONE } from '../src/smart-task-limits.mjs';

const doc = readFileSync(new URL('../../../docs/SMART_TASKS.md', import.meta.url), 'utf8');
const source = readFileSync(new URL('../src/smart-task-orchestration.mjs', import.meta.url), 'utf8');
const section = (heading) => {
  const start = doc.indexOf(`## ${heading}`);
  assert.ok(start >= 0, `section ${heading} missing`);
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end < 0 ? undefined : end);
};

test('the documented contract version is the code version', () => {
  assert.match(section('Contract version'), new RegExp(`Contract version: \`${SMART_TASK_CONTRACT_VERSION.replaceAll('.', '\\.')}\``));
});

test('the documented states and moves are exactly the ones the code allows', () => {
  const states = section('States');
  const listed = [...states.split('\n').find((l) => l.startsWith('`requested`')).matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
  assert.deepEqual([...listed].sort(), [...SMART_TASK_STATES].sort());
  const rows = states.split('\n').filter((l) => /^\| [a-z_]+ \| [a-z_, ]+ \|$/.test(l));
  const documented = rows.flatMap((row) => {
    const [, from, tos] = row.match(/^\| ([a-z_]+) \| ([a-z_, ]+) \|$/);
    return tos.split(',').map((to) => `${from}>${to.trim()}`);
  }).sort();
  assert.deepEqual(documented, SMART_TASK_EDGES.map(([from, to]) => `${from}>${to}`).sort());
});

test('every refusal code in the code is documented, and no other', () => {
  const inCode = new Set([
    ...[...source.matchAll(/SmartTaskError\('([a-z_]+)'\)/g)].map((m) => m[1]),
    ...[...source.matchAll(/code: '([a-z_]+)'/g)].map((m) => m[1]),
    ...[...source.matchAll(/refuse\(task, 'failed', '([a-z_]+)'/g)].map((m) => m[1]),
    // Thrown by the stores (memory: stale_version; PostgreSQL: duplicate_task, stale_version, invalid_request).
    'stale_version', 'duplicate_task', 'invalid_request',
    // Plan limits (smart-task-limits.mjs), thrown by both stores.
    ...Object.values(SMART_TASK_LIMIT_CODES),
  ]);
  const line = doc.split('\n').findIndex((l) => l.startsWith('Codes:'));
  const codesText = doc.split('\n').slice(line, line + 3).join(' ');
  const documented = new Set([...codesText.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
  assert.deepEqual([...documented].sort(), [...inCode].sort());
});

test('the documented limit codes and calendar are the ones the code uses', () => {
  const limits = section('Limits');
  for (const code of Object.values(SMART_TASK_LIMIT_CODES)) assert.match(limits, new RegExp(`\`${code}\``));
  assert.match(limits, new RegExp(SMART_TASK_LIMIT_TIME_ZONE.replace('/', '\\/')));
});
