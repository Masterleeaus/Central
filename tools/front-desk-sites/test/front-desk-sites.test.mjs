// Operator command for Front Desk sites (issues #152, #189). Fakes only: an in-memory store or a fake pg pool, and real
// files in a temporary folder. No database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { main, parseArgs } from '../cli.mjs';
import { createMemoryFrontDeskStore } from '../../../apps/control-api/src/front-desk-pairing.mjs';
import { parseSiteSecrets, parseSiteUrls } from '../../../apps/control-api/src/front-desk-pairing-mount.mjs';

const COMPANY = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const OTHER = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const sha = (v) => createHash('sha256').update(v).digest('hex');

function fakePg() {
  const pools = [];
  class Pool { constructor(options) { this.options = options; this.ended = 0; pools.push(this); } async end() { this.ended++; } }
  return { pools, loadPg: async () => ({ default: { Pool } }) };
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'front-desk-sites-'));
  const secretsFile = join(dir, 'secrets.json');
  const urlsFile = join(dir, 'site-urls.json');
  const envFile = join(dir, 'central.env');
  await writeFile(envFile, `TITAN_CENTRAL_DATABASE_URL=postgresql://unit.example/central\nTITAN_FRONT_DESK_SITE_SECRETS_FILE=${secretsFile}\nTITAN_FRONT_DESK_SITE_URLS_FILE=${urlsFile}\n`);
  const store = createMemoryFrontDeskStore();
  const pg = fakePg();
  const run = async (argv, { isTerminal = true, ...extra } = {}) => {
    const out = [];
    const err = [];
    const code = await main([...argv, '--env-file', envFile], { out: (s) => out.push(s), err: (s) => err.push(s), isTerminal,
      loadPg: pg.loadPg, createStore: () => store, env: {}, ...extra });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { dir, secretsFile, urlsFile, envFile, store, pg, run, done: () => rm(dir, { recursive: true, force: true }) };
}

test('provision: the secret is printed once on standard output, only its hash is stored, and Central\'s secrets file gets it', async () => {
  const t = await setup();
  try {
    const r = await t.run(['provision', '--site', 'shop-one', '--company', COMPANY, '--site-url', 'https://shop.example/']);
    assert.equal(r.code, 0, r.err);
    const secret = /TZSEM_CENTRAL_SITE_SECRET', '([0-9a-f]{64})'/.exec(r.out)[1];
    assert.equal(r.out.split(secret).length - 1, 1, 'shown exactly once');
    assert.ok(!r.err.includes(secret), 'never on standard error');
    assert.match(r.out, /define\( 'TZSEM_CENTRAL_SITE_ID', 'shop-one' \);/);
    const row = await t.store.findSite('shop-one');
    assert.equal(row.secretSha256, sha(secret));
    assert.equal(row.organisationId, COMPANY);
    assert.equal(parseSiteSecrets(await readFile(t.secretsFile, 'utf8')).get('shop-one'), secret);
    assert.equal(parseSiteUrls(await readFile(t.urlsFile, 'utf8')).get('shop-one'), 'https://shop.example');
    assert.equal((await stat(t.secretsFile)).mode & 0o777, 0o600);
    assert.match(r.out, /created\. It belongs to the user running this command/);
    assert.equal(t.pg.pools[0].ended, 1, 'the pool is closed');
    assert.equal(t.pg.pools[0].options.connectionString, 'postgresql://unit.example/central');

    const again = await t.run(['provision', '--site', 'shop-one', '--company', COMPANY]);
    assert.equal(again.code, 2);
    assert.match(again.err, /site already provisioned/);
  } finally { await t.done(); }
});

test('nothing is created when standard output is not a terminal, unless --allow-non-terminal', async () => {
  const t = await setup();
  try {
    for (const argv of [['provision', '--site', 's1', '--company', COMPANY], ['mint-code', '--company', COMPANY], ['rotate', '--site', 's1', '--company', COMPANY]]) {
      const r = await t.run(argv, { isTerminal: false });
      assert.equal(r.code, 2);
      assert.match(r.err, /not a terminal/);
    }
    assert.equal(await t.store.findSite('s1'), null);
    assert.equal(t.pg.pools.length, 0, 'the database was not opened');
    const piped = await t.run(['provision', '--site', 's1', '--company', COMPANY, '--allow-non-terminal'], { isTerminal: false });
    assert.equal(piped.code, 0);
  } finally { await t.done(); }
});

