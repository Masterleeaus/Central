// Front Desk pairing mount (issue #189): off by default, fail-closed startup checks, and the server wiring.
// No database is used: the Postgres store is checked with a fake pool, the routes with the in-memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  createFrontDeskPairingMount, readFrontDeskPairingGate, readFrontDeskPairingSettings, parseSiteSecrets,
} from '../src/front-desk-pairing-mount.mjs';
import { createFrontDeskPgStore } from '../src/front-desk-pairing-pg.mjs';
import { createMemoryFrontDeskStore, mintPairingCode, provisionSiteSecret, rotateSiteSecret, revokeSite } from '../src/front-desk-pairing.mjs';
import { startCentralService } from '../src/server.mjs';

const COMPANY = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const SITE = 'site-mount';
const ON = {
  TITAN_FRONT_DESK_PAIRING_ENABLED: '1',
  TITAN_FRONT_DESK_FEATURE_ENDPOINT: 'https://superchargedat.work/api/ai',
  TITAN_FRONT_DESK_OPERATIONS: 'chat,bookings',
  TITAN_FRONT_DESK_SITE_SECRETS_FILE: '/etc/titan/front-desk-site-secrets.json',
};
const fakePool = () => ({ query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) });
const fileStat = (mode = 0o100600) => async () => ({ isFile: () => true, mode });
/** A secrets file whose content the test can change, as an operator would after a rotation. */
function secretsFile(initial = {}) {
  const file = { data: initial, reads: 0 };
  file.readFile = async () => { file.reads++; return typeof file.data === 'string' ? file.data : JSON.stringify(file.data); };
  return file;
}
function memoryStore() {
  const store = createMemoryFrontDeskStore();
  store.verifyReady = async () => {};
  return store;
}

test('the gate is off when unset, empty or 0, on only for 1, and any other value is an error', () => {
  assert.equal(readFrontDeskPairingGate({}), false);
  assert.equal(readFrontDeskPairingGate({ TITAN_FRONT_DESK_PAIRING_ENABLED: '' }), false);
  assert.equal(readFrontDeskPairingGate({ TITAN_FRONT_DESK_PAIRING_ENABLED: '0' }), false);
  assert.equal(readFrontDeskPairingGate({ TITAN_FRONT_DESK_PAIRING_ENABLED: '1' }), true);
  for (const v of ['true', 'yes', ' 1', '2']) assert.throws(() => readFrontDeskPairingGate({ TITAN_FRONT_DESK_PAIRING_ENABLED: v }), /TITAN_FRONT_DESK_PAIRING_ENABLED/);
});

test('off by default: nothing is read, no store is built and no route is mounted', async () => {
  let touched = 0;
  const mount = await createFrontDeskPairingMount({
    env: {}, pool: fakePool(), readFile: async () => { touched++; }, stat: async () => { touched++; },
    createStore: () => { touched++; },
  });
  assert.equal(mount, null);
  assert.equal(touched, 0);
});

