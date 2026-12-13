import test from 'node:test';
import assert from 'node:assert/strict';
import {
 createSmartTaskOrchestrator, createMemorySmartTaskStore, countCompletedTasks, isCompletedTask,
 DEFAULT_APPROVAL_TTL_MS,
} from '../src/smart-task-orchestration.mjs';

const ORG = 'org_alpha_0001';
const OTHER_ORG = 'org_beta_0002';
const TASK = 'task_0001';
const REQUESTER = 'usr_requester';
const APPROVER = 'usr_approver';
const SCOPES = ['calendar:write', 'booking:write'];

function harness({ enabled = true, start = Date.parse('2026-12-09T10:00:00.000Z'), store = createMemorySmartTaskStore() } = {}) {
 let clock = start;
 const events = [];
 const orchestrator = createSmartTaskOrchestrator({
  store, now: () => clock, isEnabled: async () => enabled, onEvent: (e) => events.push(e),
 });
 return {
  o: orchestrator, store, events,
  advance: (ms) => { clock += ms; },
 };
}

const policy = (extra = {}) => ({ scope: 'calendar:write', ...extra });

async function createAndValidate(o, extra = {}) {
 await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy(extra) });
 return o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES });
}

async function approvedTask(o, extra = {}) {
 await createAndValidate(o, extra);
 return o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER });
}

const receipt = (id = 'rcpt_0001') => ({ receiptId: id, outcome: 'completed', executor: 'front-desk-agent' });

test('the orchestrator is closed by default: no command runs and nothing is stored', async () => {
 const store = createMemorySmartTaskStore();
 const o = createSmartTaskOrchestrator({ store });
 const r = await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy() });
 assert.deepEqual(r, { ok: false, code: 'feature_disabled' });
 assert.equal(await store.get(TASK), null);
});

test('happy path: requested to succeeded with a receipt, one event per state change', async () => {
 const { o, events } = harness();
 const created = await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy() });
 assert.equal(created.task.state, 'requested');
 await o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES });
 await o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER });
 const started = await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(started.task.state, 'executing');
 assert.equal(started.task.attempts, 1);
 const done = await o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: receipt() });
 assert.equal(done.ok, true);
 assert.equal(done.task.state, 'succeeded');
 assert.deepEqual(events.map((e) => e.to), ['requested', 'validated', 'approved', 'executing', 'succeeded']);
 assert.equal(new Set(events.map((e) => e.eventId)).size, events.length);
 assert.ok(events.every((e) => e.organisationId === ORG && e.taskId === TASK));
});

test('a prompt or a validated plan is not a completed task', async () => {
 const { o } = harness();
 await createAndValidate(o);
 const read = await o.read({ organisationId: ORG, taskId: TASK });
 assert.equal(read.state, 'validated');
 assert.equal(isCompletedTask(read), false);
 assert.equal(countCompletedTasks([read]), 0);
});

test('success without an executor receipt is refused and the task does not move', async () => {
 const { o } = harness();
 await approvedTask(o);
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 const r = await o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: { receiptId: 'rcpt_x', outcome: 'prompted' } });
 assert.deepEqual(r, { ok: false, code: 'receipt_required' });
 assert.equal((await o.read({ organisationId: ORG, taskId: TASK })).state, 'executing');
});

test('the requester cannot approve their own task', async () => {
 const { o } = harness();
 await createAndValidate(o);
 const r = await o.approve({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(r.code, 'self_approval_refused');
 assert.equal((await o.read({ organisationId: ORG, taskId: TASK })).state, 'validated');
});

test('a scope the organisation does not permit fails the task at validation', async () => {
 const { o } = harness();
 await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy({ scope: 'payments:write' }) });
 const r = await o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES });
 assert.equal(r.code, 'scope_not_permitted');
 assert.equal(r.task.state, 'failed');
});

test('invalid transitions are refused', async () => {
 const { o } = harness();
 await createAndValidate(o);
 assert.equal((await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER })).code, 'invalid_transition');
 assert.equal((await o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: receipt() })).code, 'invalid_transition');
 assert.equal((await o.retry({ organisationId: ORG, taskId: TASK, actorId: REQUESTER })).code, 'invalid_transition');
});

