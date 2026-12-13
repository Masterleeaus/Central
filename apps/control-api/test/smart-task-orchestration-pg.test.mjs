/** PostgreSQL smart task store (issue #159, migration 0040) against a fake pool. The fake keeps rows in memory and
 * applies the organisation scope the way the 0040 row-level policies do, so the orchestrator can run end to end.
 * The real SQL, grants, policies and trigger are checked in CI by tests/sql/smart_tasks.sql. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSmartTaskOrchestrator, SMART_TASK_CONTRACT_VERSION, SMART_TASK_EDGES, SMART_TASK_STATES } from '../src/smart-task-orchestration.mjs';
import { createPostgresSmartTaskStore, createPostgresMemberRoles, smartTaskOutboxInput, SMART_TASK_DATABASE_ROLE } from '../src/smart-task-orchestration-pg.mjs';
import { PRODUCTION_EVENT_REGISTRY, prepareEvent } from '../../../packages/control-plane/dist/index.js';

const ORG = '00000000-0000-4000-8000-0000000004a1';
const OTHER = '00000000-0000-4000-8000-0000000004b2';
const TASK = 'task_0001';
const REQUESTER = 'usr_requester';
const APPROVER = 'usr_approver';
const SCOPES = ['calendar:write'];
const receipt = { receiptId: 'rcpt_0001', outcome: 'completed', executor: 'front-desk-agent' };

class RlsError extends Error { constructor() { super('new row violates row-level security policy'); this.code = '42501'; } }

/** In-memory stand-in for the three 0040 tables, with transactions and the organisation scope. */
function fakePool({ failOn, failBegin = false } = {}) {
  const db = { tasks: new Map(), events: new Map(), results: new Map(), outbox: new Map() };
  const log = [];
  let seq = 0;
  const releases = [];
  const pool = {
    async connect() {
      let scope = null;
      let snapshot = null;
      const tx = [];
      log.push(tx);
      return {
        async query(sql, values = []) {
          tx.push({ sql, values });
          if (sql === 'BEGIN') {
            if (failBegin) throw new Error('begin failed');
            snapshot = structuredClone(db); return { rows: [], rowCount: 0 };
          }
          if (sql === 'COMMIT') { snapshot = null; return { rows: [], rowCount: 0 }; }
          if (sql === 'ROLLBACK') { Object.assign(db, snapshot); snapshot = null; return { rows: [], rowCount: 0 }; }
          if (sql.startsWith('SET LOCAL')) return { rows: [], rowCount: 0 };
          if (sql.includes("set_config('titan.organisation_id'")) { scope = values[0]; return { rows: [], rowCount: 1 }; }
          if (failOn && failOn.test(sql)) throw new Error('connection lost');
          if (sql.includes('INSERT INTO titan.smart_tasks')) {
            const [taskId, org, state, version, body] = values;
            if (org !== scope) throw new RlsError();
            if (db.tasks.has(taskId)) return { rows: [], rowCount: 0 };
            db.tasks.set(taskId, { organisation_id: org, state, version, task: JSON.parse(body) });
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('UPDATE titan.smart_tasks')) {
            const [taskId, org, state, version, body, , expected] = values;
            const row = db.tasks.get(taskId);
            if (!row || row.organisation_id !== scope || row.organisation_id !== org || row.version !== expected) return { rows: [], rowCount: 0 };
            Object.assign(row, { state, version, task: JSON.parse(body) });
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO titan.smart_task_events')) {
            const [eventId, org, taskId, , , , , body] = values;
            if (org !== scope) throw new RlsError();
            if (db.events.has(eventId)) return { rows: [], rowCount: 0 };
            db.events.set(eventId, { seq: ++seq, organisation_id: org, task_id: taskId, event: JSON.parse(body) });
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('INSERT INTO titan.smart_task_results')) {
            const [taskId, digest, org, body] = values;
            if (org !== scope) throw new RlsError();
            const key = `${taskId}/${digest}`;
            if (db.results.has(key)) return { rows: [], rowCount: 0 };
            db.results.set(key, { organisation_id: org, result: JSON.parse(body) });
            return { rows: [], rowCount: 1 };
          }
          if (sql.includes('FROM titan.smart_tasks')) {
            const [taskId, org] = values;
            const row = db.tasks.get(taskId);
            const rows = row && row.organisation_id === scope && row.organisation_id === org ? [{ organisation_id: row.organisation_id, task: structuredClone(row.task) }] : [];
            return { rows, rowCount: rows.length };
          }
          if (sql.includes('FROM titan.smart_task_results')) {
            const [taskId, digest, org] = values;
            const row = db.results.get(`${taskId}/${digest}`);
            const rows = row && row.organisation_id === scope && row.organisation_id === org ? [{ organisation_id: row.organisation_id, result: structuredClone(row.result) }] : [];
            return { rows, rowCount: rows.length };
          }
          if (sql.includes('INSERT INTO titan.outbox_events')) {
            const [org, source, type, version, , key, payload, digest] = values;
            // Migration 0047 policy: own organisation, smart_task_changed from central only.
            if (org !== scope || type !== 'smart_task_changed' || source !== 'central') throw new RlsError();
            if (db.outbox.has(key)) return { rows: [], rowCount: 0 };
            db.outbox.set(key, { organisation_id: org, source_product: source, event_type: type, schema_version: version, payload: JSON.parse(payload), payload_digest: digest });
            return { rows: [{ id: `ob-${db.outbox.size}` }], rowCount: 1 };
          }
          if (sql.includes('FROM titan.outbox_events')) {
            const row = db.outbox.get(values[0]);
            const rows = row && row.organisation_id === scope ? [row] : [];
            return { rows, rowCount: rows.length };
          }
          if (sql.includes('scoped_member_role')) {
            const roles = { usr_owner: 'owner', usr_member: 'member' };
            return { rows: [{ role: values[0] === scope ? roles[values[1]] ?? null : null }], rowCount: 1 };
          }
          if (sql.includes('FROM titan.smart_task_events')) {
            const [org, taskId] = values;
            const rows = [...db.events.values()].filter((e) => e.organisation_id === scope && e.organisation_id === org && e.task_id === taskId)
              .sort((a, b) => a.seq - b.seq).map((e) => ({ organisation_id: e.organisation_id, event: structuredClone(e.event) }));
            return { rows, rowCount: rows.length };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
        release(err) { releases.push(err); },
      };
    },
  };
  return { pool, db, log, releases };
}

function harness(options = {}) {
  const fake = fakePool(options);
  let clock = Date.parse('2026-12-09T10:00:00.000Z');
  const store = createPostgresSmartTaskStore({ pool: fake.pool, copyToOutbox: options.copyToOutbox === true });
  const o = createSmartTaskOrchestrator({ store, now: () => clock, isEnabled: async () => true });
  return { ...fake, store, o, advance: (ms) => { clock += ms; } };
}

async function approved(o, org = ORG) {
  await o.create({ organisationId: org, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  await o.validate({ organisationId: org, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES });
  return o.approve({ organisationId: org, taskId: TASK, actorId: APPROVER });
}

test('full lifecycle through the PostgreSQL store: one scoped transaction per call, task and event together', async () => {
  const h = harness();
  await approved(h.o);
  await h.o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
  const done = await h.o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt });
  assert.equal(done.ok, true);
  assert.equal(done.task.state, 'succeeded');
  assert.equal(h.db.tasks.get(TASK).version, 5);
  const events = await h.store.listEvents(ORG, TASK);
  assert.deepEqual(events.map((e) => e.to), ['requested', 'validated', 'approved', 'executing', 'succeeded']);
  assert.ok(events.every((e) => e.contractVersion === SMART_TASK_CONTRACT_VERSION && e.organisationId === ORG));
  for (const tx of h.log) {
    assert.deepEqual(tx.slice(0, 3).map((c) => c.sql), ['BEGIN', `SET LOCAL ROLE ${SMART_TASK_DATABASE_ROLE}`, "SET LOCAL statement_timeout = '5000ms'"]);
    assert.deepEqual(tx[3].values, [ORG], 'scope is a bound parameter set to the organisation');
    assert.equal(tx.at(-1).sql, 'COMMIT');
  }
  // Every move writes its task row and its event inside one transaction.
  const moves = h.log.filter((tx) => tx.some((c) => c.sql.includes('titan.smart_tasks') && !c.sql.startsWith('SELECT')));
  assert.equal(moves.length, 5);
  assert.ok(moves.every((tx) => tx.some((c) => c.sql.includes('INSERT INTO titan.smart_task_events'))));
  assert.ok(h.releases.every((e) => e === undefined), 'every connection returned cleanly');
});

test('rollback: when the event write fails, the task row does not move and the connection is returned', async () => {
  const h = harness();
  await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  const failing = fakePool({ failOn: /INSERT INTO titan\.smart_task_events/ });
  failing.db.tasks = h.db.tasks;
  failing.db.events = h.db.events;
  const o = createSmartTaskOrchestrator({ store: createPostgresSmartTaskStore({ pool: failing.pool }), isEnabled: async () => true });
  await assert.rejects(o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES }), /connection lost/);
  assert.equal(failing.db.tasks.get(TASK).state, 'requested');
  assert.equal(failing.db.tasks.get(TASK).version, 1);
  assert.ok(failing.log.at(-1).some((c) => c.sql === 'ROLLBACK'));
  assert.equal(failing.releases.at(-1), undefined);
});

