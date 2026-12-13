-- Disposable PostgreSQL regression check for migration 0047, part 1 and 2 (privacy ledger access, issue #158).
-- Must run after migrations 0034 and 0047, as a superuser. All fixtures are rolled back; do not run against production.
-- Checks: only titan_privacy_ledger reaches the ledger (SELECT and INSERT, no UPDATE or DELETE); row-level security is
-- enabled and forced and keyed by titan.organisation_id; no scope means no rows and no writes; the table is append-only
-- for every role, the owner included; the product CHECK takes synced and solo; one data request per organisation and
-- id; titan.scoped_member_role answers only for the scoped organisation and only for the two restricted roles.
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.expect_rejected(label text, stmt text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN others THEN
    RETURN;
  END;
  RAISE EXCEPTION 'not rejected: %', label USING ERRCODE = 'P0002';
END
$$;
CREATE FUNCTION pg_temp.expect_value(label text, query text, expected text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE query INTO v;
  IF v IS DISTINCT FROM expected THEN
    RAISE EXCEPTION '%: got %, expected %', label, v, expected USING ERRCODE = 'P0002';
  END IF;
END
$$;
GRANT EXECUTE ON FUNCTION pg_temp.expect_rejected(text, text), pg_temp.expect_value(text, text, text) TO PUBLIC;

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
  ('00000000-0000-4000-8000-0000000047a1', 'privacy-ledger-fixture-a', 'active'),
  ('00000000-0000-4000-8000-0000000047b2', 'privacy-ledger-fixture-b', 'active');
INSERT INTO titan.identities (id, logto_subject, state) VALUES
  ('00000000-0000-4000-8000-0000000047c1', 'privacy-owner-0047', 'active'),
  ('00000000-0000-4000-8000-0000000047c2', 'privacy-gone-0047', 'active');
INSERT INTO titan.memberships (id, identity_id, organisation_id, role, state, expires_at) VALUES
  ('00000000-0000-4000-8000-0000000047d1', '00000000-0000-4000-8000-0000000047c1', '00000000-0000-4000-8000-0000000047a1', 'owner', 'active', NULL),
  ('00000000-0000-4000-8000-0000000047d2', '00000000-0000-4000-8000-0000000047c2', '00000000-0000-4000-8000-0000000047a1', 'admin', 'active', now() - interval '1 day');

-- Catalog: role membership, forced RLS, privileges.
DO $$
BEGIN
  IF NOT pg_has_role('titan_central_app', 'titan_privacy_ledger', 'MEMBER') THEN
    RAISE EXCEPTION 'titan_central_app is not a member of titan_privacy_ledger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_privacy_ledger' AND NOT rolcanlogin AND NOT rolinherit) THEN
    RAISE EXCEPTION 'titan_privacy_ledger must be NOLOGIN NOINHERIT';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'titan' AND c.relname = 'privacy_ledger_entries' AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'row-level security is not enabled and forced on titan.privacy_ledger_entries';
  END IF;
  IF NOT has_table_privilege('titan_privacy_ledger', 'titan.privacy_ledger_entries', 'SELECT')
     OR NOT has_table_privilege('titan_privacy_ledger', 'titan.privacy_ledger_entries', 'INSERT') THEN
    RAISE EXCEPTION 'titan_privacy_ledger lacks SELECT or INSERT';
  END IF;
  IF has_table_privilege('titan_privacy_ledger', 'titan.privacy_ledger_entries', 'UPDATE')
     OR has_table_privilege('titan_privacy_ledger', 'titan.privacy_ledger_entries', 'DELETE')
     OR has_table_privilege('titan_privacy_ledger', 'titan.privacy_ledger_entries', 'TRUNCATE') THEN
    RAISE EXCEPTION 'titan_privacy_ledger has UPDATE, DELETE or TRUNCATE';
  END IF;
  IF has_table_privilege('titan_central_app', 'titan.privacy_ledger_entries', 'SELECT') THEN
    RAISE EXCEPTION 'the NOINHERIT login reads the ledger without the role switch';
  END IF;
  IF has_function_privilege('public', 'titan.scoped_member_role(uuid, text)', 'EXECUTE')
     OR has_function_privilege('titan_tenant_app', 'titan.scoped_member_role(uuid, text)', 'EXECUTE')
     OR has_function_privilege('titan_trusted_reader', 'titan.scoped_member_role(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scoped_member_role is executable by a role other than the two restricted roles';
  END IF;
  IF NOT has_function_privilege('titan_privacy_ledger', 'titan.scoped_member_role(uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('titan_smart_tasks', 'titan.scoped_member_role(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'scoped_member_role is not executable by the restricted roles';
  END IF;
END $$;

-- Other application roles have no access.
SET LOCAL ROLE titan_tenant_app;
SELECT pg_temp.expect_rejected('tenant app reads ledger', 'SELECT 1 FROM titan.privacy_ledger_entries');
RESET ROLE;
SET LOCAL ROLE titan_trusted_reader;
SELECT pg_temp.expect_rejected('trusted reader reads ledger', 'SELECT 1 FROM titan.privacy_ledger_entries');
RESET ROLE;
SET LOCAL ROLE titan_trusted_writer;
SELECT pg_temp.expect_rejected('trusted writer reads ledger', 'SELECT 1 FROM titan.privacy_ledger_entries');
RESET ROLE;

-- No scope: nothing written, nothing visible.
SET LOCAL ROLE titan_privacy_ledger;
SELECT set_config('titan.organisation_id', '', true);
SELECT pg_temp.expect_rejected('insert without scope', $q$INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry)
  VALUES ('00000000-0000-4000-8000-0000000047a1', 'consent', repeat('0', 64), '{}')$q$);
SELECT pg_temp.expect_value('no rows without scope', 'SELECT count(*)::text FROM titan.privacy_ledger_entries', '0');

-- Scope A: own rows only, no write into B.
SELECT set_config('titan.organisation_id', '00000000-0000-4000-8000-0000000047a1', true);
INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, product, receipt, entry) VALUES
  ('00000000-0000-4000-8000-0000000047a1', 'consent', 'synced', repeat('a', 64), '{"kind":"consent"}'),
  ('00000000-0000-4000-8000-0000000047a1', 'consent', 'solo', repeat('b', 64), '{"kind":"consent"}'),
  ('00000000-0000-4000-8000-0000000047a1', 'data_request', NULL, repeat('c', 64), '{"kind":"data_request","requestId":"req-0047"}');
SELECT pg_temp.expect_rejected('insert into another organisation', $q$INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry)
  VALUES ('00000000-0000-4000-8000-0000000047b2', 'consent', repeat('0', 64), '{}')$q$);
SELECT pg_temp.expect_rejected('unknown product', $q$INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, product, receipt, entry)
  VALUES ('00000000-0000-4000-8000-0000000047a1', 'consent', 'desk', repeat('0', 64), '{}')$q$);
SELECT pg_temp.expect_rejected('duplicate data request', $q$INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry)
  VALUES ('00000000-0000-4000-8000-0000000047a1', 'data_request', repeat('d', 64), '{"kind":"data_request","requestId":"req-0047"}')$q$);
