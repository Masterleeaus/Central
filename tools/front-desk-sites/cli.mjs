#!/usr/bin/env node
/** Operator command for Front Desk WordPress sites (issues #152, #189): the four steps that front-desk-pairing.mjs
 * provides as functions, run against Central's database.
 *
 *   node tools/front-desk-sites/cli.mjs provision   --env-file /etc/titan-central/central.env --site <id> --company <UUID> [--site-url https://...]
 *   node tools/front-desk-sites/cli.mjs mint-code   --env-file /etc/titan-central/central.env --company <UUID> [--ttl-minutes 15]
 *   node tools/front-desk-sites/cli.mjs rotate      --env-file /etc/titan-central/central.env --site <id> --company <UUID>
 *   node tools/front-desk-sites/cli.mjs revoke      --env-file /etc/titan-central/central.env --site <id> --company <UUID>
 *   node tools/front-desk-sites/cli.mjs set-site-url --env-file /etc/titan-central/central.env --site <id> --company <UUID> --site-url https://...
 *
 * The database is TITAN_CENTRAL_DATABASE_URL from --env-file (or the environment). Every statement runs inside
 * SET LOCAL ROLE titan_front_desk_pairing (front-desk-pairing-pg.mjs, migration 0037), the same role the service uses.
 *
 * Secrets and codes: a new site secret (provision, rotate) or pairing code (mint-code) is printed once, on standard
 * output, and nowhere else: it is not logged, not written to standard error and not kept by this command. Only its
 * SHA-256 is stored in the database. Because standard output may be a file, the command refuses to print one unless
 * standard output is a terminal; --allow-non-terminal overrides that, for example to pipe the secret into a secret store.
 *
 * Central's files: provision and rotate also write the secret into Central's site secrets file
 * (TITAN_FRONT_DESK_SITE_SECRETS_FILE from --env-file, or --secrets-file), which the pairing route reads on each request,
 * so no restart is needed; revoke removes the site from it. --site-url records the site's WordPress address in
 * TITAN_FRONT_DESK_SITE_URLS_FILE (or --site-urls-file), which checkout uses for PayPal's return address.
 * --no-file-update leaves both files alone.
 */
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseEnvFile } from '../logto-provision/cli.mjs';
import { mintPairingCode, provisionSiteSecret, revokeSite, rotateSiteSecret } from '../../apps/control-api/src/front-desk-pairing.mjs';
import { createFrontDeskPgStore } from '../../apps/control-api/src/front-desk-pairing-pg.mjs';
import { isCompanyUuid, isSiteId } from '../../apps/control-api/src/front-desk-company-mapping.mjs';
import { siteUrlOf } from '../../apps/control-api/src/front-desk-pairing-mount.mjs';
import { removeSite, setSiteSecret, setSiteUrl } from './files.mjs';

export const COMMANDS = Object.freeze(['provision', 'mint-code', 'rotate', 'revoke', 'set-site-url']);
const SHOWS_SECRET = new Set(['provision', 'mint-code', 'rotate']);

export class UsageError extends Error {
  constructor(message) { super(message); this.name = 'UsageError'; }
}

