/** PostgreSQL store for smart task orchestration (issue #159, migration 0040).
 *
 * Same methods as createMemorySmartTaskStore: get, put, appendEvent, putWithEvent, recall, remember. Every method takes
 * the organisation id (from the task or event, or as the last argument) and runs in its own transaction that:
 *   1. switches to the dedicated NOLOGIN role titan_smart_tasks (SET LOCAL ROLE, so a pooled connection goes back
 *      to the login role at COMMIT or ROLLBACK);
 *   2. sets titan.organisation_id for the transaction, so the row-level policies in 0040 show and accept only that
 *      organisation's rows;
 *   3. also names the organisation in every WHERE clause, and checks every returned row against it (fail closed).
 * putWithEvent writes the task and its event in one transaction, so a rolled-back move leaves no event behind.
 *
 * Organisation ids must be titan.organisations uuids. A read for any other value finds nothing; a write throws
 * invalid_request. Replay keys are stored as SHA-256 digests (they contain NUL separators, which text cannot hold).
 * Not mounted on any route: a caller must pass this store to createSmartTaskOrchestrator, which stays behind the
 * central.smart_task_orchestration flag (default off).
 *
 * Limits (migration 0044): putWithEvent for a new task with usage counters increments titan.smart_task_usage in the same
 * transaction, each with one conditional upsert (INSERT ... ON CONFLICT DO UPDATE ... WHERE used < limit). Concurrent
 * creates for one counter wait on its row lock and see the committed count, so none is lost and none passes the limit.
 * createPostgresSmartTaskLimits reads the organisation's current plans through titan.smart_task_current_plans.
 *
 * Outbox copy (migration 0047, docs/EVENTS.md smart_task_changed v1): with copyToOutbox, putWithEvent also writes the
 * event to titan.outbox_events in the same transaction, so a rolled-back move leaves no outbox row and a failed outbox
 * write rolls the move back. The idempotency key is smart_task:<organisation>:<eventId>, so a replayed write adds nothing.
 * createPostgresMemberRoles reads a member's role in the scoped organisation through titan.scoped_member_role (0047).
 */
import { createHash } from 'node:crypto';
import { SmartTaskError, SMART_TASK_STATES } from './smart-task-orchestration.mjs';
import { SMART_TASK_LIMIT_CODES, createCatalogueSmartTaskLimits } from './smart-task-limits.mjs';
import { PLAN_CATALOGUE, PRODUCTION_EVENT_REGISTRY, createOutboxWriter } from '../../../packages/control-plane/dist/index.js';

export const SMART_TASK_DATABASE_ROLE = 'titan_smart_tasks';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const isUuid = (v) => typeof v === 'string' && UUID.test(v);
const digest = (key) => createHash('sha256').update(String(key), 'utf8').digest('hex');

function requireScope(organisationId) {
  if (!isUuid(organisationId)) throw new SmartTaskError('invalid_request');
  return organisationId.toLowerCase();
}

function checkTask(task) {
  if (!task || typeof task !== 'object' || !ID.test(task.taskId ?? '') || !SMART_TASK_STATES.includes(task.state)
    || !Number.isSafeInteger(task.version) || task.version < 1) throw new SmartTaskError('invalid_request');
  return requireScope(task.organisationId);
}

function checkEvent(event) {
  if (!event || typeof event !== 'object' || typeof event.eventId !== 'string' || !ID.test(event.taskId ?? '')
    || !SMART_TASK_STATES.includes(event.to)) throw new SmartTaskError('invalid_request');
  return requireScope(event.organisationId);
}