SELECT pg_temp.expect_rejected('role updates', 'UPDATE titan.privacy_ledger_entries SET kind = kind');
SELECT pg_temp.expect_rejected('role deletes', 'DELETE FROM titan.privacy_ledger_entries');
SELECT pg_temp.expect_value('scope A sees its three rows', 'SELECT count(*)::text FROM titan.privacy_ledger_entries', '3');
SELECT pg_temp.expect_value('owner role in scope A',
  $q$SELECT titan.scoped_member_role('00000000-0000-4000-8000-0000000047a1', 'privacy-owner-0047')$q$, 'owner');
SELECT pg_temp.expect_value('expired membership has no role',
  $q$SELECT titan.scoped_member_role('00000000-0000-4000-8000-0000000047a1', 'privacy-gone-0047')$q$, NULL);
SELECT pg_temp.expect_value('no role for an organisation outside the scope',
  $q$SELECT titan.scoped_member_role('00000000-0000-4000-8000-0000000047b2', 'privacy-owner-0047')$q$, NULL);

-- Scope B: sees none of A's rows, and the same request id is free there.
SELECT set_config('titan.organisation_id', '00000000-0000-4000-8000-0000000047b2', true);
SELECT pg_temp.expect_value('scope B sees nothing of A', 'SELECT count(*)::text FROM titan.privacy_ledger_entries', '0');
INSERT INTO titan.privacy_ledger_entries (organisation_id, kind, receipt, entry) VALUES
  ('00000000-0000-4000-8000-0000000047b2', 'data_request', repeat('e', 64), '{"kind":"data_request","requestId":"req-0047"}');
SELECT pg_temp.expect_value('no role in scope B',
  $q$SELECT titan.scoped_member_role('00000000-0000-4000-8000-0000000047a1', 'privacy-owner-0047')$q$, NULL);
RESET ROLE;

-- The tenant app role cannot call the lookup.
SET LOCAL ROLE titan_tenant_app;
SELECT pg_temp.expect_rejected('tenant app calls scoped_member_role',
  $q$SELECT titan.scoped_member_role('00000000-0000-4000-8000-0000000047a1', 'privacy-owner-0047')$q$);
RESET ROLE;

-- Append-only for the owner too (this script runs as a superuser).
SELECT pg_temp.expect_rejected('owner updates', 'UPDATE titan.privacy_ledger_entries SET kind = kind');
SELECT pg_temp.expect_rejected('owner deletes', 'DELETE FROM titan.privacy_ledger_entries');
SELECT pg_temp.expect_rejected('owner truncates', 'TRUNCATE titan.privacy_ledger_entries');

DO $$ BEGIN RAISE NOTICE 'privacy ledger grants 0047: all checks passed'; END $$;

ROLLBACK;
