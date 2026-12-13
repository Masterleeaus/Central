-- Retention export test for migration 0041 (issues #16 and #36).
-- Covers titan.retention_export_batch, the minimised export rows, the append-only trigger and the grants and policies
-- on titan.retention_exports.
--
-- Run as a superuser against a database where migrations up to 0041 are applied:
--   psql -X -v ON_ERROR_STOP=1 -f tests/sql/retention_export_0041.sql "$DATABASE_URL"
--
-- Everything runs in one transaction that is rolled back at the end, so the database is left unchanged.
-- Any check that fails raises an exception and psql exits non-zero.
\set ON_ERROR_STOP on
BEGIN;

CREATE FUNCTION pg_temp.expect_rejected(label text, stmt text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE stmt;
  EXCEPTION WHEN others THEN
    RETURN;
  END;
  RAISE EXCEPTION 'not rejected: %', label USING ERRCODE = 'P0002';
END
$$;

CREATE FUNCTION pg_temp.expect_value(label text, query text, expected text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  EXECUTE query INTO v;
  IF v IS DISTINCT FROM expected THEN
    RAISE EXCEPTION '%: got %, expected %', label, v, expected USING ERRCODE = 'P0002';
  END IF;
END
$$;

-- Salt and the hash of 'retention-subject-0041' under it, as computed by hashSubject() in
-- apps/control-api/src/access-audit.mjs. The SQL hash must match the application hash.
\set salt 0123456789abcdef0123456789abcdef-test
\set subject_hash 7c3cbd759aa8e0fb5420eb35443a9b6c

SELECT pg_temp.expect_value('hash matches access-audit.mjs',
  format('SELECT titan.retention_subject_hash(%L, %L)', 'retention-subject-0041', :'salt'), :'subject_hash');
SELECT pg_temp.expect_value('empty subject hashes to null',
  format('SELECT titan.retention_subject_hash(%L, %L)', '', :'salt'), NULL);

-- Seed: one organisation; old subject and service activity rows, one recent activity row; an old and a recent audit row.
INSERT INTO titan.organisations (id, logto_organisation_id, state)
VALUES ('00000000-0000-4000-8000-000000000041', 'ret-export-org-0041', 'active');

INSERT INTO titan.activity_events (event_id, occurred_at, organisation_id, actor_kind, actor_id, action, target_type, target_id, source_product, outcome, correlation_id)
VALUES
  ('00000000-0000-4000-8000-0000000041a1', now() - interval '400 days', '00000000-0000-4000-8000-000000000041', 'subject', 'retention-subject-0041', 'membership.create', 'membership', 'ret-target-0041', 'central', 'success', 'ret-corr-0041-subject'),
  ('00000000-0000-4000-8000-0000000041a2', now() - interval '400 days', '00000000-0000-4000-8000-000000000041', 'service', 'central-access-check', 'access.check', 'organisation', 'ret-target-0041', 'central', 'denied', 'ret-corr-0041-service'),
  ('00000000-0000-4000-8000-0000000041a3', now(), '00000000-0000-4000-8000-000000000041', 'subject', 'retention-subject-0041', 'membership.create', 'membership', 'ret-target-0041', 'central', 'success', 'ret-corr-0041-recent');

INSERT INTO titan.provisioning_audit (request_id, actor_subject, authority_reference, command_kind, command_digest, subject_id, created_at, reason)
VALUES
  ('00000000-0000-4000-8000-0000000041b1', 'retention-subject-0041', 'onboarding:ret-0041', 'link_review_resolve', '{"logtoSubject":"retention-subject-0041"}', '00000000-0000-4000-8000-0000000041c1', now() - interval '400 days', 'free text that may name a person'),
  ('00000000-0000-4000-8000-0000000041b2', 'retention-subject-0041', 'onboarding:ret-0041', 'organisation', '{}', '00000000-0000-4000-8000-0000000041c2', now(), NULL);

-- 1. The batch refuses to run without a cutoff, with a short salt, with a bad batch size or an unknown source.
SELECT set_config('titan.retention_cutoff', '', true);
SET LOCAL ROLE titan_retention_purger;
SELECT pg_temp.expect_rejected('no cutoff', format('SELECT titan.retention_export_batch(%L, 100, %L)', 'activity_events', :'salt'));
SELECT set_config('titan.retention_cutoff', (now() - interval '365 days')::text, true);
SELECT pg_temp.expect_rejected('short salt', $q$SELECT titan.retention_export_batch('activity_events', 100, 'short')$q$);
SELECT pg_temp.expect_rejected('null salt', $q$SELECT titan.retention_export_batch('activity_events', 100, NULL)$q$);
SELECT pg_temp.expect_rejected('batch 0', format('SELECT titan.retention_export_batch(%L, 0, %L)', 'activity_events', :'salt'));
SELECT pg_temp.expect_rejected('batch too large', format('SELECT titan.retention_export_batch(%L, 10001, %L)', 'activity_events', :'salt'));
SELECT pg_temp.expect_rejected('unknown source', format('SELECT titan.retention_export_batch(%L, 100, %L)', 'organisations', :'salt'));
RESET ROLE;

-- 2. A role that is not the purger cannot run the batch or write export rows.
CREATE ROLE titan_retention_outsider_0041 NOLOGIN;
GRANT USAGE ON SCHEMA titan TO titan_retention_outsider_0041;
SET LOCAL ROLE titan_retention_outsider_0041;
SELECT pg_temp.expect_rejected('outsider runs batch', format('SELECT titan.retention_export_batch(%L, 100, %L)', 'activity_events', :'salt'));
SELECT pg_temp.expect_rejected('outsider inserts export row', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, record) VALUES ('activity_events', gen_random_uuid(), now(), '00000000-0000-4000-8000-000000000041', '{}')$q$);
RESET ROLE;
SET LOCAL ROLE titan_trusted_writer;
SELECT pg_temp.expect_rejected('trusted writer inserts export row', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, record) VALUES ('activity_events', gen_random_uuid(), now(), '00000000-0000-4000-8000-000000000041', '{}')$q$);
RESET ROLE;

-- 3. The purger with the cutoff exports and deletes the old rows only.
SET LOCAL ROLE titan_retention_purger;
SELECT titan.retention_export_batch('activity_events', 10000, :'salt');
SELECT titan.retention_export_batch('provisioning_audit', 10000, :'salt');
SELECT pg_temp.expect_value('second activity batch finds nothing', format('SELECT titan.retention_export_batch(%L, 10000, %L)::text', 'activity_events', :'salt'), '0');
SELECT pg_temp.expect_value('second audit batch finds nothing', format('SELECT titan.retention_export_batch(%L, 10000, %L)::text', 'provisioning_audit', :'salt'), '0');
-- The purger cannot read, change or remove export rows.
SELECT pg_temp.expect_rejected('purger reads exports', 'SELECT count(*) FROM titan.retention_exports');
SELECT pg_temp.expect_rejected('purger spoofs writer', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, record, exported_by) VALUES ('activity_events', gen_random_uuid(), now(), '00000000-0000-4000-8000-000000000041', '{}', 'someone_else')$q$);
RESET ROLE;