test('when on, one error names every missing setting and never a value', () => {
  assert.throws(() => readFrontDeskPairingSettings({ TITAN_FRONT_DESK_PAIRING_ENABLED: '1' }), (error) => {
    for (const name of ['TITAN_FRONT_DESK_FEATURE_ENDPOINT', 'TITAN_FRONT_DESK_OPERATIONS', 'TITAN_FRONT_DESK_SITE_SECRETS_FILE']) {
      assert.ok(error.message.includes(name), name);
    }
    assert.match(error.message, /TITAN_FRONT_DESK_PAIRING_ENABLED=1/);
    return true;
  });
  const bad = [
    ['TITAN_FRONT_DESK_FEATURE_ENDPOINT', 'http://superchargedat.work/api'],
    ['TITAN_FRONT_DESK_FEATURE_ENDPOINT', 'https://user:pw@superchargedat.work/api'],
    ['TITAN_FRONT_DESK_FEATURE_ENDPOINT', 'https://superchargedat.work:8443/api'],
    ['TITAN_FRONT_DESK_FEATURE_ENDPOINT', 'https://superchargedat.work/api?x=1'],
    ['TITAN_FRONT_DESK_FEATURE_ENDPOINT', 'not a url'],
    ['TITAN_FRONT_DESK_OPERATIONS', ''],
    ['TITAN_FRONT_DESK_OPERATIONS', 'chat,chat'],
    ['TITAN_FRONT_DESK_OPERATIONS', 'chat,,bookings'],
    ['TITAN_FRONT_DESK_OPERATIONS', 'Chat'],
    ['TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS', '0'],
    ['TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS', '3601'],
    ['TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS', '10.5'],
  ];
  for (const [name, value] of bad) {
    assert.throws(() => readFrontDeskPairingSettings({ ...ON, [name]: value }), (error) => {
      assert.ok(error.message.includes(name), `${name}=${value}`);
      if (value.length > 5) assert.ok(!error.message.includes(value), 'the value is not echoed');
      return true;
    });
  }
  const ok = readFrontDeskPairingSettings({ ...ON, TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS: '900' });
  assert.deepEqual(ok.operations, ['chat', 'bookings']);
  assert.equal(ok.lifetimeSeconds, 900);
  assert.equal(readFrontDeskPairingSettings(ON).lifetimeSeconds, 600);
});

test('the secrets file must be a JSON object of valid site ids to 64 hex secrets', () => {
  const secret = 'a'.repeat(64);
  assert.equal(parseSiteSecrets(JSON.stringify({ [SITE]: secret })).get(SITE), secret);
  assert.equal(parseSiteSecrets('{}').size, 0);
  for (const text of ['not json', '[]', 'null', JSON.stringify({ [SITE]: 'short' }), JSON.stringify({ [SITE]: 'A'.repeat(64) }),
    JSON.stringify({ 'bad site': secret }), JSON.stringify({ '..': secret }), JSON.stringify({ [SITE]: 42 })]) {
    assert.throws(() => parseSiteSecrets(text), (error) => !error.message.includes(secret), text);
  }
});

test('startup refuses an unreadable, malformed or group-readable secrets file, and a database that is not ready', async () => {
  const good = secretsFile({});
  const base = { env: ON, pool: fakePool(), readFile: good.readFile, stat: fileStat(), createStore: memoryStore };
  assert.equal(typeof (await createFrontDeskPairingMount(base)), 'function');
  await assert.rejects(createFrontDeskPairingMount({ ...base, stat: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } }), /cannot be read/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, stat: async () => ({ isFile: () => false, mode: 0o040700 }) }), /not a file/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, stat: fileStat(0o100640) }), /chmod 600/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, stat: fileStat(0o100604) }), /chmod 600/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, readFile: async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }), /cannot be read/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, readFile: async () => '{"site-mount":"nope"}' }), /64 lower-case hex/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, pool: undefined }), /database pool/);
  await assert.rejects(createFrontDeskPairingMount({ ...base, createStore: () => ({ ...createMemoryFrontDeskStore(), verifyReady: async () => { throw new Error('permission denied for table front_desk_sites'); } }) }),
    /database not ready.*0037/);
});

