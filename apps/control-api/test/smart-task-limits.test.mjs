// Smart Task limits (owner decision 2026-12-13): periods, plan allowances and the in-memory store's counting.
// The PostgreSQL counting and concurrency are in smart-task-limits-pg.test.mjs; the grants in tests/sql/smart_task_limits_0044.sql.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CATALOGUE_PRODUCTS, PLAN_CATALOGUE, STANDARD_AI_SMART_TASKS_PER_DAY, UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH } from '../../../packages/control-plane/dist/index.js';
import { createMemorySmartTaskStore, createSmartTaskOrchestrator } from '../src/smart-task-orchestration.mjs';
import {
  ACCOUNT_USAGE_KEY, SMART_TASK_LIMIT_CODES, SMART_TASK_PRODUCTS, createCatalogueSmartTaskLimits, mostGenerousAllowance,
  smartTaskPeriods, usageCounters,
} from '../src/smart-task-limits.mjs';

const ORG = '00000000-0000-4000-8000-0000000005a1';
const OTHER = '00000000-0000-4000-8000-0000000005b2';
const STANDARD = { kind: 'daily_limit', perDay: 3, scope: 'per_app' };

function harness({ allowance = STANDARD, plans, start = Date.parse('2026-12-13T01:00:00.000Z') } = {}) {
  let at = start;
  const store = createMemorySmartTaskStore();
  const limits = plans
    ? createCatalogueSmartTaskLimits({ currentPlanIds: async (org) => plans[org] ?? [] })
    : { allowanceFor: async () => allowance };
  const o = createSmartTaskOrchestrator({ store, isEnabled: async () => true, now: () => at, limits });
  let n = 0;
  const create = (productId, organisationId = ORG) => o.create({ organisationId, taskId: `task_${++n}`, actorId: 'usr_requester', policy: { scope: 'calendar:write' }, productId });
  return { o, store, create, advance: (ms) => { at += ms; }, setTime: (ms) => { at = ms; } };
}

test('periods follow the Australia/Melbourne calendar, daylight saving included', () => {
  assert.deepEqual(smartTaskPeriods(Date.parse('2026-12-13T12:59:59.000Z')), { day: '2026-12-13', month: '2026-12-01' });
  assert.deepEqual(smartTaskPeriods(Date.parse('2026-12-13T13:00:00.000Z')), { day: '2026-12-14', month: '2026-12-01' });
  assert.deepEqual(smartTaskPeriods(Date.parse('2026-12-31T13:00:00.000Z')), { day: '2027-01-01', month: '2027-01-01' });
  // Winter (AEST, UTC+10): midnight is 14:00 UTC.
  assert.deepEqual(smartTaskPeriods(Date.parse('2026-06-30T13:59:59.000Z')), { day: '2026-06-30', month: '2026-06-01' });
  assert.deepEqual(smartTaskPeriods(Date.parse('2026-06-30T14:00:00.000Z')), { day: '2026-07-01', month: '2026-07-01' });
  assert.throws(() => smartTaskPeriods(NaN), /time required/);
});

test('task products are the plan catalogue products', () => {
  assert.deepEqual([...SMART_TASK_PRODUCTS], [...CATALOGUE_PRODUCTS]);
});

test('allowances come from the current plan of the same product, most generous first', async () => {
  const limits = createCatalogueSmartTaskLimits({ currentPlanIds: async () => ['sorted_standard_ai', 'supercharged_unlimited_ai', 'retired_plan', 'frontdesk_assistant_light'] });
  assert.deepEqual(await limits.allowanceFor({ organisationId: ORG, productId: 'sorted' }), { kind: 'daily_limit', perDay: STANDARD_AI_SMART_TASKS_PER_DAY, scope: 'per_app' });
  assert.deepEqual(await limits.allowanceFor({ organisationId: ORG, productId: 'supercharged' }), { kind: 'monthly_fair_use', perMonth: UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH, scope: 'per_app' });
  assert.equal(await limits.allowanceFor({ organisationId: ORG, productId: 'solo' }), null, 'no plan for this app');
  assert.equal(await limits.allowanceFor({ organisationId: ORG, productId: 'frontdesk' }), null, 'Front Desk plans set no Smart Task numbers');
  const both = createCatalogueSmartTaskLimits({ currentPlanIds: async () => ['sorted_standard_ai', 'sorted_unlimited_ai'] });
  assert.equal((await both.allowanceFor({ organisationId: ORG, productId: 'sorted' })).kind, 'monthly_fair_use');
  const own = createCatalogueSmartTaskLimits({ currentPlanIds: async () => ['sorted_unlimited_ai', 'sorted_byo_keys'] });
  assert.deepEqual(await own.allowanceFor({ organisationId: ORG, productId: 'sorted' }), { kind: 'own_keys' });
  assert.equal(mostGenerousAllowance([]), null);
  assert.throws(() => createCatalogueSmartTaskLimits({}), /currentPlanIds required/);
  for (const [planId, plan] of Object.entries(PLAN_CATALOGUE.plans)) {
    if (plan.offer.aiOption === 'own_keys') assert.deepEqual(plan.offer.smartTasks, { kind: 'own_keys' }, planId);
  }
});

