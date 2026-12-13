import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSessionRevokedRoutes, productOrigins } from '../routes.mjs';
import { main } from '../cli.mjs';
import { readRouteConfig } from '../../../apps/control-api/src/outbox-worker.mjs';
import { PRODUCT_CENTRAL_ENDPOINTS, sessionRevokedRoute } from '../../../packages/control-plane/dist/index.js';

const A = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const B = '1c0f5d2b-3e40-4b6c-9d7e-8f90ab1c2d3e';
const ORIGINS = {
  TITAN_FIELD_ORIGIN: 'https://app.sortedat.work', TITAN_DESK_ORIGIN: 'https://app.superchargedat.work', TITAN_ACADEMY_ORIGIN: 'https://app.skilledat.work',
  TITAN_SCHEDULED_ORIGIN: 'https://app.scheduledat.work',
};
const ENV = { ...ORIGINS, TITAN_PRODUCT_TRUSTED_ORIGINS: Object.values(ORIGINS).join(',') };
const SECRETS = Object.fromEntries(['SORTED', 'LMS', 'SCHEDULED'].map(p => [`TITAN_OUTBOX_SECRET_SESSION_REVOKED_${p}`, 'a'.repeat(64)]));

test('Central records each product inbound revocation path, confirmed from the product code or pending', () => {
  assert.equal(PRODUCT_CENTRAL_ENDPOINTS.scheduled.sessionRevocationPath, '/api/central/events');
  assert.equal(PRODUCT_CENTRAL_ENDPOINTS.sorted.sessionRevocationPath, '/api/integrations/central/session-revoked');
  assert.equal(PRODUCT_CENTRAL_ENDPOINTS.lms.sessionRevocationPath, '/api/titan/central/outbox');
  for (const p of ['supercharged', 'synced', 'solo']) {
    assert.equal(PRODUCT_CENTRAL_ENDPOINTS[p].sessionRevocationPath, null);
    assert.equal(PRODUCT_CENTRAL_ENDPOINTS[p].sessionRevocationStatus, 'pending');
  }
  assert.equal(PRODUCT_CENTRAL_ENDPOINTS.scheduled.companyHandbackPath, '/auth/titan/scheduled/start');
  assert.equal(PRODUCT_CENTRAL_ENDPOINTS.sorted.companyHandbackPath, '/auth/titan/field/start');
  assert.equal(PRODUCT_CENTRAL_ENDPOINTS.lms.companyHandbackPath, '/auth/titan/academy/start');
});

test('sessionRevokedRoute refuses a pending product, a bad origin or a bad company id', () => {
  assert.throws(() => sessionRevokedRoute('supercharged', 'https://app.superchargedat.work', A), /not published/);
  assert.throws(() => sessionRevokedRoute('scheduled', 'http://app.scheduledat.work', A), /HTTPS origin/);
  assert.throws(() => sessionRevokedRoute('scheduled', 'https://app.scheduledat.work/x', A), /HTTPS origin/);
  assert.throws(() => sessionRevokedRoute('scheduled', 'https://app.scheduledat.work', 'not-a-uuid'), /UUID/);
  assert.throws(() => sessionRevokedRoute('central', 'https://titanzero.pro', A), /unknown product/);
});

test('routes per company for every product with a confirmed path, valid for the outbox worker', () => {
  const result = buildSessionRevokedRoutes({ companies: [A, B], origins: productOrigins(ENV) });
  assert.equal(result.added, 6);
  assert.equal(result.fanOut, true);
  assert.deepEqual(result.skipped.map(s => s.product), ['supercharged']);
  const scheduledA = result.routes.find(r => r.consumer === `session-revoked-scheduled-${A}`);
  assert.deepEqual(scheduledA, { consumer: `session-revoked-scheduled-${A}`, organisationId: A, eventTypes: ['session_revoked'],
    url: 'https://app.scheduledat.work/api/central/events', secretEnv: 'TITAN_OUTBOX_SECRET_SESSION_REVOKED_SCHEDULED' });
  // The worker accepts every generated route (consumer names, URLs, secret names).
  const parsed = readRouteConfig({ TITAN_OUTBOX_ROUTES: JSON.stringify(result.routes), ...SECRETS });
  assert.equal(parsed.length, 6);
  assert.equal(new Set(parsed.map(r => r.consumer)).size, 6);
});

