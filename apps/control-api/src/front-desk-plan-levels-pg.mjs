/** PostgreSQL Front Desk plan level writer (migration 0044). Same contract as createMemoryFrontDeskPlanLevelStore in
 * front-desk-plan-levels.mjs.
 *
 * Every call is one transaction that switches to titan_front_desk_billing (SET LOCAL ROLE), scopes it to one
 * organisation (titan.organisation_id, read by the 0044 row-level policies) and takes a transaction advisory lock for
 * that organisation, so two events for one company never compute its level from each other's half-written grants.
 * The role reads only the non-secret site columns and may change only plan_level and plan_level_until of that
 * organisation's provisioned or active sites. The pairing role (migration 0037) still cannot change either.
 */
import { withRoleTransaction } from './role-transaction.mjs';
import { bestFrontDeskPlanLevel, checkPlanLevelChange, eventRef } from './front-desk-plan-levels.mjs';

export const FRONT_DESK_BILLING_DB_ROLE = 'titan_front_desk_billing';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());

async function scope(conn, organisationId) {
  await conn.query("SELECT set_config('titan.organisation_id', $1, true)", [organisationId]);
  await conn.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`front-desk-plan:${organisationId}`]);
}

/** Recomputes the organisation's level from its grants and writes it to every provisioned or active site that differs,
 * with one audit row per changed site. Returns the level. */
async function recompute(conn, organisationId, nowMs, source, change) {
  const { rows } = await conn.query(
    `SELECT plan_level, (extract(epoch FROM until) * 1000)::bigint AS until_ms
       FROM titan.front_desk_plan_grants
      WHERE organisation_id = $1::uuid AND plan_level <> 'free' AND until > to_timestamp($2::double precision / 1000)`,
    [organisationId, nowMs],
  );
  const best = bestFrontDeskPlanLevel(rows.map((r) => ({ planLevel: r.plan_level, untilMs: Number(r.until_ms) })), nowMs);
  const until = iso(best.untilMs);
  const changed = await conn.query(
    `WITH target AS (
       SELECT site_id, plan_level AS from_level FROM titan.front_desk_sites
        WHERE organisation_id = $1::uuid AND status IN ('provisioned', 'active')
          AND (plan_level, plan_level_until) IS DISTINCT FROM ($2::text, $3::timestamptz))
     UPDATE titan.front_desk_sites AS s SET plan_level = $2::text, plan_level_until = $3::timestamptz
       FROM target AS t
      WHERE s.site_id = t.site_id AND s.organisation_id = $1::uuid
     RETURNING s.site_id, t.from_level`,
    [organisationId, best.planLevel, until],
  );
  if (changed.rows.length > 0) {
    await conn.query(
      `INSERT INTO titan.front_desk_plan_level_audit
         (organisation_id, site_id, from_level, to_level, until, source, provider, subscription_id, event_ref)
       SELECT $1::uuid, u.site_id, u.from_level, $2::text, $3::timestamptz, $4::text, $5::text, $6::text, $7::text
         FROM unnest($8::text[], $9::text[]) AS u(site_id, from_level)`,
      [organisationId, best.planLevel, until, source, change?.provider ?? null, change?.subscriptionId ?? null,
        change ? eventRef(change.providerEventId) : null,
        changed.rows.map((r) => r.site_id), changed.rows.map((r) => r.from_level)],
    );
  }
  return { ...best, sitesChanged: changed.rows.length };
}

export function createFrontDeskPlanLevelPgStore(pool, { clock = () => Date.now() } = {}) {
  if (typeof pool?.connect !== 'function') throw new TypeError('pool required');
  const run = (task) => withRoleTransaction(pool, FRONT_DESK_BILLING_DB_ROLE, task);
  return {
    /** Records one subscription's level and updates the organisation's sites. A replay of the same event, or an event
     * older than the grant already held, leaves the grant as it is; the sites are still brought in line with it. */
    async apply(change) {
      const c = checkPlanLevelChange(change);
      return run(async (conn) => {
        await scope(conn, c.organisationId);
        await conn.query(
          `INSERT INTO titan.front_desk_plan_grants
             (provider, subscription_id, organisation_id, plan_id, plan_level, until, position_at, position_event_id)
           VALUES ($1::text, $2::text, $3::uuid, $4::text, $5::text, $6::timestamptz, $7::timestamptz, $8::text)
           ON CONFLICT (provider, subscription_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, plan_level = EXCLUDED.plan_level,
             until = EXCLUDED.until, position_at = EXCLUDED.position_at, position_event_id = EXCLUDED.position_event_id,
             updated_at = now()
           WHERE titan.front_desk_plan_grants.organisation_id = EXCLUDED.organisation_id
             AND (titan.front_desk_plan_grants.position_at, titan.front_desk_plan_grants.position_event_id)
                 <= (EXCLUDED.position_at, EXCLUDED.position_event_id)`,
          [c.provider, c.subscriptionId, c.organisationId, c.planId, c.planLevel, iso(c.untilMs), iso(c.occurredMs), c.providerEventId],
        );
        return recompute(conn, c.organisationId, clock(), 'billing_event', c);
      });
    },
    /** Read check for GET /api/tzfd/entitlements: recomputes the organisation's level now and returns it. */
    async refresh({ organisationId, nowMs = clock() }) {
      if (typeof organisationId !== 'string' || !UUID_RE.test(organisationId)) throw new TypeError('invalid Central company id');
      const org = organisationId.toLowerCase();
      return run(async (conn) => {
        await scope(conn, org);
        return (await recompute(conn, org, nowMs, 'read_check', null)).planLevel;
      });
    },
    /** Startup check: the role exists, the service login may switch to it, and the 0044 tables and column are reachable. */
    async verifyReady() {
      await run(async (conn) => {
        await conn.query('SELECT 1 FROM titan.front_desk_plan_grants LIMIT 0');
        await conn.query('SELECT 1 FROM titan.front_desk_plan_level_audit LIMIT 0');
        await conn.query('SELECT plan_level, plan_level_until FROM titan.front_desk_sites LIMIT 0');
      });
    },
  };
}
