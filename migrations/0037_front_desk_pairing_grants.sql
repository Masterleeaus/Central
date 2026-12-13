-- Migration 0037: Front Desk pairing store role, grants and row-level security (issues #189, #152).
-- Applied after 0036. Migrations 0001 to 0036 are not edited.
--
-- Scope of change:
--   * Role titan_front_desk_pairing (NOLOGIN NOINHERIT). The NOINHERIT service login titan_central_app is made a member,
--     so the store reaches these tables only inside SET LOCAL ROLE titan_front_desk_pairing (front-desk-pairing-pg.mjs).
--   * Row-level security is enabled and forced on titan.front_desk_sites, titan.front_desk_pairing_codes and
--     titan.front_desk_request_nonces. PUBLIC has no privilege on them.
--   * Sites: the role reads by site id (a pairing request arrives before any company is known, like the browser session
--     table in 0019), inserts only 'provisioned' rows, and updates only the state columns of a row that is not revoked.
--     It cannot change organisation_id or plan_level, and cannot delete. Revocation is final for this role.
--   * Pairing codes: insert unconsumed codes only, and mark a code consumed once. No delete.
--   * Request nonces: insert, read, and delete only rows that have expired.
--   * No route is mounted by this migration. server.mjs mounts the routes only with TITAN_FRONT_DESK_PAIRING_ENABLED=1.
BEGIN;

DO $front_desk_role$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_front_desk_pairing') THEN
    CREATE ROLE titan_front_desk_pairing NOLOGIN NOINHERIT;
  END IF;
END $front_desk_role$;
-- The NOINHERIT service login can SET LOCAL ROLE only after explicit membership.
GRANT titan_front_desk_pairing TO titan_central_app;
GRANT USAGE ON SCHEMA titan TO titan_front_desk_pairing;

ALTER TABLE titan.front_desk_sites ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_sites FORCE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_pairing_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_pairing_codes FORCE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_request_nonces ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_request_nonces FORCE ROW LEVEL SECURITY;

REVOKE ALL ON titan.front_desk_sites, titan.front_desk_pairing_codes, titan.front_desk_request_nonces FROM PUBLIC;

-- Sites.
GRANT SELECT, INSERT ON titan.front_desk_sites TO titan_front_desk_pairing;
GRANT UPDATE (status, paired_at, secret_sha256, rotated_at, revoked_at) ON titan.front_desk_sites TO titan_front_desk_pairing;
CREATE POLICY front_desk_sites_read ON titan.front_desk_sites
  FOR SELECT TO titan_front_desk_pairing USING (true);
CREATE POLICY front_desk_sites_provision ON titan.front_desk_sites
  FOR INSERT TO titan_front_desk_pairing
  WITH CHECK (status = 'provisioned' AND secret_sha256 IS NOT NULL AND rotated_at IS NULL AND revoked_at IS NULL);
CREATE POLICY front_desk_sites_update ON titan.front_desk_sites
  FOR UPDATE TO titan_front_desk_pairing
  USING (status IN ('provisioned', 'active'))
  WITH CHECK (status IN ('provisioned', 'active', 'revoked'));

-- Pairing codes.
GRANT SELECT, INSERT ON titan.front_desk_pairing_codes TO titan_front_desk_pairing;
GRANT UPDATE (consumed_at, consumed_site_id) ON titan.front_desk_pairing_codes TO titan_front_desk_pairing;
CREATE POLICY front_desk_codes_read ON titan.front_desk_pairing_codes
  FOR SELECT TO titan_front_desk_pairing USING (true);
CREATE POLICY front_desk_codes_mint ON titan.front_desk_pairing_codes
  FOR INSERT TO titan_front_desk_pairing
  WITH CHECK (consumed_at IS NULL AND consumed_site_id IS NULL AND expires_at <= created_at + interval '24 hours');
CREATE POLICY front_desk_codes_consume ON titan.front_desk_pairing_codes
  FOR UPDATE TO titan_front_desk_pairing
  USING (consumed_at IS NULL)
  WITH CHECK (consumed_at IS NOT NULL);

-- Request nonces.
GRANT SELECT, INSERT, DELETE ON titan.front_desk_request_nonces TO titan_front_desk_pairing;
CREATE POLICY front_desk_nonces_read ON titan.front_desk_request_nonces
  FOR SELECT TO titan_front_desk_pairing USING (true);
CREATE POLICY front_desk_nonces_record ON titan.front_desk_request_nonces
  FOR INSERT TO titan_front_desk_pairing WITH CHECK (true);
CREATE POLICY front_desk_nonces_prune ON titan.front_desk_request_nonces
  FOR DELETE TO titan_front_desk_pairing USING (expires_at <= now());

COMMENT ON TABLE titan.front_desk_sites IS
  'Front Desk site bindings. Only secret hashes. Access through role titan_front_desk_pairing (migration 0037).';

COMMIT;
