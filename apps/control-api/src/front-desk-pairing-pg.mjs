/** Postgres adapter for the Front Desk pairing store (migration 0031). Same contract as createMemoryFrontDeskStore. */
/** Placeholder n holds epoch milliseconds. */
const ts = (n) => `to_timestamp($${n}::double precision / 1000)`;

export function createFrontDeskPgStore(pool) {
  if (!pool?.query || !pool?.connect) throw new TypeError('pool required');
  return {
    async insertPairingCode({ codeSha256, organisationId, expiresAtMs, nowMs }) {
      await pool.query(
        `INSERT INTO titan.front_desk_pairing_codes (code_sha256, organisation_id, created_at, expires_at)
         VALUES ($1, $2::uuid, ${ts(3)}, ${ts(4)})`,
        [codeSha256, organisationId, nowMs, expiresAtMs],
      );
    },
    async findPairingCode(codeSha256) {
      const { rows } = await pool.query(
        `SELECT organisation_id::text AS organisation_id, (extract(epoch FROM expires_at) * 1000)::bigint AS expires_ms,
                consumed_at IS NOT NULL AS consumed
           FROM titan.front_desk_pairing_codes WHERE code_sha256 = $1`,
        [codeSha256],
      );
      const row = rows[0];
      if (!row) return null;
      return { organisationId: row.organisation_id, expiresAtMs: Number(row.expires_ms), consumed: row.consumed };
    },
    async findSite(siteId) {
      const { rows } = await pool.query(
        `SELECT site_id, organisation_id::text AS organisation_id, status, plan_level, secret_sha256
           FROM titan.front_desk_sites WHERE site_id = $1`,
        [siteId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        siteId: row.site_id, organisationId: row.organisation_id, status: row.status,
        planLevel: row.plan_level, secretSha256: row.secret_sha256,
      };
    },
    async provisionSite({ siteId, organisationId, secretSha256 }) {
      const result = await pool.query(
        `INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256)
         VALUES ($1::text, $2::uuid, 'provisioned', $3::text)
         ON CONFLICT (site_id) DO NOTHING`,
        [siteId, organisationId, secretSha256],
      );
      return result.rowCount === 1;
    },
    async completePairing({ codeSha256, siteId, organisationId, secretSha256, nowMs }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const consumed = await client.query(
          `UPDATE titan.front_desk_pairing_codes
              SET consumed_at = ${ts(2)}, consumed_site_id = $3::text
            WHERE code_sha256 = $1 AND consumed_at IS NULL AND organisation_id = $4::uuid
              AND expires_at > ${ts(2)}`,
          [codeSha256, nowMs, siteId, organisationId],
        );
        if (consumed.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
        // Only a provisioned or already paired site of the same company, with the provisioned secret. Never inserts.
        const site = await client.query(
          `UPDATE titan.front_desk_sites
              SET status = 'active', paired_at = COALESCE(paired_at, ${ts(4)})
            WHERE site_id = $1::text AND organisation_id = $2::uuid AND status IN ('provisioned', 'active')
              AND secret_sha256 = $3::text`,
          [siteId, organisationId, secretSha256, nowMs],
        );
        if (site.rowCount !== 1) { await client.query('ROLLBACK'); return false; }
        await client.query('COMMIT');
        return true;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { /* keep the original error */ }
        throw error;
      } finally {
        client.release?.();
      }
    },
    async recordNonce(key, expiresAtMs) {
      await pool.query('DELETE FROM titan.front_desk_request_nonces WHERE expires_at <= now()');
      const { rowCount } = await pool.query(
        `INSERT INTO titan.front_desk_request_nonces (nonce_key, expires_at) VALUES ($1, ${ts(2)})
         ON CONFLICT (nonce_key) DO NOTHING`,
        [key, expiresAtMs],
      );
      return rowCount === 1;
    },
  };
}
