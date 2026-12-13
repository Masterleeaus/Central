/** Postgres adapter for the Front Desk pairing store (migrations 0031, 0032, 0037, and 0044 for plan_level_until). Same contract as
 * createMemoryFrontDeskStore. Every statement runs inside SET LOCAL ROLE titan_front_desk_pairing: the NOINHERIT service
 * login holds no privilege on these tables itself, and migration 0037 grants the role only what this file needs. */
import { withRoleTransaction } from './role-transaction.mjs';

export const FRONT_DESK_DB_ROLE = 'titan_front_desk_pairing';
/** Placeholder n holds epoch milliseconds. */
const ts = (n) => `to_timestamp($${n}::double precision / 1000)`;

export function createFrontDeskPgStore(pool) {
  if (!pool?.query || !pool?.connect) throw new TypeError('pool required');
  const run = (task) => withRoleTransaction(pool, FRONT_DESK_DB_ROLE, task);
  return {
    async insertPairingCode({ codeSha256, organisationId, expiresAtMs, nowMs }) {
      await run((conn) => conn.query(
        `INSERT INTO titan.front_desk_pairing_codes (code_sha256, organisation_id, created_at, expires_at)
         VALUES ($1, $2::uuid, ${ts(3)}, ${ts(4)})`,
        [codeSha256, organisationId, nowMs, expiresAtMs],
      ));
    },
    async findPairingCode(codeSha256) {
      const { rows } = await run((conn) => conn.query(
        `SELECT organisation_id::text AS organisation_id, (extract(epoch FROM expires_at) * 1000)::bigint AS expires_ms,
                consumed_at IS NOT NULL AS consumed
           FROM titan.front_desk_pairing_codes WHERE code_sha256 = $1`,
        [codeSha256],
      ));
      const row = rows[0];
      if (!row) return null;
      return { organisationId: row.organisation_id, expiresAtMs: Number(row.expires_ms), consumed: row.consumed };
    },
    async findSite(siteId) {
      const { rows } = await run((conn) => conn.query(
        `SELECT site_id, organisation_id::text AS organisation_id, status, plan_level, secret_sha256,
                (extract(epoch FROM plan_level_until) * 1000)::bigint AS plan_level_until_ms
           FROM titan.front_desk_sites WHERE site_id = $1`,
        [siteId],
      ));
      const row = rows[0];
      if (!row) return null;
      return {
        siteId: row.site_id, organisationId: row.organisation_id, status: row.status,
        planLevel: row.plan_level, secretSha256: row.secret_sha256,
        planLevelUntil: row.plan_level_until_ms === null || row.plan_level_until_ms === undefined ? null : Number(row.plan_level_until_ms),
      };
    },
    async provisionSite({ siteId, organisationId, secretSha256 }) {
      const result = await run((conn) => conn.query(
        `INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256)
         VALUES ($1::text, $2::uuid, 'provisioned', $3::text)
         ON CONFLICT (site_id) DO NOTHING`,
        [siteId, organisationId, secretSha256],
      ));
      return result.rowCount === 1;
    },
    /** Atomic: the code is consumed only if the site update succeeds in the same transaction. */
    async completePairing({ codeSha256, siteId, organisationId, secretSha256, nowMs }) {
      const rollback = new Error('front desk pairing not completed');
      try {
        return await run(async (conn) => {
          const consumed = await conn.query(
            `UPDATE titan.front_desk_pairing_codes
                SET consumed_at = ${ts(2)}, consumed_site_id = $3::text
              WHERE code_sha256 = $1 AND consumed_at IS NULL AND organisation_id = $4::uuid
                AND expires_at > ${ts(2)}`,
            [codeSha256, nowMs, siteId, organisationId],
          );
          if (consumed.rowCount !== 1) throw rollback;
          // Only a provisioned or already paired site of the same company, with the provisioned secret. Never inserts.
          const site = await conn.query(
            `UPDATE titan.front_desk_sites
                SET status = 'active', paired_at = COALESCE(paired_at, ${ts(4)})
              WHERE site_id = $1::text AND organisation_id = $2::uuid AND status IN ('provisioned', 'active')
                AND secret_sha256 = $3::text`,
            [siteId, organisationId, secretSha256, nowMs],
          );
          if (site.rowCount !== 1) throw rollback;
          return true;
        });
      } catch (error) {
        if (error === rollback) return false;
        throw error;
      }
    },
    /** Revokes a provisioned or active site of this company: status revoked, secret hash cleared. Final. */
    async revokeSite({ siteId, organisationId, nowMs }) {
      const result = await run((conn) => conn.query(
        `UPDATE titan.front_desk_sites
            SET status = 'revoked', secret_sha256 = NULL, revoked_at = ${ts(3)}
          WHERE site_id = $1::text AND organisation_id = $2::uuid AND status IN ('provisioned', 'active')`,
        [siteId, organisationId, nowMs],
      ));
      return result.rowCount === 1;
    },
    /** Replaces the secret hash of a provisioned or active site of this company. The old secret stops working at once. */
    async rotateSiteSecret({ siteId, organisationId, secretSha256, nowMs }) {
      const result = await run((conn) => conn.query(
        `UPDATE titan.front_desk_sites
            SET secret_sha256 = $3::text, rotated_at = ${ts(4)}
          WHERE site_id = $1::text AND organisation_id = $2::uuid AND status IN ('provisioned', 'active')
            AND secret_sha256 IS DISTINCT FROM $3::text`,
        [siteId, organisationId, secretSha256, nowMs],
      ));
      return result.rowCount === 1;
    },
    async recordNonce(key, expiresAtMs) {
      const { rowCount } = await run(async (conn) => {
        await conn.query('DELETE FROM titan.front_desk_request_nonces WHERE expires_at <= now()');
        return conn.query(
          `INSERT INTO titan.front_desk_request_nonces (nonce_key, expires_at) VALUES ($1, ${ts(2)})
           ON CONFLICT (nonce_key) DO NOTHING`,
          [key, expiresAtMs],
        );
      });
      return rowCount === 1;
    },
    /** Startup check: the role exists, the service login may switch to it, and the three tables are reachable. */
    async verifyReady() {
      await run(async (conn) => {
        await conn.query('SELECT plan_level_until FROM titan.front_desk_sites LIMIT 0');
        await conn.query('SELECT 1 FROM titan.front_desk_pairing_codes LIMIT 0');
        await conn.query('SELECT 1 FROM titan.front_desk_request_nonces LIMIT 0');
      });
    },
  };
}