test('the Postgres store runs every statement inside SET LOCAL ROLE titan_front_desk_pairing', async () => {
  const conns = [];
  const pool = {
    query: async () => { throw new Error('the store must not query outside the role transaction'); },
    connect: async () => {
      const c = { log: [], release() {} };
      c.query = async (sql) => {
        c.log.push(sql.replace(/\s+/g, ' ').trim());
        if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql)) return { rows: [], rowCount: 0 };
        if (sql.includes('UPDATE titan.front_desk_pairing_codes')) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 1 };
      };
      conns.push(c);
      return c;
    },
  };
  const store = createFrontDeskPgStore(pool);
  await store.verifyReady();
  assert.equal(await store.findSite(SITE), null);
  assert.equal(await store.revokeSite({ siteId: SITE, organisationId: COMPANY, nowMs: 1 }), true);
  assert.equal(await store.rotateSiteSecret({ siteId: SITE, organisationId: COMPANY, secretSha256: 'b'.repeat(64), nowMs: 1 }), true);
  assert.equal(await store.recordNonce('k', 1), true);
  // A code that cannot be consumed rolls the whole pairing back and answers false.
  assert.equal(await store.completePairing({ codeSha256: 'c'.repeat(64), siteId: SITE, organisationId: COMPANY, secretSha256: 'd'.repeat(64), nowMs: 1 }), false);
  for (const c of conns) {
    assert.equal(c.log[0], 'BEGIN');
    assert.equal(c.log[1], 'SET LOCAL ROLE titan_front_desk_pairing');
    assert.equal(c.log[2], "SET LOCAL statement_timeout = '5000ms'");
  }
  assert.equal(conns.at(-1).log.at(-1), 'ROLLBACK');
  assert.ok(conns.at(-1).log.every((sql) => !sql.includes('front_desk_sites SET status = \'active\'')), 'site not touched after a refused code');
});

test('end to end with the mount: pair, read entitlements, rotate with a file update and no restart, then revoke', async () => {
  const store = memoryStore();
  const file = secretsFile({});
  const handler = await createFrontDeskPairingMount({ env: ON, pool: fakePool(), readFile: file.readFile, stat: fileStat(), createStore: () => store });
  const secret = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY });
  let n = 0;
  const call = async (path, { headers = {}, body } = {}) => {
    const nonce = (++n).toString(16).padStart(32, '0');
    const now = String(Math.floor(Date.now() / 1000));
    const chunks = body ? [Buffer.from(JSON.stringify({ ...body, nonce }))] : [];
    const req = {
      method: body ? 'POST' : 'GET', url: path, socket: { remoteAddress: '198.51.100.4' },
      headers: { 'x-tzfd-contract': body ? 'central-pairing/1' : 'tzfd-entitlements/1', 'x-tzfd-site': SITE, 'x-tzfd-timestamp': now,
        'x-tzfd-nonce': nonce, 'content-type': 'application/json', ...headers },
      async *[Symbol.asyncIterator]() { yield* chunks; },
    };
    const out = { status: 0, headers: {}, text: '' };
    const res = { headersSent: false, writeHead(s, h) { out.status = s; out.headers = h; this.headersSent = true; }, end(t) { out.text = t ?? ''; } };
    assert.equal(await handler(req, res), true);
    return out;
  };
  const pair = async () => call('/api/tzfd/pair', { body: { contract: 'central-pairing/1', site: SITE, code: await mintPairingCode({ store, organisationId: COMPANY }) } });
  const entitlements = (s) => call('/api/tzfd/entitlements', { headers: { authorization: `Bearer ${s}` } });

  assert.equal((await pair()).status, 503, 'no secret in the file yet: refused, nothing signed');
  file.data = { [SITE]: secret };
  const paired = await pair();
  assert.equal(paired.status, 200);
  assert.deepEqual(JSON.parse(paired.text).operations, ['chat', 'bookings']);
  const expected = `sha256=${createHmac('sha256', secret).update(`${paired.headers['X-TZFD-Timestamp']}.${paired.headers['X-TZFD-Nonce']}.${paired.text}`).digest('hex')}`;
  assert.equal(paired.headers['X-TZFD-Signature'], expected);
  assert.equal(JSON.parse((await entitlements(secret)).text).plan_level, 'free');

  const fresh = await rotateSiteSecret({ store, siteId: SITE, organisationId: COMPANY });
  assert.equal((await entitlements(secret)).status, 401);
  assert.equal((await pair()).status, 503, 'file still holds the old secret');
  file.data = { [SITE]: fresh };
  assert.equal((await pair()).status, 200, 'the rotated secret is picked up without a restart');
  assert.equal((await entitlements(fresh)).status, 200);
  file.data = 'broken';
  assert.equal((await pair()).status, 503, 'a broken file at run time fails closed');

  await revokeSite({ store, siteId: SITE, organisationId: COMPANY });
  assert.equal((await entitlements(fresh)).status, 401);
  file.data = { [SITE]: fresh };
  assert.equal((await pair()).status, 403);
  assert.equal(createHash('sha256').update(fresh).digest('hex').length, 64);
});

