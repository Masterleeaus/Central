/** Smart task routes (issue #159): smart-task-http.mjs and smart-task-mount.mjs, with the in-memory store, a fake token
 * verifier and fake member roles. The PostgreSQL store, its outbox copy and the role lookup are tested in
 * smart-task-orchestration-pg.test.mjs and, against real PostgreSQL, tests/sql/smart_task_outbox_0047.sql. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createSmartTaskOrchestrator, createMemorySmartTaskStore } from '../src/smart-task-orchestration.mjs';
import { createSmartTaskHandler } from '../src/smart-task-http.mjs';
import { createSmartTaskMount, readSmartTaskSettings, readSmartTasksGate } from '../src/smart-task-mount.mjs';
import { callerFromVerified } from '../src/service-route-auth.mjs';

const ORG_A = '00000000-0000-4000-8000-00000000a001';
const ORG_B = '00000000-0000-4000-8000-00000000b002';
const TOKENS = {
  'tok-super-a': { product: 'supercharged', org: ORG_A },
  'tok-sorted-a': { product: 'sorted', org: ORG_A },
  'tok-super-b': { product: 'supercharged', org: ORG_B },
  'tok-lms-a': { product: 'lms', org: ORG_A },
};
const ROLES = { [ORG_A]: { usr_owner: 'owner', usr_admin: 'admin', usr_member: 'member', usr_manager: 'manager' }, [ORG_B]: { usr_owner_b: 'owner' } };
const receipt = { receiptId: 'rcpt_1', outcome: 'completed', executor: 'supercharged-agent' };

async function verifyCaller(token) {
  const t = TOKENS[token];
  if (!t) throw new Error('bad token');
  return callerFromVerified(t.product, { logtoSubject: `svc-${t.product}`, claims: { titan_organisation_id: t.org } });
}

function harness({ limits = null, failStore = false } = {}) {
  let clock = Date.parse('2026-12-13T00:00:00.000Z');
  const store = createMemorySmartTaskStore();
  if (failStore) store.putWithEvent = async () => { throw new Error('outbox write failed'); };
  const orchestrator = createSmartTaskOrchestrator({ store, now: () => clock, isEnabled: async () => true, limits });
  const logs = [];
  const handler = createSmartTaskHandler({
    verifyCaller, orchestrator, allowedScopes: ['calendar:write', 'sms:send'], logger: (event, fields) => logs.push({ event, ...fields }),
    memberRoles: { async roleOf({ organisationId, subject }) { return ROLES[organisationId]?.[subject] ?? null; } },
  });
  const call = async (method, url, { token = 'tok-super-a', body, contentType = 'application/json' } = {}) => {
    const headers = { 'content-type': contentType, ...(token ? { authorization: `Bearer ${token}` } : {}) };
    const req = { method, url, headers };
    const payload = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
    req[Symbol.asyncIterator] = () => Readable.from(payload)[Symbol.asyncIterator]();
    const out = { status: null, headers: {}, text: '' };
    const res = { writeHead(status, h) { out.status = status; out.headers = h; }, end(text) { out.text = text ?? ''; } };
    out.handled = await handler(req, res);
    out.json = out.text ? JSON.parse(out.text) : null;
    return out;
  };
  return { call, store, logs, advance: (ms) => { clock += ms; } };
}

const createBody = (over = {}) => ({ taskId: 'task_1', actorId: 'usr_member', policy: { scope: 'calendar:write' }, ...over });

async function approvedTask(h) {
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: createBody() })).status, 201);
  const approved = await h.call('POST', '/v1/smart-tasks/task_1/approve', { body: { actorId: 'usr_admin' } });
  assert.equal(approved.status, 200);
  return approved;
}

test('create validates against the deployment scopes, and the app and organisation come from the token', async () => {
  const h = harness();
  const res = await h.call('POST', '/v1/smart-tasks', { body: createBody({ organisationId: ORG_B }) });
  assert.equal(res.status, 201);
  assert.equal(res.json.task.state, 'validated');
  assert.equal(res.json.task.organisationId, ORG_A, 'the body organisation is ignored');
  assert.equal(res.json.task.productId, 'supercharged');
  const lms = await h.call('POST', '/v1/smart-tasks', { token: 'tok-lms-a', body: createBody({ taskId: 'task_lms' }) });
  assert.equal(lms.json.task.productId, 'skilled');
  const other = await h.call('POST', '/v1/smart-tasks', { body: createBody({ taskId: 'task_2', productId: 'sorted' }) });
  assert.equal(other.status, 403);
  assert.equal(other.json.code, 'product_mismatch');
  const scope = await h.call('POST', '/v1/smart-tasks', { body: createBody({ taskId: 'task_3', policy: { scope: 'payments:send' } }) });
  assert.equal(scope.status, 422);
  assert.equal(scope.json.code, 'scope_not_permitted');
  assert.equal(scope.json.task.state, 'failed');
});

test('a missing, unknown or malformed token is refused before the body is read', async () => {
  const h = harness();
  for (const token of [null, 'nope']) {
    const res = await h.call('POST', '/v1/smart-tasks', { token, body: createBody() });
    assert.equal(res.status, 401);
    assert.equal(res.headers['www-authenticate'], 'Bearer');
  }
  assert.throws(() => callerFromVerified('sorted', { logtoSubject: 's', claims: {} }), /organisation claim/);
  assert.throws(() => callerFromVerified('sorted', { logtoSubject: 's', claims: { titan_organisation_id: 'org-1' } }), /organisation claim/);
  assert.equal(h.store.listEvents().length, 0);
});

test('replay: the same idempotency key returns the stored answer and adds no event', async () => {
  const h = harness();
  const first = await h.call('POST', '/v1/smart-tasks', { body: createBody({ idempotencyKey: 'create-1' }) });
  const again = await h.call('POST', '/v1/smart-tasks', { body: createBody({ idempotencyKey: 'create-1' }) });
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  assert.equal(again.json.task.state, 'validated');
  assert.equal(h.store.listEvents().length, 2, 'requested and validated, once each');
  const approve = { actorId: 'usr_admin', idempotencyKey: 'approve-1' };
  assert.equal((await h.call('POST', '/v1/smart-tasks/task_1/approve', { body: approve })).status, 200);
  const replay = await h.call('POST', '/v1/smart-tasks/task_1/approve', { body: approve });
  assert.equal(replay.json.replayed, true);
  assert.equal(h.store.listEvents().length, 3);
  const bad = await h.call('POST', '/v1/smart-tasks', { body: createBody({ taskId: 'task_9', idempotencyKey: 'x'.repeat(121) }) });
  assert.equal(bad.status, 400);
});

test('only an active owner or admin of the organisation may approve', async () => {
  const h = harness();
  await h.call('POST', '/v1/smart-tasks', { body: createBody() });
  for (const actorId of ['usr_member', 'usr_manager', 'usr_unknown', 'usr_owner_b']) {
    const res = await h.call('POST', '/v1/smart-tasks/task_1/approve', { body: { actorId } });
    assert.equal(res.status, 403, actorId);
    assert.equal(res.json.code, 'approver_not_permitted');
  }
  const owner = await h.call('POST', '/v1/smart-tasks/task_1/approve', { body: { actorId: 'usr_owner' } });
  assert.equal(owner.status, 200);
  assert.equal(owner.json.task.state, 'approved');
  assert.equal(owner.json.task.approval.approvedBy, 'usr_owner');
});

test('an owner cannot approve their own request', async () => {
  const h = harness();
  await h.call('POST', '/v1/smart-tasks', { body: createBody({ actorId: 'usr_admin' }) });
  const res = await h.call('POST', '/v1/smart-tasks/task_1/approve', { body: { actorId: 'usr_admin' } });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'self_approval_refused');
});

test('approval expiry: a start after the approval window fails the task', async () => {
  const h = harness();
  await approvedTask(h);
  h.advance(15 * 60 * 1000 + 1);
  const res = await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'executing' } });
  assert.equal(res.status, 409);
  assert.equal(res.json.code, 'approval_expired');
  assert.equal(res.json.task.state, 'failed');
});

test('result and escalate: executing, succeeded only with a receipt, failed, then manual intervention', async () => {
  const h = harness();
  await approvedTask(h);
  assert.equal((await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'executing' } })).json.task.state, 'executing');
  const noReceipt = await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'succeeded' } });
  assert.equal(noReceipt.status, 400);
  assert.equal(noReceipt.json.code, 'receipt_required');
  const failed = await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'failed', reason: 'provider timeout' } });
  assert.equal(failed.json.task.state, 'failed');
  const unknown = await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'done' } });
  assert.equal(unknown.status, 400);
  const escalated = await h.call('POST', '/v1/smart-tasks/task_1/escalate', { body: { actorId: 'usr_admin' } });
  assert.equal(escalated.status, 200);
  assert.equal(escalated.json.task.state, 'manual_intervention');
  const again = await h.call('POST', '/v1/smart-tasks/task_1/escalate', { body: { actorId: 'usr_admin' } });
  assert.equal(again.status, 409);
});

test('succeeded with a receipt is the only completed outcome', async () => {
  const h = harness();
  await approvedTask(h);
  await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'executing' } });
  const done = await h.call('POST', '/v1/smart-tasks/task_1/result', { body: { actorId: 'svc-agent', status: 'succeeded', receipt } });
  assert.equal(done.json.task.state, 'succeeded');
  assert.equal(done.json.task.receipt.receiptId, 'rcpt_1');
});

test('wrong organisation: another organisation token cannot read, approve, report or escalate the task', async () => {
  const h = harness();
  await h.call('POST', '/v1/smart-tasks', { body: createBody() });
  const read = await h.call('GET', '/v1/smart-tasks/task_1', { token: 'tok-super-b' });
  assert.equal(read.status, 404);
  const approve = await h.call('POST', '/v1/smart-tasks/task_1/approve', { token: 'tok-super-b', body: { actorId: 'usr_owner_b' } });
  assert.equal(approve.status, 404);
  const result = await h.call('POST', '/v1/smart-tasks/task_1/result', { token: 'tok-super-b', body: { actorId: 'x', status: 'failed' } });
  assert.equal(result.status, 404);
  const escalate = await h.call('POST', '/v1/smart-tasks/task_1/escalate', { token: 'tok-super-b', body: { actorId: 'x' } });
  assert.equal(escalate.status, 404);
  const own = await h.call('GET', '/v1/smart-tasks/task_1', { token: 'tok-sorted-a' });
  assert.equal(own.status, 200, 'another product of the same organisation can read it');
  const dup = await h.call('POST', '/v1/smart-tasks', { token: 'tok-super-b', body: createBody() });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'duplicate_task');
});

test('a task over the plan limit is refused with 429 and the limit detail', async () => {
  const limits = { async allowanceFor() { return { kind: 'daily_limit', perDay: 1 }; } };
  const h = harness({ limits });
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: createBody() })).status, 201);
  const over = await h.call('POST', '/v1/smart-tasks', { body: createBody({ taskId: 'task_2' }) });
  assert.equal(over.status, 429);
  assert.equal(over.json.code, 'daily_limit_reached');
  assert.equal(over.json.detail.limit, 1);
  assert.equal(over.json.detail.productId, 'supercharged');
});

test('a store or outbox failure answers 503 and logs only the error class', async () => {
  const h = harness({ failStore: true });
  const res = await h.call('POST', '/v1/smart-tasks', { body: createBody() });
  assert.equal(res.status, 503);
  assert.equal(res.json.code, 'store_unavailable');
  assert.equal(await h.store.get('task_1'), null);
  const line = h.logs.find((l) => l.outcome === 'store_unavailable');
  assert.equal(line.error_class, 'Error');
  assert.ok(!JSON.stringify(h.logs).includes('outbox write failed'));
});

test('methods, queries, bodies and unknown paths', async () => {
  const h = harness();
  assert.equal((await h.call('GET', '/v1/smart-tasks')).status, 405);
  assert.equal((await h.call('POST', '/v1/smart-tasks/task_1')).status, 405);
  assert.equal((await h.call('GET', '/v1/smart-tasks/task_1?x=1')).status, 400);
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: '{' })).status, 400);
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: '[]' })).status, 400);
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: createBody(), contentType: 'text/plain' })).status, 415);
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: { pad: 'x'.repeat(9000) } })).status, 413);
  assert.equal((await h.call('POST', '/v1/smart-tasks', { body: createBody({ policy: 'calendar:write' }) })).status, 400);
  assert.equal((await h.call('GET', '/v1/other')).handled, false);
  assert.equal((await h.call('GET', '/v1/smart-tasks/bad%20id')).handled, false);
});

test('mount: off by default, and on only with valid settings and a ready database', async () => {
  assert.equal(readSmartTasksGate({}), false);
  assert.equal(readSmartTasksGate({ TITAN_SMART_TASKS_ENABLED: '0' }), false);
  assert.throws(() => readSmartTasksGate({ TITAN_SMART_TASKS_ENABLED: 'yes' }), /TITAN_SMART_TASKS_ENABLED/);
  assert.equal(await createSmartTaskMount({ env: {} }), null);
  const env = { TITAN_SMART_TASKS_ENABLED: '1', TITAN_OIDC_ISSUER: 'https://auth.example.test/oidc', TITAN_OIDC_JWKS_URI: 'https://auth.example.test/oidc/jwks' };
  assert.throws(() => readSmartTaskSettings(env), /TITAN_SMART_TASKS_PRODUCTS.*TITAN_SMART_TASKS_SCOPES/);
  assert.throws(() => readSmartTaskSettings({ ...env, TITAN_SMART_TASKS_PRODUCTS: 'desk', TITAN_SMART_TASKS_SCOPES: 'a' }), /TITAN_SMART_TASKS_PRODUCTS/);
  assert.throws(() => readSmartTaskSettings({ ...env, TITAN_SMART_TASKS_PRODUCTS: 'sorted', TITAN_SMART_TASKS_SCOPES: 'a,a' }), /TITAN_SMART_TASKS_SCOPES/);
  const good = { ...env, TITAN_SMART_TASKS_PRODUCTS: 'supercharged,lms', TITAN_SMART_TASKS_SCOPES: 'calendar:write' };
  assert.deepEqual(readSmartTaskSettings(good), { products: ['supercharged', 'lms'], scopes: ['calendar:write'], copyToOutbox: false });
  assert.equal(readSmartTaskSettings({ ...good, TITAN_SMART_TASKS_OUTBOX: '1' }).copyToOutbox, true);
  assert.throws(() => readSmartTaskSettings({ ...good, TITAN_SMART_TASKS_OUTBOX: 'true' }), /TITAN_SMART_TASKS_OUTBOX/);
  await assert.rejects(createSmartTaskMount({ env: good }), /no Central database pool/);
  const pool = { connect() {}, query() {} };
  const notReady = () => ({ async verifyReady() { throw new Error('role missing'); }, async roleOf() { return null; } });
  await assert.rejects(createSmartTaskMount({ env: good, pool, createRoles: notReady }), /apply migrations 0040, 0044 and 0047/);
  const stores = [];
  const mount = (extra) => createSmartTaskMount({
    env: { ...good, ...extra }, pool, verifyCaller,
    createRoles: () => ({ async verifyReady() {}, async roleOf() { return 'owner'; } }),
    createStore: (options) => { stores.push(options); return createMemorySmartTaskStore(); },
    createLimits: () => ({ async allowanceFor() { return null; } }),
  });
  assert.equal(typeof await mount({}), 'function');
  assert.equal(stores[0].copyToOutbox, false, 'no outbox copy unless TITAN_SMART_TASKS_OUTBOX=1');
  assert.equal(typeof await mount({ TITAN_SMART_TASKS_OUTBOX: '1' }), 'function');
  assert.equal(stores[1].copyToOutbox, true, 'the outbox switch turns the copy on');
});