const USAGE = `Usage: node tools/front-desk-sites/cli.mjs <${COMMANDS.join('|')}> --env-file central.env [--site <id>] [--company <UUID>]
  [--site-url https://...] [--ttl-minutes 1-1440] [--secrets-file path] [--site-urls-file path] [--no-file-update] [--allow-non-terminal]`;

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h' || command === undefined) return { help: true };
  if (!COMMANDS.includes(command)) throw new UsageError(`unknown command ${command}`);
  const opts = { command, fileUpdate: true, allowNonTerminal: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const next = () => { const v = rest[++i]; if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`); return v; };
    if (a === '--env-file') opts.envFile = next();
    else if (a === '--site') opts.site = next();
    else if (a === '--company') opts.company = next().toLowerCase();
    else if (a === '--site-url') opts.siteUrl = next();
    else if (a === '--ttl-minutes') opts.ttlMinutes = next();
    else if (a === '--secrets-file') opts.secretsFile = next();
    else if (a === '--site-urls-file') opts.siteUrlsFile = next();
    else if (a === '--no-file-update') opts.fileUpdate = false;
    else if (a === '--allow-non-terminal') opts.allowNonTerminal = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new UsageError(`unknown option ${a}`);
  }
  if (opts.help) return opts;
  if (!opts.company || !isCompanyUuid(opts.company)) throw new UsageError('--company must be a Central company UUID');
  if (command !== 'mint-code' && (!opts.site || !isSiteId(opts.site) || /^\.+$/.test(opts.site))) {
    throw new UsageError('--site must be a site id: 1 to 64 of A-Z a-z 0-9 _ . -');
  }
  if (command === 'mint-code' && opts.site) throw new UsageError('mint-code takes no --site: a code belongs to a company');
  if (opts.siteUrl !== undefined) {
    if (command !== 'provision' && command !== 'set-site-url') throw new UsageError('--site-url goes with provision or set-site-url');
    const url = siteUrlOf(opts.siteUrl);
    if (!url) throw new UsageError('--site-url must be the https WordPress address, with no credentials, query or fragment');
    opts.siteUrl = url;
  }
  if (command === 'set-site-url' && !opts.siteUrl) throw new UsageError('set-site-url needs --site-url');
  if (opts.ttlMinutes !== undefined) {
    if (command !== 'mint-code') throw new UsageError('--ttl-minutes goes with mint-code');
    if (!/^\d{1,4}$/.test(opts.ttlMinutes) || Number(opts.ttlMinutes) < 1 || Number(opts.ttlMinutes) > 1440) throw new UsageError('--ttl-minutes must be 1 to 1440');
    opts.ttlMinutes = Number(opts.ttlMinutes);
  }
  return opts;
}

/** Runs one command. Returns the exit code: 0 done, 1 done with a file left for the operator to fix, 2 refused. */
export async function main(argv, {
  env = process.env, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`),
  isTerminal = Boolean(process.stdout.isTTY), loadPg = () => import('pg'), createStore = createFrontDeskPgStore,
  files = { setSiteSecret, setSiteUrl, removeSite },
} = {}) {
  let opts;
  try {
    opts = parseArgs(argv);
    if (opts.help) { out(USAGE); return 0; }
  } catch (error) {
    err(`front-desk-sites: ${error instanceof UsageError ? error.message : 'invalid arguments'}`);
    return 2;
  }
  // Refuse before anything changes, so a secret is never created that cannot be shown safely.
  if (SHOWS_SECRET.has(opts.command) && !isTerminal && !opts.allowNonTerminal) {
    err('front-desk-sites: standard output is not a terminal; the secret or code would be written there. Run it in a terminal, or add --allow-non-terminal.');
    return 2;
  }
  let settings;
  try {
    settings = opts.envFile ? parseEnvFile(await readFile(opts.envFile, 'utf8')) : env;
  } catch {
    err('front-desk-sites: --env-file cannot be read');
    return 2;
  }
  const databaseUrl = settings.TITAN_CENTRAL_DATABASE_URL;
  if (typeof databaseUrl !== 'string' || databaseUrl === '' || /REPLACE_ME/.test(databaseUrl)) {
    err('front-desk-sites: TITAN_CENTRAL_DATABASE_URL is not set');
    return 2;
  }
  const secretsFile = opts.fileUpdate ? (opts.secretsFile ?? settings.TITAN_FRONT_DESK_SITE_SECRETS_FILE ?? null) : null;
  const urlsFile = opts.fileUpdate ? (opts.siteUrlsFile ?? settings.TITAN_FRONT_DESK_SITE_URLS_FILE ?? null) : null;
  if (opts.siteUrl && opts.fileUpdate && !urlsFile) {
    err('front-desk-sites: --site-url needs TITAN_FRONT_DESK_SITE_URLS_FILE in --env-file, or --site-urls-file');
    return 2;
  }

  let pool;
  let exit = 0;
  const fileStep = async (label, step) => {
    try {
      const result = await step();
      if (result === 'created') out(`# ${label}: created. It belongs to the user running this command; give it to the service user (chown titan-central:titan-central).`);
      else if (result === 'updated') out(`# ${label}: updated.`);
      else out(`# ${label}: nothing to change.`);
    } catch (error) {
      exit = 1;
      err(`front-desk-sites: ${label} was not changed: ${error?.name === 'FileUpdateError' ? error.message : 'write failed'}`);
    }
  };
  try {
    const { default: pg } = await loadPg();
    pool = new pg.Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5000, application_name: 'titan-front-desk-sites' });
    const store = createStore(pool);
    const { command, site, company } = opts;

    if (command === 'mint-code') {
      const ttlSeconds = (opts.ttlMinutes ?? 15) * 60;
      const code = await mintPairingCode({ store, organisationId: company, ttlSeconds });
      out(`# Pairing code for company ${company}: single use, valid ${ttlSeconds / 60} minutes. Give it to the site owner; it is not shown again.`);
      out(code);
      return exit;
    }

    if (command === 'set-site-url') {
      const row = await store.findSite(site);
      if (!row || row.organisationId !== company || row.status === 'revoked') {
        err('front-desk-sites: no live site with this id for this company');
        return 2;
      }
      if (!urlsFile) { out(`# --no-file-update: put "${site}": "${opts.siteUrl}" in the site addresses file yourself.`); return 0; }
      await fileStep('site addresses file', () => files.setSiteUrl(urlsFile, site, opts.siteUrl));
      return exit;
    }

    if (command === 'revoke') {
      await revokeSite({ store, siteId: site, organisationId: company });
      out(`# Site ${site} is revoked. Its secret no longer works, and the site id cannot be paired or rotated again.`);
      if (secretsFile) await fileStep('site secrets file', () => files.removeSite(secretsFile, site, 'secrets'));
      if (urlsFile) await fileStep('site addresses file', () => files.removeSite(urlsFile, site, 'urls'));
      return exit;
    }

    const secret = command === 'provision'
      ? await provisionSiteSecret({ store, siteId: site, organisationId: company })
      : await rotateSiteSecret({ store, siteId: site, organisationId: company });
    out(command === 'provision'
      ? `# Site ${site} is provisioned for company ${company}. Put these two lines in the site's wp-config.php. The secret is shown once.`
      : `# Site ${site} has a new secret; the old one stopped working. Replace the line in the site's wp-config.php. The secret is shown once.`);
    if (command === 'provision') out(`define( 'TZSEM_CENTRAL_SITE_ID', '${site}' );`);
    out(`define( 'TZSEM_CENTRAL_SITE_SECRET', '${secret}' );`);
    if (secretsFile) await fileStep('site secrets file', () => files.setSiteSecret(secretsFile, site, secret));
    else out('# --no-file-update: Central\'s site secrets file was not changed; pairing answers 503 until the secret is in it.');
    if (opts.siteUrl && urlsFile) await fileStep('site addresses file', () => files.setSiteUrl(urlsFile, site, opts.siteUrl));
    return exit;
  } catch (error) {
    // Messages from the operator steps name the problem, never a secret or code.
    const known = error instanceof TypeError || /^(site |front desk|invalid)/i.test(error?.message ?? '');
    err(`front-desk-sites: ${opts.command} failed: ${known ? error.message : (error?.code ? `database error ${error.code}` : 'database error')}`);
    return 2;
  } finally {
    try { await pool?.end?.(); } catch { /* the pool is closed either way */ }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
