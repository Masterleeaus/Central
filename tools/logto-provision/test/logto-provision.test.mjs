import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildPlan, describePlan, PlanError, userAudience, serviceAudience } from '../plan.mjs';
import { LogtoAdmin } from '../logto-admin.mjs';
import { reconcile, ProvisionError } from '../provision.mjs';
import { buildEnvFiles, renderEnvFile } from '../env-files.mjs';
import { main, parseArgs, parseEnvFile, managementSettings, DEFAULT_MANAGEMENT_RESOURCE } from '../cli.mjs';
import { createFakeLogto } from './fake-logto.mjs';

const EXAMPLE = fileURLToPath(new URL('../../../deploy/logto-provision.example.json', import.meta.url));
const config = () => ({
  centralOrigin: 'https://central.titanzero.io',
  products: {
    sorted: { origin: 'https://field.titanzero.io' },
    supercharged: { origin: 'https://desk.titanzero.io' },
    lms: { origin: 'https://academy.titanzero.io' },
    scheduled: { origin: 'https://scheduled.titanzero.io' },
  },
});
const adminFor = fake => new LogtoAdmin({ origin: fake.origin, accessToken: async () => 'management-token-value', fetcher: fake.fetcher });

test('plan uses the Central callback contracts and one audience per product', () => {
  const plan = buildPlan(config());
  const central = plan.applications.find(a => a.key === 'central');
  assert.deepEqual(central.redirectUris, ['https://central.titanzero.io/auth/central/callback']);
  const supercharged = plan.applications.find(a => a.key === 'product:supercharged');
  assert.deepEqual(supercharged.redirectUris, ['https://desk.titanzero.io/auth/titan/desk/callback']);
  assert.deepEqual(supercharged.postLogoutRedirectUris, ['https://desk.titanzero.io/']);
  assert.equal(plan.applications.find(a => a.key === 'product:sorted').redirectUris[0], 'https://field.titanzero.io/auth/titan/field/callback');
  assert.equal(plan.applications.find(a => a.key === 'product:lms').redirectUris[0], 'https://academy.titanzero.io/auth/titan/academy/callback');
  assert.equal(plan.applications.find(a => a.key === 'product:scheduled').redirectUris[0], 'https://scheduled.titanzero.io/auth/titan/scheduled/callback');
  const indicators = plan.resources.map(r => r.indicator);
  assert.equal(new Set(indicators).size, indicators.length);
  assert.ok(indicators.includes(serviceAudience('supercharged')) && serviceAudience('supercharged') === 'urn:titan-central:product:supercharged');
  assert.ok(indicators.includes(userAudience('sorted')));
  assert.equal(plan.applications.filter(a => a.type === 'MachineToMachine').length, 4);
  assert.match(describePlan(plan), /auth\/titan\/desk\/callback/);
});

test('the example config builds a plan', async () => {
  const plan = buildPlan(JSON.parse(await readFile(EXAMPLE, 'utf8')));
  assert.equal(plan.products.length, 4);
});

test('plan refuses placeholders, non-HTTPS, paths, shared origins and a partial legacy trio', () => {
  const bad = [
    c => { c.centralOrigin = 'REPLACE_ME'; },
    c => { c.centralOrigin = 'http://central.titanzero.io'; },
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
  assert.equal(buildPlan({ centralOrigin: 'https://central.titanzero.io' }).applications.length, 1);
  const plan = buildPlan({ centralOrigin: 'https://central.titanzero.io', products: { scheduled: { origin: 'https://scheduled.titanzero.io' } } });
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
  for (const role of fake.state.roles) assert.equal(fake.state.roleScopes.get(role.id).size, 1);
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
  const { credentials } = await reconcile({ plan: buildPlan({ centralOrigin: 'https://central.titanzero.io' }), admin: adminFor(fake), apply: true });
  assert.match(credentials.central.clientSecret, /^extra-secret-for-/);
});

test('duplicate markers and wrong types stop the run', async () => {
  const fake = createFakeLogto();
  const plan = buildPlan({ centralOrigin: 'https://central.titanzero.io' });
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
  assert.match(central, /^TITAN_PRODUCT_TRUSTED_ORIGINS=https:\/\/field\.titanzero\.io,https:\/\/desk\.titanzero\.io,https:\/\/academy\.titanzero\.io,https:\/\/scheduled\.titanzero\.io$/m);
  assert.match(central, /^TITAN_CENTRAL_BROWSER_REDIRECT_URI=https:\/\/central\.titanzero\.io\/auth\/central\/callback$/m);
  assert.match(central, /^TITAN_CENTRAL_BROWSER_CLIENT_SECRET=s-central$/m);
  assert.doesNotMatch(central, /^TITAN_CENTRAL_BROWSER_ENABLED=1/m);

  const deskLines = files.find(f => f.file === 'supercharged.env').lines;
  const fresh = renderEnvFile(deskLines);
  assert.deepEqual(fresh.missing, ['TITAN_OIDC_CLIENT_SECRET', 'CENTRAL_OIDC_CLIENT_SECRET']);
  assert.match(fresh.text, /^CENTRAL_OIDC_REDIRECT_URI=https:\/\/desk\.titanzero\.io\/auth\/titan\/desk\/callback$/m);
  assert.match(fresh.text, /^TITAN_DESK_AUDIENCE=appdesk00001$/m);
  assert.match(fresh.text, /^CENTRAL_SSO_ENABLED=false$/m);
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
    for (const f of ['central.env', 'sorted.env', 'supercharged.env', 'lms.env', 'scheduled.env']) {
      assert.equal((await stat(join(outDir, f))).mode & 0o777, 0o600);
    }
    const desk = await readFile(join(outDir, 'supercharged.env'), 'utf8');
    assert.match(desk, /^TITAN_OIDC_CLIENT_SECRET=secret-for-app/m);
    // Re-running keeps the saved secrets even though Logto no longer returns them.
    const again = await main(['--config', EXAMPLE, '--env-file', envFile, '--apply', '--out-dir', outDir], { env: {}, out: () => {}, fetcher: fake.fetcher });
    assert.equal(again, 0);
    assert.equal(await readFile(join(outDir, 'supercharged.env'), 'utf8'), desk);
    assert.equal(await main(['--config', EXAMPLE, '--env-file', envFile, '--check'], { env: {}, out: () => {}, fetcher: fake.fetcher }), 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