test('mint-code prints one single-use code; only its hash is stored, with the lifetime asked for', async () => {
  const t = await setup();
  try {
    const before = Date.now();
    const r = await t.run(['mint-code', '--company', COMPANY, '--ttl-minutes', '30']);
    assert.equal(r.code, 0, r.err);
    const code = r.out.split('\n').at(-1);
    assert.match(code, /^[A-Za-z0-9_-]{16,128}$/);
    assert.equal(r.out.split(code).length - 1, 1);
    const stored = await t.store.findPairingCode(sha(code));
    assert.equal(stored.organisationId, COMPANY);
    assert.equal(stored.consumed, false);
    assert.ok(stored.expiresAtMs >= before + 30 * 60_000 && stored.expiresAtMs <= Date.now() + 30 * 60_000);
    assert.equal((await t.run(['mint-code', '--company', COMPANY, '--ttl-minutes', '0'])).code, 2);
    assert.equal((await t.run(['mint-code', '--company', COMPANY, '--site', 'x'])).code, 2);
  } finally { await t.done(); }
});

test('rotate replaces the secret in the database and the file; revoke clears both files and is final', async () => {
  const t = await setup();
  try {
    const first = await t.run(['provision', '--site', 'shop-two', '--company', COMPANY, '--site-url', 'https://two.example']);
    const oldSecret = /SITE_SECRET', '([0-9a-f]{64})'/.exec(first.out)[1];
    await writeFile(t.secretsFile, JSON.stringify({ 'shop-two': oldSecret, 'other-site': 'a'.repeat(64) }));
    assert.equal((await t.run(['rotate', '--site', 'shop-two', '--company', OTHER])).code, 2, 'another company');
    const r = await t.run(['rotate', '--site', 'shop-two', '--company', COMPANY]);
    assert.equal(r.code, 0, r.err);
    const fresh = /SITE_SECRET', '([0-9a-f]{64})'/.exec(r.out)[1];
    assert.notEqual(fresh, oldSecret);
    assert.ok(!r.out.includes('TZSEM_CENTRAL_SITE_ID'), 'only the secret line changes');
    assert.equal((await t.store.findSite('shop-two')).secretSha256, sha(fresh));
    const secrets = parseSiteSecrets(await readFile(t.secretsFile, 'utf8'));
    assert.equal(secrets.get('shop-two'), fresh);
    assert.equal(secrets.get('other-site'), 'a'.repeat(64), 'other sites are kept');
    assert.match(r.out, /site secrets file: updated/);

    const revoked = await t.run(['revoke', '--site', 'shop-two', '--company', COMPANY]);
    assert.equal(revoked.code, 0, revoked.err);
    assert.equal((await t.store.findSite('shop-two')).status, 'revoked');
    assert.equal(parseSiteSecrets(await readFile(t.secretsFile, 'utf8')).has('shop-two'), false);
    assert.equal(parseSiteUrls(await readFile(t.urlsFile, 'utf8')).has('shop-two'), false);
    assert.equal((await t.run(['revoke', '--site', 'shop-two', '--company', COMPANY])).code, 2, 'already revoked');
    assert.equal((await t.run(['rotate', '--site', 'shop-two', '--company', COMPANY])).code, 2, 'a revoked site cannot be rotated');
  } finally { await t.done(); }
});

test('set-site-url: only for a live site of that company', async () => {
  const t = await setup();
  try {
    await t.run(['provision', '--site', 'shop-three', '--company', COMPANY]);
    assert.equal((await t.run(['set-site-url', '--site', 'shop-three', '--company', OTHER, '--site-url', 'https://x.example'])).code, 2);
    assert.equal((await t.run(['set-site-url', '--site', 'nope', '--company', COMPANY, '--site-url', 'https://x.example'])).code, 2);
    const r = await t.run(['set-site-url', '--site', 'shop-three', '--company', COMPANY, '--site-url', 'https://three.example/wp']);
    assert.equal(r.code, 0, r.err);
    assert.equal(parseSiteUrls(await readFile(t.urlsFile, 'utf8')).get('shop-three'), 'https://three.example/wp');
  } finally { await t.done(); }
});

