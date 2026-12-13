-- Migration 0039: 'scheduled' is accepted as an onboarding product, entitlement, account link and link review,
-- and nothing else is widened. Run against a database where every migration up to 0039 is applied, as a superuser:
--   psql -X -v ON_ERROR_STOP=1 -f tests/sql/onboarding_scheduled.sql "$DATABASE_URL"
-- Rows are seeded as superuser. Any accepted invalid write or wrong SQLSTATE raises an exception and psql exits
-- non-zero. Everything rolls back at the end.
\set ON_ERROR_STOP on
BEGIN;

SELECT set_config('titan.actor_subject', 'ops_test', true);
SELECT set_config('titan.request_id', '99999999-0000-4000-8000-000000000039', true);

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

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ('c1000000-0000-4000-8000-000000000039', 'logto_org_sched', 'active');
INSERT INTO titan.identities (id, logto_subject, state) VALUES ('c2000000-0000-4000-8000-000000000039', 'owner_sched', 'active');

-- Positive: each widened column accepts 'scheduled'.
INSERT INTO titan.entitlements (id, organisation_id, application_id, state)
  VALUES ('c3000000-0000-4000-8000-000000000039', 'c1000000-0000-4000-8000-000000000039', 'scheduled', 'active');
INSERT INTO titan.local_account_links (id, identity_id, organisation_id, application_id, local_user_id, local_account_id, state, verified_at)
  VALUES ('c4000000-0000-4000-8000-000000000039', 'c2000000-0000-4000-8000-000000000039', 'c1000000-0000-4000-8000-000000000039', 'scheduled', 'sched-user-1', 'sched-account-1', 'verified', now());
INSERT INTO titan.link_reviews (request_id, identity_id, organisation_id, application_id, local_account_id, reason, command_kind)
  VALUES ('c5000000-0000-4000-8000-000000000039', 'c2000000-0000-4000-8000-000000000039', 'c1000000-0000-4000-8000-000000000039', 'scheduled', 'sched-account-2', 'account_claimed_elsewhere', 'link');
INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
  VALUES ('c6000000-0000-4000-8000-000000000039', 'onboarding-sched-0039', 'c1000000-0000-4000-8000-000000000039', 'logto_org_sched', 'owner_sched', 'Scheduled Co',
          ARRAY['desk','field','academy','scheduled'], repeat('a',64), 'pending');
DO $$ BEGIN RAISE NOTICE 'ok: scheduled accepted in entitlements, links, link reviews and onboardings'; END $$;

-- Negative: unknown products are still refused, and an onboarding still has at most four distinct products.
SELECT pg_temp.expect_sqlstate('entitlement with unknown product',
  $q$INSERT INTO titan.entitlements (id, organisation_id, application_id, state) VALUES ('c3000000-0000-4000-8000-0000000000aa','c1000000-0000-4000-8000-000000000039','lms','active')$q$, '23514');
SELECT pg_temp.expect_sqlstate('link with unknown product',
  $q$INSERT INTO titan.local_account_links (id, identity_id, organisation_id, application_id, local_user_id, local_account_id, state, verified_at)
     VALUES ('c4000000-0000-4000-8000-0000000000aa','c2000000-0000-4000-8000-000000000039','c1000000-0000-4000-8000-000000000039','central','u','a','verified',now())$q$, '23514');
SELECT pg_temp.expect_sqlstate('link review with unknown product',
  $q$INSERT INTO titan.link_reviews (request_id, identity_id, organisation_id, application_id, local_account_id, reason, command_kind)
     VALUES ('c5000000-0000-4000-8000-0000000000aa','c2000000-0000-4000-8000-000000000039','c1000000-0000-4000-8000-000000000039','sorted','a','account_claimed_elsewhere','link')$q$, '23514');
SELECT pg_temp.expect_sqlstate('onboarding with unknown product',
  $q$INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
     VALUES ('c6000000-0000-4000-8000-0000000000aa','onboarding-sched-0039-x','c1000000-0000-4000-8000-0000000000aa','logto_org_sched_x','owner_x','Bad',ARRAY['scheduled','lms'],repeat('a',64),'pending')$q$, '23514');
SELECT pg_temp.expect_sqlstate('onboarding with five products',
  $q$INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
     VALUES ('c6000000-0000-4000-8000-0000000000ab','onboarding-sched-0039-y','c1000000-0000-4000-8000-0000000000ab','logto_org_sched_y','owner_x','Too Many',ARRAY['desk','field','academy','scheduled','desk'],repeat('a',64),'pending')$q$, '23514');
SELECT pg_temp.expect_sqlstate('onboarding with a repeated product',
  $q$INSERT INTO titan.onboardings (id, idempotency_key, organisation_id, logto_organisation_id, owner_logto_subject, organisation_name, products, request_digest, state)
     VALUES ('c6000000-0000-4000-8000-0000000000ac','onboarding-sched-0039-z','c1000000-0000-4000-8000-0000000000ac','logto_org_sched_z','owner_x','Repeat',ARRAY['scheduled','scheduled'],repeat('a',64),'pending')$q$, '23514');

ROLLBACK;