test('replay: a repeated idempotency key returns the stored result, adds no event, and stores only a digest', async () => {
  const h = harness();
  await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  await h.o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES });
  const first = await h.o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER, idempotencyKey: 'idem_1' });
  const again = await h.o.approve({ organisationId: ORG, taskId: TASK, actorId: APPROVER, idempotencyKey: 'idem_1' });
  assert.equal(first.ok, true);
  assert.equal(again.replayed, true);
  assert.equal(again.task.version, first.task.version);
  assert.equal((await h.store.listEvents(ORG, TASK)).length, 3);
  const stored = [...h.db.results.keys()];
  assert.equal(stored.length, 1);
  assert.match(stored[0], /\/[0-9a-f]{64}$/);
  const allValues = h.log.flat().flatMap((c) => c.values ?? []);
  assert.ok(allValues.every((v) => typeof v !== 'string' || !v.includes('\u0000')), 'no NUL byte is sent to PostgreSQL');
});

test('organisation switch: another organisation cannot read, move, replay or learn more than that the id is taken', async () => {
  const h = harness();
  await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  await h.o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES, idempotencyKey: 'idem_shared' });
  assert.equal(await h.o.read({ organisationId: OTHER, taskId: TASK }), null);
  assert.deepEqual(await h.o.approve({ organisationId: OTHER, taskId: TASK, actorId: APPROVER }), { ok: false, code: 'not_found' });
  const crossReplay = await h.o.validate({ organisationId: OTHER, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES, idempotencyKey: 'idem_shared' });
  assert.deepEqual(crossReplay, { ok: false, code: 'not_found' });
  const dup = await h.o.create({ organisationId: OTHER, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  assert.deepEqual(dup, { ok: false, code: 'duplicate_task' });
  assert.deepEqual(await h.store.listEvents(OTHER, TASK), []);
  assert.equal(h.db.tasks.get(TASK).organisation_id, ORG);
  assert.equal(h.db.tasks.get(TASK).state, 'validated');
});

