/** Shared smart task orchestration for Front Desk AI Agent work (issue #159).
 *
 * A smart task moves through one state machine:
 *   requested -> validated -> approved -> executing -> succeeded
 *                                                  \-> failed -> approved (retry), compensated, or manual_intervention
 *   validated or approved -> paused -> (back to the state it was paused from)
 * A prompt or a plan is not a task. Only a succeeded task with an executor receipt counts as completed.
 *
 * Every command is tenant scoped (organisationId must match the task), idempotent by idempotencyKey, and
 * emits one outbox event per state change. The whole module is behind an injected gate (isEnabled), which
 * the caller should wire to a declared config flag. The default gate is closed.
 *
 * Contract: SMART_TASK_CONTRACT_VERSION, carried on every event. Documented in docs/SMART_TASKS.md, which a test keeps
 * in step with this file. Stores: createMemorySmartTaskStore (here) and createPostgresSmartTaskStore
 * (smart-task-orchestration-pg.mjs, migration 0040). Store methods receive the organisation id as a last argument so a
 * database store can scope every read and write to that organisation.
 *
 * Limits (migration 0044, smart-task-limits.mjs): a task may name the product (app) it runs for. Each new task with a
 * product is counted per organisation, product and Australia/Melbourne day and month, in the same write as the task.
 * With a `limits` source, the organisation's current plan for that product sets the limit, a task without a product is
 * refused (product_required), and a task over the limit is refused (daily_limit_reached, monthly_limit_reached).
 */
import { SMART_TASK_LIMIT_CODES, SMART_TASK_PRODUCTS, usageCounters } from './smart-task-limits.mjs';

/** Version of the task, event and receipt shapes in this file. Bump it when any of them changes.
 * 0.2.0: tasks carry productId (string or null); limit refusals. */
export const SMART_TASK_CONTRACT_VERSION = '0.2.0';

export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_REASON_CHARS = 200;
const ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;

/** Allowed moves. Pause and resume are handled separately because they return to a saved state. */
const TRANSITIONS = Object.freeze({
 requested: ['validated', 'failed'],
 validated: ['approved', 'failed'],
 approved: ['executing', 'failed'],
 executing: ['succeeded', 'failed'],
 failed: ['approved', 'compensated', 'manual_intervention'],
 paused: [],
 succeeded: [],
 compensated: [],
 manual_intervention: [],
});
const PAUSABLE = new Set(['validated', 'approved']);

export const SMART_TASK_STATES = Object.freeze(Object.keys(TRANSITIONS));
/** Every move a task can make, pause and resume included, as [from, to] pairs. Migration 0040 refuses any other. */
export const SMART_TASK_EDGES = Object.freeze([
 ...Object.entries(TRANSITIONS).flatMap(([from, tos]) => tos.map((to) => [from, to])),
 ...[...PAUSABLE].map((from) => [from, 'paused']),
 ...[...PAUSABLE].map((to) => ['paused', to]),
 ['paused', 'failed'], // resume after the approval window has passed
].map((edge) => Object.freeze(edge)));

/** Refusal with a stable code. Stores throw it for stale_version, duplicate_task, invalid_request and the limit codes.
 * A limit refusal carries detail: { productId, period, periodStart, limit }. */
export class SmartTaskError extends Error {
 constructor(code, message = code, detail = undefined) {
  super(message);
  this.name = 'SmartTaskError';
  this.code = code;
  if (detail) this.detail = detail;
 }
}

const usageKey = (organisationId, c) => `${organisationId}\u0000${c.productId}\u0000${c.period}\u0000${c.periodStart}`;
/** Throws the limit refusal for the first counter that is full. */
function checkUsage(read, organisationId, usage) {
 for (const c of usage) {
  if (c.limit !== null && (read(usageKey(organisationId, c)) ?? 0) >= c.limit) {
   throw new SmartTaskError(SMART_TASK_LIMIT_CODES[c.period], SMART_TASK_LIMIT_CODES[c.period],
    { productId: c.productId, period: c.period, periodStart: c.periodStart, limit: c.limit });
  }
 }
}

const clip = (value) => String(value ?? '').slice(0, MAX_REASON_CHARS);
const isId = (value) => typeof value === 'string' && ID_RE.test(value);

