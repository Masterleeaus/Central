import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, describePlan, PlanError, PRODUCTS, SERVICE_SCOPES, userAudience, serviceAudience } from '../plan.mjs';
import { LogtoAdmin } from '../logto-admin.mjs';
import { reconcile, ProvisionError } from '../provision.mjs';
import { buildEnvFiles, renderEnvFile, writeEnvFiles, revocationSecretVar, generateSecret } from '../env-files.mjs';
import { main, parseArgs, parseEnvFile, managementSettings, DEFAULT_MANAGEMENT_RESOURCE } from '../cli.mjs';
import { createFakeLogto } from './fake-logto.mjs';

const EXAMPLE = fileURLToPath(new URL('../../../deploy/logto-provision.example.json', import.meta.url));
const config = () => ({
  centralOrigin: 'https://titanzero.pro',
  products: {
    sorted: { origin: 'https://field.titanzero.io' },
    supercharged: { origin: 'https://desk.titanzero.io' },
    lms: { origin: 'https://academy.titanzero.io' },
    scheduled: { origin: 'https://app.scheduledat.work' },
  },
});
const adminFor = fake => new LogtoAdmin({ origin: fake.origin, accessToken: async () => 'management-token-value', fetcher: fake.fetcher });

test('plan uses the Central callback contracts and one audience per product', () => {
  const plan = buildPlan(config());
  const central = plan.applications.find(a => a.key === 'central');
  assert.deepEqual(central.redirectUris, ['https://titanzero.pro/auth/central/callback']);
  const supercharged = plan.applications.find(a => a.key === 'product:supercharged');
  assert.deepEqual(supercharged.redirectUris, ['https://desk.titanzero.io/auth/titan/desk/callback']);
  assert.deepEqual(supercharged.postLogoutRedirectUris, ['https://desk.titanzero.io/', 'https://desk.titanzero.io/auth/titan/desk/logout']);
  assert.equal(plan.applications.find(a => a.key === 'product:sorted').redirectUris[0], 'https://field.titanzero.io/auth/titan/field/callback');
  assert.equal(plan.applications.find(a => a.key === 'product:lms').redirectUris[0], 'https://academy.titanzero.io/auth/titan/academy/callback');
  assert.equal(plan.applications.find(a => a.key === 'product:scheduled').redirectUris[0], 'https://app.scheduledat.work/auth/titan/scheduled/callback');
  const indicators = plan.resources.map(r => r.indicator);
  assert.equal(new Set(indicators).size, indicators.length);
  assert.ok(indicators.includes(serviceAudience('supercharged')) && serviceAudience('supercharged') === 'urn:titan-central:product:supercharged');
  assert.ok(indicators.includes(userAudience('sorted')));
  assert.equal(plan.applications.filter(a => a.type === 'MachineToMachine').length, 4);
  assert.match(describePlan(plan), /auth\/titan\/desk\/callback/);
});

test('the example config builds a plan', async () => {
  const plan = buildPlan(JSON.parse(await readFile(EXAMPLE, 'utf8')));
  assert.equal(plan.products.length, 6);
  assert.deepEqual(plan.products.map(p => p.product), Object.keys(PRODUCTS));
  const synced = plan.applications.find(a => a.key === 'product:synced');
  assert.deepEqual(synced.redirectUris, ['https://app.syncedat.work/auth/titan/synced/callback']);
  assert.deepEqual(synced.postLogoutRedirectUris, ['https://app.syncedat.work/', 'https://app.syncedat.work/auth/titan/synced/logout']);
  assert.equal(plan.applications.find(a => a.key === 'product:solo').redirectUris[0], 'https://app.soloat.work/auth/titan/solo/callback');
  assert.equal(plan.applications.filter(a => a.type === 'MachineToMachine').length, 6);
  for (const r of plan.resources.filter(x => x.key.startsWith('service:'))) assert.deepEqual(r.scopes, ['service:call', 'config:read']);
});

