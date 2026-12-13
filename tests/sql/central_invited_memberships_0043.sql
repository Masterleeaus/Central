-- Grants and behaviour test for migration 0043 (open invitations found at Central sign-in; issue #34).
-- Covers titan.central_invited_memberships: only titan_central_discovery may execute it; it returns only the
-- subject's own invited memberships in active organisations; the discovery role still cannot read memberships.
--
-- Run as a superuser against a database where migrations up to 0043 are applied:
--   psql -X -v ON_ERROR_STOP=1 -f tests/sql/central_invited_memberships_0043.sql "$DATABASE_URL"
--
-- Everything runs in one transaction that is rolled back at the end, so the database is left unchanged.
\set ON_ERROR_STOP on
BEGIN;

-- Function shape: SECURITY DEFINER, fixed search path, EXECUTE only for the discovery role.
DO $$
DECLARE r text;
BEGIN
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'titan.central_invited_memberships(text)'::regprocedure) THEN
    RAISE EXCEPTION 'central_invited_memberships is not SECURITY DEFINER';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'titan.central_invited_memberships(text)'::regprocedure
                 AND array_to_string(proconfig, ',') LIKE '%search_path=pg_catalog, titan%') THEN
    RAISE EXCEPTION 'central_invited_memberships has no fixed search_path';
  END IF;
  IF NOT has_function_privilege('titan_central_discovery', 'titan.central_invited_memberships(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'discovery role cannot execute central_invited_memberships';
  END IF;
  IF has_function_privilege('public', 'titan.central_invited_memberships(text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'PUBLIC can execute central_invited_memberships';
  END IF;
  FOREACH r IN ARRAY ARRAY['titan_tenant_app', 'titan_trusted_reader', 'titan_trusted_writer', 'titan_central_selection'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
       AND has_function_privilege(r, 'titan.central_invited_memberships(text)', 'EXECUTE') THEN
      RAISE EXCEPTION 'role % can execute central_invited_memberships', r;
    END IF;
  END LOOP;
END
$$;

INSERT INTO titan.identities(id, logto_subject, state) VALUES
 ('00000000-0000-4000-8000-0000000043e1', 'invite-0043-person', 'active'),
 ('00000000-0000-4000-8000-0000000043e2', 'invite-0043-other', 'active'),
 ('00000000-0000-4000-8000-0000000043e3', 'invite-0043-blocked', 'blocked');
INSERT INTO titan.organisations(id, logto_organisation_id, state) VALUES
 ('00000000-0000-4000-8000-0000000043a1', 'invite-0043-org-a', 'active'),
 ('00000000-0000-4000-8000-0000000043b1', 'invite-0043-org-b', 'active'),
 ('00000000-0000-4000-8000-0000000043c1', 'invite-0043-org-c', 'suspended');
INSERT INTO titan.memberships(id, identity_id, organisation_id, role, state) VALUES
 ('00000000-0000-4000-8000-00000043c001', '00000000-0000-4000-8000-0000000043e1', '00000000-0000-4000-8000-0000000043a1', 'member', 'invited'),
 ('00000000-0000-4000-8000-00000043c002', '00000000-0000-4000-8000-0000000043e1', '00000000-0000-4000-8000-0000000043b1', 'member', 'active'),
 ('00000000-0000-4000-8000-00000043c003', '00000000-0000-4000-8000-0000000043e1', '00000000-0000-4000-8000-0000000043c1', 'member', 'invited'),
 ('00000000-0000-4000-8000-00000043c004', '00000000-0000-4000-8000-0000000043e2', '00000000-0000-4000-8000-0000000043b1', 'member', 'invited'),
 ('00000000-0000-4000-8000-00000043c005', '00000000-0000-4000-8000-0000000043e3', '00000000-0000-4000-8000-0000000043a1', 'member', 'invited');

SET LOCAL ROLE titan_central_discovery;
DO $$
DECLARE n int; mid uuid; org uuid; rev bigint;
BEGIN
  SELECT count(*) INTO n FROM titan.central_invited_memberships('invite-0043-person');
  IF n <> 1 THEN RAISE EXCEPTION 'expected one open invitation (active org only), found %', n; END IF;
  SELECT membership_id, organisation_id, revision INTO mid, org, rev FROM titan.central_invited_memberships('invite-0043-person');
  IF mid <> '00000000-0000-4000-8000-00000043c001' OR org <> '00000000-0000-4000-8000-0000000043a1' OR rev <> 1 THEN
    RAISE EXCEPTION 'wrong invitation returned: % % %', mid, org, rev;
  END IF;
  SELECT count(*) INTO n FROM titan.central_invited_memberships('invite-0043-blocked');
  IF n <> 0 THEN RAISE EXCEPTION 'a blocked identity must not see invitations'; END IF;
  SELECT count(*) INTO n FROM titan.central_invited_memberships('does-not-exist');
  IF n <> 0 THEN RAISE EXCEPTION 'unknown subject must not return rows'; END IF;
  BEGIN
    PERFORM * FROM titan.memberships;
    RAISE EXCEPTION 'discovery role must not read memberships directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE titan.memberships SET state = 'active';
    RAISE EXCEPTION 'discovery role must not change memberships';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

SET LOCAL ROLE titan_tenant_app;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM titan.central_invited_memberships('invite-0043-person');
    RAISE EXCEPTION 'tenant role unexpectedly executed the invitation lookup';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END
$$;
RESET ROLE;

ROLLBACK;