/** One transaction on one connection, under the smart task role and one organisation scope. */
async function scoped(pool, organisationId, fn) {
  const conn = await pool.connect();
  // 'begin': BEGIN not confirmed. 'open': inside. 'done': ended cleanly. 'unknown': do not reuse the connection.
  let phase = 'begin';
  try {
    await conn.query('BEGIN');
    phase = 'open';
    await conn.query(`SET LOCAL ROLE ${SMART_TASK_DATABASE_ROLE}`);
    await conn.query("SET LOCAL statement_timeout = '5000ms'");
    // Bound parameter, set after the role switch. Without it the policies show no rows and refuse every write.
    await conn.query("SELECT set_config('titan.organisation_id', $1, true)", [organisationId]);
    const result = await fn(conn);
    await conn.query('COMMIT');
    phase = 'done';
    return result;
  } catch (error) {
    if (phase === 'open') {
      try { await conn.query('ROLLBACK'); phase = 'done'; } catch { phase = 'unknown'; }
    } else {
      phase = 'unknown';
    }
    throw error;
  } finally {
    conn.release?.(phase === 'done' ? undefined : new Error('database transaction state unknown'));
  }
}

async function writeTask(conn, organisationId, task, expectedVersion) {
  if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || task.version !== expectedVersion + 1) {
    throw new SmartTaskError('stale_version');
  }
  const body = JSON.stringify(task);
  if (expectedVersion === 0) {
    const inserted = await conn.query(
      `INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at, product_id)
       VALUES ($1::text, $2::uuid, $3::text, $4::integer, $5::jsonb, $6::timestamptz, $7::timestamptz, $8::text)
       ON CONFLICT (task_id) DO NOTHING`,
      [task.taskId, organisationId, task.state, task.version, body, task.createdAt, task.updatedAt, task.productId ?? null],
    );
    // The id is taken, possibly by another organisation whose row this transaction cannot see.
    if (inserted.rowCount !== 1) throw new SmartTaskError('duplicate_task');
    return;
  }
  const updated = await conn.query(
    `UPDATE titan.smart_tasks SET state = $3::text, version = $4::integer, task = $5::jsonb, updated_at = $6::timestamptz
      WHERE task_id = $1::text AND organisation_id = $2::uuid AND version = $7::integer`,
    [task.taskId, organisationId, task.state, task.version, body, task.updatedAt, expectedVersion],
  );
  if (updated.rowCount !== 1) throw new SmartTaskError('stale_version');
}

async function writeEvent(conn, organisationId, event) {
  // Keyed by event_id, so a replayed write does not create a second event.
  await conn.query(
    `INSERT INTO titan.smart_task_events
       (event_id, organisation_id, task_id, type, from_state, to_state, contract_version, event, occurred_at)
     VALUES ($1::text, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text, $8::jsonb, $9::timestamptz)
     ON CONFLICT (event_id) DO NOTHING`,
    [event.eventId, organisationId, event.taskId, event.type, event.from ?? null, event.to,
      event.contractVersion, JSON.stringify(event), event.at],
  );
}

/** Adds one to each counter, refusing (and so rolling back the whole create) when a limited counter is full. */
async function countUsage(conn, organisationId, counters) {
  for (const c of counters) {
    const counted = await conn.query(
      `INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
       VALUES ($1::uuid, $2::text, $3::text, $4::date, 1)
       ON CONFLICT (organisation_id, product_id, period, period_start)
       DO UPDATE SET used = titan.smart_task_usage.used + 1, updated_at = now()
       WHERE $5::integer IS NULL OR titan.smart_task_usage.used < $5::integer
       RETURNING used`,
      [organisationId, c.productId, c.period, c.periodStart, c.limit],
    );
    if (counted.rowCount !== 1) {
      throw new SmartTaskError(SMART_TASK_LIMIT_CODES[c.period], SMART_TASK_LIMIT_CODES[c.period],
        { productId: c.productId, period: c.period, periodStart: c.periodStart, limit: c.limit });
    }
  }
}

const COUNTER_PRODUCT = /^(?:[a-z]{1,32}|_account)$/;
function checkCounters(counters) {
  if (!Array.isArray(counters) || counters.length > 8 || !counters.every((c) => c && COUNTER_PRODUCT.test(c.productId ?? '')
    && (c.period === 'day' || c.period === 'month') && /^\d{4}-\d{2}-\d{2}$/.test(c.periodStart ?? '')
    && (c.limit === null || (Number.isSafeInteger(c.limit) && c.limit >= 1)))) throw new SmartTaskError('invalid_request');
  return counters;
}

