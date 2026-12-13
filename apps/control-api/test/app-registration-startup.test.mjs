import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startCentralService } from '../src/server.mjs';

const BASE = {
  TITAN_CENTRAL_DATABASE_URL: 'postgres://unused.example.test/titan_central',
  TITAN_OIDC_ISSUER: 'https://issuer.example.test',
  TITAN_OIDC_JWKS_URI: 'https://issuer.example.test/jwks',
  TITAN_FIELD_AUDIENCE: 'aud-field', TITAN_DESK_AUDIENCE: 'aud-desk', TITAN_ACADEMY_AUDIENCE: 'aud-academy',
};
const ORIGINS = {
  TITAN_FIELD_ORIGIN: 'https://field.example.test', TITAN_DESK_ORIGIN: 'https://desk.example.test', TITAN_ACADEMY_ORIGIN: 'https://academy.example.test',
};
const OPERATOR = {
  TITAN_OPERATOR_ORGANISATION_ID: 'org_operator_1',
  TITAN_OPERATOR_ROLE_IDS: 'role_admin_1',
  TITAN_LOGTO_MANAGEMENT_ORIGIN: 'https://logto.example.test',
  TITAN_LOGTO_M2M_CLIENT_ID: 'm2m-client-1',
  TITAN_LOGTO_M2M_CLIENT_SECRET: 'm2m-secret-test-only',
  TITAN_LOGTO_MANAGEMENT_RESOURCE: 'https://logto.example.test/api',
  TITAN_LOGTO_MANAGEMENT_SCOPE: 'all',
  TITAN_PRODUCT_TRUSTED_ORIGINS: 'https://desk.example.test,https://field.example.test,https://academy.example.test',
};

class FakePool { async query() { return { rows: [] }; } async connect() { return { query: async () => ({ rows: [] }), release() {} }; } async end() {} }
const loadPg = async () => ({ Pool: FakePool });
const verifyToken = async () => { throw new Error('invalid token'); };
const fetcher = async () => ({ ok: false, status: 404, json: async () => ({}) });

function freePort() {
  return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

async function start(env) {
  const port = await freePort();
  return startCentralService({ env: { ...BASE, ...env, TITAN_CENTRAL_PORT: String(port) }, loadPg, fetcher, verifyToken, logger: () => {} });
}

test('operator plane on with a valid app mapping starts', async () => {
  const service = await start({ ...OPERATOR, ...ORIGINS });
  try { assert.ok(service.server.listening); } finally { await service.close(); }
});

test('operator plane on with two applications sharing an origin (redirect collision) fails startup', async () => {
  // The product registry already refuses a shared origin, so the failure may come from either check.
  await assert.rejects(
    start({ ...OPERATOR, ...ORIGINS, TITAN_DESK_ORIGIN: 'https://field.example.test' }),
    /duplicate_origin|application origins are invalid/,
  );
});

test('operator plane on with a bad app audience fails startup', async () => {
  await assert.rejects(
    start({ ...OPERATOR, ...ORIGINS, TITAN_DESK_AUDIENCE: 'aud-field' }),
    /application audiences must be distinct/,
  );
});

test('operator plane off: the app mapping is not checked, so a bad app mapping changes nothing', async () => {
  // A placeholder desk audience and no origins: the app mapping would refuse this, but with the operator plane off nothing checks it.
  const service = await start({ TITAN_DESK_AUDIENCE: 'REPLACE_ME' });
  try { assert.ok(service.server.listening); } finally { await service.close(); }
});
