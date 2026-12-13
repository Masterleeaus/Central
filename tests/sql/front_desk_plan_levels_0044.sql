-- Disposable PostgreSQL regression check for migration 0044, part 1 (Front Desk plan level writer).
-- Must run after migrations 0031, 0032, 0037 and 0044. All fixtures are rolled back; do not run against production.
-- Checks: the billing role exists and is the only role that may change plan_level; it never sees secret hashes; it
-- reaches only the scoped organisation's sites, grants and audit rows; the pairing role still cannot change the level.
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE t text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_front_desk_billing' AND NOT rolcanlogin AND NOT rolinherit) THEN
    RAISE EXCEPTION 'titan_front_desk_billing must exist as NOLOGIN NOINHERIT';
  END IF;
  IF NOT pg_has_role('titan_central_app', 'titan_front_desk_billing', 'MEMBER') THEN
    RAISE EXCEPTION 'the service login is not a member of titan_front_desk_billing';
  END IF;
  FOREACH t IN ARRAY ARRAY['front_desk_plan_grants', 'front_desk_plan_level_audit'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'titan' AND c.relname = t AND c.relrowsecurity AND c.relforcerowsecurity) THEN
      RAISE EXCEPTION 'row-level security is not enabled and forced on titan.%', t;
    END IF;
    IF has_table_privilege('public', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_central_app', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_front_desk_pairing', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_tenant_app', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_trusted_reader', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE')
       OR has_table_privilege('titan_trusted_writer', 'titan.' || t, 'SELECT,INSERT,UPDATE,DELETE') THEN
      RAISE EXCEPTION 'a role other than titan_front_desk_billing can reach titan.%', t;
    END IF;
    IF has_table_privilege('titan_front_desk_billing', 'titan.' || t, 'DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'the billing role may delete from titan.%', t;
    END IF;
  END LOOP;
  IF has_table_privilege('titan_front_desk_billing', 'titan.front_desk_plan_level_audit', 'UPDATE') THEN
    RAISE EXCEPTION 'the billing role may rewrite the audit trail';
  END IF;
  -- Only plan_level and plan_level_until, and never the secret hash.
  IF has_column_privilege('titan_front_desk_billing', 'titan.front_desk_sites', 'secret_sha256', 'SELECT') THEN
    RAISE EXCEPTION 'the billing role can read site secret hashes';
  END IF;
  IF NOT has_column_privilege('titan_front_desk_billing', 'titan.front_desk_sites', 'plan_level', 'UPDATE')
     OR NOT has_column_privilege('titan_front_desk_billing', 'titan.front_desk_sites', 'plan_level_until', 'UPDATE') THEN
    RAISE EXCEPTION 'the billing role cannot write the plan level';
  END IF;
  FOREACH t IN ARRAY ARRAY['site_id', 'organisation_id', 'status', 'secret_sha256', 'paired_at', 'rotated_at', 'revoked_at'] LOOP
    IF has_column_privilege('titan_front_desk_billing', 'titan.front_desk_sites', t, 'UPDATE') THEN
      RAISE EXCEPTION 'the billing role may change front_desk_sites.%', t;
    END IF;
  END LOOP;
  IF has_table_privilege('titan_front_desk_billing', 'titan.front_desk_sites', 'INSERT,DELETE') THEN
    RAISE EXCEPTION 'the billing role may create or delete sites';
  END IF;
  -- Migration 0037 is not weakened.
  IF has_column_privilege('titan_front_desk_pairing', 'titan.front_desk_sites', 'plan_level', 'UPDATE')
     OR has_column_privilege('titan_front_desk_pairing', 'titan.front_desk_sites', 'plan_level_until', 'UPDATE') THEN
    RAISE EXCEPTION 'the pairing role may change a site''s plan level';
  END IF;
  IF has_table_privilege('titan_front_desk_billing', 'titan.billing_subscriptions', 'SELECT')
     OR has_table_privilege('titan_front_desk_billing', 'titan.organisations', 'SELECT') THEN
    RAISE EXCEPTION 'the billing role reaches more than the Front Desk tables';
  END IF;
END $$;

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
  ('00000000-0000-4000-8000-0000000fe001', 'front-desk-billing-a', 'active'),
  ('00000000-0000-4000-8000-0000000fe002', 'front-desk-billing-b', 'active');
INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256) VALUES
  ('fe-a1', '00000000-0000-4000-8000-0000000fe001', 'active', repeat('a', 64)),
  ('fe-b1', '00000000-0000-4000-8000-0000000fe002', 'active', repeat('b', 64));
INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256, revoked_at) VALUES
  ('fe-a-revoked', '00000000-0000-4000-8000-0000000fe001', 'revoked', NULL, now());

-- Free has no end.
DO $$
BEGIN
  BEGIN
    UPDATE titan.front_desk_sites SET plan_level_until = now() WHERE site_id = 'fe-a1';
    RAISE EXCEPTION 'a free site was given an end';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

SET LOCAL ROLE titan_front_desk_billing;

