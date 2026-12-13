-- Migration 0045: allow 'synced' and 'solo' as entitlements, account links, link reviews, session revocations and
-- activity sources (product integration before go-live, 2026-12-13).
-- Applied after 0044. Migrations 0001 to 0044 are not edited.
--
-- Why: Synced and Solo get the same Central treatment Scheduled got in migrations 0030, 0033 and 0039, so their
-- catalogue plans can grant access. Nothing writes these ids unless the operator sets
-- TITAN_BILLING_CANONICAL_GRANTS (apps/control-api/src/paypal-billing-mount.mjs), which checks this migration first.
--
-- Scope of change:
--   * titan.entitlements.application_id               (0001, 0039) adds 'synced', 'solo'
--   * titan.local_account_links.application_id        (0001, 0039) adds 'synced', 'solo'
--   * titan.link_reviews.application_id               (0014, 0039) adds 'synced', 'solo'
--   * titan.titan_session_revocations.application_id  (0004, 0033) adds 'synced', 'solo'
--   * titan.activity_events.source_product            (0011, 0030) adds 'synced', 'solo'
--   * Onboarding (titan.onboardings, titan.onboarding_product_results) is not widened: onboarding does not offer
--     Synced or Solo yet.
--   * Widening only: every existing row already satisfies the new CHECKs, so no data is rewritten.
--   * No grant, policy, trigger, function or index changes.
--   * Constraint names are the ones migrations 0030, 0033 and 0039 created. If a name differs, its DROP fails and the
--     whole migration rolls back.
BEGIN;

ALTER TABLE titan.entitlements DROP CONSTRAINT entitlements_application_id_check;
ALTER TABLE titan.entitlements ADD CONSTRAINT entitlements_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled', 'synced', 'solo'));

ALTER TABLE titan.local_account_links DROP CONSTRAINT local_account_links_application_id_check;
ALTER TABLE titan.local_account_links ADD CONSTRAINT local_account_links_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled', 'synced', 'solo'));

ALTER TABLE titan.link_reviews DROP CONSTRAINT link_reviews_application_id_check;
ALTER TABLE titan.link_reviews ADD CONSTRAINT link_reviews_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled', 'synced', 'solo'));

ALTER TABLE titan.titan_session_revocations DROP CONSTRAINT titan_session_revocations_application_id_check;
ALTER TABLE titan.titan_session_revocations ADD CONSTRAINT titan_session_revocations_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled', 'synced', 'solo'));

ALTER TABLE titan.activity_events DROP CONSTRAINT activity_events_source_product_check;
ALTER TABLE titan.activity_events ADD CONSTRAINT activity_events_source_product_check
  CHECK (source_product IN ('sorted', 'supercharged', 'lms', 'central', 'scheduled', 'synced', 'solo'));

COMMIT;
