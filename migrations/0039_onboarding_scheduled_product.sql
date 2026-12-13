-- Migration 0039: allow 'scheduled' as an onboarding product, entitlement and account link (issue #41).
-- Applied after 0038. Migrations 0001 to 0038 are not edited.
--
-- Why: Scheduled is an optional fourth product (migrations 0030 and 0033). Onboarding can select it only when the
-- operator configures Scheduled (TITAN_SCHEDULED_ORIGIN) and turns onboarding on; the code refuses it otherwise.
-- To grant it, these CHECK constraints must accept 'scheduled'.
--
-- Scope of change:
--   * titan.entitlements.application_id            (migration 0001)  adds 'scheduled'
--   * titan.local_account_links.application_id     (migration 0001)  adds 'scheduled'
--   * titan.link_reviews.application_id            (migration 0014)  adds 'scheduled'
--   * titan.onboarding_product_results.application_id (migration 0017) adds 'scheduled'
--   * titan.onboardings.products                   (migration 0017)  adds 'scheduled'; one to four products
--   * Widening only: every existing row already satisfies the new CHECKs, so no data is rewritten.
--   * No grant, policy, trigger, function or index changes.
--   * Constraint names are the PostgreSQL defaults for inline column CHECKs. Confirm them on staging with \d before
--     applying. If a name differs, its DROP fails and the whole migration rolls back.
BEGIN;

ALTER TABLE titan.entitlements DROP CONSTRAINT entitlements_application_id_check;
ALTER TABLE titan.entitlements ADD CONSTRAINT entitlements_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled'));

ALTER TABLE titan.local_account_links DROP CONSTRAINT local_account_links_application_id_check;
ALTER TABLE titan.local_account_links ADD CONSTRAINT local_account_links_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled'));

ALTER TABLE titan.link_reviews DROP CONSTRAINT link_reviews_application_id_check;
ALTER TABLE titan.link_reviews ADD CONSTRAINT link_reviews_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled'));

ALTER TABLE titan.onboarding_product_results DROP CONSTRAINT onboarding_product_results_application_id_check;
ALTER TABLE titan.onboarding_product_results ADD CONSTRAINT onboarding_product_results_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled'));

ALTER TABLE titan.onboardings DROP CONSTRAINT onboardings_products_check;
ALTER TABLE titan.onboardings ADD CONSTRAINT onboardings_products_check
  CHECK (cardinality(products) BETWEEN 1 AND 4 AND products <@ ARRAY['desk', 'field', 'academy', 'scheduled']::text[]);

COMMIT;