-- No scope: nothing visible, nothing written (fail closed).
DO $$
DECLARE c integer;
BEGIN
  SELECT count(*) INTO c FROM titan.front_desk_sites;
  IF c <> 0 THEN RAISE EXCEPTION 'billing role saw sites without a scope'; END IF;
  UPDATE titan.front_desk_sites SET plan_level = 'assistant', plan_level_until = now() + interval '1 day';
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'billing role changed sites without a scope'; END IF;
END $$;

SELECT set_config('titan.organisation_id', '00000000-0000-4000-8000-0000000fe001', true);
DO $$
DECLARE c integer;
BEGIN
  -- Its own live site: yes. The revoked site and the other company's site: no.
  UPDATE titan.front_desk_sites SET plan_level = 'agent_team', plan_level_until = now() + interval '30 days';
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'expected only the scoped live site to change, got %', c; END IF;
  BEGIN
    UPDATE titan.front_desk_sites SET status = 'revoked' WHERE site_id = 'fe-a1';
    RAISE EXCEPTION 'billing role changed a site status';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM secret_sha256 FROM titan.front_desk_sites;
    RAISE EXCEPTION 'billing role read a secret hash';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  INSERT INTO titan.front_desk_plan_grants (provider, subscription_id, organisation_id, plan_id, plan_level, until, position_at, position_event_id)
    VALUES ('paypal', 'I-FE-A', '00000000-0000-4000-8000-0000000fe001', 'frontdesk_agent_team_light', 'agent_team', now() + interval '30 days', now(), 'WH-1');
  BEGIN
    INSERT INTO titan.front_desk_plan_grants (provider, subscription_id, organisation_id, plan_id, plan_level, until, position_at, position_event_id)
      VALUES ('paypal', 'I-FE-B', '00000000-0000-4000-8000-0000000fe002', 'frontdesk_agent_team_light', 'agent_team', now() + interval '30 days', now(), 'WH-1');
    RAISE EXCEPTION 'billing role wrote a grant for another company';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO titan.front_desk_plan_grants (provider, subscription_id, organisation_id, plan_id, plan_level, until, position_at, position_event_id)
      VALUES ('paypal', 'I-FE-C', '00000000-0000-4000-8000-0000000fe001', 'sorted_standard_ai', 'assistant', now() + interval '1 day', now(), 'WH-1');
    RAISE EXCEPTION 'a grant for a non-Front-Desk plan was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO titan.front_desk_plan_level_audit (organisation_id, site_id, from_level, to_level, until, source, provider, subscription_id, event_ref)
    VALUES ('00000000-0000-4000-8000-0000000fe001', 'fe-a1', 'free', 'agent_team', now() + interval '30 days', 'billing_event', 'paypal', 'I-FE-A', repeat('c', 64));
  BEGIN
    INSERT INTO titan.front_desk_plan_level_audit (organisation_id, site_id, from_level, to_level, source)
      VALUES ('00000000-0000-4000-8000-0000000fe001', 'fe-a1', 'free', 'agent_team', 'billing_event');
    RAISE EXCEPTION 'a billing audit row without its event was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM titan.front_desk_plan_level_audit;
    RAISE EXCEPTION 'billing role deleted audit rows';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- The other company's scope sees none of it.
SELECT set_config('titan.organisation_id', '00000000-0000-4000-8000-0000000fe002', true);
DO $$
DECLARE c integer;
BEGIN
  SELECT (SELECT count(*) FROM titan.front_desk_plan_grants) + (SELECT count(*) FROM titan.front_desk_plan_level_audit)
       + (SELECT count(*) FROM titan.front_desk_sites WHERE organisation_id = '00000000-0000-4000-8000-0000000fe001') INTO c;
  IF c <> 0 THEN RAISE EXCEPTION 'company B saw company A rows'; END IF;
  UPDATE titan.front_desk_plan_grants SET plan_level = 'free', until = NULL;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'company B changed company A grants'; END IF;
END $$;
RESET ROLE;

DO $$
BEGIN
  IF (SELECT plan_level FROM titan.front_desk_sites WHERE site_id = 'fe-b1') <> 'free'
     OR (SELECT plan_level FROM titan.front_desk_sites WHERE site_id = 'fe-a-revoked') <> 'free' THEN
    RAISE EXCEPTION 'a site outside the scope changed';
  END IF;
END $$;

-- The pairing role still cannot set a level (migration 0037 unchanged).
SET LOCAL ROLE titan_front_desk_pairing;
DO $$
BEGIN
  BEGIN
    UPDATE titan.front_desk_sites SET plan_level = 'agent_team' WHERE site_id = 'fe-b1';
    RAISE EXCEPTION 'pairing role changed a plan level';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE titan.front_desk_sites SET plan_level_until = now() WHERE site_id = 'fe-b1';
    RAISE EXCEPTION 'pairing role changed a plan level end';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM 1 FROM titan.front_desk_plan_grants;
    RAISE EXCEPTION 'pairing role read Front Desk grants';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;