test('the example config matches the M2M manifest audiences and scopes', async () => {
  const plan = buildPlan(JSON.parse(await readFile(EXAMPLE, 'utf8')));
  const m2m = JSON.parse(await readFile(fileURLToPath(new URL('../../../deploy/logto-m2m-clients.json', import.meta.url)), 'utf8')).products;
  assert.deepEqual(Object.keys(m2m).sort(), plan.products.map(p => p.product).sort());
  for (const p of plan.products) {
    const resource = plan.resources.find(r => r.key === `service:${p.product}`);
    assert.equal(resource.indicator, m2m[p.product].audience, p.product);
    for (const scope of m2m[p.product].scopes) assert.ok(resource.scopes.includes(scope), `${p.product} ${scope}`);
  }
});

test('plan refuses placeholders, non-HTTPS, paths, shared origins and a partial legacy trio', () => {
  const bad = [
    c => { c.centralOrigin = 'REPLACE_ME'; },
    c => { c.centralOrigin = 'http://titanzero.pro'; },
    c => { c.products.sorted.origin = 'https://field.titanzero.io/app'; },
    c => { c.products.sorted.origin = 'https://127.0.0.1'; },
    c => { c.products.sorted.origin = 'https://x.github.io'; },
    c => { c.products.lms.origin = 'https://field.titanzero.io'; },
    c => { delete c.products.lms; },
    c => { c.products.unknown = { origin: 'https://u.titanzero.io' }; },
    c => { c.products.sorted.extraRedirectUris = ['https://evil.example/cb']; },
    c => { c.products.sorted.extraRedirectUris = ['https://field.titanzero.io/cb?x=1']; },
  ];
  for (const change of bad) { const c = config(); change(c); assert.throws(() => buildPlan(c), PlanError); }
});

test('Scheduled alone, or Central alone, is a valid plan', () => {
  assert.equal(buildPlan({ centralOrigin: 'https://titanzero.pro' }).applications.length, 1);
  const plan = buildPlan({ centralOrigin: 'https://titanzero.pro', products: { scheduled: { origin: 'https://app.scheduledat.work' } } });
  assert.equal(plan.products.length, 1);
});

test('extra redirect URIs on the product origin are kept', () => {
  const c = config(); c.products.supercharged.extraRedirectUris = ['https://desk.titanzero.io/auth/central/callback'];
  const app = buildPlan(c).applications.find(a => a.key === 'product:supercharged');
  assert.deepEqual(app.redirectUris, ['https://desk.titanzero.io/auth/titan/desk/callback', 'https://desk.titanzero.io/auth/central/callback']);
});

test('check mode reads only and reports everything missing', async () => {
  const fake = createFakeLogto();
  const { report, credentials } = await reconcile({ plan: buildPlan(config()), admin: adminFor(fake), apply: false });
  assert.ok(fake.state.calls.every(c => c.startsWith('GET ')));
  assert.ok(report.length > 0 && report.every(r => r.status === 'missing'));
  assert.deepEqual(credentials, {});
});

test('apply creates everything, wires roles and scopes, and a second run changes nothing', async () => {
  const fake = createFakeLogto();
  const plan = buildPlan(config());
  const first = await reconcile({ plan, admin: adminFor(fake), apply: true });
  assert.equal(fake.state.applications.length, 9);
  assert.equal(fake.state.resources.length, 8);
  assert.equal(fake.state.roles.length, 4);
  for (const role of fake.state.roles) assert.equal(fake.state.roleScopes.get(role.id).size, SERVICE_SCOPES.length);
  for (const app of fake.state.applications.filter(a => a.type === 'MachineToMachine')) assert.equal(fake.state.appRoles.get(app.id).size, 1);
  assert.match(first.credentials.central.clientSecret, /^secret-for-/);
  assert.ok(Object.values(first.credentials).every(c => c.clientId && c.clientSecret));
  assert.ok(first.report.every(r => !JSON.stringify(r).includes('secret-for-')));

  const callsBefore = fake.state.calls.length;
  const second = await reconcile({ plan, admin: adminFor(fake), apply: true });
  assert.ok(second.report.every(r => r.status === 'ok'));
  assert.ok(fake.state.calls.slice(callsBefore).every(c => c.startsWith('GET ')));
  assert.ok(Object.values(second.credentials).every(c => c.clientId && !c.clientSecret));
});

