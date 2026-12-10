/** Postgres adapter for the privacy ledger store (migration 0034). Same contract as createMemoryStore: append(entry)
 * returns the number of stored entries, list(organisationId) returns the entries for one organisation in insertion order.
 * Unlike the in-memory store, both methods return promises. The ledger in privacy-ledger.mjs is synchronous, so it
 * cannot use this store until that ledger is made async (a separate decision). Organisation ids must be titan.organisations uuids.
 * No grants or row-level security are set here. The owner approves the database role before any route uses this store. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createPrivacyPgStore(pool) {
  if (!pool?.query || !pool?.connect) throw new TypeError('pool required');
  return {
    async append(entry) {
      if (!entry || typeof entry !== 'object') throw new TypeError('entry must be an object');
      if (typeof entry.organisationId !== 'string' || !UUID.test(entry.organisationId)) throw new TypeError('organisationId must be a uuid');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, product, purpose, action, scope, receipt, entry)
           VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::jsonb)`,
          [
            entry.organisationId, entry.kind, entry.product ?? null, entry.purpose ?? null,
            entry.action ?? null, entry.scope ?? null, entry.receipt, JSON.stringify(entry),
          ],
        );
        const { rows } = await client.query('SELECT count(*)::int AS n FROM titan.privacy_ledger_entries');
        await client.query('COMMIT');
        return rows[0].n;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* keep the original error */ }
        throw error;
      } finally {
        client.release?.();
      }
    },
    async list(organisationId) {
      if (typeof organisationId !== 'string' || !UUID.test(organisationId)) return [];
      const { rows } = await pool.query(
        `SELECT entry FROM titan.privacy_ledger_entries WHERE organisation_id = $1::uuid ORDER BY seq`,
        [organisationId],
      );
      return rows.map((r) => r.entry);
    },
  };
}