/** The outbox copy of one smart task event (docs/EVENTS.md, smart_task_changed v1). Minimum data only: no actor. */
export function smartTaskOutboxInput(event, task) {
  return {
    organisationId: event.organisationId.toLowerCase(),
    sourceProduct: SMART_TASK_OUTBOX_EVENT.sourceProduct,
    eventType: SMART_TASK_OUTBOX_EVENT.eventType,
    schemaVersion: SMART_TASK_OUTBOX_EVENT.schemaVersion,
    correlationId: event.taskId,
    idempotencyKey: `smart_task:${event.organisationId.toLowerCase()}:${event.eventId}`,
    payload: {
      eventId: event.eventId, taskId: event.taskId, from: event.from ?? null, to: event.to, occurredAt: event.at,
      contractVersion: event.contractVersion, productId: task?.productId ?? null,
    },
  };
}
export const SMART_TASK_OUTBOX_EVENT = Object.freeze({ eventType: 'smart_task_changed', schemaVersion: 1, sourceProduct: 'central' });

export function createPostgresSmartTaskStore({ pool, copyToOutbox = false, outboxWriter = createOutboxWriter(PRODUCTION_EVENT_REGISTRY) } = {}) {
  if (typeof pool?.connect !== 'function') throw new TypeError('PostgreSQL connection pool required');
  if (copyToOutbox && typeof outboxWriter?.enqueue !== 'function') throw new TypeError('outbox writer required');
  return Object.freeze({
    async get(taskId, organisationId) {
      if (!ID.test(taskId ?? '') || !isUuid(organisationId)) return null;
      const scope = organisationId.toLowerCase();
      const { rows } = await scoped(pool, scope, (conn) => conn.query(
        `SELECT organisation_id::text AS organisation_id, task FROM titan.smart_tasks
          WHERE task_id = $1::text AND organisation_id = $2::uuid`,
        [taskId, scope],
      ));
      if (rows.length === 0) return null;
      const row = rows[0];
      if (rows.length > 1 || row.organisation_id !== scope || row.task?.taskId !== taskId || row.task?.organisationId?.toLowerCase() !== scope) {
        throw new Error('smart task row outside the requested scope');
      }
      return row.task;
    },
    async put(task, expectedVersion) {
      const scope = checkTask(task);
      await scoped(pool, scope, (conn) => writeTask(conn, scope, task, expectedVersion));
    },
    async appendEvent(event) {
      const scope = checkEvent(event);
      await scoped(pool, scope, (conn) => writeEvent(conn, scope, event));
    },
    async putWithEvent(task, expectedVersion, event, { usage } = {}) {
      const scope = checkTask(task);
      if (checkEvent(event) !== scope || event.taskId !== task.taskId) throw new SmartTaskError('invalid_request');
      const counters = expectedVersion === 0 && usage !== undefined ? checkCounters(usage) : [];
      await scoped(pool, scope, async (conn) => {
        await writeTask(conn, scope, task, expectedVersion);
        await writeEvent(conn, scope, event);
        await countUsage(conn, scope, counters);
        if (copyToOutbox) await outboxWriter.enqueue(conn, smartTaskOutboxInput(event, task));
      });
    },
    /** Usage counters of one organisation: [{ productId, period, periodStart, used }], oldest period first. */
    async listUsage(organisationId) {
      if (!isUuid(organisationId)) return [];
      const scope = organisationId.toLowerCase();
      const { rows } = await scoped(pool, scope, (conn) => conn.query(
        `SELECT organisation_id::text AS organisation_id, product_id, period, to_char(period_start, 'YYYY-MM-DD') AS period_start, used
           FROM titan.smart_task_usage WHERE organisation_id = $1::uuid ORDER BY period_start, period, product_id`,
        [scope],
      ));
      if (rows.some((r) => r.organisation_id !== scope)) throw new Error('smart task usage outside the requested scope');
      return rows.map((r) => ({ productId: r.product_id, period: r.period, periodStart: r.period_start, used: Number(r.used) }));
    },
    async recall(taskId, key, organisationId) {
      if (!ID.test(taskId ?? '') || !isUuid(organisationId)) return null;
      const scope = organisationId.toLowerCase();
      const { rows } = await scoped(pool, scope, (conn) => conn.query(
        `SELECT organisation_id::text AS organisation_id, result FROM titan.smart_task_results
          WHERE task_id = $1::text AND replay_key_sha256 = $2::text AND organisation_id = $3::uuid`,
        [taskId, digest(key), scope],
      ));
      if (rows.length === 0) return null;
      if (rows.length > 1 || rows[0].organisation_id !== scope) throw new Error('smart task replay outside the requested scope');
      return rows[0].result;
    },
    async remember(taskId, key, result, organisationId) {
      const scope = requireScope(organisationId);
      if (!ID.test(taskId ?? '') || !result || typeof result !== 'object') throw new SmartTaskError('invalid_request');
      await scoped(pool, scope, (conn) => conn.query(
        `INSERT INTO titan.smart_task_results (task_id, replay_key_sha256, organisation_id, result)
         VALUES ($1::text, $2::text, $3::uuid, $4::jsonb)
         ON CONFLICT (task_id, replay_key_sha256) DO NOTHING`,
        [taskId, digest(key), scope, JSON.stringify(result)],
      ));
    },
    /** Events of one task, oldest first, for one organisation. For operators and observability; never cross-tenant. */
    async listEvents(organisationId, taskId) {
      if (!isUuid(organisationId) || !ID.test(taskId ?? '')) return [];
      const scope = organisationId.toLowerCase();
      const { rows } = await scoped(pool, scope, (conn) => conn.query(
        `SELECT organisation_id::text AS organisation_id, event FROM titan.smart_task_events
          WHERE organisation_id = $1::uuid AND task_id = $2::text ORDER BY seq`,
        [scope, taskId],
      ));
      if (rows.some((r) => r.organisation_id !== scope)) throw new Error('smart task event outside the requested scope');
      return rows.map((r) => r.event);
    },
  });
}

