-- Migration 0045: 'synced' and 'solo' are accepted as entitlements, account links, link reviews, session revocations
-- and activity sources. Onboarding was widened later, by migration 0046 (tests/sql/onboarding_synced_solo_0046.sql).
-- Run against a database where every migration up to 0045 is applied, as a superuser:
--   psql -X -v ON_ERROR_STOP=1 -f tests/sql/canonical_products_0045.sql "$DATABASE_URL"
-- Rows are seeded as superuser. Any accepted invalid write or wrong SQLSTATE raises an exception and psql exits
-- non-zero. Everything rolls back at the end.
\set ON_ERROR_STOP on
BEGIN;

SELECT set_config('titan.actor_subject', 'ops_test', true);
SELECT set_config('titan.request_id', '99999999-0000-4000-8000-000000000045', true);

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

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES ('d1000000-0000-4000-8000-000000000045', 'logto_org_canon', 'active');
INSERT INTO titan.identities (id, logto_subject, state) VALUES ('d2000000-0000-4000-8000-000000000045', 'owner_canon', 'active');

-- Positive: each widened column accepts 'synced' and 'solo', and the earlier ids still work.
INSERT INTO titan.entitlements (id, organisation_id, application_id, state) VALUES
  ('d3000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000045', 'synced', 'active'),
  ('d3000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000045', 'solo', 'active'),
  ('d3000000-0000-4000-8000-000000000003', 'd1000000-0000-4000-8000-000000000045', 'scheduled', 'active');
INSERT INTO titan.local_account_links (id, identity_id, organisation_id, application_id, local_user_id, local_account_id, state, verified_at) VALUES
  ('d4000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000045', 'd1000000-0000-4000-8000-000000000045', 'synced', 'synced-user-1', 'synced-account-1', 'verified', now()),
  ('d4000000-0000-4000-8000-000000000002', 'd2000000-0000-4000-8000-000000000045', 'd1000000-0000-4000-8000-000000000045', 'solo', 'solo-user-1', 'solo-account-1', 'verified', now());
INSERT INTO titan.link_reviews (request_id, identity_id, organisation_id, application_id, local_account_id, reason, command_kind) VALUES
  ('d5000000-0000-4000-8000-000000000001', 'd2000000-0000-4000-8000-000000000045', 'd1000000-0000-4000-8000-000000000045', 'synced', 'synced-account-2', 'account_claimed_elsewhere', 'link'),
  ('d5000000-0000-4000-8000-000000000002', 'd2000000-0000-4000-8000-000000000045', 'd1000000-0000-4000-8000-000000000045', 'solo', 'solo-account-2', 'account_claimed_elsewhere', 'link');
INSERT INTO titan.titan_session_revocations (application_id, logto_subject, organisation_id) VALUES
  ('synced', 'owner_canon', 'logto_org_canon'),
  ('solo', 'owner_canon', 'logto_org_canon');
INSERT INTO titan.activity_events (event_id, organisation_id, actor_kind, actor_id, action, target_type, target_id, source_product, outcome, correlation_id) VALUES
  ('d6000000-0000-4000-8000-000000000001', 'd1000000-0000-4000-8000-000000000045', 'service', 'svc_synced', 'sync.run', 'sync', 't1', 'synced', 'success', 'req-canon-0001'),
  ('d6000000-0000-4000-8000-000000000002', 'd1000000-0000-4000-8000-000000000045', 'service', 'svc_solo', 'job.create', 'job', 't2', 'solo', 'success', 'req-canon-0002');
DO $$ BEGIN RAISE NOTICE 'ok: synced and solo accepted in entitlements, links, link reviews, revocations and activity'; END $$;

-- Negative: other ids are still refused.
SELECT pg_temp.expect_sqlstate('entitlement with product id instead of application id',
  $q$INSERT INTO titan.entitlements (id, organisation_id, application_id, state) VALUES ('d3000000-0000-4000-8000-0000000000aa','d1000000-0000-4000-8000-000000000045','sorted','active')$q$, '23514');
SELECT pg_temp.expect_sqlstate('entitlement with wrong case',
  $q$INSERT INTO titan.entitlements (id, organisation_id, application_id, state) VALUES ('d3000000-0000-4000-8000-0000000000ab','d1000000-0000-4000-8000-000000000045','Synced','active')$q$, '23514');
SELECT pg_temp.expect_sqlstate('link with unknown product',
  $q$INSERT INTO titan.local_account_links (id, identity_id, organisation_id, application_id, local_user_id, local_account_id, state, verified_at)
     VALUES ('d4000000-0000-4000-8000-0000000000aa','d2000000-0000-4000-8000-000000000045','d1000000-0000-4000-8000-000000000045','frontdesk','u','a','verified',now())$q$, '23514');
SELECT pg_temp.expect_sqlstate('link review with unknown product',
  $q$INSERT INTO titan.link_reviews (request_id, identity_id, organisation_id, application_id, local_account_id, reason, command_kind)
     VALUES ('d5000000-0000-4000-8000-0000000000aa','d2000000-0000-4000-8000-000000000045','d1000000-0000-4000-8000-000000000045','central','a','account_claimed_elsewhere','link')$q$, '23514');
SELECT pg_temp.expect_sqlstate('session revocation with unknown product',
  $q$INSERT INTO titan.titan_session_revocations (application_id, logto_subject, organisation_id) VALUES ('solo-legacy','owner_canon','logto_org_canon')$q$, '23514');
SELECT pg_temp.expect_sqlstate('activity source with unknown product',
  $q$INSERT INTO titan.activity_events (organisation_id, actor_kind, actor_id, action, target_type, target_id, source_product, outcome, correlation_id)
     VALUES ('d1000000-0000-4000-8000-000000000045','service','svc_x','x.y','x','t3','Solo','success','req-canon-0003')$q$, '23514');

ROLLBACK;
