-- Migration 0036: remove login-state rows written before the PKCE verifier and nonce were sealed (issue #11).
-- Applied after 0035. Migrations 0001 to 0035 are not edited.
--
-- Scope of change:
--   * Deletes titan.titan_oidc_login_states rows whose code_verifier or nonce is not an AES-256-GCM sealed value.
--     Sealed values from oidc-state-crypto.mjs always start with the prefix 'v1.'. Any other value is a
--     plaintext verifier or nonce written by an earlier build.
--   * Those rows expire within 10 minutes of creation (oidc-state-pg.mjs refuses longer TTLs). The only effect is that a
--     user who was part-way through sign-in must start again. No session, company or revocation data is touched.
--   * No schema, grant, policy or index change.
--   * Safe to run on an empty table. Run once per database on staging before production.
BEGIN;

DELETE FROM titan.titan_oidc_login_states
 WHERE code_verifier NOT LIKE 'v1.%'
    OR nonce NOT LIKE 'v1.%';

COMMIT;
