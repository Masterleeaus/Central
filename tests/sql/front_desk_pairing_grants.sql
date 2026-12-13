-- Disposable PostgreSQL regression check for migration 0037 (Front Desk pairing role, grants and RLS).
-- Must run after migrations 0031, 0032 and 0037. All fixtures are rolled back; do not run against production.
\set ON_ERROR_STOP on
BEGIN;

-- Catalog: the role, the login membership, forced RLS and no stray privileges.
DO $$
DECLARE t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_front_desk_pairing' AND NOT rolcanlogin AND NOT rolinherit) THEN
    RAISE EXCEPTION 'titan_front_desk_pairing must exist as NOLOGIN NOINHERIT';
  END IF;
  IF NOT pg_has_role('titan_central_app', 'titan_front_desk_pairing', 'MEMBER') THEN
    RAISE EXCEPTION 'the service login is not a member of titan_front_desk_pairing';
  END IF;
  FOREACH t IN ARRAY ARRAY['front_desk_sites', 'front_desk_pairing_codes', 'front_desk_request_nonces'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'titan' AND c.relname = t AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'row-level security is not enabled and forced on titan.%', t;
    END IF;
    IF has_table_privilege('public', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'PUBLIC has a privilege on titan.%', t;
    END IF;
    IF has_table_privilege('titan_central_app', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'the NOINHERIT service login has a direct privilege on titan.%', t;
    END IF;
    IF has_table_privilege('titan_tenant_app', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_trusted_reader', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_trusted_writer', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'another application role can reach titan.%', t;
    END IF;
  END LOOP;
  IF has_column_privilege('titan_front_desk_pairing', 'titan.front_desk_sites', 'organisation_id', 'UPDATE')
     OR has_column_privilege('titan_front_desk_pairing', 'titan.front_desk_sites', 'plan_level', 'UPDATE')
     OR has_column_privilege('titan_front_desk_pairing', 'titan.front_desk_sites', 'site_id', 'UPDATE') THEN
    RAISE EXCEPTION 'the pairing role may change a site''s company, plan or id';
  END IF;
  IF has_table_privilege('titan_front_desk_pairing', 'titan.front_desk_sites', 'DELETE')
     OR has_table_privilege('titan_front_desk_pairing', 'titan.front_desk_pairing_codes', 'DELETE') THEN
    RAISE EXCEPTION 'the pairing role may delete sites or codes';
  END IF;
  IF has_table_privilege('titan_front_desk_pairing', 'titan.organisations', 'SELECT') THEN
    RAISE EXCEPTION 'the pairing role may read titan.organisations';
  END IF;
END $$;

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
  ('00000000-0000-4000-8000-0000000fd001', 'front-desk-fixture-a', 'active'),
  ('00000000-0000-4000-8000-0000000fd002', 'front-desk-fixture-b', 'active');

SET LOCAL ROLE titan_front_desk_pairing;

-- Sites: provision only, state changes only, revocation final.
DO $$
DECLARE c integer;
BEGIN
  INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256)
    VALUES ('fd-grant-site', '00000000-0000-4000-8000-0000000fd001', 'provisioned', repeat('a', 64));
  BEGIN
    INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256)
      VALUES ('fd-grant-active', '00000000-0000-4000-8000-0000000fd001', 'active', repeat('a', 64));
    RAISE EXCEPTION 'pairing role inserted an active site';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE titan.front_desk_sites SET organisation_id = '00000000-0000-4000-8000-0000000fd002' WHERE site_id = 'fd-grant-site';
    RAISE EXCEPTION 'pairing role moved a site to another company';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE titan.front_desk_sites SET plan_level = 'agent_team' WHERE site_id = 'fd-grant-site';
    RAISE EXCEPTION 'pairing role changed a plan level';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM titan.front_desk_sites WHERE site_id = 'fd-grant-site';
    RAISE EXCEPTION 'pairing role deleted a site';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM titan.organisations;
    RAISE EXCEPTION 'pairing role read titan.organisations';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Rotation: a new hash on a live site.
  UPDATE titan.front_desk_sites SET secret_sha256 = repeat('b', 64), rotated_at = now()
   WHERE site_id = 'fd-grant-site' AND organisation_id = '00000000-0000-4000-8000-0000000fd001';
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'rotation did not update the live site'; END IF;
  -- Revocation clears the secret.
  UPDATE titan.front_desk_sites SET status = 'revoked', secret_sha256 = NULL, revoked_at = now()
   WHERE site_id = 'fd-grant-site' AND status IN ('provisioned', 'active');
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'revocation did not update the site'; END IF;
  -- A revoked row is not visible to UPDATE: it cannot be revived or rotated.
  UPDATE titan.front_desk_sites SET status = 'active', secret_sha256 = repeat('c', 64), revoked_at = NULL
   WHERE site_id = 'fd-grant-site';
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'pairing role revived a revoked site'; END IF;
  SELECT count(*) INTO c FROM titan.front_desk_sites WHERE site_id = 'fd-grant-site' AND status = 'revoked' AND secret_sha256 IS NULL;
  IF c <> 1 THEN RAISE EXCEPTION 'revoked site changed'; END IF;
END $$;

-- Pairing codes: mint unconsumed with at most 24 hours, consume once, never un-consume or delete.
DO $$
DECLARE c integer;
BEGIN
  INSERT INTO titan.front_desk_pairing_codes (code_sha256, organisation_id, expires_at)
    VALUES (repeat('d', 64), '00000000-0000-4000-8000-0000000fd001', now() + interval '15 minutes');
  BEGIN
    INSERT INTO titan.front_desk_pairing_codes (code_sha256, organisation_id, expires_at, consumed_at, consumed_site_id)
      VALUES (repeat('e', 64), '00000000-0000-4000-8000-0000000fd001', now() + interval '15 minutes', now(), 'fd-grant-site');
    RAISE EXCEPTION 'pairing role inserted a consumed code';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO titan.front_desk_pairing_codes (code_sha256, organisation_id, expires_at)
      VALUES (repeat('f', 64), '00000000-0000-4000-8000-0000000fd001', now() + interval '25 hours');
    RAISE EXCEPTION 'pairing role inserted a code valid for more than 24 hours';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE titan.front_desk_pairing_codes SET consumed_at = now(), consumed_site_id = 'fd-grant-site'
   WHERE code_sha256 = repeat('d', 64) AND consumed_at IS NULL;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'code was not consumed'; END IF;
  UPDATE titan.front_desk_pairing_codes SET consumed_at = now(), consumed_site_id = 'fd-grant-site'
   WHERE code_sha256 = repeat('d', 64);
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'code was consumed twice'; END IF;
  UPDATE titan.front_desk_pairing_codes SET consumed_at = NULL, consumed_site_id = NULL WHERE code_sha256 = repeat('d', 64);
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'consumed code was made reusable'; END IF;
  BEGIN
    DELETE FROM titan.front_desk_pairing_codes WHERE code_sha256 = repeat('d', 64);
    RAISE EXCEPTION 'pairing role deleted a code';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Request nonces: only expired keys can be deleted, so a live replay key cannot be erased.
DO $$
DECLARE c integer;
BEGIN
  INSERT INTO titan.front_desk_request_nonces (nonce_key, expires_at) VALUES
    ('fd-grant-live', now() + interval '5 minutes'),
    ('fd-grant-expired', now() - interval '1 minute');
  DELETE FROM titan.front_desk_request_nonces WHERE nonce_key IN ('fd-grant-live', 'fd-grant-expired');
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'expected only the expired nonce to be deleted, got %', c; END IF;
  SELECT count(*) INTO c FROM titan.front_desk_request_nonces WHERE nonce_key = 'fd-grant-live';
  IF c <> 1 THEN RAISE EXCEPTION 'live nonce was deleted'; END IF;
END $$;

RESET ROLE;

-- Without the role switch, the NOINHERIT service login reaches nothing.
SET LOCAL ROLE titan_central_app;
DO $$
BEGIN
  BEGIN
    PERFORM 1 FROM titan.front_desk_sites;
    RAISE EXCEPTION 'service login read front desk sites without the role switch';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;