test('counters: the product day and month, and the account month; limits by the allowance and its scope', () => {
  const at = Date.parse('2026-12-13T01:00:00.000Z');
  assert.deepEqual(usageCounters({ productId: 'sorted', allowance: STANDARD, atMs: at }).map((c) => [c.productId, c.period, c.periodStart, c.limit]), [
    ['sorted', 'day', '2026-12-13', 3], ['sorted', 'month', '2026-12-01', null], [ACCOUNT_USAGE_KEY, 'month', '2026-12-01', null]]);
  const perAccount = { kind: 'monthly_fair_use', perMonth: 9, scope: 'per_account' };
  assert.deepEqual(usageCounters({ productId: 'solo', allowance: perAccount, atMs: at }).map((c) => c.limit), [null, null, 9]);
  assert.deepEqual(usageCounters({ productId: 'solo', allowance: { kind: 'own_keys' }, atMs: at }).map((c) => c.limit), [null, null, null]);
  assert.deepEqual(usageCounters({ productId: 'solo', allowance: null, atMs: at }).map((c) => c.limit), [null, null, null]);
});

test('Standard AI: under and at the daily limit are admitted, over is refused with a stable code', async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) assert.equal((await h.create('sorted')).ok, true, `task ${i + 1}`);
  const over = await h.create('sorted');
  assert.deepEqual(over, { ok: false, code: SMART_TASK_LIMIT_CODES.day, detail: { productId: 'sorted', period: 'day', periodStart: '2026-12-13', limit: 3 } });
  assert.equal(await h.o.read({ organisationId: ORG, taskId: 'task_4' }), null, 'nothing is stored for a refused task');
  assert.equal(h.store.listEvents().filter((e) => e.taskId === 'task_4').length, 0);
  assert.deepEqual((await h.store.listUsage(ORG)).filter((u) => u.period === 'day'), [{ productId: 'sorted', period: 'day', periodStart: '2026-12-13', used: 3 }]);
});

test('limits are per app and per organisation, and the next Melbourne day starts again', async () => {
  const h = harness();
  for (let i = 0; i < 3; i++) await h.create('sorted');
  assert.equal((await h.create('sorted')).code, 'daily_limit_reached');
  assert.equal((await h.create('synced')).ok, true, 'another app has its own count');
  assert.equal((await h.create('sorted', OTHER)).ok, true, 'another organisation has its own count');
  h.setTime(Date.parse('2026-12-13T13:00:00.000Z')); // midnight in Melbourne
  assert.equal((await h.create('sorted')).ok, true);
});

test('Unlimited AI: fair use per calendar month, refused at the monthly total, open again on the 1st', async () => {
  const h = harness({ allowance: { kind: 'monthly_fair_use', perMonth: 2, scope: 'per_app' }, start: Date.parse('2026-12-30T01:00:00.000Z') });
  assert.equal((await h.create('solo')).ok, true);
  h.advance(86_400_000);
  assert.equal((await h.create('solo')).ok, true, 'a new day does not reset the month');
  const over = await h.create('solo');
  assert.equal(over.code, SMART_TASK_LIMIT_CODES.month);
  assert.deepEqual(over.detail, { productId: 'solo', period: 'month', periodStart: '2026-12-01', limit: 2 });
  assert.equal((await h.create('sorted')).ok, true, 'per app: another app is not counted against it');
  h.setTime(Date.parse('2026-12-31T13:00:00.000Z')); // 1 January in Melbourne
  assert.equal((await h.create('solo')).ok, true);
});

