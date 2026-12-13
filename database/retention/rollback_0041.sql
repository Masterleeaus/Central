-- Rollback for migrations/0041_retention_exports.sql. Run by a privileged operator, not by the purge job.
-- WARNING: dropping titan.retention_exports destroys the export of every row the purge has already deleted.
-- Copy the table elsewhere first if any export row exists. Run inside one transaction.
BEGIN;

DROP TABLE IF EXISTS titan.retention_exports;
DROP FUNCTION IF EXISTS titan.retention_export_batch(text, integer, text);
DROP FUNCTION IF EXISTS titan.retention_subject_hash(text, text);
DROP FUNCTION IF EXISTS titan.reject_retention_export_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_retention_export_reader')
     AND NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid WHERE r.rolname = 'titan_retention_export_reader') THEN
    REVOKE USAGE ON SCHEMA titan FROM titan_retention_export_reader;
    DROP ROLE titan_retention_export_reader;
  END IF;
END
$$;

DELETE FROM public.schema_migrations WHERE version = 41;

COMMIT;