test('pause holds a task and resume returns it to the state it was paused from', async () => {
 const { o } = harness();
 await approvedTask(o);
 const paused = await o.pause({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(paused.task.state, 'paused');
 assert.equal((await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER })).code, 'invalid_transition');
 const resumed = await o.resume({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(resumed.task.state, 'approved');
});

test('a task paused past its approval window fails with approval_expired on resume', async () => {
 const { o, advance } = harness();
 await approvedTask(o);
 await o.pause({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 advance(DEFAULT_APPROVAL_TTL_MS + 1);
 const r = await o.resume({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(r.code, 'approval_expired');
 assert.equal(r.task.state, 'failed');
});

test('start is refused and the task fails once the approval has expired', async () => {
 const { o, advance } = harness();
 await approvedTask(o, { approvalTtlMs: 60_000 });
 advance(60_000);
 const r = await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(r.code, 'approval_expired');
 assert.equal((await o.read({ organisationId: ORG, taskId: TASK })).state, 'failed');
});

test('retry returns a failed task to approved while attempts remain, then stops', async () => {
 const { o } = harness();
 await approvedTask(o, { maxAttempts: 2 });
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 await o.fail({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, reason: 'calendar timeout' });
 const retried = await o.retry({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(retried.task.state, 'approved');
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 await o.fail({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, reason: 'calendar timeout' });
 assert.equal((await o.retry({ organisationId: ORG, taskId: TASK, actorId: REQUESTER })).code, 'retries_exhausted');
});

test('retry is refused when the approval has expired', async () => {
 const { o, advance } = harness();
 await approvedTask(o, { approvalTtlMs: 60_000 });
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 await o.fail({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, reason: 'upstream 503' });
 advance(60_000);
 assert.equal((await o.retry({ organisationId: ORG, taskId: TASK, actorId: REQUESTER })).code, 'approval_expired');
});

test('a failed task with no retries left can go to manual intervention', async () => {
 const { o } = harness();
 await approvedTask(o);
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 await o.fail({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, reason: 'x'.repeat(500) });
 const esc = await o.escalate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 assert.equal(esc.task.state, 'manual_intervention');
 assert.equal(esc.task.reason.length, 200);
});

test('compensation needs a compensatable policy and a receipt, and rolls a failed task back', async () => {
 const { o } = harness();
 await approvedTask(o);
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 await o.fail({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, reason: 'partial write' });
 assert.equal((await o.compensate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: { receiptId: 'rcpt_c' } })).code, 'not_compensatable');
 assert.equal((await o.escalate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER })).task.state, 'manual_intervention');
});

test('a compensatable task compensates only with a compensation receipt', async () => {
 const { o } = harness();
 await approvedTask(o, { compensatable: true });
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 await o.fail({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, reason: 'partial write' });
 assert.equal((await o.compensate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: {} })).code, 'receipt_required');
 const done = await o.compensate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: { receiptId: 'rcpt_c' } });
 assert.equal(done.task.state, 'compensated');
 assert.equal(isCompletedTask(done.task), false);
});

test('a replayed command with the same idempotency key returns the stored result and adds no event', async () => {
 const { o, events } = harness();
 await approvedTask(o);
 await o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
 const first = await o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: receipt(), idempotencyKey: 'key_0001' });
 const again = await o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt: receipt(), idempotencyKey: 'key_0001' });
 assert.equal(again.replayed, true);
 assert.equal(again.task.state, first.task.state);
 assert.equal(events.filter((e) => e.to === 'succeeded').length, 1);
});

test('another organisation cannot see or move a task', async () => {
 const { o, store } = harness();
 await createAndValidate(o);
 const before = await store.get(TASK);
 assert.equal((await o.approve({ organisationId: OTHER_ORG, taskId: TASK, actorId: APPROVER })).code, 'not_found');
 assert.equal(await o.read({ organisationId: OTHER_ORG, taskId: TASK }), null);
 assert.deepEqual(await store.get(TASK), before);
});