test('per-account fair use counts every app of the organisation together', async () => {
  const h = harness({ allowance: { kind: 'monthly_fair_use', perMonth: 2, scope: 'per_account' } });
  assert.equal((await h.create('solo')).ok, true);
  assert.equal((await h.create('synced')).ok, true);
  const over = await h.create('sorted');
  assert.equal(over.code, 'monthly_limit_reached');
  assert.equal(over.detail.productId, ACCOUNT_USAGE_KEY);
});

test('own AI keys are never limited by Central; no current plan keeps the old behaviour (no limit) but still counts', async () => {
  const own = harness({ plans: { [ORG]: ['sorted_byo_keys'] } });
  for (let i = 0; i < STANDARD_AI_SMART_TASKS_PER_DAY + 5; i++) assert.equal((await own.create('sorted')).ok, true);
  const none = harness({ plans: {} });
  for (let i = 0; i < STANDARD_AI_SMART_TASKS_PER_DAY + 5; i++) assert.equal((await none.create('sorted')).ok, true);
  assert.equal((await none.store.listUsage(ORG)).find((u) => u.period === 'day').used, STANDARD_AI_SMART_TASKS_PER_DAY + 5);
  const standard = harness({ plans: { [ORG]: ['sorted_standard_ai'] } });
  for (let i = 0; i < STANDARD_AI_SMART_TASKS_PER_DAY; i++) assert.equal((await standard.create('sorted')).ok, true);
  assert.equal((await standard.create('sorted')).code, 'daily_limit_reached', 'the real Standard AI plan stops at 200');
});

test('concurrent creates at the limit: exactly the allowance is admitted and every admitted task is counted', async () => {
  const h = harness({ allowance: { kind: 'daily_limit', perDay: 5, scope: 'per_app' } });
  const results = await Promise.all(Array.from({ length: 20 }, () => h.create('scheduled')));
  assert.equal(results.filter((r) => r.ok).length, 5);
  assert.ok(results.filter((r) => !r.ok).every((r) => r.code === 'daily_limit_reached'));
  assert.equal((await h.store.listUsage(ORG)).find((u) => u.period === 'day').used, 5);
});

test('with limits on, a task must name a known product; retries and other moves are not counted again', async () => {
  const h = harness();
  assert.deepEqual(await h.o.create({ organisationId: ORG, taskId: 'no_product', actorId: 'usr_requester', policy: { scope: 'calendar:write' } }), { ok: false, code: 'product_required' });
  assert.deepEqual(await h.create('not_an_app'), { ok: false, code: 'invalid_request' });
  const made = await h.create('sorted');
  assert.equal(made.task.productId, 'sorted');
  await h.o.validate({ organisationId: ORG, taskId: made.task.taskId, actorId: 'usr_requester', allowedScopes: ['calendar:write'] });
  assert.equal((await h.store.listUsage(ORG)).find((u) => u.period === 'day').used, 1);
  // A refused create is not remembered for replay: the same key can succeed later.
  const again = { organisationId: ORG, taskId: 'replay_me', actorId: 'usr_requester', policy: { scope: 'calendar:write' }, productId: 'sorted', idempotencyKey: 'key_1' };
  await h.create('sorted'); await h.create('sorted');
  assert.equal((await h.o.create(again)).code, 'daily_limit_reached');
  h.setTime(Date.parse('2026-12-13T13:00:00.000Z'));
  assert.equal((await h.o.create(again)).ok, true);
});

test('without limits, a product is optional and tasks without one are not counted', async () => {
  const store = createMemorySmartTaskStore();
  const o = createSmartTaskOrchestrator({ store, isEnabled: async () => true });
  const made = await o.create({ organisationId: ORG, taskId: 'plain', actorId: 'usr_requester', policy: { scope: 'calendar:write' } });
  assert.equal(made.ok, true);
  assert.equal(made.task.productId, null);
  assert.deepEqual(await store.listUsage(ORG), []);
  assert.throws(() => createSmartTaskOrchestrator({ store, limits: {} }), /allowanceFor/);
});