SELECT pg_temp.expect_value('old subject activity row deleted', $q$SELECT count(*)::text FROM titan.activity_events WHERE event_id = '00000000-0000-4000-8000-0000000041a1'$q$, '0');
SELECT pg_temp.expect_value('old service activity row deleted', $q$SELECT count(*)::text FROM titan.activity_events WHERE event_id = '00000000-0000-4000-8000-0000000041a2'$q$, '0');
SELECT pg_temp.expect_value('recent activity row kept', $q$SELECT count(*)::text FROM titan.activity_events WHERE event_id = '00000000-0000-4000-8000-0000000041a3'$q$, '1');
SELECT pg_temp.expect_value('old audit row deleted', $q$SELECT count(*)::text FROM titan.provisioning_audit WHERE request_id = '00000000-0000-4000-8000-0000000041b1'$q$, '0');
SELECT pg_temp.expect_value('recent audit row kept', $q$SELECT count(*)::text FROM titan.provisioning_audit WHERE request_id = '00000000-0000-4000-8000-0000000041b2'$q$, '1');
SELECT pg_temp.expect_value('recent rows not exported', $q$SELECT count(*)::text FROM titan.retention_exports WHERE source_key IN ('00000000-0000-4000-8000-0000000041a3', '00000000-0000-4000-8000-0000000041b2')$q$, '0');

