#!/usr/bin/env node
/** Titan Central Logto setup.
 *
 *   node tools/logto-provision/cli.mjs --config deploy/logto-provision.json
 *       Prints the plan. Offline: talks to nothing.
 *   node tools/logto-provision/cli.mjs --config FILE --env-file /etc/titan-central/central.env --check
 *       Reads Logto and reports what is missing or different. Changes nothing.
 *   node tools/logto-provision/cli.mjs --config FILE --env-file /etc/titan-central/central.env --apply --out-dir /etc/titan-central/logto
 *       Creates what is missing in Logto and writes the settings files (root-only) into --out-dir.
 *
 * Logto Management API access comes from the machine-to-machine application already used by the operator
 * plane: TITAN_LOGTO_MANAGEMENT_ORIGIN, TITAN_LOGTO_M2M_CLIENT_ID, TITAN_LOGTO_M2M_CLIENT_SECRET,
 * TITAN_LOGTO_MANAGEMENT_RESOURCE and TITAN_LOGTO_MANAGEMENT_SCOPE, read from --env-file or the environment.
 * Secrets are never printed.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildPlan, describePlan, PlanError } from './plan.mjs';
import { LogtoAdmin, LogtoAdminError } from './logto-admin.mjs';
import { reconcile, formatReport, ProvisionError } from './provision.mjs';
import { buildEnvFiles, writeEnvFiles } from './env-files.mjs';
import { LogtoMachineTokenClient } from '../../packages/control-plane/dist/logto-m2m.js';

export const DEFAULT_MANAGEMENT_RESOURCE = 'https://default.logto.app/api';

export function parseArgs(argv) {
  const opts = { mode: 'plan' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`); return v; };
    if (a === '--config') opts.config = next();
    else if (a === '--env-file') opts.envFile = next();
    else if (a === '--out-dir') opts.outDir = next();
    else if (a === '--check') opts.mode = opts.mode === 'apply' ? fail('use --check or --apply, not both') : 'check';
    else if (a === '--apply') opts.mode = opts.mode === 'check' ? fail('use --check or --apply, not both') : 'apply';
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!opts.help && !opts.config) throw new Error('--config is required');
  if (opts.mode === 'apply' && !opts.outDir) throw new Error('--apply needs --out-dir, so the new client secrets are saved');
  return opts;
}
function fail(message) { throw new Error(message); }

/** KEY=VALUE lines; comments and blank lines ignored; optional matching quotes removed. */
export function parseEnvFile(text) {
  const env = {};
  for (const raw of text.split('\n')) {
    const lineText = raw.trim();
    if (!lineText || lineText.startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(lineText);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    env[m[1]] = v;
  }
  return env;
}

export function managementSettings(env) {
  const need = ['TITAN_LOGTO_MANAGEMENT_ORIGIN', 'TITAN_LOGTO_M2M_CLIENT_ID', 'TITAN_LOGTO_M2M_CLIENT_SECRET'];
  const missing = need.filter(n => !env[n] || /REPLACE_ME/.test(env[n]));
  if (missing.length) throw new Error(`missing Logto management settings: ${missing.join(', ')}`);
  const resource = env.TITAN_LOGTO_MANAGEMENT_RESOURCE && !/REPLACE_ME/.test(env.TITAN_LOGTO_MANAGEMENT_RESOURCE) ? env.TITAN_LOGTO_MANAGEMENT_RESOURCE : DEFAULT_MANAGEMENT_RESOURCE;
  const scope = env.TITAN_LOGTO_MANAGEMENT_SCOPE && !/REPLACE_ME/.test(env.TITAN_LOGTO_MANAGEMENT_SCOPE) ? env.TITAN_LOGTO_MANAGEMENT_SCOPE : 'all';
  return { origin: env.TITAN_LOGTO_MANAGEMENT_ORIGIN.replace(/\/$/, ''), clientId: env.TITAN_LOGTO_M2M_CLIENT_ID, clientSecret: env.TITAN_LOGTO_M2M_CLIENT_SECRET, resource, scope };
}

export async function main(argv, { env = process.env, out = console.log, fetcher = fetch, makeAdmin } = {}) {
  const opts = parseArgs(argv);
  if (opts.help) { out('See the header of tools/logto-provision/cli.mjs and deploy/GO_LIVE.md.'); return 0; }
  const plan = buildPlan(JSON.parse(await readFile(opts.config, 'utf8')));
  out(describePlan(plan));
  if (opts.mode === 'plan') { out('\nPlan only. Nothing was sent to Logto. Run with --check, then --apply.'); return 0; }

  const fileEnv = opts.envFile ? parseEnvFile(await readFile(opts.envFile, 'utf8')) : {};
  const settings = managementSettings({ ...env, ...fileEnv });
  let admin;
  if (makeAdmin) admin = makeAdmin(settings);
  else {
    const tokens = new LogtoMachineTokenClient({ issuerOrigin: settings.origin, clientId: settings.clientId, clientSecret: settings.clientSecret, resource: settings.resource, scope: settings.scope, fetcher });
    admin = new LogtoAdmin({ origin: settings.origin, accessToken: () => tokens.accessToken(), fetcher });
  }
  const { report, credentials } = await reconcile({ plan, admin, apply: opts.mode === 'apply' });
  out(`\n${opts.mode === 'apply' ? 'Applied' : 'Checked'} against ${settings.origin}:`);
  out(formatReport(report));
  if (opts.mode === 'check') {
    const todo = report.filter(r => r.status !== 'ok').length;
    out(todo ? `\n${todo} item(s) to create or correct. Run with --apply.` : '\nLogto matches the plan.');
    return todo ? 2 : 0;
  }
  const written = await writeEnvFiles(opts.outDir, buildEnvFiles({ plan, credentials, logtoOrigin: settings.origin }));
  out('\nSettings files (root-only, secrets inside, never print or commit them):');
  for (const w of written) out(`  ${w.path}${w.missingSecrets.length ? `  (no saved value for ${w.missingSecrets.join(', ')})` : ''}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    const known = error instanceof PlanError || error instanceof LogtoAdminError || error instanceof ProvisionError || error?.name === 'LogtoMachineError';
    console.error(`logto-provision: ${known || error instanceof Error ? error.message : 'failed'}`);
    if (error?.name === 'LogtoMachineError') console.error('Check TITAN_LOGTO_M2M_CLIENT_ID/SECRET. For self-hosted Logto, TITAN_LOGTO_MANAGEMENT_RESOURCE is usually https://default.logto.app/api.');
    process.exitCode = 1;
  });
}
