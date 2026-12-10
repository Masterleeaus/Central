-- Migration 0034: append-only privacy ledger (issue #158).
-- Applied after 0033. Migrations 0001 to 0033 are not edited.
--
-- Scope of change:
--   * titan.privacy_ledger_entries: one row per ledger entry (consent, data request, subrequest done, exception).
--     The full entry, receipt included, is kept in entry as jsonb. The enum-like columns are copied out so they can be
--     checked and indexed. Rows are only ever inserted by the application. Nothing in this file updates or deletes them.
--   * Every row is tenant-scoped by organisation_id, which references titan.organisations.
--   * No grant, row-level security policy or trigger is created here. Access is not granted by this migration. The
--     owner must approve the role that reads and writes this table, and the RLS and grant plan, before any route uses it.
--     Until then the table has no access path outside the owner's own roles.
--   * Append-only is enforced by the application store (no update or delete method). A database trigger that refuses
--     UPDATE and DELETE is a separate decision for the owner.
--   * This is policy and audit storage. It makes no legal determination.
BEGIN;

CREATE TABLE IF NOT EXISTS titan.privacy_ledger_entries (
  seq bigserial PRIMARY KEY,
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  kind text NOT NULL CHECK (kind IN ('consent', 'data_request', 'subrequest_done', 'exception')),
  product text CHECK (product IS NULL OR product IN ('sorted', 'supercharged', 'scheduled', 'skilled', 'front_desk')),
  purpose text CHECK (purpose IS NULL OR purpose IN ('third_party_ai', 'telephony')),
  action text CHECK (action IS NULL OR action IN ('grant', 'withdraw', 'export', 'erase')),
  scope text CHECK (scope IS NULL OR scope IN ('site', 'company')),
  receipt text NOT NULL CHECK (receipt ~ '^[0-9a-f]{64}$'),
  entry jsonb NOT NULL CHECK (jsonb_typeof(entry) = 'object'),
  recorded_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS privacy_ledger_entries_organisation_idx
  ON titan.privacy_ledger_entries (organisation_id, seq);

COMMIT;
