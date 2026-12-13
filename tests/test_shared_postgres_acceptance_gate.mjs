import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname, resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {evaluateSharedPostgresGate, REQUIRED_GATES, main} from '../tools/shared_postgres_acceptance_gate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const gateScript = resolve(here, '../tools/shared_postgres_acceptance_gate.mjs');

const record = (overrides = {}) => ({
  status: 'passed',
  commit: 'a'.repeat(40),
  command: 'node --test tests/test_shared_postgres_acceptance_gate.mjs',
  passed: 3,
  failed: 0,
  environment: 'disposable PostgreSQL 16.4 (CI service container)',
  evidence_ref: 'https://github.com/example/run/1',
  ...overrides,
});

const fullEvidence = () => Object.fromEntries(REQUIRED_GATES.map((gate) => [gate.id, record()]));

test('no evidence at all is BLOCKED for every gate', () => {
  const result = evaluateSharedPostgresGate(undefined);
  assert.equal(result.verdict, 'BLOCKED');
  assert.equal(result.blockers.length, REQUIRED_GATES.length);
});

test('an empty object is BLOCKED and names each missing gate', () => {
  const result = evaluateSharedPostgresGate({});
  assert.equal(result.verdict, 'BLOCKED');
  assert.deepEqual(result.blockers.map((b) => b.gate), REQUIRED_GATES.map((g) => g.id));
});

test('complete, well-formed evidence for every gate is PASS', () => {
  const result = evaluateSharedPostgresGate(fullEvidence());
  assert.deepEqual(result, {verdict: 'PASS', blockers: []});
});

test('one missing gate keeps the verdict BLOCKED', () => {
  const evidence = fullEvidence();
  delete evidence['SPG-04'];
  const result = evaluateSharedPostgresGate(evidence);
  assert.equal(result.verdict, 'BLOCKED');
  assert.deepEqual(result.blockers, [{gate: 'SPG-04', reason: 'no evidence supplied'}]);
});

test('status other than passed is BLOCKED', () => {
  for (const status of ['planned', 'failed', 'skipped', undefined]) {
    const evidence = fullEvidence();
    evidence['SPG-01'] = record({status});
    const result = evaluateSharedPostgresGate(evidence);
    assert.equal(result.verdict, 'BLOCKED', `status ${status}`);
    assert.equal(result.blockers[0].gate, 'SPG-01');
  }
});

test('a passed status with any failing test is BLOCKED', () => {
  const evidence = fullEvidence();
  evidence['SPG-04'] = record({failed: 1});
  assert.equal(evaluateSharedPostgresGate(evidence).verdict, 'BLOCKED');
});

test('a run with zero passing tests is BLOCKED', () => {
  const evidence = fullEvidence();
  evidence['SPG-03'] = record({passed: 0});
  assert.equal(evaluateSharedPostgresGate(evidence).verdict, 'BLOCKED');
});

test('commit must be a full lowercase git SHA', () => {
  for (const commit of ['abc1234', 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(39)]) {
    const evidence = fullEvidence();
    evidence['SPG-06'] = record({commit});
    assert.equal(evaluateSharedPostgresGate(evidence).verdict, 'BLOCKED', commit);
  }
});

test('placeholder commands, environments and evidence references are BLOCKED', () => {
  const cases = [
    {command: 'TBD'},
    {environment: 'pending'},
    {evidence_ref: 'TBD'},
    {evidence_ref: 'http://insecure.example/run'},
    {evidence_ref: 'sha256:short'},
  ];
  for (const override of cases) {
    const evidence = fullEvidence();
    evidence['SPG-02'] = record(override);
    const result = evaluateSharedPostgresGate(evidence);
    assert.equal(result.verdict, 'BLOCKED', JSON.stringify(override));
  }
});

test('a sha256 digest of the run log is an accepted evidence reference', () => {
  const evidence = fullEvidence();
  evidence['SPG-05'] = record({evidence_ref: `sha256:${'b'.repeat(64)}`});
  assert.equal(evaluateSharedPostgresGate(evidence).verdict, 'PASS');
});

test('unknown gate ids are BLOCKED so typos cannot hide a missing gate', () => {
  const evidence = fullEvidence();
  evidence['SPG-7'] = record();
  delete evidence['SPG-06'];
  const result = evaluateSharedPostgresGate(evidence);
  assert.equal(result.verdict, 'BLOCKED');
  assert.ok(result.blockers.some((b) => b.gate === 'SPG-7' && b.reason === 'unknown gate id in evidence'));
  assert.ok(result.blockers.some((b) => b.gate === 'SPG-06'));
});

test('evidence that is not an object is BLOCKED', () => {
  assert.equal(evaluateSharedPostgresGate([]).verdict, 'BLOCKED');
  assert.equal(evaluateSharedPostgresGate('PASS').verdict, 'BLOCKED');
});

test('CLI without --evidence fails closed with exit code 1', () => {
  const lines = [];
  const code = main([], {log: (line) => lines.push(line), error: () => {}});
  assert.equal(code, 1);
  assert.equal(JSON.parse(lines[0]).verdict, 'BLOCKED');
});

test('CLI with a missing evidence file fails closed with exit code 1', () => {
  const lines = [];
  const code = main(['--evidence', join(tmpdir(), 'spg-does-not-exist-0001.json')], {log: (line) => lines.push(line), error: () => {}});
  assert.equal(code, 1);
  assert.equal(JSON.parse(lines[0]).verdict, 'BLOCKED');
});

test('CLI with unknown arguments returns usage exit code 2', () => {
  const code = main(['--bogus'], {log: () => {}, error: () => {}});
  assert.equal(code, 2);
});

test('CLI exits 0 only when the evidence file covers every gate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'spg-gate-'));
  try {
    const good = join(dir, 'good.json');
    writeFileSync(good, JSON.stringify(fullEvidence()));
    const passRun = spawnSync(process.execPath, [gateScript, '--evidence', good], {encoding: 'utf8'});
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.equal(JSON.parse(passRun.stdout).verdict, 'PASS');

    const partial = join(dir, 'partial.json');
    writeFileSync(partial, JSON.stringify({'SPG-01': record()}));
    const blockedRun = spawnSync(process.execPath, [gateScript, '--evidence', partial], {encoding: 'utf8'});
    assert.equal(blockedRun.status, 1);
    assert.equal(JSON.parse(blockedRun.stdout).verdict, 'BLOCKED');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('running with no evidence argument from the command line is BLOCKED', () => {
  const run = spawnSync(process.execPath, [gateScript], {encoding: 'utf8'});
  assert.equal(run.status, 1);
  assert.equal(JSON.parse(run.stdout).verdict, 'BLOCKED');
});