// Server wiring.
const SERVICE_ENV = {
  TITAN_CENTRAL_DATABASE_URL: 'postgresql://unit-test.example/central',
  TITAN_OIDC_ISSUER: 'https://issuer.example', TITAN_OIDC_JWKS_URI: 'https://issuer.example/jwks',
  TITAN_FIELD_AUDIENCE: 'field-aud', TITAN_DESK_AUDIENCE: 'desk-aud', TITAN_ACADEMY_AUDIENCE: 'academy-aud',
};
async function availablePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
function fakeDatabase() {
  const stats = { ended: 0 };
  class Pool {
    async query() { return { rows: [] }; }
    async connect() { return { async query() { return { rows: [] }; }, release() {} }; }
    async end() { stats.ended++; }
  }
  return { stats, loadPg: async () => ({ Pool }) };
}

test('server: the pairing routes are not mounted by default', async () => {
  const db = fakeDatabase();
  const port = await availablePort();
  const service = await startCentralService({ env: { ...SERVICE_ENV, TITAN_CENTRAL_PORT: String(port) }, loadPg: db.loadPg, verifyToken: async () => ({}) });
  try {
    for (const [method, path] of [['POST', '/api/tzfd/pair'], ['GET', '/api/tzfd/entitlements']]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method });
      assert.equal(res.status, 404, path);
      await res.text();
    }
  } finally { await service.close(); }
});

test('server: flag on with settings missing fails startup with a clear message and closes the pool', async () => {
  const db = fakeDatabase();
  await assert.rejects(startCentralService({
    env: { ...SERVICE_ENV, TITAN_FRONT_DESK_PAIRING_ENABLED: '1', TITAN_FRONT_DESK_OPERATIONS: 'chat' },
    loadPg: db.loadPg, verifyToken: async () => ({}),
  }), (error) => /Front Desk pairing is on/.test(error.message) && /TITAN_FRONT_DESK_FEATURE_ENDPOINT/.test(error.message)
    && /TITAN_FRONT_DESK_SITE_SECRETS_FILE/.test(error.message) && !/TITAN_FRONT_DESK_OPERATIONS/.test(error.message));
  assert.equal(db.stats.ended, 1);
});

test('server: flag on with every setting mounts both routes before the other handlers', async () => {
  const db = fakeDatabase();
  const port = await availablePort();
  const service = await startCentralService({
    env: { ...SERVICE_ENV, ...ON, TITAN_CENTRAL_PORT: String(port) }, loadPg: db.loadPg, verifyToken: async () => ({}),
    frontDeskMountOptions: { readFile: secretsFile({}).readFile, stat: fileStat(), createStore: memoryStore },
  });
  try {
    const pair = await fetch(`http://127.0.0.1:${port}/api/tzfd/pair`, { method: 'POST' });
    assert.equal(pair.status, 400, 'the pairing handler answers: headers missing');
    assert.equal((await pair.json()).error, 'invalid_request');
    const wrong = await fetch(`http://127.0.0.1:${port}/api/tzfd/pair`);
    assert.equal(wrong.status, 405);
    await wrong.text();
    const ent = await fetch(`http://127.0.0.1:${port}/api/tzfd/entitlements`, { headers: {
      'x-tzfd-contract': 'tzfd-entitlements/1', 'x-tzfd-site': SITE, 'x-tzfd-timestamp': String(Math.floor(Date.now() / 1000)),
      'x-tzfd-nonce': randomUUID().replaceAll('-', ''), authorization: `Bearer ${'a'.repeat(64)}` } });
    assert.equal(ent.status, 401);
    await ent.text();
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200, 'other routes are unchanged');
    await health.text();
  } finally { await service.close(); }
  assert.equal(db.stats.ended, 1);
});