/** In-memory store with optimistic versions. createPostgresSmartTaskStore has the same methods. The organisation id
 * passed as a last argument is ignored here; the orchestrator checks it on every command. */
export function createMemorySmartTaskStore() {
 const tasks = new Map();
 const events = new Map();
 const results = new Map();
 const usage = new Map();
 const putSync = (task, expectedVersion) => {
  const current = tasks.get(task.taskId);
  if ((current ? current.version : 0) !== expectedVersion) throw new SmartTaskError('stale_version');
  tasks.set(task.taskId, structuredClone(task));
 };
 const appendSync = (event) => {
  // Keyed by eventId, so a replayed write does not create a second event.
  if (!events.has(event.eventId)) events.set(event.eventId, structuredClone(event));
 };
 return {
  async get(taskId) {
   const t = tasks.get(taskId);
   return t ? structuredClone(t) : null;
  },
  async put(task, expectedVersion) { putSync(task, expectedVersion); },
  async appendEvent(event) { appendSync(event); },
  /** put and appendEvent together, and for a new task the usage counters. A database store does all in one transaction.
   * The check, the writes and the counts run without yielding, so concurrent creates cannot lose a count. */
  async putWithEvent(task, expectedVersion, event, { usage: counters } = {}) {
   const counted = expectedVersion === 0 && Array.isArray(counters) ? counters : [];
   if (counted.length === 0) {
    await this.put(task, expectedVersion);
    await this.appendEvent(event);
    return;
   }
   checkUsage((k) => usage.get(k), task.organisationId, counted);
   putSync(task, expectedVersion);
   appendSync(event);
   for (const c of counted) usage.set(usageKey(task.organisationId, c), (usage.get(usageKey(task.organisationId, c)) ?? 0) + 1);
  },
  /** Usage counters of one organisation: [{ productId, period, periodStart, used }]. */
  async listUsage(organisationId) {
   return [...usage.entries()].filter(([k]) => k.startsWith(`${organisationId}\u0000`)).map(([k, used]) => {
    const [, productId, period, periodStart] = k.split('\u0000');
    return { productId, period, periodStart, used };
   });
  },
  async recall(taskId, key) {
   return results.get(`${taskId}\u0000${key}`) ?? null;
  },
  async remember(taskId, key, result) {
   results.set(`${taskId}\u0000${key}`, structuredClone(result));
  },
  listEvents: () => [...events.values()].map((e) => structuredClone(e)),
 };
}

/** A task counts as completed only when the executor produced a succeeded receipt. Prompts never count. */
export function isCompletedTask(task) {
 return !!task && task.state === 'succeeded' && !!task.receipt &&
  isId(task.receipt.receiptId) && task.receipt.outcome === 'completed';
}

export function countCompletedTasks(tasks) {
 return tasks.filter(isCompletedTask).length;
}