-- 4. Export rows are minimised: subjects are hashed, raw subject, digest and reason are gone, service actors stay.
SELECT pg_temp.expect_value('subject actor hashed', $q$SELECT actor_hash FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a1'$q$, :'subject_hash');
SELECT pg_temp.expect_value('subject actor not in record', $q$SELECT (record::text LIKE '%retention-subject-0041%')::text FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a1'$q$, 'false');
SELECT pg_temp.expect_value('service actor kept', $q$SELECT record ->> 'actor_service' FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a2'$q$, 'central-access-check');
SELECT pg_temp.expect_value('service actor not hashed', $q$SELECT coalesce(actor_hash, 'null') FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a2'$q$, 'null');
SELECT pg_temp.expect_value('activity export keeps tenant and correlation', $q$SELECT organisation_id::text || ' ' || (record ->> 'correlation_id') FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a2'$q$, '00000000-0000-4000-8000-000000000041 ret-corr-0041-service');
SELECT pg_temp.expect_value('audit actor hashed', $q$SELECT actor_hash FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041b1'$q$, :'subject_hash');
SELECT pg_temp.expect_value('audit record has no raw subject or reason', $q$SELECT (record::text LIKE '%retention-subject-0041%' OR record::text LIKE '%free text%' OR record ? 'reason' OR record ? 'command_digest')::text FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041b1'$q$, 'false');
SELECT pg_temp.expect_value('audit digest stored as sha256', $q$SELECT record ->> 'command_digest_sha256' FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041b1'$q$, encode(sha256(convert_to('{"logtoSubject":"retention-subject-0041"}', 'UTF8')), 'hex'));
SELECT pg_temp.expect_value('audit reason presence kept', $q$SELECT record ->> 'reason_present' FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041b1'$q$, 'true');
SELECT pg_temp.expect_value('audit export has no tenant key', $q$SELECT coalesce(organisation_id::text, 'null') FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041b1'$q$, 'null');
SELECT pg_temp.expect_value('provenance is the purger', $q$SELECT string_agg(DISTINCT exported_by, ',') FROM titan.retention_exports WHERE source_key::text LIKE '00000000-0000-4000-8000-0000000041%'$q$, 'titan_retention_purger');

-- 5. The CHECK refuses raw keys and a missing tenant key even for a superuser insert.
SELECT pg_temp.expect_rejected('raw actor_id key', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, record) VALUES ('activity_events', gen_random_uuid(), now(), '00000000-0000-4000-8000-000000000041', '{"actor_id":"x"}')$q$);
SELECT pg_temp.expect_rejected('raw reason key', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, record) VALUES ('provisioning_audit', gen_random_uuid(), now(), '{"reason":"x"}')$q$);
SELECT pg_temp.expect_rejected('activity export without tenant', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, record) VALUES ('activity_events', gen_random_uuid(), now(), '{}')$q$);
SELECT pg_temp.expect_rejected('bad actor hash', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, record, actor_hash) VALUES ('provisioning_audit', gen_random_uuid(), now(), '{}', 'retention-subject-0041')$q$);

-- 6. Append-only for every role, the superuser included.
SELECT pg_temp.expect_rejected('update export', $q$UPDATE titan.retention_exports SET record = '{}' WHERE source_key = '00000000-0000-4000-8000-0000000041a1'$q$);
SELECT pg_temp.expect_rejected('delete export', $q$DELETE FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a1'$q$);
SELECT pg_temp.expect_rejected('truncate export', 'TRUNCATE titan.retention_exports');

-- 7. A row whose export already exists is not deleted: the batch fails and its transaction rolls back.
INSERT INTO titan.activity_events (event_id, occurred_at, organisation_id, actor_kind, actor_id, action, target_type, target_id, source_product, outcome, correlation_id)
VALUES ('00000000-0000-4000-8000-0000000041a4', now() - interval '400 days', '00000000-0000-4000-8000-000000000041', 'service', 'central-access-check', 'access.check', 'organisation', 'ret-target-0041', 'central', 'success', 'ret-corr-0041-dupe');
INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, record)
VALUES ('activity_events', '00000000-0000-4000-8000-0000000041a4', now() - interval '400 days', '00000000-0000-4000-8000-000000000041', '{}');
SET LOCAL ROLE titan_retention_purger;
SELECT pg_temp.expect_rejected('duplicate export', format('SELECT titan.retention_export_batch(%L, 10000, %L)', 'activity_events', :'salt'));
RESET ROLE;
SELECT pg_temp.expect_value('row with duplicate export kept', $q$SELECT count(*)::text FROM titan.activity_events WHERE event_id = '00000000-0000-4000-8000-0000000041a4'$q$, '1');

-- 8. Readers: only titan_retention_export_reader may read. Tenant and trusted roles may not.
SET LOCAL ROLE titan_retention_export_reader;
SELECT pg_temp.expect_value('export reader sees the export', $q$SELECT count(*)::text FROM titan.retention_exports WHERE source_key = '00000000-0000-4000-8000-0000000041a1'$q$, '1');
SELECT pg_temp.expect_rejected('export reader inserts', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, record) VALUES ('provisioning_audit', gen_random_uuid(), now(), '{}')$q$);
RESET ROLE;
SET LOCAL ROLE titan_trusted_reader;
SELECT pg_temp.expect_rejected('trusted reader reads exports', 'SELECT count(*) FROM titan.retention_exports');
RESET ROLE;
SET LOCAL ROLE titan_tenant_app;
SELECT pg_temp.expect_rejected('tenant app reads exports', 'SELECT count(*) FROM titan.retention_exports');
RESET ROLE;

DO $$ BEGIN RAISE NOTICE 'retention export 0041: all checks passed'; END $$;

ROLLBACK;
