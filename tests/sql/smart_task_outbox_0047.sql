-- Disposable PostgreSQL regression check for migration 0047, parts 3 and 4 (issue #159).
-- Must run after migrations 0012, 0028, 0040, 0041 and 0047, as a superuser. All fixtures are rolled back; do not run
-- against production.
-- Checks: titan_smart_tasks may insert and read only its own organisation's smart_task_changed outbox rows from
-- central, and nothing else in the outbox; the retention purger may delete smart task events and results only when
-- older than titan.retention_cutoff; titan.retention_export_batch moves a minimised copy of each old row into
-- titan.retention_exports (no task body, no actor) and deletes it, and leaves recent rows alone.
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

\set org_a '00000000-0000-4000-8000-0000000047e1'
\set org_b '00000000-0000-4000-8000-0000000047f2'
\set salt 0123456789abcdef0123456789abcdef-test

INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
  (:'org_a', 'smart-task-outbox-a', 'active'),
  (:'org_b', 'smart-task-outbox-b', 'active');

-- Part 3: outbox access for the smart task role.
SET LOCAL ROLE titan_smart_tasks;
SELECT set_config('titan.organisation_id', :'org_a', true);
INSERT INTO titan.outbox_events (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
VALUES (:'org_a', 'central', 'smart_task_changed', 1, 'task_0047', 'smart_task:0047:a:1', '{"to":"requested"}', repeat('0', 64));
SELECT pg_temp.expect_rejected('outbox row for another organisation', format($q$INSERT INTO titan.outbox_events
  (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
  VALUES (%L, 'central', 'smart_task_changed', 1, 'x', 'smart_task:0047:b:1', '{}', repeat('0', 64))$q$, :'org_b'));
SELECT pg_temp.expect_rejected('another event type', format($q$INSERT INTO titan.outbox_events
  (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
  VALUES (%L, 'central', 'session_revoked', 1, 'x', 'smart_task:0047:a:2', '{}', repeat('0', 64))$q$, :'org_a'));
SELECT pg_temp.expect_rejected('another source product', format($q$INSERT INTO titan.outbox_events
  (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
  VALUES (%L, 'sorted', 'smart_task_changed', 1, 'x', 'smart_task:0047:a:3', '{}', repeat('0', 64))$q$, :'org_a'));
SELECT pg_temp.expect_rejected('a row that is already published', format($q$INSERT INTO titan.outbox_events
  (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest, status, published_at)
  VALUES (%L, 'central', 'smart_task_changed', 1, 'x', 'smart_task:0047:a:4', '{}', repeat('0', 64), 'published', now())$q$, :'org_a'));
SELECT pg_temp.expect_rejected('update an outbox row', 'UPDATE titan.outbox_events SET attempts = attempts');
SELECT pg_temp.expect_rejected('delete an outbox row', 'DELETE FROM titan.outbox_events');
SELECT pg_temp.expect_value('scope A sees its smart task row', 'SELECT count(*)::text FROM titan.outbox_events', '1');
SELECT set_config('titan.organisation_id', :'org_b', true);
SELECT pg_temp.expect_value('scope B sees nothing', 'SELECT count(*)::text FROM titan.outbox_events', '0');
RESET ROLE;

-- A trusted writer's event of another type is not visible to the smart task role, even in the same organisation.
SET LOCAL ROLE titan_trusted_writer;
INSERT INTO titan.outbox_events (organisation_id, source_product, event_type, schema_version, correlation_id, idempotency_key, payload, payload_digest)
VALUES (:'org_a', 'central', 'session_revoked', 1, 'x', 'session_revoked:0047', '{}', repeat('0', 64));
RESET ROLE;
SET LOCAL ROLE titan_smart_tasks;
SELECT set_config('titan.organisation_id', :'org_a', true);
SELECT pg_temp.expect_value('other event types stay hidden', 'SELECT count(*)::text FROM titan.outbox_events', '1');

-- Part 4 fixtures: one task with an old and a recent event, and an old and a recent stored result.
INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at)
VALUES ('task_0047', :'org_a', 'requested', 1,
  jsonb_build_object('taskId', 'task_0047', 'organisationId', :'org_a', 'state', 'requested', 'version', 1, 'requestedBy', 'usr-subject-0047'),
  now() - interval '400 days', now() - interval '400 days');
INSERT INTO titan.smart_task_events (event_id, organisation_id, task_id, type, from_state, to_state, contract_version, event, occurred_at, recorded_at) VALUES
  ('task_0047:1', :'org_a', 'task_0047', 'smart_task.requested', NULL, 'requested', '0.2.0',
   '{"eventId":"task_0047:1","taskId":"task_0047"}', now() - interval '400 days', now() - interval '400 days'),
  ('task_0047:2', :'org_a', 'task_0047', 'smart_task.validated', 'requested', 'validated', '0.2.0',
   '{"eventId":"task_0047:2","taskId":"task_0047"}', now(), now());
INSERT INTO titan.smart_task_results (task_id, replay_key_sha256, organisation_id, result, recorded_at) VALUES
  ('task_0047', repeat('1', 64), :'org_a', '{"ok":true,"task":{"requestedBy":"usr-subject-0047"}}', now() - interval '400 days'),
  ('task_0047', repeat('2', 64), :'org_a', '{"ok":false,"code":"invalid_transition"}', now());
RESET ROLE;

-- The purger with no cutoff sees and deletes nothing; with a cutoff, only old rows.
SET LOCAL ROLE titan_retention_purger;
SELECT pg_temp.expect_value('no cutoff, no events', 'SELECT count(*)::text FROM titan.smart_task_events', '0');
SELECT pg_temp.expect_value('no cutoff, no deletes', 'WITH d AS (DELETE FROM titan.smart_task_results RETURNING 1) SELECT count(*)::text FROM d', '0');
SELECT pg_temp.expect_rejected('export without cutoff', format('SELECT titan.retention_export_batch(%L, 100, %L)', 'smart_task_events', :'salt'));
SELECT set_config('titan.retention_cutoff', (now() - interval '365 days')::text, true);
SELECT pg_temp.expect_value('purger sees one old event', 'SELECT count(*)::text FROM titan.smart_task_events', '1');
SELECT pg_temp.expect_rejected('purger updates an event', 'UPDATE titan.smart_task_events SET type = type');
SELECT pg_temp.expect_rejected('purger reads tasks', 'SELECT 1 FROM titan.smart_tasks');
SELECT pg_temp.expect_value('export moves one old event', format('SELECT titan.retention_export_batch(%L, 100, %L)::text', 'smart_task_events', :'salt'), '1');
SELECT pg_temp.expect_value('export moves one old result', format('SELECT titan.retention_export_batch(%L, 100, %L)::text', 'smart_task_results', :'salt'), '1');
SELECT pg_temp.expect_value('nothing old is left', format('SELECT titan.retention_export_batch(%L, 100, %L)::text', 'smart_task_events', :'salt'), '0');
RESET ROLE;

SELECT pg_temp.expect_value('recent event kept', $q$SELECT string_agg(event_id, ',' ORDER BY event_id) FROM titan.smart_task_events WHERE task_id = 'task_0047'$q$, 'task_0047:2');
SELECT pg_temp.expect_value('recent result kept', $q$SELECT count(*)::text FROM titan.smart_task_results WHERE task_id = 'task_0047'$q$, '1');
SELECT pg_temp.expect_value('event export row', $q$SELECT concat_ws('|', organisation_id, record->>'event_id', record->>'to_state', actor_hash IS NULL, exported_by)
  FROM titan.retention_exports WHERE source_table = 'smart_task_events'$q$,
  '00000000-0000-4000-8000-0000000047e1|task_0047:1|requested|t|titan_retention_purger');
SELECT pg_temp.expect_value('result export keeps only ok and code', $q$SELECT concat_ws('|', record->>'ok', coalesce(record->>'code', '-'),
  record ? 'task', record::text LIKE '%usr-subject-0047%') FROM titan.retention_exports WHERE source_table = 'smart_task_results'$q$, 'true|-|f|f');
SELECT pg_temp.expect_rejected('smart task export without organisation', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, record)
  VALUES ('smart_task_events', gen_random_uuid(), now(), '{}')$q$);
SELECT pg_temp.expect_rejected('unknown export source', $q$INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, record)
  VALUES ('smart_tasks', gen_random_uuid(), now(), '00000000-0000-4000-8000-0000000047e1', '{}')$q$);

-- The 0041 sources still work as before.
INSERT INTO titan.provisioning_audit (request_id, actor_subject, authority_reference, command_kind, command_digest, subject_id, created_at)
VALUES ('00000000-0000-4000-8000-0000000047a9', 'retention-subject-0047', 'onboarding:0047', 'organisation', '{}', '00000000-0000-4000-8000-0000000047aa', now() - interval '400 days');
SET LOCAL ROLE titan_retention_purger;
SELECT set_config('titan.retention_cutoff', (now() - interval '365 days')::text, true);
SELECT pg_temp.expect_value('audit rows still export', format('SELECT (titan.retention_export_batch(%L, 10000, %L) >= 1)::text', 'provisioning_audit', :'salt'), 'true');
RESET ROLE;

DO $$ BEGIN RAISE NOTICE 'smart task outbox and retention 0047: all checks passed'; END $$;

ROLLBACK;
