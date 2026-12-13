#!/usr/bin/env node
/** Prints session_revoked outbox routes for one or more companies, one route per connected product.
 *
 *   node tools/outbox-routes/cli.mjs --env-file /etc/titan-central/central.env \
 *     --routes-file /etc/titan-central/outbox-worker.env --company <company UUID> [--company ...] [--product scheduled ...]
 *
 * Reads product origins from --env-file (or the environment), and the current TITAN_OUTBOX_ROUTES from --routes-file
 * when given. Prints the new TITAN_OUTBOX_ROUTES line (existing routes kept, routes of this run replaced), and
 * TITAN_OUTBOX_FAN_OUT=1 when a company now has more than one session_revoked route. Writes nothing and prints no
 * secret: each route names its secret variable (TITAN_OUTBOX_SECRET_SESSION_REVOKED_<PRODUCT>), which
 * tools/logto-provision already wrote into outbox-worker.env. Paste the lines into outbox-worker.env and restart
 * titan-outbox-worker. Products with no published inbound path yet are listed as skipped.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseEnvFile } from '../logto-provision/cli.mjs';
import { buildSessionRevokedRoutes, productOrigins, RoutesError } from './routes.mjs';

export function parseArgs(argv) {
  const opts = { companies: [], products: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new RoutesError(`${a} needs a value`); return v; };
    if (a === '--env-file') opts.envFile = next();
    else if (a === '--routes-file') opts.routesFile = next();
    else if (a === '--company') opts.companies.push(next());
    else if (a === '--product') opts.products.push(next());
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new RoutesError(`unknown option ${a}`);
  }
  return opts;
}

export async function main(argv, { env = process.env, out = s => process.stdout.write(`${s}\n`), err = s => process.stderr.write(`${s}\n`) } = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) { out('Usage: node tools/outbox-routes/cli.mjs --env-file central.env [--routes-file outbox-worker.env] --company <UUID> [--company ...] [--product <id> ...]'); return 0; }
    const centralEnv = opts.envFile ? parseEnvFile(await readFile(opts.envFile, 'utf8')) : env;
    let existing = [];
    if (opts.routesFile) {
      const raw = parseEnvFile(await readFile(opts.routesFile, 'utf8')).TITAN_OUTBOX_ROUTES;
      if (raw) {
        try { existing = JSON.parse(raw); } catch { throw new RoutesError('TITAN_OUTBOX_ROUTES in --routes-file is not valid JSON'); }
        // The example template's placeholder route is not a real route.
        existing = Array.isArray(existing) ? existing.filter(r => !/REPLACE_ME/.test(JSON.stringify(r))) : existing;
      }
    }
    const origins = productOrigins(centralEnv);
    const result = buildSessionRevokedRoutes({ companies: opts.companies, products: opts.products.length ? opts.products : undefined, origins, existing });
    for (const s of result.skipped) out(`# skipped ${s.product}: ${s.reason}`);
    out(`# ${result.added} session_revoked route(s) for ${opts.companies.length} company(ies); ${result.routes.length} route(s) in total.`);
    out(`TITAN_OUTBOX_ROUTES=${JSON.stringify(result.routes)}`);
    if (result.fanOut) out('TITAN_OUTBOX_FAN_OUT=1');
    return 0;
  } catch (e) {
    err(`outbox-routes: ${e instanceof RoutesError || e instanceof Error ? e.message : 'failed'}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
