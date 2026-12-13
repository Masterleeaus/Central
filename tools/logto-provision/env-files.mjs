/** Builds and writes the settings files the provisioning run hands to Central and to each product.
 *
 * Files are written root-only (directory 0700, files 0600). A secret is only known when this run created
 * the application. When an application already existed, the secret line keeps the value from the previous
 * file, or is left empty with a note to create a new secret in the Logto console.
 */
import { mkdir, readFile, writeFile, chmod, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { PRODUCTS, LEGACY_TRIO, CENTRAL_CALLBACK_PATH, CENTRAL_SIGNED_OUT_PATH, userAudience, serviceAudience } from './plan.mjs';

const SECRET_NOTE = 'secret not available: the application already existed. Keep your saved value, or create a new secret in the Logto console';

function line(name, value) {
  const v = String(value);
  return /[\s#"']/.test(v) ? `${name}="${v.replace(/(["\\$`])/g, '\\$1')}"` : `${name}=${v}`;
}

/** Returns [{file, lines:[{name,value,secret?}|{comment}]}]. Secret values are undefined when unknown. */
export function buildEnvFiles({ plan, credentials, logtoOrigin }) {
  const issuer = `${logtoOrigin}/oidc`;
  const jwks = `${logtoOrigin}/oidc/jwks`;
  const tokenUrl = `${logtoOrigin}/oidc/token`;
  const central = credentials.central ?? {};
  const has = p => plan.products.find(x => x.product === p);
  const trioOn = LEGACY_TRIO.every(has);

  const c = [
    { comment: 'Titan Central: add these to /etc/titan-central/central.env (replace any REPLACE_ME lines with the same name).' },
    { name: 'TITAN_OIDC_ISSUER', value: issuer },
    { name: 'TITAN_OIDC_JWKS_URI', value: jwks },
  ];
  for (const p of plan.products) c.push({ name: PRODUCTS[p.product].audienceVar, value: userAudience(p.product) });
  if (trioOn) for (const p of LEGACY_TRIO) c.push({ name: PRODUCTS[p].originVar, value: has(p).origin });
  if (has('scheduled')) c.push({ name: 'TITAN_SCHEDULED_ORIGIN', value: has('scheduled').origin });
  if (plan.products.length) c.push({ name: 'TITAN_PRODUCT_TRUSTED_ORIGINS', value: plan.products.map(p => p.origin).join(',') });
  c.push(
    { comment: 'Central sign-in and launcher. Turn on with TITAN_CENTRAL_BROWSER_ENABLED=1 only after deploy/GO_LIVE.md step 5.' },
    { name: 'TITAN_CENTRAL_BROWSER_ORIGIN', value: plan.centralOrigin },
    { name: 'TITAN_CENTRAL_BROWSER_REDIRECT_URI', value: `${plan.centralOrigin}${CENTRAL_CALLBACK_PATH}` },
    { name: 'TITAN_CENTRAL_BROWSER_CLIENT_ID', value: central.clientId },
    { name: 'TITAN_CENTRAL_BROWSER_CLIENT_SECRET', value: central.clientSecret, secret: true },
  );
  for (const p of plan.products) if (PRODUCTS[p.product].launcherVar) c.push({ name: PRODUCTS[p.product].launcherVar, value: p.origin });
  c.push({ comment: `Global logout stays off until each product has a session loader. Registered landing: ${plan.centralOrigin}${CENTRAL_SIGNED_OUT_PATH}` });
  const files = [{ file: 'central.env', lines: c }];

  for (const p of plan.products) {
    const app = credentials[`product:${p.product}`] ?? {};
    const svc = credentials[`service:${p.product}`] ?? {};
    const lines = [
      { comment: `${p.label}: Titan Central sign-in settings. Put these in the ${p.label} server's secret store, never in Git.` },
      { name: 'TITAN_CENTRAL_ORIGIN', value: plan.centralOrigin },
      { name: 'TITAN_OIDC_ISSUER', value: issuer },
      { name: 'TITAN_OIDC_JWKS_URI', value: jwks },
      { name: 'TITAN_OIDC_CLIENT_ID', value: app.clientId },
      { name: 'TITAN_OIDC_CLIENT_SECRET', value: app.clientSecret, secret: true },
      { name: 'TITAN_OIDC_REDIRECT_URI', value: p.redirectUris[0] },
      { name: 'TITAN_OIDC_POST_LOGOUT_REDIRECT_URI', value: p.postLogoutRedirectUris[0] },
      { name: 'TITAN_OIDC_RESOURCE', value: userAudience(p.product) },
      { name: 'TITAN_OIDC_SCOPES', value: 'openid profile email' },
      { comment: 'Server-to-server calls to Central (client credentials grant).' },
      { name: 'TITAN_SERVICE_TOKEN_URL', value: tokenUrl },
      { name: 'TITAN_SERVICE_CLIENT_ID', value: svc.clientId },
      { name: 'TITAN_SERVICE_CLIENT_SECRET', value: svc.clientSecret, secret: true },
      { name: 'TITAN_SERVICE_RESOURCE', value: serviceAudience(p.product) },
    ];
    if (p.product === 'supercharged') {
      lines.push(
        { comment: 'Supercharged reads these names (server/infrastructure/central-sso/config.ts). Leave CENTRAL_SSO_ENABLED off until a staging sign-in passes.' },
        { name: 'CENTRAL_SSO_ENABLED', value: 'false' },
        { name: 'CENTRAL_OIDC_ISSUER', value: issuer },
        { name: 'CENTRAL_OIDC_CLIENT_ID', value: app.clientId },
        { name: 'CENTRAL_OIDC_CLIENT_SECRET', value: app.clientSecret, secret: true },
        { name: 'CENTRAL_OIDC_REDIRECT_URI', value: p.redirectUris[0] },
        { comment: 'Supercharged checks this value against the ID token aud claim. In Logto an ID token aud is the client ID.' },
        { name: 'TITAN_DESK_AUDIENCE', value: app.clientId },
        { name: 'CENTRAL_API_BASE_URL', value: plan.centralOrigin },
        { name: 'CENTRAL_SERVICE_CLIENT_ID', value: svc.clientId },
        { name: 'CENTRAL_SERVICE_CLIENT_SECRET', value: svc.clientSecret, secret: true },
        { comment: 'Open decision: which verified claim carries the company. See docs/CONNECT_YOUR_APPS.md.' },
        { comment: 'CENTRAL_COMPANY_CLAIM=' },
      );
    }
    files.push({ file: `${p.product}.env`, lines });
  }
  return files;
}

function parseExisting(text) {
  const out = new Map();
  for (const raw of text.split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(raw.trim());
    if (!m) continue;
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).replace(/\\(["\\$`])/g, '$1');
    out.set(m[1], v);
  }
  return out;
}

export function renderEnvFile(lines, previous = new Map()) {
  const out = [];
  const missing = [];
  for (const l of lines) {
    if (l.comment) { out.push(`# ${l.comment}`); continue; }
    let value = l.value;
    if (value === undefined && previous.get(l.name)) value = previous.get(l.name);
    if (value === undefined) {
      if (l.secret) { out.push(`# ${SECRET_NOTE}`); missing.push(l.name); }
      out.push(`${l.name}=`);
      continue;
    }
    out.push(line(l.name, value));
  }
  return { text: `${out.join('\n')}\n`, missing };
}

/** Writes every file into outDir. Returns [{path, missingSecrets}]. */
export async function writeEnvFiles(outDir, files) {
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await chmod(outDir, 0o700);
  const written = [];
  for (const f of files) {
    const path = join(outDir, f.file);
    let previous = new Map();
    try { previous = parseExisting(await readFile(path, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const { text, missing } = renderEnvFile(f.lines, previous);
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
    written.push({ path, missingSecrets: missing });
  }
  return written;
}