test('existing routes are kept; a re-run replaces its own routes instead of adding twice', () => {
  const other = { consumer: 'desk-inbox', organisationId: B, eventTypes: ['example'], url: 'https://x.example/in', secretEnv: 'TITAN_OUTBOX_SECRET_DESK' };
  const first = buildSessionRevokedRoutes({ companies: [A], products: ['scheduled'], origins: productOrigins(ENV), existing: [other] });
  assert.equal(first.fanOut, false);
  const again = buildSessionRevokedRoutes({ companies: [A], products: ['scheduled'], origins: productOrigins(ENV), existing: first.routes });
  assert.deepEqual(again.routes, first.routes);
  assert.deepEqual(again.routes[0], other);
});

test('bad input is refused', () => {
  const origins = productOrigins(ENV);
  assert.throws(() => buildSessionRevokedRoutes({ companies: [], origins }), /at least one/);
  assert.throws(() => buildSessionRevokedRoutes({ companies: ['x'], origins }), /UUID/);
  assert.throws(() => buildSessionRevokedRoutes({ companies: [A, A.toUpperCase()], origins }), /repeated/);
  assert.throws(() => buildSessionRevokedRoutes({ companies: [A], products: ['central'], origins }), /unknown product/);
  const solo = buildSessionRevokedRoutes({ companies: [A], products: ['solo', 'synced'], origins });
  assert.equal(solo.added, 0);
  assert.equal(solo.skipped.length, 2);
  assert.throws(() => productOrigins({ TITAN_SCHEDULED_ORIGIN: 'https://app.scheduledat.work' }), /TITAN_PRODUCT_TRUSTED_ORIGINS/);
});

test('the command prints the routes line and the fan-out switch, and no secret', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'outbox-routes-'));
  try {
    const central = join(dir, 'central.env');
    const worker = join(dir, 'outbox-worker.env');
    await writeFile(central, Object.entries(ENV).map(([k, v]) => `${k}=${v}`).join('\n') + '\nTITAN_CENTRAL_BROWSER_CLIENT_SECRET=topsecret\n');
    await writeFile(worker, 'TITAN_OUTBOX_ROUTES=[{"consumer":"REPLACE_ME","organisationId":"00000000-0000-4000-8000-000000000000","eventTypes":["REPLACE_ME"],"url":"https://REPLACE_ME/v1/outbox","secretEnv":"TITAN_OUTBOX_SECRET_REPLACE_ME"}]\n');
    const lines = [];
    assert.equal(await main(['--env-file', central, '--routes-file', worker, '--company', A, '--product', 'scheduled', '--product', 'sorted'], { out: s => lines.push(s), err: s => lines.push(s) }), 0);
    const text = lines.join('\n');
    assert.match(text, /^TITAN_OUTBOX_FAN_OUT=1$/m);
    const routes = JSON.parse(/^TITAN_OUTBOX_ROUTES=(.*)$/m.exec(text)[1]);
    assert.deepEqual(routes.map(r => r.consumer), [`session-revoked-scheduled-${A}`, `session-revoked-sorted-${A}`]);
    assert.doesNotMatch(text, /topsecret|REPLACE_ME/);
    const errors = [];
    assert.equal(await main(['--env-file', central, '--company', 'nope'], { out: () => {}, err: s => errors.push(s) }), 2);
    assert.match(errors[0], /company UUID/);
    assert.equal(await main(['--bogus'], { out: () => {}, err: () => {} }), 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
