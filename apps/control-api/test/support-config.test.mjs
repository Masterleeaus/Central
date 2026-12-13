/** Support console configuration and mounting (issue #39). Fixture IDs and keys only; no owner values are used here. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createCentralHandler } from '../src/app.mjs';
import { readSupportConfig, createOperatorPlane, SUPPORT_ROLE_IDS_VARIABLE, SUPPORT_GRANT_KEY_VARIABLE } from '../src/operator-config.mjs';
import { createMetrics } from '../src/metrics.mjs';

const ROLES = 'role_support_fixture_one,role_support_fixture_two';
const KEY = 'fixture-support-grant-key-0123456789-ABCDEFG';
const SECRET_MARK = 'fixture-support-grant-key';
const ORIGINS = { field: 'https://field.example.test', desk: 'https://desk.example.test', academy: 'https://academy.example.test' };
const AUDIENCES = { field: 'aud-field', desk: 'aud-desk', academy: 'aud-academy' };

const OPERATOR = {
  TITAN_OPERATOR_ORGANISATION_ID: 'org_operator_fixture',
  TITAN_OPERATOR_ROLE_IDS: 'role_operator_fixture',
};
const LOGTO = {
  TITAN_LOGTO_MANAGEMENT_ORIGIN: 'https://auth.example.test',
  TITAN_LOGTO_M2M_CLIENT_ID: 'm2m-client-fixture',
  TITAN_LOGTO_M2M_CLIENT_SECRET: 'fixture-m2m-secret-not-real',
  TITAN_LOGTO_MANAGEMENT_RESOURCE: 'https://auth.example.test/api',
  TITAN_LOGTO_MANAGEMENT_SCOPE: 'all',
  TITAN_FIELD_ORIGIN: ORIGINS.field, TITAN_DESK_ORIGIN: ORIGINS.desk, TITAN_ACADEMY_ORIGIN: ORIGINS.academy,
  TITAN_PRODUCT_TRUSTED_ORIGINS: `${ORIGINS.field},${ORIGINS.desk},${ORIGINS.academy}`,
};
const SUPPORT = { [SUPPORT_ROLE_IDS_VARIABLE]: ROLES, [SUPPORT_GRANT_KEY_VARIABLE]: KEY };
const FULL = { ...LOGTO, ...OPERATOR, ...SUPPORT };
const noFetch = async () => { throw new Error('no network in tests'); };
const plane = (env, pool = { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) }) =>
  createOperatorPlane({ env, verifyToken: async () => ({ logtoSubject: 'usr_fixture' }), metrics: createMetrics(), fetcher: noFetch, pool });

test('support config is off when neither variable is set', () => {
  assert.equal(readSupportConfig({ ...OPERATOR }), null);
  assert.equal(readSupportConfig({ ...OPERATOR, [SUPPORT_ROLE_IDS_VARIABLE]: '', [SUPPORT_GRANT_KEY_VARIABLE]: '' }), null);
});

test('support config reads role IDs and the key when both are set', () => {
  const config = readSupportConfig(SUPPORT);
  assert.deepEqual([...config.roleIds], ['role_support_fixture_one', 'role_support_fixture_two']);
  assert.equal(config.grantKey, KEY);
  assert.equal(Object.isFrozen(config), true);
});

for (const key of [SUPPORT_ROLE_IDS_VARIABLE, SUPPORT_GRANT_KEY_VARIABLE]) {
  test(`setting only one support variable fails and names the pair, not the values (${key} missing)`, () => {
    const env = { ...SUPPORT };
    delete env[key];
    assert.throws(() => readSupportConfig(env), (e) => {
      assert.match(e.message, new RegExp(`${SUPPORT_ROLE_IDS_VARIABLE} and ${SUPPORT_GRANT_KEY_VARIABLE} must be set together`));
      assert.equal(e.message.includes(SECRET_MARK) || e.message.includes('role_support_fixture'), false);
      return true;
    });
  });
}

const BAD_ROLES = [
  ['a placeholder', 'REPLACE_ME'],
  ['a duplicate', 'role_support_fixture_one,role_support_fixture_one'],
  ['a malformed ID', 'role with spaces'],
  ['more than 32 IDs', Array.from({ length: 33 }, (_, i) => `role_${i}`).join(',')],
];
for (const [label, value] of BAD_ROLES) {
  test(`support role IDs: ${label} stops startup and names only the variable`, () => {
    assert.throws(() => readSupportConfig({ ...SUPPORT, [SUPPORT_ROLE_IDS_VARIABLE]: value }), (e) => {
      assert.equal(e.message, `invalid ${SUPPORT_ROLE_IDS_VARIABLE}`);
      return true;
    });
  });
}

const BAD_KEYS = [
  ['a placeholder', 'REPLACE_ME'],
  ['shorter than 32 bytes', 'x'.repeat(31)],
];
for (const [label, value] of BAD_KEYS) {
  test(`support grant key: ${label} stops startup and never echoes the value`, () => {
    assert.throws(() => readSupportConfig({ ...SUPPORT, [SUPPORT_GRANT_KEY_VARIABLE]: value }), (e) => {
      assert.equal(e.message, `invalid ${SUPPORT_GRANT_KEY_VARIABLE}`);
      assert.equal(e.message.includes(value), false);
      return true;
    });
  });
}

test('a 32-byte grant key is the smallest accepted', () => {
  assert.equal(readSupportConfig({ ...SUPPORT, [SUPPORT_GRANT_KEY_VARIABLE]: 'k'.repeat(32) }).grantKey.length, 32);
});

test('support configured while the operator plane is off is refused at startup, naming the variables', () => {
  const env = { ...LOGTO, ...SUPPORT };
  assert.throws(() => plane(env), (e) => {
    assert.equal(e.message, `${SUPPORT_ROLE_IDS_VARIABLE} and ${SUPPORT_GRANT_KEY_VARIABLE} require the operator plane`);
    return true;
  });
});

test('support configured without a database pool is refused at startup', () => {
  assert.throws(() => createOperatorPlane({ env: FULL, verifyToken: async () => ({}), metrics: createMetrics(), fetcher: noFetch }), /support console requires a database pool/);
});

test('with the operator plane and support both set, both handlers are built', () => {
  const built = plane(FULL);
  assert.equal(typeof built.adminHandler, 'function');
  assert.equal(typeof built.supportHandler, 'function');
});

test('with support unset, the operator plane builds only the admin handler', () => {
  const built = plane({ ...LOGTO, ...OPERATOR });
  assert.equal(typeof built.adminHandler, 'function');
  assert.equal(built.supportHandler, null);
});

test('with the operator plane off, no operator handler is built', () => {
  assert.deepEqual(plane({ ...LOGTO }), { adminHandler: null, supportHandler: null, onboardingHandler: null, centralAdmin: null });
});

test('mounted: an unauthenticated support request is 401 without any database or Logto call', async () => {
  let dbCalls = 0;
  const pool = { connect: async () => { dbCalls += 1; throw new Error('must not connect'); } };
  const built = plane(FULL, pool);
  const central = createCentralHandler({
    pool, verifyToken: async () => ({ logtoSubject: 'usr_fixture' }), issuer: 'https://issuer.example.test', audiences: AUDIENCES,
    adminHandler: built.adminHandler, supportHandler: built.supportHandler, healthQuery: async () => ({ rows: [] }),
  });
  const s = createServer(central); s.listen(0, '127.0.0.1'); await once(s, 'listening');
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/v1/support/organisations?logto_organisation_id=org_fixture`);
    assert.equal(res.status, 401);
    assert.equal(dbCalls, 0);
  } finally { s.close(); await once(s, 'close'); }
});
