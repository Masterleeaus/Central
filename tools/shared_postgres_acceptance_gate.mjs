#!/usr/bin/env node
// Shared PostgreSQL acceptance gate (issue #82).
//
// The gate fails closed. It reports PASS only when every required gate has a
// passed evidence record from a real run. It does not start PostgreSQL and it
// does not run the test suites; it checks the evidence records that CI or an
// operator produced. With no evidence file, the verdict is BLOCKED.
//
// Usage:
//   node tools/shared_postgres_acceptance_gate.mjs --evidence <path.json>
// Exit codes: 0 = PASS, 1 = BLOCKED (or evidence unreadable), 2 = usage error.

import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

export const REQUIRED_GATES = Object.freeze([
  {id: 'SPG-01', title: 'Canonical database version, connection topology, ownership registry and migration sequence published'},
  {id: 'SPG-02', title: 'Canonical company_id mapped to verified memberships; no user-supplied tenant IDs; cross-organisation membership tests passed'},
  {id: 'SPG-03', title: 'Least-privilege per-service roles, RLS and scoped worker access verified'},
  {id: 'SPG-04', title: 'Fresh bootstrap, drift and collision detection, rollback/restore rehearsal and cross-tenant negative tests passed'},
  {id: 'SPG-05', title: 'Logto PostgreSQL compatibility, upgrade path and backup/restore verified'},
  {id: 'SPG-06', title: 'Cross-repository contract matrix published with recorded commands, evidence and no failing gaps'},
]);

const REQUIRED_IDS = new Set(REQUIRED_GATES.map((gate) => gate.id));
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const EVIDENCE_REF_PATTERN = /^(https:\/\/\S+|sha256:[0-9a-f]{64})$/;
const PLACEHOLDER_PATTERN = /^(tbd|todo|tba|n\/a|none|pending|unknown|placeholder|xxx|\?+)$/i;

function isPlaceholder(value) {
  return PLACEHOLDER_PATTERN.test(String(value).trim());
}

function checkRecord(id, record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return 'evidence record is missing or not an object';
  }
  if (record.status !== 'passed') {
    return `status is "${record.status ?? 'missing'}", not "passed"`;
  }
  if (typeof record.commit !== 'string' || !COMMIT_PATTERN.test(record.commit)) {
    return 'commit must be a full 40-character lowercase git SHA';
  }
  if (typeof record.command !== 'string' || record.command.trim() === '' || isPlaceholder(record.command)) {
    return 'command must be the exact command that ran';
  }
  if (!Number.isInteger(record.passed) || record.passed < 1) {
    return 'passed must be an integer count of at least 1';
  }
  if (!Number.isInteger(record.failed) || record.failed !== 0) {
    return 'failed must be the integer 0';
  }
  if (typeof record.environment !== 'string' || record.environment.trim().length < 3 || isPlaceholder(record.environment)) {
    return 'environment must name the disposable PostgreSQL instance and version';
  }
  if (typeof record.evidence_ref !== 'string' || !EVIDENCE_REF_PATTERN.test(record.evidence_ref.trim())) {
    return 'evidence_ref must be an https link to the CI run or a sha256:<64 hex> digest of the log';
  }
  return null;
}

// Pure check. `evidence` is the parsed JSON object keyed by gate id.
export function evaluateSharedPostgresGate(evidence) {
  const blockers = [];
  if (evidence === undefined || evidence === null) {
    for (const gate of REQUIRED_GATES) {
      blockers.push({gate: gate.id, reason: 'no evidence supplied'});
    }
    return {verdict: 'BLOCKED', blockers};
  }
  if (typeof evidence !== 'object' || Array.isArray(evidence)) {
    return {verdict: 'BLOCKED', blockers: [{gate: '*', reason: 'evidence must be a JSON object keyed by gate id'}]};
  }
  for (const key of Object.keys(evidence)) {
    if (!REQUIRED_IDS.has(key)) {
      blockers.push({gate: key, reason: 'unknown gate id in evidence'});
    }
  }
  for (const gate of REQUIRED_GATES) {
    if (!Object.prototype.hasOwnProperty.call(evidence, gate.id)) {
      blockers.push({gate: gate.id, reason: 'no evidence supplied'});
      continue;
    }
    const reason = checkRecord(gate.id, evidence[gate.id]);
    if (reason) {
      blockers.push({gate: gate.id, reason});
    }
  }
  return {verdict: blockers.length === 0 ? 'PASS' : 'BLOCKED', blockers};
}

export function parseArgs(argv) {
  const args = {evidence: null};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--evidence') {
      args.evidence = argv[i + 1] ?? null;
      i += 1;
    } else {
      throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return args;
}

export function main(argv, {log = console.log, error = console.error} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    error(err.message);
    error('usage: shared_postgres_acceptance_gate.mjs --evidence <path.json>');
    return 2;
  }
  let evidence;
  if (args.evidence !== null) {
    try {
      evidence = JSON.parse(readFileSync(args.evidence, 'utf8'));
    } catch (err) {
      log(JSON.stringify({verdict: 'BLOCKED', blockers: [{gate: '*', reason: `evidence file unreadable: ${err.code ?? 'invalid JSON'}`}]}, null, 2));
      return 1;
    }
  }
  const result = evaluateSharedPostgresGate(evidence);
  log(JSON.stringify(result, null, 2));
  return result.verdict === 'PASS' ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