/** Member roles for the smart task route (approval by owner or admin only). Runs as titan_smart_tasks in the
 * organisation's scope; titan.scoped_member_role returns the role of an active member, or null. */
export function createPostgresMemberRoles({ pool } = {}) {
  if (typeof pool?.connect !== 'function') throw new TypeError('PostgreSQL connection pool required');
  return Object.freeze({
    async roleOf({ organisationId, subject }) {
      if (!isUuid(organisationId) || typeof subject !== 'string' || subject.length < 1 || subject.length > 256) return null;
      const scope = organisationId.toLowerCase();
      const { rows } = await scoped(pool, scope, (conn) => conn.query(
        'SELECT titan.scoped_member_role($1::uuid, $2::text) AS role', [scope, subject]));
      return typeof rows[0]?.role === 'string' ? rows[0].role : null;
    },
    /** Startup check: the role switch works and migrations 0040 and 0047 are applied. Throws when not ready. */
    async verifyReady() {
      await scoped(pool, '00000000-0000-4000-8000-000000000000', async (conn) => {
        await conn.query('SELECT 1 FROM titan.smart_tasks LIMIT 0');
        await conn.query("SELECT titan.scoped_member_role('00000000-0000-4000-8000-000000000000'::uuid, 'ready-check')");
        await conn.query("SELECT 1 FROM titan.outbox_events WHERE event_type = 'smart_task_changed' LIMIT 0");
      });
    },
  });
}

/** Limits for createSmartTaskOrchestrator from the organisation's current plans (titan.smart_task_current_plans, run as
 * titan_smart_tasks in the organisation's scope) and the plan catalogue's Smart Task allowances. */
export function createPostgresSmartTaskLimits({ pool, catalogue = PLAN_CATALOGUE } = {}) {
  if (typeof pool?.connect !== 'function') throw new TypeError('PostgreSQL connection pool required');
  return createCatalogueSmartTaskLimits({
    catalogue,
    async currentPlanIds(organisationId) {
      const scope = requireScope(organisationId);
      const { rows } = await scoped(pool, scope, (conn) => conn.query(
        'SELECT plan_id FROM titan.smart_task_current_plans($1::uuid)', [scope]));
      return rows.map((r) => r.plan_id);
    },
  });
}
