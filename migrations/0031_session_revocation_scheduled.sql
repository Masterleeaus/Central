-- Migration 0031: allow 'scheduled' in the session revocation counter (issue #102).
-- Applied after 0030. Migrations 0001 to 0030 are not edited.
--
-- Scope of change:
--   * Replaces the application_id CHECK on titan.titan_session_revocations (created in migration 0004) so that it also
--     accepts 'scheduled'. The accepted set is desk, field, academy, scheduled.
--   * Widening only: every existing row already satisfies the new CHECK, so no data is rewritten.
--   * No grant, policy, trigger or index changes.
--   * The constraint name is the PostgreSQL default for an inline column CHECK. Confirm it on staging with
--     \d titan.titan_session_revocations before applying. If the name differs, the DROP fails and nothing changes.
BEGIN;

ALTER TABLE titan.titan_session_revocations DROP CONSTRAINT titan_session_revocations_application_id_check;
ALTER TABLE titan.titan_session_revocations ADD CONSTRAINT titan_session_revocations_application_id_check
  CHECK (application_id IN ('desk', 'field', 'academy', 'scheduled'));

COMMIT;
