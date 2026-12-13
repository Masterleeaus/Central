-- Migration 0046: 'synced' and 'solo' are accepted as onboarding products and product results, up to six distinct
-- products, and nothing else is widened. Run against a database where every migration up to 0046 is applied, as a
-- superuser:
--   psql -X -v ON_ERROR_STOP=1 -f tests/sql/onboarding_synced_solo_0046.sql "$DATABASE_URL"
-- Rows are seeded as superuser. Any accepted invalid write or wrong SQLSTATE raises an exception and psql exits
-- non-zero. Everything rolls back at the end.
\set ON_ERROR_STOP on
BEGIN;

SELECT set_config('titan.actor_subject', 'ops_test', true);
SELECT set_config('titan.request_id', '99999999-0000-4000-8000-000000000046', true);

CREATE FUNCTION pg_temp.expect_sqlstate(label text, stmt text, want text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE stmt;
  RAISE EXCEPTION 'FAIL %: statement was accepted', label;
EXCEPTION WHEN OTHERS THEN
  IF SQLSTATE IS DISTINCT FROM want THEN
    RAISE EXCEPTION 'FAIL %: expected SQLSTATE %, got % (%)', label, want, SQLSTATE, SQLERRM;
  END IF;
  RAISE NOTICE 'ok: % rejected (%)', label, SQLSTATE;
END $$;

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ('d1000000-0000-4000-8000-000000000046', 'logto_org_0046', 'active');

-- Positive: an onboarding may select all six products, Synced and Solo included.
INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
  VALUES ('d6000000-0000-4000-8000-000000000046', 'onboarding-synced-solo-0046', 'd1000000-0000-4000-8000-000000000046', 'logto_org_0046', 'owner_0046', 'Synced Solo Co',
          ARRAY['desk','field','academy','scheduled','synced','solo'], repeat('a',64), 'pending');
UPDATE titan.onboardings SET state = 'verified', owner_proof_digest = repeat('b',64), owner_proof_at = now()
  WHERE id = 'd6000000-0000-4000-8000-000000000046';

-- Positive: a product result for synced and for solo, each a structured failure (no grant reference needed).
INSERT INTO titan.onboarding_product_results (onboarding_id, organisation_id, application_id, outcome, failure_code, attempts)
  VALUES ('d6000000-0000-4000-8000-000000000046', 'd1000000-0000-4000-8000-000000000046', 'synced', 'failed', 'provisioning_unavailable', 1),
         ('d6000000-0000-4000-8000-000000000046', 'd1000000-0000-4000-8000-000000000046', 'solo', 'failed', 'conflict', 2);
-- Positive: a granted Solo result pointing at a Solo entitlement (migration 0045).
INSERT INTO titan.entitlements (id, organisation_id, application_id, state)
  VALUES ('d3000000-0000-4000-8000-000000000046', 'd1000000-0000-4000-8000-000000000046', 'solo', 'active');
UPDATE titan.onboarding_product_results SET outcome = 'succeeded', failure_code = NULL, attempts = 3,
    entitlement_id = 'd3000000-0000-4000-8000-000000000046', entitlement_request_id = 'd4000000-0000-4000-8000-000000000046'
  WHERE onboarding_id = 'd6000000-0000-4000-8000-000000000046' AND application_id = 'solo';
DO $$ BEGIN RAISE NOTICE 'ok: synced and solo accepted in onboardings and product results'; END $$;

-- The trusted reader (the support console's role, issue #39) can read both tables with no new grant.
SET LOCAL ROLE titan_trusted_reader;
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM titan.onboarding_product_results WHERE organisation_id = 'd1000000-0000-4000-8000-000000000046';
  IF n <> 2 THEN RAISE EXCEPTION 'FAIL trusted reader sees % product results, expected 2', n; END IF;
  SELECT count(*) INTO n FROM titan.onboardings WHERE organisation_id = 'd1000000-0000-4000-8000-000000000046';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL trusted reader sees % onboardings, expected 1', n; END IF;
  RAISE NOTICE 'ok: trusted reader reads onboarding progress';
END $$;
RESET ROLE;

-- Negative: unknown products are still refused, at most six products, and no repeats.
SELECT pg_temp.expect_sqlstate('onboarding with unknown product',
  $q$INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
     VALUES ('d6000000-0000-4000-8000-0000000000aa','onboarding-0046-unknown','d1000000-0000-4000-8000-0000000000aa','logto_0046_x','owner_x','Bad',ARRAY['synced','frontdesk'],repeat('a',64),'pending')$q$, '23514');
SELECT pg_temp.expect_sqlstate('onboarding with seven products',
  $q$INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
     VALUES ('d6000000-0000-4000-8000-0000000000ab','onboarding-0046-seven','d1000000-0000-4000-8000-0000000000ab','logto_0046_y','owner_x','Too Many',ARRAY['desk','field','academy','scheduled','synced','solo','solo'],repeat('a',64),'pending')$q$, '23514');
SELECT pg_temp.expect_sqlstate('onboarding with a repeated product',
  $q$INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
     VALUES ('d6000000-0000-4000-8000-0000000000ac','onboarding-0046-repeat','d1000000-0000-4000-8000-0000000000ac','logto_0046_z','owner_x','Repeat',ARRAY['solo','solo'],repeat('a',64),'pending')$q$, '23514');
SELECT pg_temp.expect_sqlstate('product result with unknown product',
  $q$INSERT INTO titan.onboarding_product_results (onboarding_id, organisation_id, application_id, outcome, failure_code, attempts)
     VALUES ('d6000000-0000-4000-8000-000000000046','d1000000-0000-4000-8000-000000000046','lms','failed','conflict',1)$q$, '23514');

ROLLBACK;