test('a store failure leaves the task in its last state and surfaces the error', async () => {
 const base = createMemorySmartTaskStore();
 let failNext = false;
 const store = { ...base, put: async (task, v) => { if (failNext) throw new Error('database unavailable'); return base.put(task, v); } };
 const { o } = harness({ store });
 await createAndValidate(o);
 failNext = true;
 await assert.rejects(o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER }), /database unavailable/);
 assert.equal((await o.read({ organisationId: ORG, taskId: TASK })).state, 'validated');
});

test('a stale write is refused by the store version check', async () => {
 const store = createMemorySmartTaskStore();
 const { o } = harness({ store });
 await createAndValidate(o);
 const current = await store.get(TASK);
 await assert.rejects(store.put({ ...current, state: 'failed' }, current.version - 1), { code: 'stale_version' });
});

test('invalid policies and duplicate tasks are refused', async () => {
 const { o } = harness();
 assert.equal((await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: {} })).code, 'invalid_policy');
 assert.equal((await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy({ maxAttempts: 0 }) })).code, 'invalid_policy');
 assert.equal((await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy({ approvalTtlMs: 5 }) })).code, 'invalid_policy');
 await createAndValidate(o);
 assert.equal((await o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy() })).code, 'duplicate_task');
});

test('malformed identifiers are refused before any state is read', async () => {
 const { o } = harness();
 assert.equal((await o.approve({ organisationId: 'bad org', taskId: TASK, actorId: APPROVER })).code, 'invalid_request');
 assert.equal((await o.approve({ organisationId: ORG, taskId: TASK, actorId: '' })).code, 'invalid_request');
 assert.equal((await o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER, idempotencyKey: 'a b' })).code, 'invalid_request');
});

test('an idempotency key from one organisation never replays another organisation\'s result', async () => {
 const { o } = harness();
 await createAndValidate(o);
 const first = await o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER, idempotencyKey: 'idem_shared' });
 assert.equal(first.ok, true);
 // A caller from another tenant who knows the task id and key must get a tenant refusal, not the stored task.
 const crossTenant = await o.approve({ organisationId: OTHER_ORG, taskId: TASK, actorId: APPROVER, idempotencyKey: 'idem_shared' });
 assert.deepEqual(crossTenant, { ok: false, code: 'not_found' });
 const read = await o.read({ organisationId: OTHER_ORG, taskId: TASK });
 assert.equal(read, null);
});

// Feature flag for issue #159. The declared default must be off, and the gate must refuse every command while it is off.
import { FLAG_DECLARATIONS } from '../src/config-declarations.mjs';
import { createFlagRegistry } from '../../../packages/control-plane/dist/index.js';

const FLAG = { product: 'central', key: 'smart_task_orchestration' };

test('the smart task flag is declared as a boolean with default off and an owner', () => {
 const registry = createFlagRegistry(FLAG_DECLARATIONS);
 const declared = registry.get(FLAG.product, FLAG.key);
 assert.equal(declared.spec.type, 'boolean');
 assert.equal(declared.default, false);
 assert.ok(declared.owner.length > 0);
});

test('the orchestrator refuses to run while the declared flag is off, and runs once it is on', async () => {
 const registry = createFlagRegistry(FLAG_DECLARATIONS);
 const declaredDefault = registry.get(FLAG.product, FLAG.key).default;

 const closedStore = createMemorySmartTaskStore();
 const closed = createSmartTaskOrchestrator({ store: closedStore, isEnabled: async () => declaredDefault });
 assert.deepEqual(
  await closed.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy() }),
  { ok: false, code: 'feature_disabled' },
 );
 assert.equal(await closedStore.get(TASK), null);

 const openStore = createMemorySmartTaskStore();
 const open = createSmartTaskOrchestrator({ store: openStore, isEnabled: async () => true });
 const r = await open.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: policy() });
 assert.equal(r.ok, true);
 assert.equal(r.task.state, 'requested');
});