test('a broken secrets file is left as it is, named without its contents, and the command exits 1', async () => {
  const t = await setup();
  try {
    await writeFile(t.secretsFile, '{"leak-check":"not-a-secret-value-SHOULD-NOT-PRINT"}');
    const r = await t.run(['provision', '--site', 'shop-four', '--company', COMPANY]);
    assert.equal(r.code, 1);
    assert.match(r.err, /site secrets file was not changed/);
    assert.ok(!r.err.includes('SHOULD-NOT-PRINT') && !r.out.includes('SHOULD-NOT-PRINT'));
    assert.equal(await readFile(t.secretsFile, 'utf8'), '{"leak-check":"not-a-secret-value-SHOULD-NOT-PRINT"}');
    const skipped = await t.run(['provision', '--site', 'shop-five', '--company', COMPANY, '--no-file-update']);
    assert.equal(skipped.code, 0);
    assert.match(skipped.out, /secrets file was not changed/);
  } finally { await t.done(); }
});

test('bad arguments and a missing database setting are refused before anything is opened', async () => {
  const t = await setup();
  try {
    for (const argv of [['bogus'], ['provision', '--company', COMPANY], ['provision', '--site', '..', '--company', COMPANY],
      ['provision', '--site', 's', '--company', 'nope'], ['revoke', '--site', 's', '--company', COMPANY, '--site-url', 'https://x.example'],
      ['provision', '--site', 's', '--company', COMPANY, '--site-url', 'http://x.example'], ['set-site-url', '--site', 's', '--company', COMPANY],
      ['provision', '--site', 's', '--company', COMPANY, '--unknown']]) {
      const out = [];
      assert.equal(await main(argv, { out: (s) => out.push(s), err: () => {}, isTerminal: true }), 2, argv.join(' '));
    }
    const err = [];
    assert.equal(await main(['provision', '--site', 's', '--company', COMPANY], { env: {}, out: () => {}, err: (s) => err.push(s), isTerminal: true }), 2);
    assert.match(err[0], /TITAN_CENTRAL_DATABASE_URL/);
    assert.deepEqual(parseArgs(['--help']), { help: true });
    assert.equal(t.pg.pools.length, 0);
  } finally { await t.done(); }
});

test('the default store is the Postgres store under titan_front_desk_pairing', async () => {
  const log = [];
  const params = [];
  class Pool {
    async connect() { return { async query(sql, values) { log.push(sql); params.push(JSON.stringify(values ?? [])); return { rows: [], rowCount: 1 }; }, release() {} }; }
    async query() { return { rows: [] }; }
    async end() {}
  }
  const out = [];
  const code = await main(['provision', '--site', 'pg-site', '--company', COMPANY, '--no-file-update'], {
    env: { TITAN_CENTRAL_DATABASE_URL: 'postgresql://unit.example/central' }, out: (s) => out.push(s), err: () => {}, isTerminal: true,
    loadPg: async () => ({ default: { Pool } }),
  });
  assert.equal(code, 0);
  assert.deepEqual(log.slice(0, 3), ['BEGIN', 'SET LOCAL ROLE titan_front_desk_pairing', "SET LOCAL statement_timeout = '5000ms'"]);
  assert.ok(log.some((sql) => /INSERT INTO titan\.front_desk_sites/.test(sql)));
  const secret = /SITE_SECRET', '([0-9a-f]{64})'/.exec(out.join('\n'))[1];
  assert.ok(!log.join('\n').includes(secret) && !params.join('\n').includes(secret), 'the secret itself never reaches the database');
  assert.ok(params.join('\n').includes(createHash('sha256').update(secret).digest('hex')), 'its hash does');
});
