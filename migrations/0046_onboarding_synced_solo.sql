-- Migration 0046: allow 'synced' and 'solo' as onboarding products (issue #41).
-- Applied after 0045. Migrations 0001 to 0045 are not edited.
--
-- Why: migration 0045 let Synced and Solo hold entitlements and account links but left onboarding at four products.
-- Onboarding can select them only when the operator configures that product (TITAN_SYNCED_ORIGIN and
-- TITAN_SYNCED_AUDIENCE, or TITAN_SOLO_ORIGIN and TITAN_SOLO_AUDIENCE) and turns onboarding on; the code refuses
-- them otherwise. To record them, these CHECK constraints must accept 'synced' and 'solo'.
--
-- Scope of change:
--   * titan.onboarding_product_results.application_id (0017, 0039) adds 'synced', 'solo'
--   * titan.onboardings.products                      (0017, 0039) adds 'synced', 'solo'; one to six products
--   * Widening only: every existing row already satisfies the new CHECKs, so no data is rewritten.
--   * No grant, policy, trigger, function or index changes. The support console reads onboarding progress as
--     titan_trusted_reader, which already has SELECT and an all-rows read policy on both tables (0017), so it needs
--     no new grant (issue #39).
--   * Constraint names are the ones migration 0039 created. If a name differs, its DROP fails and the whole
--     migration rolls back.
BEGIN;

ALTER TABLE titan.onboarding_product_results DROP CONSTRAINT onboarding_product_results_application_id_check;
ALTER TABLE titan.onboarding_product_results ADD CONSTRAINT onboarding_product_results_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled', 'synced', 'solo'));

ALTER TABLE titan.onboardings DROP CONSTRAINT onboardings_products_check;
ALTER TABLE titan.onboardings ADD CONSTRAINT onboardings_products_check
  CHECK (cardinality(products) BETWEEN 1 AND 6 AND products <@ ARRAY['desk', 'field', 'academy', 'scheduled', 'synced', 'solo']::text[]);

COMMIT;