test('approval expiry is persisted: a late start fails the task and records the failed event', async () => {
  const h = harness();
  await approved(h.o);
  h.advance(16 * 60 * 1000);
  const late = await h.o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
  assert.equal(late.code, 'approval_expired');
  assert.equal(h.db.tasks.get(TASK).state, 'failed');
  assert.equal((await h.store.listEvents(ORG, TASK)).at(-1).to, 'failed');
});

test('a non-uuid organisation finds nothing and writes nothing', async () => {
  const h = harness();
  const r = await h.o.create({ organisationId: 'org_alpha_0001', taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  assert.deepEqual(r, { ok: false, code: 'invalid_request' });
  assert.equal(await h.store.get(TASK, 'org_alpha_0001'), null);
  assert.equal(await h.store.recall(TASK, 'k', undefined), null);
  assert.deepEqual(await h.store.listEvents('not-a-uuid', TASK), []);
  assert.equal(h.db.tasks.size, 0);
  assert.equal(h.log.length, 0, 'no SQL ran');
});

test('stale versions and malformed writes are refused with stable codes', async () => {
  const h = harness();
  await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  const current = await h.store.get(TASK, ORG);
  await assert.rejects(h.store.put({ ...current, state: 'validated', version: 2 }, 0), { code: 'stale_version' });
  await assert.rejects(h.store.put({ ...current, state: 'validated', version: 3 }, 1), { code: 'stale_version' });
  await assert.rejects(h.store.put({ ...current, state: 'bogus', version: 2 }, 1), { code: 'invalid_request' });
  await assert.rejects(h.store.put({ ...current, organisationId: 'org_x', version: 2 }, 1), { code: 'invalid_request' });
  const event = { eventId: `${TASK}:2`, taskId: TASK, organisationId: OTHER, to: 'validated', from: 'requested', type: 'smart_task.validated', at: current.updatedAt, contractVersion: SMART_TASK_CONTRACT_VERSION };
  await assert.rejects(h.store.putWithEvent({ ...current, state: 'validated', version: 2 }, 1, event), { code: 'invalid_request' });
  assert.equal(h.db.tasks.get(TASK).version, 1);
});

test('a row outside the requested scope fails closed', async () => {
  const pool = { connect: async () => ({
    async query(sql) {
      if (sql.includes('FROM titan.smart_tasks')) return { rows: [{ organisation_id: OTHER, task: { taskId: TASK, organisationId: OTHER } }] };
      return { rows: [], rowCount: 0 };
    },
    release() {},
  }) };
  const store = createPostgresSmartTaskStore({ pool });
  await assert.rejects(store.get(TASK, ORG), /outside the requested scope/);
});

test('a failed BEGIN destroys the connection instead of returning it to the pool', async () => {
  const h = harness({ failBegin: true });
  await assert.rejects(h.store.get(TASK, ORG), /begin failed/);
  assert.equal(h.releases.length, 1);
  assert.ok(h.releases[0] instanceof Error);
});

test('the store needs a pool', () => {
  assert.throws(() => createPostgresSmartTaskStore(), TypeError);
  assert.throws(() => createPostgresSmartTaskStore({ pool: {} }), TypeError);
});

test('migration 0040 allows exactly the states and moves the orchestrator uses', () => {
  const sql = readFileSync(new URL('../../../migrations/0040_smart_tasks.sql', import.meta.url), 'utf8');
  const guard = sql.slice(sql.indexOf('NOT IN ('), sql.indexOf(') THEN', sql.indexOf('NOT IN (')));
  const pairs = [...guard.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}>${m[2]}`).sort();
  assert.deepEqual(pairs, SMART_TASK_EDGES.map(([from, to]) => `${from}>${to}`).sort());
  const stateCheck = sql.match(/state text NOT NULL CHECK \(state IN \(([^)]*)\)\)/);
  assert.ok(stateCheck, 'state CHECK found');
  assert.deepEqual([...stateCheck[1].matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort(), [...SMART_TASK_STATES].sort());
});

// Outbox copy (migration 0047, docs/EVENTS.md smart_task_changed v1).

test('outbox copy: every move writes one smart_task_changed row in the same transaction, with no actor in it', async () => {
  const h = harness({ copyToOutbox: true });
  await approved(h.o);
  await h.o.start({ organisationId: ORG, taskId: TASK, actorId: REQUESTER });
  await h.o.succeed({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, receipt });
  const rows = [...h.db.outbox.entries()];
  assert.deepEqual(rows.map(([key]) => key), [1, 2, 3, 4, 5].map((v) => `smart_task:${ORG}:${TASK}:${v}`));
  assert.deepEqual(rows.map(([, r]) => r.payload.to), ['requested', 'validated', 'approved', 'executing', 'succeeded']);
  for (const [, r] of rows) {
    assert.equal(r.organisation_id, ORG);
    assert.deepEqual(Object.keys(r.payload).sort(), ['contractVersion', 'eventId', 'from', 'occurredAt', 'productId', 'taskId', 'to']);
    assert.ok(!JSON.stringify(r.payload).includes(REQUESTER) && !JSON.stringify(r.payload).includes(APPROVER));
  }
  const moves = h.log.filter((tx) => tx.some((c) => c.sql.includes('INSERT INTO titan.smart_task_events')));
  assert.ok(moves.every((tx) => {
    const i = tx.findIndex((c) => c.sql.includes('INSERT INTO titan.smart_task_events'));
    const j = tx.findIndex((c) => c.sql.includes('INSERT INTO titan.outbox_events'));
    return j > i && tx.at(-1).sql === 'COMMIT';
  }), 'the outbox row is written after the event, before COMMIT, in the same transaction');
});

test('outbox rollback: a failed outbox write rolls back the task move and its event', async () => {
  const h = harness({ copyToOutbox: true });
  await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' } });
  const failing = fakePool({ failOn: /INSERT INTO titan\.outbox_events/ });
  Object.assign(failing.db, { tasks: h.db.tasks, events: h.db.events, outbox: h.db.outbox });
  const o = createSmartTaskOrchestrator({ store: createPostgresSmartTaskStore({ pool: failing.pool, copyToOutbox: true }), isEnabled: async () => true });
  await assert.rejects(o.validate({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, allowedScopes: SCOPES }), /connection lost/);
  assert.equal(failing.db.tasks.get(TASK).state, 'requested');
  assert.equal(failing.db.events.size, 1, 'only the create event remains');
  assert.equal(failing.db.outbox.size, 1, 'only the create copy remains');
  assert.ok(failing.log.at(-1).some((c) => c.sql === 'ROLLBACK'));
  assert.ok(!failing.log.at(-1).some((c) => c.sql === 'COMMIT'));
});

test('outbox replay: a repeated idempotency key writes no second outbox row', async () => {
  const h = harness({ copyToOutbox: true });
  const first = await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' }, idempotencyKey: 'k1' });
  const again = await h.o.create({ organisationId: ORG, taskId: TASK, actorId: REQUESTER, policy: { scope: 'calendar:write' }, idempotencyKey: 'k1' });
  assert.equal(first.ok, true);
  assert.equal(again.replayed, true);
  assert.equal(h.db.outbox.size, 1);
});

test('without copyToOutbox the store never touches the outbox', async () => {
  const h = harness();
  await approved(h.o);
  assert.equal(h.db.outbox.size, 0);
  assert.ok(h.log.every((tx) => tx.every((c) => !c.sql.includes('outbox_events'))));
});

test('the outbox copy is a valid smart_task_changed v1 event in the production registry', () => {
  const event = { eventId: `${TASK}:1`, type: 'smart_task.requested', organisationId: ORG, taskId: TASK, from: null, to: 'requested',
    at: '2026-12-09T10:00:00.000Z', contractVersion: SMART_TASK_CONTRACT_VERSION };
  const prepared = prepareEvent(PRODUCTION_EVENT_REGISTRY, smartTaskOutboxInput(event, { productId: 'supercharged' }));
  assert.equal(prepared.eventType, 'smart_task_changed');
  assert.equal(prepared.sourceProduct, 'central');
  assert.equal(prepared.idempotencyKey, `smart_task:${ORG}:${TASK}:1`);
  assert.throws(() => prepareEvent(PRODUCTION_EVENT_REGISTRY, { ...smartTaskOutboxInput(event, null), sourceProduct: 'sorted' }), /may not emit/);
});

test('member roles: one scoped transaction as titan_smart_tasks, unknown members and bad input give null', async () => {
  const fake = fakePool();
  const roles = createPostgresMemberRoles({ pool: fake.pool });
  assert.equal(await roles.roleOf({ organisationId: ORG, subject: 'usr_owner' }), 'owner');
  assert.equal(await roles.roleOf({ organisationId: ORG, subject: 'usr_member' }), 'member');
  assert.equal(await roles.roleOf({ organisationId: ORG, subject: 'usr_unknown' }), null);
  assert.equal(await roles.roleOf({ organisationId: 'not-a-uuid', subject: 'usr_owner' }), null);
  assert.equal(await roles.roleOf({ organisationId: ORG, subject: '' }), null);
  assert.equal(fake.log.length, 3);
  for (const tx of fake.log) {
    assert.equal(tx[1].sql, `SET LOCAL ROLE ${SMART_TASK_DATABASE_ROLE}`);
    assert.deepEqual(tx[3].values, [ORG]);
  }
  assert.throws(() => createPostgresMemberRoles({}), /pool/);
});
