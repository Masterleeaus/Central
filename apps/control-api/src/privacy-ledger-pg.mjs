/** Postgres adapter for the privacy ledger store (migrations 0034 and 0047). Same contract as createMemoryStore:
 * append(entry) returns the number of stored entries of that organisation, list(organisationId) returns the entries
 * of one organisation in insertion order. Both return promises, so use it with the async ledger (privacy-ledger-async.mjs).
 *
 * Every call is one transaction on one connection that switches to the NOLOGIN role titan_privacy_ledger
 * (SET LOCAL ROLE, so a pooled connection returns to the login role at COMMIT or ROLLBACK) and sets the transaction-local
 * titan.organisation_id, so the row-level policies of migration 0047 show and accept that organisation's rows only.
 * The table is append-only (trigger, migration 0047). Organisation ids must be titan.organisations uuids.
 * memberRole reads a member's role in the scoped organisation through titan.scoped_member_role (migration 0047). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PRIVACY_LEDGER_DATABASE_ROLE = 'titan_privacy_ledger';
const READY_SCOPE = '00000000-0000-4000-8000-000000000000';

async function scoped(pool, organisationId, fn) {
  const client = await pool.connect();
  let phase = 'begin';
  try {
    await client.query('BEGIN');
    phase = 'open';
    await client.query(`SET LOCAL ROLE ${PRIVACY_LEDGER_DATABASE_ROLE}`);
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    await client.query("SELECT set_config('titan.organisation_id', $1, true)", [organisationId]);
    const result = await fn(client);
    await client.query('COMMIT');
    phase = 'done';
    return result;
  } catch (error) {
    if (phase === 'open') {
      try { await client.query('ROLLBACK'); phase = 'done'; } catch { phase = 'unknown'; }
    } else {
      phase = 'unknown';
    }
    throw error;
  } finally {
    client.release?.(phase === 'done' ? undefined : new Error('database transaction state unknown'));
  }
}

export function createPrivacyPgStore(pool) {
  if (!pool?.query || !pool?.connect) throw new TypeError('pool required');
  return {
    async append(entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
      if (typeof entry.organisationId !== 'string' || !UUID.test(entry.organisationId)) throw new TypeError('organisationId must be a uuid');
      const scope = entry.organisationId.toLowerCase();
      return scoped(pool, scope, async (client) => {
        await client.query(
          `INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, product, purpose, action, scope, receipt, entry)
           VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::jsonb)`,
          [
            scope, entry.kind, entry.product ?? null, entry.purpose ?? null,
            entry.action ?? null, entry.scope ?? null, entry.receipt, JSON.stringify(entry),
          ],
        );
        const { rows } = await client.query('SELECT count(*)::int AS n FROM titan.privacy_ledger_entries WHERE organisation_id = $1::uuid', [scope]);
        return rows[0].n;
      });
    },
    async list(organisationId) {
      if (typeof organisationId !== 'string' || !UUID.test(organisationId)) return [];
      const scope = organisationId.toLowerCase();
      return scoped(pool, scope, async (client) => {
        const { rows } = await client.query(
          `SELECT entry FROM titan.privacy_ledger_entries WHERE organisation_id = $1::uuid ORDER BY seq`,
          [scope],
        );
        return rows.map((r) => r.entry);
      });
    },
    /** Role of an active member of the organisation (owner, admin, manager, member, learner), or null. */
    async memberRole(organisationId, subject) {
      if (typeof organisationId !== 'string' || !UUID.test(organisationId) || typeof subject !== 'string' || subject.length < 1 || subject.length > 256) return null;
      const scope = organisationId.toLowerCase();
      return scoped(pool, scope, async (client) => {
        const { rows } = await client.query('SELECT titan.scoped_member_role($1::uuid, $2::text) AS role', [scope, subject]);
        return typeof rows[0]?.role === 'string' ? rows[0].role : null;
      });
    },
    /** Startup check: the role switch works and migrations 0034 and 0047 are applied. Throws when not ready. */
    async verifyReady() {
      await scoped(pool, READY_SCOPE, async (client) => {
        await client.query('SELECT 1 FROM titan.privacy_ledger_entries LIMIT 0');
        await client.query(`SELECT titan.scoped_member_role('${READY_SCOPE}'::uuid, 'ready-check')`);
      });
    },
  };
}
