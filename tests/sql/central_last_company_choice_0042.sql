-- Grants and storage test for migration 0042 (last chosen company at sign-in; owner decision 2026-12-13).
-- Covers titan.central_last_company_choices: only titan_central_selection may read and upsert, nothing wider;
-- the table holds a digest, an organisation id and a time, never a raw subject.
--
-- Run as a superuser against a database where migrations up to 0042 are applied:
--   psql -X -v ON_ERROR_STOP=1 -f tests/sql/central_last_company_choice_0042.sql "$DATABASE_URL"
--
-- Everything runs in one transaction that is rolled back at the end, so the database is left unchanged.
\set ON_ERROR_STOP on
BEGIN;

-- Shape: exactly the three columns, no subject or issuer column.
DO $$
DECLARE cols text;
BEGIN
  SELECT string_agg(column_name, ',' ORDER BY column_name) INTO cols
  FROM information_schema.columns WHERE table_schema = 'titan' AND table_name = 'central_last_company_choices';
  IF cols IS DISTINCT FROM 'organisation_id,person_digest,updated_at' THEN
    RAISE EXCEPTION 'unexpected columns on central_last_company_choices: %', cols;
  END IF;
  IF NOT (SELECT relrowsecurity AND relforcerowsecurity FROM pg_class WHERE oid = 'titan.central_last_company_choices'::regclass) THEN
    RAISE EXCEPTION 'row-level security is not enabled and forced';
  END IF;
END
$$;

-- Grants: titan_central_selection gets SELECT, INSERT, UPDATE and nothing else; no other role gets anything.
DO $$
DECLARE got text; r text;
BEGIN
  SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) INTO got
  FROM information_schema.role_table_grants
  WHERE table_schema = 'titan' AND table_name = 'central_last_company_choices' AND grantee = 'titan_central_selection';
  IF got IS DISTINCT FROM 'INSERT,SELECT,UPDATE' THEN
    RAISE EXCEPTION 'selection role grants are %, expected INSERT,SELECT,UPDATE', got;
  END IF;
  SELECT string_agg(DISTINCT grantee, ',') INTO got
  FROM information_schema.role_table_grants
  WHERE table_schema = 'titan' AND table_name = 'central_last_company_choices'
    AND grantee NOT IN ('titan_central_selection')
    AND grantee <> (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'titan.central_last_company_choices'::regclass);
  IF got IS NOT NULL THEN
    RAISE EXCEPTION 'unexpected grantees on central_last_company_choices: %', got;
  END IF;
  FOREACH r IN ARRAY ARRAY['titan_tenant_app', 'titan_trusted_reader', 'titan_trusted_writer', 'titan_central_app'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
       AND has_table_privilege(r, 'titan.central_last_company_choices', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'role % has access to central_last_company_choices', r;
    END IF;
  END LOOP;
  IF has_table_privilege('public', 'titan.central_last_company_choices', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'PUBLIC has access to central_last_company_choices';
  END IF;
  IF has_table_privilege('titan_central_selection', 'titan.central_last_company_choices', 'DELETE')
     OR has_table_privilege('titan_central_selection', 'titan.central_last_company_choices', 'TRUNCATE') THEN
    RAISE EXCEPTION 'selection role can delete or truncate remembered choices';
  END IF;
END
$$;

-- The selection role can upsert and read its row, exactly as the application does.
SET LOCAL ROLE titan_central_selection;
INSERT INTO titan.central_last_company_choices (person_digest, organisation_id, updated_at)
VALUES (repeat('a', 64), '00000000-0000-4000-8000-000000000001', now())
ON CONFLICT (person_digest) DO UPDATE SET organisation_id = EXCLUDED.organisation_id, updated_at = now();
INSERT INTO titan.central_last_company_choices (person_digest, organisation_id, updated_at)
VALUES (repeat('a', 64), '00000000-0000-4000-8000-000000000002', now())
ON CONFLICT (person_digest) DO UPDATE SET organisation_id = EXCLUDED.organisation_id, updated_at = now();
DO $$
DECLARE n int; org uuid;
BEGIN
  SELECT count(*), max(organisation_id::text)::uuid INTO n, org FROM titan.central_last_company_choices WHERE person_digest = repeat('a', 64);
  IF n <> 1 OR org <> '00000000-0000-4000-8000-000000000002' THEN
    RAISE EXCEPTION 'upsert did not keep one row with the latest choice (rows %, org %)', n, org;
  END IF;
  -- A raw subject cannot be stored as the key.
  BEGIN
    INSERT INTO titan.central_last_company_choices (person_digest, organisation_id) VALUES ('subject-123', '00000000-0000-4000-8000-000000000001');
    RAISE EXCEPTION 'raw subject accepted as person_digest';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM titan.central_last_company_choices WHERE person_digest = repeat('a', 64);
    RAISE EXCEPTION 'selection role deleted a remembered choice';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

-- Other roles cannot read the table.
SET LOCAL ROLE titan_trusted_reader;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM titan.central_last_company_choices;
    RAISE EXCEPTION 'reader unexpectedly accessed remembered choices';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;
SET LOCAL ROLE titan_tenant_app;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM titan.central_last_company_choices;
    RAISE EXCEPTION 'tenant role unexpectedly accessed remembered choices';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

ROLLBACK;
