-- Migration 0041: retention export table (issues #16 and #36).
-- Applied after 0036 and the migrations numbered 0037 to 0040. Earlier migrations are not edited.
--
-- Owner decision (2026-11-18): rows removed by the retention purge are exported to a database table first.
-- This migration adds that table and the one function that moves a batch of old rows into it.
--
-- Scope of change:
--   * titan.retention_exports: one row per purged titan.activity_events or titan.provisioning_audit row.
--     Personal data is minimised before it is written, the same way access-audit.mjs hashes subjects:
--       - a subject actor (activity actor_id, audit actor_subject) is stored only as actor_hash, the first 32 hex
--         characters of sha256(salt || ':' || subject). Service actor names are kept, they are not personal.
--       - provisioning_audit.command_digest (which can hold a Logto subject) is stored only as its sha256.
--       - provisioning_audit.reason (free text) is dropped; only whether it was present is kept.
--     A CHECK refuses a record that carries any of the raw keys, as a second line behind the function.
--   * titan.retention_export_batch(source, batch, salt): moves at most batch rows older than titan.retention_cutoff
--     from one source table into titan.retention_exports and deletes them, in the caller's transaction. It refuses to
--     run with no cutoff, a short salt or a bad batch size. If the number archived and the number deleted differ,
--     it raises, so the transaction rolls back and nothing is deleted without its export row.
--   * Append-only: no role gets UPDATE, DELETE or TRUNCATE on the export table, and a trigger rejects them for every
--     role. How long export rows are kept is an open owner decision; there is no purge path for them.
--   * Access: row-level security with FORCE.
--       titan_retention_purger         INSERT only, through the function (export rows it writes carry its name).
--       titan_retention_export_reader  new NOLOGIN role, SELECT only. No login is made a member here: who may read
--                                      the export is an owner decision.
--     PUBLIC, titan_tenant_app, titan_trusted_writer and titan_trusted_reader get nothing.
--
-- The purge job is tools/retention_purge.py (--execute --export-table). Rollback: database/retention/rollback_0041.sql.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_retention_export_reader') THEN
    CREATE ROLE titan_retention_export_reader NOLOGIN NOINHERIT;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS titan.retention_exports (
  export_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  exported_at timestamptz NOT NULL DEFAULT now(),
  source_table text NOT NULL CHECK (source_table IN ('activity_events', 'provisioning_audit')),
  -- event_id of the activity row, or request_id of the audit row.
  source_key uuid NOT NULL,
  occurred_at timestamptz NOT NULL,
  -- Activity rows are tenant-keyed; audit rows are not. No foreign key, so the export outlives the organisation row.
  organisation_id uuid,
  actor_hash text CHECK (actor_hash IS NULL OR actor_hash ~ '^[0-9a-f]{32}$'),
  record jsonb NOT NULL CHECK (
    jsonb_typeof(record) = 'object'
    AND octet_length(record::text) <= 4096
    AND NOT (record ?| ARRAY['actor_id', 'actor_subject', 'command_digest', 'reason', 'logto_subject', 'email'])
  ),
  -- Provenance: the database role that wrote the row. Set by the server.
  exported_by text NOT NULL DEFAULT current_user CHECK (char_length(exported_by) BETWEEN 1 AND 64),
  CONSTRAINT retention_exports_source_once UNIQUE (source_table, source_key),
  CONSTRAINT retention_exports_tenant_key CHECK ((source_table = 'activity_events') = (organisation_id IS NOT NULL))
);

COMMENT ON TABLE titan.retention_exports IS
  'Minimised export of purged activity and audit rows (issues #16, #36; owner decision 2026-11-18). Append-only.';

CREATE INDEX IF NOT EXISTS retention_exports_org_time_idx ON titan.retention_exports (organisation_id, occurred_at DESC);

-- Same hash as hashSubject() in apps/control-api/src/access-audit.mjs: sha256 of salt || ':' || subject, first 32 hex.
CREATE OR REPLACE FUNCTION titan.retention_subject_hash(p_subject text, p_salt text) RETURNS text
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE WHEN p_subject IS NULL OR p_subject = '' THEN NULL
    ELSE left(encode(sha256(convert_to(coalesce(p_salt, '') || ':' || p_subject, 'UTF8')), 'hex'), 32) END
$$;

CREATE OR REPLACE FUNCTION titan.retention_export_batch(p_source text, p_batch integer, p_salt text) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cutoff timestamptz := NULLIF(current_setting('titan.retention_cutoff', true), '')::timestamptz;
  ids uuid[];
  archived bigint := 0;
  removed bigint := 0;
BEGIN
  IF cutoff IS NULL THEN
    RAISE EXCEPTION 'retention export: titan.retention_cutoff is not set';
  END IF;
  IF p_batch IS NULL OR p_batch < 1 OR p_batch > 10000 THEN
    RAISE EXCEPTION 'retention export: batch size must be 1 to 10000';
  END IF;
  IF p_salt IS NULL OR char_length(p_salt) < 32 THEN
    RAISE EXCEPTION 'retention export: a salt of at least 32 characters is required';
  END IF;

  IF p_source = 'activity_events' THEN
    SELECT array_agg(v.event_id) INTO ids FROM (
      SELECT e.event_id FROM titan.activity_events e
      WHERE e.occurred_at < cutoff ORDER BY e.occurred_at, e.event_id LIMIT p_batch
    ) v;
    IF ids IS NULL THEN RETURN 0; END IF;
    INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, actor_hash, record)
    SELECT 'activity_events', e.event_id, e.occurred_at, e.organisation_id,
      CASE WHEN e.actor_kind = 'subject' THEN titan.retention_subject_hash(e.actor_id, p_salt) END,
      jsonb_build_object(
        'actor_kind', e.actor_kind,
        'actor_service', CASE WHEN e.actor_kind = 'service' THEN e.actor_id END,
        'action', e.action,
        'target_type', e.target_type,
        'target_id', e.target_id,
        'source_product', e.source_product,
        'outcome', e.outcome,
        'correlation_id', e.correlation_id,
        'detail', e.detail,
        'recorded_by', e.recorded_by)
    FROM titan.activity_events e WHERE e.event_id = ANY (ids);
    GET DIAGNOSTICS archived = ROW_COUNT;
    DELETE FROM titan.activity_events e WHERE e.event_id = ANY (ids);
    GET DIAGNOSTICS removed = ROW_COUNT;
  ELSIF p_source = 'provisioning_audit' THEN
    SELECT array_agg(v.request_id) INTO ids FROM (
      SELECT a.request_id FROM titan.provisioning_audit a
      WHERE a.created_at < cutoff ORDER BY a.created_at, a.request_id LIMIT p_batch
    ) v;
    IF ids IS NULL THEN RETURN 0; END IF;
    INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, actor_hash, record)
    SELECT 'provisioning_audit', a.request_id, a.created_at, NULL,
      titan.retention_subject_hash(a.actor_subject, p_salt),
      jsonb_build_object(
        'authority_reference', a.authority_reference,
        'command_kind', a.command_kind,
        'command_digest_sha256', encode(sha256(convert_to(a.command_digest, 'UTF8')), 'hex'),
        'subject_id', a.subject_id,
        'reason_present', a.reason IS NOT NULL)
    FROM titan.provisioning_audit a WHERE a.request_id = ANY (ids);
    GET DIAGNOSTICS archived = ROW_COUNT;
    DELETE FROM titan.provisioning_audit a WHERE a.request_id = ANY (ids);
    GET DIAGNOSTICS removed = ROW_COUNT;
  ELSE
    RAISE EXCEPTION 'retention export: unknown source table';
  END IF;

  IF archived <> cardinality(ids) OR removed <> archived THEN
    RAISE EXCEPTION 'retention export: archived % rows and deleted % rows, expected %', archived, removed, cardinality(ids);
  END IF;
  RETURN removed;
