import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSupportHandler, signSupportGrant, SUPPORT_GRANT_HEADER } from '../src/support.mjs';

// Fake secrets and fake identities only.
const KEY = 'k'.repeat(40);
const ORG = '33333333-3333-4333-8333-333333333333';
const SUPPORT = 'op_support';
const SUPPORT_2 = 'op_support_two';
const LIMIT = { limit: 2, windowMs: 60_000 };

function harness({ rateLimit = LIMIT } = {}) {
 let nowMs = Date.parse('2026-12-09T10:00:00.000Z');
 const store = {
  writes: [],
  async findOrganisationById(id) { return id === ORG ? { id: ORG, logtoOrganisationId: 'org_acme' } : undefined; },
  async findOrganisationByLogtoId(id) { return id === 'org_acme' ? { id: ORG, logtoOrganisationId: 'org_acme' } : undefined; },
  async readCentral() { store.writes.push('read'); return { readAt: '2026-12-09T10:00:00.000Z', organisation: { id: ORG }, memberships: {}, products: [], activity: { limit: 20, events: [] } }; },
  async recordAudit(input) { store.writes.push(['audit', input.action]); return input.correlationId; },
 };
 const handler = createSupportHandler({
  verifyToken: async (t) => ({ logtoSubject: t.replace(/^tok_/, '') }),
  authoriseSupport: async (p) => [SUPPORT, SUPPORT_2].includes(p.logtoSubject),
  store, grantKey: KEY, clock: () => nowMs, rateLimit,
 });
 return { handler, store, advance: (ms) => { nowMs += ms; } };
}

function call(handler, method, url, { token, body, grant } = {}) {
 const headers = {};
 if (token) headers.authorization = `Bearer ${token}`;
 if (grant !== undefined) headers[SUPPORT_GRANT_HEADER] = grant;
 let stream = Readable.from([]);
 if (body !== undefined) { headers['content-type'] = 'application/json'; stream = Readable.from([Buffer.from(JSON.stringify(body))]); }
 const req = Object.assign(stream, { method, url, headers });
 const res = {
  statusCode: 0, headers: {}, body: undefined, headersSent: false,
  writeHead(s, h) { this.statusCode = s; this.headers = h; this.headersSent = true; },
  end(d) { this.body = d === undefined ? undefined : JSON.parse(d); },
 };
 return handler(req, res).then(() => ({ status: res.statusCode, headers: res.headers, body: res.body }));
}

const lookup = (h, sub) => call(h.handler, 'GET', '/v1/support/organisations?logto_organisation_id=org_acme', { token: `tok_${sub}` });

test('limit reached: the third request in the window gets 429 with Retry-After', async () => {
 const h = harness();
 assert.equal((await lookup(h, SUPPORT)).status, 200);
 assert.equal((await lookup(h, SUPPORT)).status, 200);
 const limited = await lookup(h, SUPPORT);
 assert.equal(limited.status, 429);
 assert.deepEqual(limited.body, { error: 'rate_limited' });
 const retry = Number(limited.headers['retry-after']);
 assert.ok(Number.isInteger(retry) && retry >= 1 && retry <= 60, `retry-after ${limited.headers['retry-after']}`);
});

test('limit applies to every support route, not only lookup', async () => {
 const h = harness({ rateLimit: { limit: 1, windowMs: 60_000 } });
 const grant = await call(h.handler, 'POST', '/v1/support/grants', { token: `tok_${SUPPORT}`, body: { organisationId: ORG, reason: 'setup_diagnosis' } });
 assert.equal(grant.status, 201);
 const view = await call(h.handler, 'GET', `/v1/support/organisations/${ORG}`, { token: `tok_${SUPPORT}`, grant: grant.body.grant });
 assert.equal(view.status, 429);
 assert.equal((await lookup(h, SUPPORT)).status, 429);
});

test('a different operator is not affected by another operator reaching the limit', async () => {
 const h = harness();
 await lookup(h, SUPPORT); await lookup(h, SUPPORT);
 assert.equal((await lookup(h, SUPPORT)).status, 429);
 const other = await lookup(h, SUPPORT_2);
 assert.equal(other.status, 200);
});

test('no state is written when limited: no store read, no audit record, no grant', async () => {
 const h = harness({ rateLimit: { limit: 1, windowMs: 60_000 } });
 assert.equal((await lookup(h, SUPPORT)).status, 200);
 const before = h.store.writes.length;
 const refusedLookup = await lookup(h, SUPPORT);
 const refusedGrant = await call(h.handler, 'POST', '/v1/support/grants', { token: `tok_${SUPPORT}`, body: { organisationId: ORG, reason: 'setup_diagnosis' } });
 const refusedView = await call(h.handler, 'GET', `/v1/support/organisations/${ORG}`, { token: `tok_${SUPPORT}`, grant: signSupportGrant({ key: KEY, subject: SUPPORT, organisationId: ORG, issuedAt: Math.floor(Date.now() / 1000) }) });
 assert.equal(refusedLookup.status, 429);
 assert.equal(refusedGrant.status, 429);
 assert.equal(refusedGrant.body?.grant, undefined);
 assert.equal(refusedView.status, 429);
 assert.equal(h.store.writes.length, before, 'a limited request leaves the store untouched');
});

test('requests without a valid token do not use up an operator budget', async () => {
 const h = harness({ rateLimit: { limit: 1, windowMs: 60_000 } });
 assert.equal((await call(h.handler, 'GET', '/v1/support/organisations?logto_organisation_id=org_acme', {})).status, 401);
 assert.equal((await lookup(h, SUPPORT)).status, 200);
});

test('the budget resets when the window ends', async () => {
 const h = harness({ rateLimit: { limit: 1, windowMs: 60_000 } });
 assert.equal((await lookup(h, SUPPORT)).status, 200);
 assert.equal((await lookup(h, SUPPORT)).status, 429);
 h.advance(60_001);
 assert.equal((await lookup(h, SUPPORT)).status, 200);
});

test('an invalid rate limit is refused when the handler is built', () => {
 assert.throws(() => harness({ rateLimit: { limit: 0, windowMs: 60_000 } }), TypeError);
});
