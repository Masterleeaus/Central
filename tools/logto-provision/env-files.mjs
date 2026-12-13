/** Builds and writes the settings files the provisioning run hands to Central and to each product.
 *
 * Files are written root-only (directory 0700, files 0600). A Logto secret is only known when this run created
 * the application. When an application already existed, the secret line keeps the value from the previous
 * file, or is left empty with a note to create a new secret in the Logto console.
 *
 * The session revocation route secret for each product is generated here, at run time, on the server
 * (32 random bytes, hex). It is written to the product's file and to outbox-worker.env under one variable
 * name each, and a later run keeps the saved value. The company hand-back secret for each product is made the same
 * way and written to central.env and to the product's file. No secret is ever read from or written to the repository.
 */
import { mkdir, readFile, writeFile, chmod, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { PRODUCTS, LEGACY_TRIO, CENTRAL_CALLBACK_PATH, CENTRAL_SIGNED_OUT_PATH, userAudience, serviceAudience } from './plan.mjs';
import { PRODUCT_CENTRAL_ENDPOINTS, sessionRevokedConsumer } from '../../packages/control-plane/dist/index.js';
import { handbackSecretEnv, HANDBACK_ENABLED_ENV, HANDBACK_PARAM } from '../../apps/control-api/src/company-handback.mjs';

/** Name of the outbox worker variable holding a product's session_revoked route secret. */
export const revocationSecretVar = product => `TITAN_OUTBOX_SECRET_SESSION_REVOKED_${product.toUpperCase()}`;
/** A fresh run-time secret: 32 random bytes as 64 hex characters. */
export const generateSecret = () => randomBytes(32).toString('hex');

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
  for (const p of plan.products) if (PRODUCTS[p.product].audienceVar) c.push({ name: PRODUCTS[p.product].audienceVar, value: userAudience(p.product) });
  if (trioOn) for (const p of LEGACY_TRIO) c.push({ name: PRODUCTS[p].originVar, value: has(p).origin });
  for (const p of plan.products) if (!LEGACY_TRIO.includes(p.product)) c.push({ name: PRODUCTS[p.product].originVar, value: p.origin });
  if (plan.products.length) c.push({ name: 'TITAN_PRODUCT_TRUSTED_ORIGINS', value: plan.products.map(p => p.origin).join(',') });
  c.push(
    { comment: 'Central sign-in and launcher. Turn on with TITAN_CENTRAL_BROWSER_ENABLED=1 only after deploy/GO_LIVE.md step 5.' },
    { name: 'TITAN_CENTRAL_BROWSER_ORIGIN', value: plan.centralOrigin },
    { name: 'TITAN_CENTRAL_BROWSER_REDIRECT_URI', value: `${plan.centralOrigin}${CENTRAL_CALLBACK_PATH}` },
    { name: 'TITAN_CENTRAL_BROWSER_CLIENT_ID', value: central.clientId },
    { name: 'TITAN_CENTRAL_BROWSER_CLIENT_SECRET', value: central.clientSecret, secret: true },
  );
  for (const p of plan.products) if (PRODUCTS[p.product].launcherVar) c.push({ name: PRODUCTS[p.product].launcherVar, value: p.origin });
  const canonical = plan.products.filter(p => ['scheduled', 'synced', 'solo'].includes(p.product)).map(p => p.product);
  if (canonical.length) {
    c.push(
      { comment: 'Scheduled, Synced and Solo plans write entitlements only when listed here, after migrations 0039 and 0045.' },
      { comment: `TITAN_BILLING_CANONICAL_GRANTS=${canonical.join(',')}` },
    );
  }
  c.push(
    { comment: `Company hand-back (docs/CONNECT_YOUR_APPS.md): a person with several companies comes back to the product with a signed choice.` },
    { comment: `Turn on with ${HANDBACK_ENABLED_ENV}=1 once the product verifies the ${HANDBACK_PARAM} token. Each product holds the same value as TITAN_CENTRAL_HANDBACK_SECRET.` },
    { comment: `${HANDBACK_ENABLED_ENV}=1` },
  );
  for (const p of plan.products) c.push({ name: handbackSecretEnv(p.product), generateKey: `handback:${p.product}`, secret: true });
  c.push({ comment: `Global logout stays off until each product has a session loader. Registered landing: ${plan.centralOrigin}${CENTRAL_SIGNED_OUT_PATH}` });
  const files = [{ file: 'central.env', lines: c }];

  const outbox = [
    { comment: 'Titan Central outbox worker: add these to /etc/titan-central/outbox-worker.env.' },
    { comment: 'One session_revoked route secret per product, generated on this server. The same value is in that product\'s file.' },
  ];
  for (const p of plan.products) outbox.push({ name: revocationSecretVar(p.product), generateKey: `revocation:${p.product}`, secret: true });
  outbox.push(
    { comment: 'TITAN_OUTBOX_ROUTES needs one route per product per company. Generate them with the route command, for example:' },
    { comment: 'node tools/outbox-routes/cli.mjs --env-file /etc/titan-central/central.env --routes-file /etc/titan-central/outbox-worker.env --company <company id>' },
    { comment: 'It prints TITAN_OUTBOX_FAN_OUT=1 too when one company has more than one product. Each route looks like this:' },
  );
  for (const p of plan.products) {
    const path = PRODUCT_CENTRAL_ENDPOINTS[p.product].sessionRevocationPath;
    if (!path) { outbox.push({ comment: `${p.label}: no inbound session revocation path published yet, so no route.` }); continue; }
    outbox.push({ comment: `{"consumer":"${sessionRevokedConsumer(p.product, '<company id>')}","organisationId":"<company id>","eventTypes":["session_revoked"],"url":"${p.origin}${path}","secretEnv":"${revocationSecretVar(p.product)}"}` });
  }
  if (plan.products.length) files.push({ file: 'outbox-worker.env', lines: outbox });

  for (const p of plan.products) {
    const app = credentials[`product:${p.product}`] ?? {};
    const svc = credentials[`service:${p.product}`] ?? {};
    const lines = [
      { comment: `${p.label}: Titan Central sign-in settings. Put these in the ${p.label} server's secret store, never in Git.` },
      { name: 'TITAN_PRODUCT_ID', value: p.product },
      { name: 'TITAN_CENTRAL_ORIGIN', value: plan.centralOrigin },
      { name: 'TITAN_CENTRAL_API_BASE', value: plan.centralOrigin },
      { name: 'TITAN_OIDC_ISSUER', value: issuer },
      { name: 'TITAN_OIDC_JWKS_URI', value: jwks },
      { name: 'TITAN_OIDC_AUDIENCE', value: userAudience(p.product) },
      { name: 'TITAN_OIDC_CLIENT_ID', value: app.clientId },
      { name: 'TITAN_OIDC_CLIENT_SECRET', value: app.clientSecret, secret: true },
      { name: 'TITAN_OIDC_REDIRECT_URI', value: p.redirectUris[0] },
      { name: 'TITAN_OIDC_POST_LOGOUT_REDIRECT_URI', value: p.postLogoutRedirectUris[0] },
      { comment: `Also registered after logout: ${p.postLogoutRedirectUris.slice(1).join(', ')}` },
      { name: 'TITAN_OIDC_RESOURCE', value: userAudience(p.product) },
      { name: 'TITAN_OIDC_SCOPES', value: 'openid profile email' },
      { comment: 'Server-to-server calls to Central (client credentials grant).' },
      { name: 'TITAN_SERVICE_TOKEN_URL', value: tokenUrl },
      { name: 'TITAN_SERVICE_CLIENT_ID', value: svc.clientId },
      { name: 'TITAN_SERVICE_CLIENT_SECRET', value: svc.clientSecret, secret: true },
      { name: 'TITAN_SERVICE_RESOURCE', value: serviceAudience(p.product) },
      { comment: 'Session revocation (docs/EVENTS.md): signed session_revoked events from Central for this application id.' },
      { name: 'TITAN_SESSION_REVOCATION_APPLICATION_ID', value: p.appId },
      { name: 'TITAN_SESSION_REVOCATION_SECRET', generateKey: `revocation:${p.product}`, secret: true },
      { comment: `Central's outbox worker holds the same value as ${revocationSecretVar(p.product)}.` },
      { comment: `Inbound path Central sends to: ${PRODUCT_CENTRAL_ENDPOINTS[p.product].sessionRevocationPath ?? 'not published yet'}` },
      { comment: `Company hand-back: verify the ${HANDBACK_PARAM} token on ${PRODUCT_CENTRAL_ENDPOINTS[p.product].companyHandbackPath} with this key (docs/CONNECT_YOUR_APPS.md).` },
      { name: 'TITAN_CENTRAL_HANDBACK_SECRET', generateKey: `handback:${p.product}`, secret: true },
      { comment: 'Account links (docs/LINKING.md): generate an Ed25519 key pair on this server and keep the private key here.' },
      { comment: `Give Central only the public key, in TITAN_LINK_KEYS_FILE under "${p.appId}". Central never holds the private key.` },
      { name: 'TITAN_LINK_ASSERTION_APPLICATION_ID', value: p.appId },
      { comment: 'TITAN_LINK_ASSERTION_PRIVATE_KEY_FILE=<path to the private key file on this server, chmod 600>' },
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

/** generated: generateKey -> value, resolved by writeEnvFiles so one secret has one value in every file. */
export function renderEnvFile(lines, previous = new Map(), generated = new Map()) {
  const out = [];
  const missing = [];
  for (const l of lines) {
    if (l.comment) { out.push(`# ${l.comment}`); continue; }
    let value = l.generateKey ? (previous.get(l.name) || generated.get(l.generateKey) || generateSecret()) : l.value;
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
  const previousByFile = new Map();
  for (const f of files) {
    let previous = new Map();
    try { previous = parseExisting(await readFile(join(outDir, f.file), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    previousByFile.set(f.file, previous);
  }
  // A generated secret keeps any value already saved in one of the files, so a re-run changes nothing.
  const generated = new Map();
  for (const f of files) for (const l of f.lines) {
    const saved = l.generateKey && previousByFile.get(f.file).get(l.name);
    if (saved && !generated.has(l.generateKey)) generated.set(l.generateKey, saved);
  }
  for (const f of files) for (const l of f.lines) if (l.generateKey && !generated.has(l.generateKey)) generated.set(l.generateKey, generateSecret());
  const written = [];
  for (const f of files) {
    const path = join(outDir, f.file);
    const previous = previousByFile.get(f.file);
    const { text, missing } = renderEnvFile(f.lines, previous, generated);
    const tmp = `${path}.tmp-${process.pid}`;
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, path);
    written.push({ path, missingSecrets: missing });
  }
  return written;
}