END
$$;

-- Append-only trigger. Rejects UPDATE and DELETE (row level) and TRUNCATE (statement level) for every role.
CREATE OR REPLACE FUNCTION titan.reject_retention_export_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'titan.retention_exports is append-only: % is not permitted', TG_OP;
END
$$;

CREATE TRIGGER retention_exports_reject_row_change
  BEFORE UPDATE OR DELETE ON titan.retention_exports
  FOR EACH ROW EXECUTE FUNCTION titan.reject_retention_export_change();
CREATE TRIGGER retention_exports_reject_truncate
  BEFORE TRUNCATE ON titan.retention_exports
  FOR EACH STATEMENT EXECUTE FUNCTION titan.reject_retention_export_change();

ALTER TABLE titan.retention_exports ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.retention_exports FORCE ROW LEVEL SECURITY;

-- Privileges. PUBLIC is revoked first so no role inherits access by default.
REVOKE ALL ON titan.retention_exports FROM PUBLIC;
GRANT INSERT ON titan.retention_exports TO titan_retention_purger;
GRANT USAGE ON SCHEMA titan TO titan_retention_export_reader;
GRANT SELECT ON titan.retention_exports TO titan_retention_export_reader;

REVOKE ALL ON FUNCTION titan.retention_subject_hash(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION titan.retention_export_batch(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION titan.retention_subject_hash(text, text) TO titan_retention_purger;
GRANT EXECUTE ON FUNCTION titan.retention_export_batch(text, integer, text) TO titan_retention_purger;

-- Policies. The purger may only add rows that name itself as the writer. The reader sees every export row; giving a
-- login that role is the owner's decision. No other role has a policy, so FORCE leaves them with no rows.
CREATE POLICY retention_exports_purger_insert ON titan.retention_exports FOR INSERT TO titan_retention_purger
  WITH CHECK (exported_by = current_user);
CREATE POLICY retention_exports_reader_select ON titan.retention_exports FOR SELECT TO titan_retention_export_reader
  USING (true);

COMMIT;