test('apply corrects drifted redirect URIs and check reports them', async () => {
  const fake = createFakeLogto();
  const plan = buildPlan(config());
  await reconcile({ plan, admin: adminFor(fake), apply: true });
  const app = fake.state.applications.find(a => a.customData.titanCentralKey === 'product:sorted');
  app.oidcClientMetadata = { redirectUris: ['https://field.titanzero.io/old'], postLogoutRedirectUris: [] };
  const checked = await reconcile({ plan, admin: adminFor(fake), apply: false });
  assert.equal(checked.report.find(r => r.name === 'SortedAt.Work').status, 'different');
  await reconcile({ plan, admin: adminFor(fake), apply: true });
  assert.deepEqual(app.oidcClientMetadata.redirectUris, ['https://field.titanzero.io/auth/titan/field/callback']);
});

test('a secret missing from the create response is requested separately', async () => {
  const fake = createFakeLogto({ omitSecretOnCreate: true });
  const { credentials } = await reconcile({ plan: buildPlan({ centralOrigin: 'https://titanzero.pro' }), admin: adminFor(fake), apply: true });
  assert.match(credentials.central.clientSecret, /^extra-secret-for-/);
});

test('duplicate markers and wrong types stop the run', async () => {
  const fake = createFakeLogto();
  const plan = buildPlan({ centralOrigin: 'https://titanzero.pro' });
  fake.state.applications.push({ id: 'appdup000001', type: 'Traditional', customData: { titanCentralKey: 'central' } }, { id: 'appdup000002', type: 'Traditional', customData: { titanCentralKey: 'central' } });
  await assert.rejects(reconcile({ plan, admin: adminFor(fake), apply: true }), ProvisionError);
  const other = createFakeLogto();
  other.state.applications.push({ id: 'appspa000001', type: 'SPA', customData: { titanCentralKey: 'central' } });
  await assert.rejects(reconcile({ plan, admin: adminFor(other), apply: true }), ProvisionError);
  const roles = createFakeLogto();
  roles.state.roles.push({ id: 'roluser00001', name: 'titan-sorted-service', type: 'User' });
  await assert.rejects(reconcile({ plan: buildPlan(config()), admin: adminFor(roles), apply: true }), ProvisionError);
});

test('admin errors never include response bodies', async () => {
  const admin = new LogtoAdmin({ origin: 'https://auth.example.test', accessToken: async () => 't', fetcher: async () => new Response('{"secret":"leak-me"}', { status: 500 }) });
  await assert.rejects(admin.listApplications(), e => e.message === 'GET /api/applications: Logto answered 500' && !e.message.includes('leak-me'));
  const admin2 = new LogtoAdmin({ origin: 'https://auth.example.test', accessToken: async () => 't', fetcher: async () => new Response('x', { status: 404 }) });
  await assert.rejects(admin2.listScopes('resabcdefgh12'), e => e.message === 'GET /api/resources/:id/scopes: Logto answered 404');
  assert.throws(() => new LogtoAdmin({ origin: 'http://auth.example.test', accessToken: async () => 't' }));
});