export function createSmartTaskOrchestrator({ store = createMemorySmartTaskStore(), isEnabled = async () => false,
 now = () => Date.now(), onEvent = () => {}, limits = null } = {}) {
 if (!store || typeof store.get !== 'function') throw TypeError('store required');
 if (limits !== null && typeof limits?.allowanceFor !== 'function') throw TypeError('limits needs allowanceFor');

 async function run(command, { organisationId, taskId, idempotencyKey, actorId }, work) {
  if (!(await isEnabled({ organisationId }))) return { ok: false, code: 'feature_disabled' };
  if (!isId(organisationId) || !isId(taskId) || typeof actorId !== 'string' || !actorId) {
   return { ok: false, code: 'invalid_request' };
  }
  if (idempotencyKey !== undefined && !isId(idempotencyKey)) return { ok: false, code: 'invalid_request' };
  // The replay key is scoped to the organisation, so another tenant's stored result is never returned.
  const replayKey = `${organisationId}\u0000${command}\u0000${idempotencyKey}`;
  let result;
  try {
   if (idempotencyKey) {
    const seen = await store.recall(taskId, replayKey, organisationId);
    if (seen) return { ...seen, replayed: true };
   }
   const task = command === 'create' ? null : await store.get(taskId, organisationId);
   if (command !== 'create' && (!task || task.organisationId !== organisationId)) return { ok: false, code: 'not_found' };
   result = await work(task);
  } catch (err) {
   if (err instanceof SmartTaskError) return { ok: false, code: err.code, ...(err.detail ? { detail: err.detail } : {}) };
   throw err;
  }
  if (idempotencyKey) await store.remember(taskId, replayKey, result, organisationId);
  return result;
 }

 /** Persist a refusal that the task itself must record (for example an expired approval), and report it as not ok. */
 async function refuse(task, to, code, patch = {}) {
  const moved = await move(task, to, { reason: code, ...patch });
  return { ok: false, code, task: moved.task };
 }

 /** Move a task to a new state, bump the version, and emit one event. */
 async function move(task, to, patch = {}) {
  const from = task.state;
  const next = { ...task, ...patch, state: to, version: task.version + 1, updatedAt: new Date(now()).toISOString() };
  const event = {
   eventId: `${task.taskId}:${next.version}`, type: `smart_task.${to}`, organisationId: task.organisationId,
   taskId: task.taskId, from, to, at: next.updatedAt, contractVersion: SMART_TASK_CONTRACT_VERSION,
  };
  await save(next, task.version, event);
  try { onEvent(event); } catch { /* observability failure must not change the task */ }
  return { ok: true, task: next };
 }

 /** Task and event in one write when the store supports it (PostgreSQL: one transaction), with the usage counters of a
  * new task. A store without putWithEvent cannot count, so it cannot take a counted task. */
 async function save(task, expectedVersion, event, usage = null) {
  if (typeof store.putWithEvent === 'function') {
   return usage ? store.putWithEvent(task, expectedVersion, event, { usage }) : store.putWithEvent(task, expectedVersion, event);
  }
  if (usage) throw TypeError('a store without putWithEvent cannot count smart tasks');
  await store.put(task, expectedVersion);
  await store.appendEvent(event);
 }

 function assertCan(task, to) {
  if (!TRANSITIONS[task.state]?.includes(to)) throw new SmartTaskError('invalid_transition');
 }

 return {
  /** Create a task in requested. Policy is copied from Front Desk: scope, attempts, approval window, compensation.
   * productId: the app the task runs for (SMART_TASK_PRODUCTS). Counted, and limited by the plan when limits is set. */
  async create({ organisationId, taskId, actorId, policy = {}, productId = null, idempotencyKey }) {
   return run('create', { organisationId, taskId, actorId, idempotencyKey }, async () => {
    const existing = await store.get(taskId, organisationId);
    if (existing) throw new SmartTaskError('duplicate_task');
    if (!isId(policy.scope)) throw new SmartTaskError('invalid_policy');
    const maxAttempts = policy.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const approvalTtlMs = policy.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) throw new SmartTaskError('invalid_policy');
    if (!Number.isSafeInteger(approvalTtlMs) || approvalTtlMs < 1000 || approvalTtlMs > 86_400_000) {
     throw new SmartTaskError('invalid_policy');
    }
    if (productId !== null && !SMART_TASK_PRODUCTS.includes(productId)) throw new SmartTaskError('invalid_request');
    if (productId === null && limits) throw new SmartTaskError('product_required');
    const at = now();
    let usage = null;
    if (productId !== null) {
     const allowance = limits ? await limits.allowanceFor({ organisationId, productId }) : null;
     usage = usageCounters({ productId, allowance, atMs: at });
    }
    const task = {
     taskId, organisationId, productId, requestedBy: actorId, state: 'requested', version: 1, attempts: 0,
     policy: { scope: policy.scope, maxAttempts, approvalTtlMs, compensatable: policy.compensatable === true },
     approval: null, receipt: null, pausedFrom: null, reason: null,
     createdAt: new Date(at).toISOString(), updatedAt: new Date(at).toISOString(),
    };
    const event = {
     eventId: `${taskId}:1`, type: 'smart_task.requested', organisationId, taskId, from: null, to: 'requested',
     at: task.createdAt, contractVersion: SMART_TASK_CONTRACT_VERSION,
    };
    await save(task, 0, event, usage);
    try { onEvent(event); } catch { /* ignored */ }
    return { ok: true, task: await store.get(taskId, organisationId) };
   });
  },

  /** requested -> validated, or failed when the policy scope is not permitted for this organisation. */
  async validate({ organisationId, taskId, actorId, allowedScopes = [], idempotencyKey }) {
   return run('validate', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'validated');
    if (!allowedScopes.includes(task.policy.scope)) return refuse(task, 'failed', 'scope_not_permitted');
    return move(task, 'validated');
   });
  },

  /** validated -> approved. The approver must differ from the requester. Approval expires after the policy window. */
  async approve({ organisationId, taskId, actorId, idempotencyKey }) {
   return run('approve', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'approved');
    if (actorId === task.requestedBy) throw new SmartTaskError('self_approval_refused');
    const expiresAt = new Date(now() + task.policy.approvalTtlMs).toISOString();
    return move(task, 'approved', { approval: { approvedBy: actorId, expiresAt } });
   });
  },

  /** Hold a validated or approved task. Resume returns it to the same state. */
  async pause({ organisationId, taskId, actorId, idempotencyKey }) {
   return run('pause', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    if (!PAUSABLE.has(task.state)) throw new SmartTaskError('invalid_transition');
    return move(task, 'paused', { pausedFrom: task.state });
   });
  },

  /** Resume a paused task. If its approval window has passed while paused, it fails with approval_expired. */
  async resume({ organisationId, taskId, actorId, idempotencyKey }) {
   return run('resume', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    if (task.state !== 'paused') throw new SmartTaskError('invalid_transition');
    const target = task.pausedFrom;
    if (target === 'approved' && task.approval && Date.parse(task.approval.expiresAt) <= now()) {
     return refuse(task, 'failed', 'approval_expired', { pausedFrom: null });
    }
    return move(task, target, { pausedFrom: null });
   });
  },

  /** approved -> executing. Refused, and the task fails, when the approval window has passed. */
  async start({ organisationId, taskId, actorId, idempotencyKey }) {
   return run('start', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'executing');
    if (!task.approval || Date.parse(task.approval.expiresAt) <= now()) {
     return refuse(task, 'failed', 'approval_expired');
    }
    return move(task, 'executing', { attempts: task.attempts + 1 });
   });
  },

  /** executing -> succeeded, only with a receipt from the executor. */
  async succeed({ organisationId, taskId, actorId, receipt, idempotencyKey }) {
   return run('succeed', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'succeeded');
    if (!receipt || !isId(receipt.receiptId) || receipt.outcome !== 'completed') {
     throw new SmartTaskError('receipt_required');
    }
    return move(task, 'succeeded', { receipt: { receiptId: receipt.receiptId, outcome: 'completed', executor: clip(receipt.executor) } });
   });
  },

  /** executing -> failed, with a short reason. */
  async fail({ organisationId, taskId, actorId, reason, idempotencyKey }) {
   return run('fail', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'failed');
    return move(task, 'failed', { reason: clip(reason) || 'execution_failed' });
   });
  },

  /** failed -> approved for another attempt, while attempts remain and the approval is still valid. */
  async retry({ organisationId, taskId, actorId, idempotencyKey }) {
   return run('retry', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    if (task.state !== 'failed') throw new SmartTaskError('invalid_transition');
    if (task.attempts >= task.policy.maxAttempts) throw new SmartTaskError('retries_exhausted');
    if (!task.approval || Date.parse(task.approval.expiresAt) <= now()) throw new SmartTaskError('approval_expired');
    return move(task, 'approved', { reason: null });
   });
  },

  /** failed -> manual_intervention when retries are exhausted or an operator takes it over. */
  async escalate({ organisationId, taskId, actorId, idempotencyKey }) {
   return run('escalate', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'manual_intervention');
    return move(task, 'manual_intervention');
   });
  },

  /** failed -> compensated. Only for policies that allow compensation, and with a compensation receipt. */
  async compensate({ organisationId, taskId, actorId, receipt, idempotencyKey }) {
   return run('compensate', { organisationId, taskId, actorId, idempotencyKey }, async (task) => {
    assertCan(task, 'compensated');
    if (!task.policy.compensatable) throw new SmartTaskError('not_compensatable');
    if (!receipt || !isId(receipt.receiptId)) throw new SmartTaskError('receipt_required');
    return move(task, 'compensated', { receipt: { receiptId: receipt.receiptId, outcome: 'compensated', executor: clip(receipt.executor) } });
   });
  },

  /** Read one task for its own organisation only. */
  async read({ organisationId, taskId }) {
   if (!isId(organisationId) || !isId(taskId)) return null;
   const task = await store.get(taskId, organisationId);
   return task && task.organisationId === organisationId ? task : null;
  },
 };
}
