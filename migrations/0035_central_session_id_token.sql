-- Migration 0035: sealed sign-in ID token on Central browser sessions (issue #6, global logout).
-- Applied after 0034. Migrations 0001 to 0033 are not edited.
--
-- Scope of change:
--   * Adds a nullable sealed_id_token column. It holds the AES-256-GCM sealed ID token from
--     createIdTokenVault (application 'central'). The plaintext token never reaches this table.
--   * Grants UPDATE on that one column only, to the dedicated titan_central_sessions role. The store
--     writes it once, in the same transaction as the authorised insert, and only while it is NULL.
--   * Existing rows keep NULL. Those sessions cannot be used for global logout until the user signs in again.
--   * No change to the issuance function, triggers, policies or existing grants.
BEGIN;

ALTER TABLE titan.central_browser_sessions
  ADD COLUMN sealed_id_token text NULL
  CHECK (sealed_id_token IS NULL OR length(sealed_id_token) BETWEEN 1 AND 32768);

GRANT UPDATE (sealed_id_token) ON titan.central_browser_sessions TO titan_central_sessions;

COMMENT ON COLUMN titan.central_browser_sessions.sealed_id_token IS
 'Sealed sign-in ID token for RP-initiated logout (AAD bound to session digest and subject). Never the plaintext token.';

COMMIT;