test('env files hold the right names, keep saved secrets and note unknown ones', () => {
  const plan = buildPlan(config());
  const credentials = { central: { clientId: 'appcentral01', clientSecret: 's-central' }, 'product:supercharged': { clientId: 'appdesk00001' }, 'service:supercharged': { clientId: 'appdesksvc01', clientSecret: 's-svc' } };
  const files = buildEnvFiles({ plan, credentials, logtoOrigin: 'https://auth.titanzero.io' });
  const central = renderEnvFile(files.find(f => f.file === 'central.env').lines).text;
  assert.match(central, /^TITAN_OIDC_ISSUER=https:\/\/auth\.titanzero\.io\/oidc$/m);
  assert.match(central, /^TITAN_DESK_AUDIENCE=urn:titan-central:app:supercharged$/m);
  assert.match(central, /^TITAN_FIELD_ORIGIN=https:\/\/field\.titanzero\.io$/m);
  assert.match(central, /^TITAN_PRODUCT_TRUSTED_ORIGINS=https:\/\/field\.titanzero\.io,https:\/\/desk\.titanzero\.io,https:\/\/academy\.titanzero\.io,https:\/\/app\.scheduledat\.work$/m);
  assert.match(central, /^TITAN_SCHEDULED_ORIGIN=https:\/\/app\.scheduledat\.work$/m);
  assert.match(central, /^TITAN_CENTRAL_SCHEDULED_ORIGIN=https:\/\/app\.scheduledat\.work$/m);
  assert.match(central, /^# TITAN_BILLING_CANONICAL_GRANTS=scheduled$/m);
  assert.match(central, /^TITAN_CENTRAL_BROWSER_REDIRECT_URI=https:\/\/titanzero\.pro\/auth\/central\/callback$/m);
  assert.match(central, /^TITAN_CENTRAL_BROWSER_CLIENT_SECRET=s-central$/m);
  assert.doesNotMatch(central, /^TITAN_CENTRAL_BROWSER_ENABLED=1/m);

  const deskLines = files.find(f => f.file === 'supercharged.env').lines;
  const fresh = renderEnvFile(deskLines);
  assert.deepEqual(fresh.missing, ['TITAN_OIDC_CLIENT_SECRET', 'CENTRAL_OIDC_CLIENT_SECRET']);
  assert.match(fresh.text, /^CENTRAL_OIDC_REDIRECT_URI=https:\/\/desk\.titanzero\.io\/auth\/titan\/desk\/callback$/m);
  assert.match(fresh.text, /^TITAN_DESK_AUDIENCE=appdesk00001$/m);
  assert.match(fresh.text, /^CENTRAL_SSO_ENABLED=false$/m);
  assert.match(fresh.text, /^TITAN_PRODUCT_ID=supercharged$/m);
  assert.match(fresh.text, /^TITAN_SESSION_REVOCATION_SECRET=[0-9a-f]{64}$/m);
  assert.match(fresh.text, /^TITAN_CENTRAL_API_BASE=https:\/\/titanzero\.pro$/m);
  assert.match(fresh.text, /^TITAN_OIDC_AUDIENCE=urn:titan-central:app:supercharged$/m);
  assert.match(fresh.text, /^TITAN_SESSION_REVOCATION_APPLICATION_ID=desk$/m);
  assert.match(fresh.text, /^TITAN_LINK_ASSERTION_APPLICATION_ID=desk$/m);
  assert.match(fresh.text, /^# Also registered after logout: https:\/\/desk\.titanzero\.io\/auth\/titan\/desk\/logout$/m);
  const kept = renderEnvFile(deskLines, new Map([['TITAN_OIDC_CLIENT_SECRET', 'saved'], ['CENTRAL_OIDC_CLIENT_SECRET', 'saved']]));
  assert.deepEqual(kept.missing, []);
  assert.match(kept.text, /^TITAN_OIDC_CLIENT_SECRET=saved$/m);
  assert.match(renderEnvFile([{ name: 'TITAN_OIDC_SCOPES', value: 'openid profile' }]).text, /^TITAN_OIDC_SCOPES="openid profile"$/m);
});

test('cli: plan mode is offline; arguments are checked', async () => {
  const lines = [];
  const code = await main(['--config', EXAMPLE], { out: l => lines.push(l), fetcher: async () => { throw new Error('network used'); } });
  assert.equal(code, 0);
  assert.match(lines.join('\n'), /Nothing was sent to Logto/);
  assert.throws(() => parseArgs([]), /--config/);
  assert.throws(() => parseArgs(['--config', 'x', '--apply']), /--out-dir/);
  assert.throws(() => parseArgs(['--config', 'x', '--check', '--apply']), /not both/);
  assert.throws(() => parseArgs(['--config', 'x', '--bogus']), /unknown option/);
});

test('cli: env file parsing and management defaults', () => {
  const env = parseEnvFile('# c\nTITAN_LOGTO_MANAGEMENT_ORIGIN=https://auth.titanzero.io\nTITAN_LOGTO_M2M_CLIENT_ID="abc"\nTITAN_LOGTO_M2M_CLIENT_SECRET=\'x y\'\nTITAN_LOGTO_MANAGEMENT_RESOURCE=REPLACE_ME\n');
  const s = managementSettings(env);
  assert.equal(s.clientId, 'abc');
  assert.equal(s.clientSecret, 'x y');
  assert.equal(s.resource, DEFAULT_MANAGEMENT_RESOURCE);
  assert.equal(s.scope, 'all');
  assert.throws(() => managementSettings({ TITAN_LOGTO_MANAGEMENT_ORIGIN: 'https://a.b' }), /TITAN_LOGTO_M2M_CLIENT_ID, TITAN_LOGTO_M2M_CLIENT_SECRET/);
});

test('cli: check then apply end to end against the fake, with root-only files and no secret in output', async () => {
  const fake = createFakeLogto({ origin: 'https://auth.titanzero.io' });
  const dir = await mkdtemp(join(tmpdir(), 'logto-provision-'));
  try {
    const envFile = join(dir, 'central.env');
    await writeFile(envFile, 'TITAN_LOGTO_MANAGEMENT_ORIGIN=https://auth.titanzero.io\nTITAN_LOGTO_M2M_CLIENT_ID=m2m-id\nTITAN_LOGTO_M2M_CLIENT_SECRET=m2m-secret-value\n');
    const out = [];
    const checked = await main(['--config', EXAMPLE, '--env-file', envFile, '--check'], { env: {}, out: l => out.push(l), fetcher: fake.fetcher });
    assert.equal(checked, 2);
    const outDir = join(dir, 'logto');
    const applied = await main(['--config', EXAMPLE, '--env-file', envFile, '--apply', '--out-dir', outDir], { env: {}, out: l => out.push(l), fetcher: fake.fetcher });
    assert.equal(applied, 0);
    assert.equal(fake.state.tokenRequests, 2);
    const printed = out.join('\n');
    assert.doesNotMatch(printed, /secret-for-|m2m-secret-value|management-token-value/);
    assert.equal((await stat(outDir)).mode & 0o777, 0o700);
    for (const f of ['central.env', 'outbox-worker.env', 'sorted.env', 'supercharged.env', 'lms.env', 'scheduled.env', 'synced.env', 'solo.env']) {
      assert.equal((await stat(join(outDir, f))).mode & 0o777, 0o600);
    }
    const desk = await readFile(join(outDir, 'supercharged.env'), 'utf8');
    assert.match(desk, /^TITAN_OIDC_CLIENT_SECRET=secret-for-app/m);
    const outbox = await readFile(join(outDir, 'outbox-worker.env'), 'utf8');
    const centralFile = await readFile(join(outDir, 'central.env'), 'utf8');
    for (const product of Object.keys(PRODUCTS)) {
      const own = await readFile(join(outDir, `${product}.env`), 'utf8');
      const secret = /^TITAN_SESSION_REVOCATION_SECRET=([0-9a-f]{64})$/m.exec(own)?.[1];
      assert.ok(secret, product);
      assert.match(outbox, new RegExp(`^${revocationSecretVar(product)}=${secret}$`, 'm'));
      assert.doesNotMatch(printed, new RegExp(secret));
      // The company hand-back key: one value in central.env and in the product's file, different from the route secret.
      const handback = /^TITAN_CENTRAL_HANDBACK_SECRET=([0-9a-f]{64})$/m.exec(own)?.[1];
      assert.ok(handback, product);
      assert.notEqual(handback, secret);
      assert.match(centralFile, new RegExp(`^TITAN_CENTRAL_HANDBACK_SECRET_${product.toUpperCase()}=${handback}$`, 'm'));
      assert.doesNotMatch(printed, new RegExp(handback));
    }
    // Real inbound paths for the products that published one, with worker-valid consumer names.
    assert.match(outbox, /"consumer":"session-revoked-scheduled-<company id>".*"url":"https:\/\/[^"]+\/api\/central\/events"/);
    assert.match(outbox, /"url":"https:\/\/[^"]+\/api\/integrations\/central\/session-revoked"/);
    assert.match(outbox, /"url":"https:\/\/[^"]+\/api\/titan\/central\/outbox"/);
    assert.match(outbox, /^# SuperchargedAt\.Work: no inbound session revocation path published yet, so no route\.$/m);
    // Re-running keeps the saved secrets even though Logto no longer returns them.
    const again = await main(['--config', EXAMPLE, '--env-file', envFile, '--apply', '--out-dir', outDir], { env: {}, out: () => {}, fetcher: fake.fetcher });
    assert.equal(again, 0);
    assert.equal(await readFile(join(outDir, 'supercharged.env'), 'utf8'), desk);
    assert.equal(await readFile(join(outDir, 'outbox-worker.env'), 'utf8'), outbox);
    assert.equal(await main(['--config', EXAMPLE, '--env-file', envFile, '--check'], { env: {}, out: () => {}, fetcher: fake.fetcher }), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('generated route secrets are random, shared between files, and kept from a saved file', async () => {
  assert.match(generateSecret(), /^[0-9a-f]{64}$/);
  assert.notEqual(generateSecret(), generateSecret());
  const plan = buildPlan({ centralOrigin: 'https://titanzero.pro', products: { synced: { origin: 'https://app.syncedat.work' } } });
  const files = buildEnvFiles({ plan, credentials: {}, logtoOrigin: 'https://auth.titanzero.io' });
  assert.deepEqual(files.map(f => f.file), ['central.env', 'outbox-worker.env', 'synced.env']);
  const central = renderEnvFile(files[0].lines).text;
  assert.match(central, /^TITAN_SYNCED_ORIGIN=https:\/\/app\.syncedat\.work$/m);
  assert.match(central, /^TITAN_CENTRAL_SYNCED_ORIGIN=https:\/\/app\.syncedat\.work$/m);
  // Central reads the Synced audience only when Synced is also listed in TITAN_BILLING_CANONICAL_GRANTS.
  assert.match(central, /^TITAN_SYNCED_AUDIENCE=urn:titan-central:app:synced$/m);
  assert.match(central, /^# TITAN_BILLING_CANONICAL_GRANTS=synced$/m);
  assert.match(central, /^# TITAN_CENTRAL_HANDBACK_ENABLED=1$/m);
  // Synced has no inbound revocation path yet, so the outbox file shows no route for it.
  const outboxText = renderEnvFile(files[1].lines).text;
  assert.match(outboxText, /^# SyncedAt\.Work: no inbound session revocation path published yet, so no route\.$/m);
  assert.doesNotMatch(outboxText, /session-revoked:/);
  const dir = await mkdtemp(join(tmpdir(), 'logto-env-'));
  try {
    // A secret saved only in the product file is reused for the outbox file too.
    await writeFile(join(dir, 'synced.env'), `TITAN_SESSION_REVOCATION_SECRET=${'a'.repeat(64)}\n`, { mode: 0o600 });
    await writeEnvFiles(dir, files);
    assert.match(await readFile(join(dir, 'outbox-worker.env'), 'utf8'), new RegExp(`^TITAN_OUTBOX_SECRET_SESSION_REVOKED_SYNCED=${'a'.repeat(64)}$`, 'm'));
    assert.match(await readFile(join(dir, 'synced.env'), 'utf8'), new RegExp(`^TITAN_SESSION_REVOCATION_SECRET=${'a'.repeat(64)}$`, 'm'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('an unknown or inherited product key is refused', () => {
  for (const key of ['frontdesk', 'constructor', 'toString']) {
    assert.throws(() => buildPlan({ centralOrigin: 'https://titanzero.pro', products: { [key]: { origin: 'https://x.titanzero.io' } } }), PlanError);
  }
});
