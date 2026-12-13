// Operator revoke and rotate paths for Front Desk sites (issue #189, #152), against the in-memory store and the handler.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import {
  createFrontDeskHandler, createMemoryFrontDeskStore, mintPairingCode, provisionSiteSecret, revokeSite, rotateSiteSecret,
  PAIR_PATH, ENTITLEMENTS_PATH,
} from '../src/front-desk-pairing.mjs';

const COMPANY_A = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d';
const COMPANY_B = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const SITE = 'site-life';
const NOW = Date.parse('2026-06-01T10:00:00.000Z');
const TS = String(Math.floor(NOW / 1000));
const sha = (v) => createHash('sha256').update(v).digest('hex');

function harness() {
  const store = createMemoryFrontDeskStore();
  const vault = new Map();
  const logs = [];
  const handler = createFrontDeskHandler({
    store, featureEndpoint: 'https://superchargedat.work/api/ai', clock: () => NOW,
    logger: (event, fields) => logs.push({ event, ...fields }),
    signing: { operations: ['chat'], secretForSite: async (id) => vault.get(id) ?? null, lifetimeSeconds: 600 },
  });
  let n = 0;
  const call = async ({ url = PAIR_PATH, headers = {}, body = null } = {}) => {
    const nonce = (++n).toString(16).padStart(32, '0');
    const req = {
      method: url === PAIR_PATH ? 'POST' : 'GET', url,
      headers: {
        'x-tzfd-contract': url === ENTITLEMENTS_PATH ? 'tzfd-entitlements/1' : 'central-pairing/1', 'x-tzfd-site': SITE,
        'x-tzfd-timestamp': TS, 'x-tzfd-nonce': nonce, 'content-type': 'application/json', ...headers,
      },
      socket: { remoteAddress: '203.0.113.9' },
    };
    const payload = body ? [Buffer.from(JSON.stringify({ ...body, nonce }))] : [];
    req[Symbol.asyncIterator] = () => Readable.from(payload)[Symbol.asyncIterator]();
    const out = { status: null, text: '' };
    const res = { headersSent: false, writeHead(status) { out.status = status; this.headersSent = true; }, end(t) { out.text = t ?? ''; } };
    assert.equal(await handler(req, res), true);
    return out;
  };
  const entitlements = (secret) => call({ url: ENTITLEMENTS_PATH, headers: { authorization: `Bearer ${secret}` } });
  const pair = async (organisationId = COMPANY_A) => {
    const code = await mintPairingCode({ store, organisationId, nowMs: NOW });
    return call({ body: { contract: 'central-pairing/1', site: SITE, code } });
  };
  return { store, vault, logs, call, entitlements, pair };
}

test('rotation returns a new secret once, stores only its hash, and the old secret stops working at once', async () => {
  const { store, vault, entitlements, pair } = harness();
  const old = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY_A });
  vault.set(SITE, old);
  assert.equal((await pair()).status, 200);
  assert.equal((await entitlements(old)).status, 200);

  const fresh = await rotateSiteSecret({ store, siteId: SITE, organisationId: COMPANY_A, nowMs: NOW });
  assert.match(fresh, /^[0-9a-f]{64}$/);
  assert.notEqual(fresh, old);
  const row = await store.findSite(SITE);
  assert.equal(row.secretSha256, sha(fresh));
  assert.ok(!JSON.stringify(row).includes(fresh), 'the stored row never holds the secret');
  assert.equal(row.status, 'active', 'rotation keeps the pairing');

  assert.equal((await entitlements(old)).status, 401, 'old secret refused');
  assert.equal((await entitlements(fresh)).status, 200, 'new secret accepted');
  // Until the operator updates Central's secret store, pairing cannot sign with the old secret and refuses with 503.
  assert.equal((await pair()).status, 503);
  vault.set(SITE, fresh);
  assert.equal((await pair()).status, 200);
});

test('rotation is refused for another company, an unknown site, a revoked site and bad input', async () => {
  const { store } = harness();
  const secret = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY_A });
  await assert.rejects(rotateSiteSecret({ store, siteId: SITE, organisationId: COMPANY_B }), /not found/);
  await assert.rejects(rotateSiteSecret({ store, siteId: 'no-such-site', organisationId: COMPANY_A }), /not found/);
  await assert.rejects(rotateSiteSecret({ store, siteId: 'bad site!', organisationId: COMPANY_A }), TypeError);
  await assert.rejects(rotateSiteSecret({ store, siteId: SITE, organisationId: 'not-a-uuid' }), TypeError);
  await assert.rejects(rotateSiteSecret({ store: {}, siteId: SITE, organisationId: COMPANY_A }), TypeError);
  assert.equal((await store.findSite(SITE)).secretSha256, sha(secret), 'refused rotations change nothing');
  await revokeSite({ store, siteId: SITE, organisationId: COMPANY_A });
  await assert.rejects(rotateSiteSecret({ store, siteId: SITE, organisationId: COMPANY_A }), /revoked/);
  assert.equal((await store.findSite(SITE)).secretSha256, null);
});

test('revocation clears the secret: entitlements answer 401 and pairing is refused without using the code', async () => {
  const { store, vault, entitlements, call, logs } = harness();
  const secret = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY_A });
  vault.set(SITE, secret);
  const code = await mintPairingCode({ store, organisationId: COMPANY_A, nowMs: NOW });
  assert.equal((await call({ body: { contract: 'central-pairing/1', site: SITE, code } })).status, 200);

  await assert.rejects(revokeSite({ store, siteId: SITE, organisationId: COMPANY_B }), /not found/, 'another company cannot revoke');
  assert.equal((await entitlements(secret)).status, 200);
  assert.equal(await revokeSite({ store, siteId: SITE, organisationId: COMPANY_A, nowMs: NOW }), true);
  const row = await store.findSite(SITE);
  assert.equal(row.status, 'revoked');
  assert.equal(row.secretSha256, null);
  assert.equal((await entitlements(secret)).status, 401);

  const again = await mintPairingCode({ store, organisationId: COMPANY_A, nowMs: NOW });
  assert.equal((await call({ body: { contract: 'central-pairing/1', site: SITE, code: again } })).status, 403);
  assert.equal((await store.findPairingCode(sha(again))).consumed, false);
  assert.ok(logs.some((l) => l.reason === 'not_provisioned'));
  await assert.rejects(revokeSite({ store, siteId: SITE, organisationId: COMPANY_A }), /already revoked/);
  assert.equal(await store.provisionSite({ siteId: SITE, organisationId: COMPANY_A, secretSha256: sha('x') }), false, 'revocation is final');
});

test('a provisioned site that was never paired can be revoked, and other sites keep working', async () => {
  const { store, vault, entitlements, pair } = harness();
  const keep = await provisionSiteSecret({ store, siteId: SITE, organisationId: COMPANY_A });
  vault.set(SITE, keep);
  await provisionSiteSecret({ store, siteId: 'site-other', organisationId: COMPANY_A });
  assert.equal(await revokeSite({ store, siteId: 'site-other', organisationId: COMPANY_A }), true);
  assert.equal((await store.findSite('site-other')).status, 'revoked');
  assert.equal((await pair()).status, 200);
  assert.equal((await entitlements(keep)).status, 200);
  await assert.rejects(revokeSite({ store, siteId: '', organisationId: COMPANY_A }), TypeError);
  await assert.rejects(revokeSite({ store: {}, siteId: SITE, organisationId: COMPANY_A }), TypeError);
});
