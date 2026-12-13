-- Migration 0042: remember the company a person last chose at Central sign-in (owner decision 2026-12-13).
-- Applied after 0041. Earlier migrations are not edited.
--
-- When a person belongs to more than one company, Central shows a list at sign-in. The company they last chose
-- is shown first and preselected; they still confirm it, and live membership is always rechecked.
--
-- Scope of change:
--   * titan.central_last_company_choices: one row per signed-in person.
--       person_digest   sha256 hex of a domain-separated issuer and subject. The raw subject is never stored.
--       organisation_id the company chosen last. No foreign key: a stale choice is ignored by the application,
--                       which only preselects a company found in the person's live membership list.
--       updated_at      when the choice was last recorded.
--   * Access: row-level security with FORCE. Only titan_central_selection (the role of the one-use selection
--     store, migration 0022) gets SELECT, INSERT and UPDATE. No role gets DELETE or TRUNCATE through a grant.
--     PUBLIC, titan_tenant_app, titan_trusted_writer and titan_trusted_reader get nothing.
--
-- Rollback: DROP TABLE titan.central_last_company_choices; (no other object depends on it).
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_central_selection') THEN
    RAISE EXCEPTION 'migration 0042 requires role titan_central_selection from migration 0022';
  END IF;
END
$$;

CREATE TABLE titan.central_last_company_choices (
  person_digest char(64) PRIMARY KEY CHECK (person_digest ~ '^[0-9a-f]{64}$'),
  organisation_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE titan.central_last_company_choices IS
  'Last company chosen at Central sign-in, keyed by a digest of issuer and subject only (owner decision 2026-12-13).';

ALTER TABLE titan.central_last_company_choices ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.central_last_company_choices FORCE ROW LEVEL SECURITY;
REVOKE ALL ON titan.central_last_company_choices FROM PUBLIC;
GRANT USAGE ON SCHEMA titan TO titan_central_selection;
GRANT SELECT, INSERT, UPDATE ON titan.central_last_company_choices TO titan_central_selection;
CREATE POLICY central_last_company_choice_role ON titan.central_last_company_choices
  FOR ALL TO titan_central_selection USING (true) WITH CHECK (true);

COMMIT;
