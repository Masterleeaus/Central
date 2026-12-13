-- Disposable PostgreSQL regression check for migration 0040 (smart task orchestration store, issue #159).
-- Must run after migration 0040. All fixtures are rolled back; do not run against production.
-- Checks: only titan_smart_tasks can touch the tables; every read and write is scoped to titan.organisation_id;
-- no scope means no rows and no writes; event and result writes are idempotent and append-only; the guard trigger
-- refuses moves the orchestrator cannot make; the copied columns must agree with the stored jsonb.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
  ('00000000-0000-4000-8000-0000000004a1', 'smart-task-fixture-a', 'active'),
  ('00000000-0000-4000-8000-0000000004b2', 'smart-task-fixture-b', 'active');

CREATE FUNCTION pg_temp.task_json(task_id text, org uuid, state text, version integer) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('taskId', task_id, 'organisationId', org::text, 'state', state, 'version', version)
$$;
CREATE FUNCTION pg_temp.event_json(event_id text, task_id text) RETURNS jsonb
LANGUAGE sql AS $$ SELECT jsonb_build_object('eventId', event_id, 'taskId', task_id) $$;

-- The service login can switch to the dedicated role.
DO $$
BEGIN
  IF NOT pg_has_role('titan_central_app', 'titan_smart_tasks', 'MEMBER') THEN
    RAISE EXCEPTION 'titan_central_app is not a member of titan_smart_tasks';
  END IF;
END $$;

-- No other application role has any access.
SET LOCAL ROLE titan_tenant_app;
DO $$
BEGIN
  BEGIN PERFORM 1 FROM titan.smart_tasks; RAISE EXCEPTION 'tenant app read smart tasks';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM titan.smart_task_events; RAISE EXCEPTION 'tenant app read smart task events';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN PERFORM 1 FROM titan.smart_task_results; RAISE EXCEPTION 'tenant app read smart task results';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET LOCAL ROLE titan_trusted_reader;
DO $$
BEGIN
  BEGIN PERFORM 1 FROM titan.smart_tasks; RAISE EXCEPTION 'trusted reader read smart tasks';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET LOCAL ROLE titan_trusted_writer;
DO $$
BEGIN
  BEGIN PERFORM 1 FROM titan.smart_tasks; RAISE EXCEPTION 'trusted writer read smart tasks';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;

-- Dedicated role with no scope: nothing visible, nothing written.
SET LOCAL ROLE titan_smart_tasks;
DO $$
BEGIN
  PERFORM set_config('titan.organisation_id', '', true);
  BEGIN
    INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at)
    VALUES ('task_noscope', '00000000-0000-4000-8000-0000000004a1', 'requested', 1,
            pg_temp.task_json('task_noscope', '00000000-0000-4000-8000-0000000004a1', 'requested', 1), now(), now());
    RAISE EXCEPTION 'insert without a scope was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- Organisation A writes its own task and event, and a stored result.
DO $$
DECLARE a uuid := '00000000-0000-4000-8000-0000000004a1'; b uuid := '00000000-0000-4000-8000-0000000004b2'; c integer;
BEGIN
  PERFORM set_config('titan.organisation_id', a::text, true);
  INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at)
  VALUES ('task_a', a, 'requested', 1, pg_temp.task_json('task_a', a, 'requested', 1), now(), now());
  INSERT INTO titan.smart_task_events (event_id, organisation_id, task_id, type, from_state, to_state, contract_version, event, occurred_at)
  VALUES ('task_a:1', a, 'task_a', 'smart_task.requested', NULL, 'requested', '0.1.0', pg_temp.event_json('task_a:1', 'task_a'), now());
  -- A replayed event write adds nothing.
  INSERT INTO titan.smart_task_events (event_id, organisation_id, task_id, type, from_state, to_state, contract_version, event, occurred_at)
  VALUES ('task_a:1', a, 'task_a', 'smart_task.requested', NULL, 'requested', '0.1.0', pg_temp.event_json('task_a:1', 'task_a'), now())
  ON CONFLICT (event_id) DO NOTHING;
  SELECT count(*) INTO c FROM titan.smart_task_events WHERE task_id = 'task_a';
  IF c <> 1 THEN RAISE EXCEPTION 'replayed event write created % events', c; END IF;
  INSERT INTO titan.smart_task_results (task_id, replay_key_sha256, organisation_id, result)
  VALUES ('task_a', repeat('a', 64), a, '{"ok":true}');
  INSERT INTO titan.smart_task_results (task_id, replay_key_sha256, organisation_id, result)
  VALUES ('task_a', repeat('a', 64), a, '{"ok":false}') ON CONFLICT (task_id, replay_key_sha256) DO NOTHING;
  SELECT count(*) INTO c FROM titan.smart_task_results WHERE task_id = 'task_a' AND result = '{"ok":true}';
  IF c <> 1 THEN RAISE EXCEPTION 'stored result was replaced'; END IF;

  -- A row for another organisation cannot be written under A's scope.
  BEGIN
    INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at)
    VALUES ('task_cross', b, 'requested', 1, pg_temp.task_json('task_cross', b, 'requested', 1), now(), now());
    RAISE EXCEPTION 'cross-tenant task insert was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO titan.smart_task_results (task_id, replay_key_sha256, organisation_id, result)
    VALUES ('task_a', repeat('b', 64), b, '{"ok":true}');
    RAISE EXCEPTION 'cross-tenant result insert was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Allowed move, version up by one.
  UPDATE titan.smart_tasks SET state = 'validated', version = 2, task = pg_temp.task_json('task_a', a, 'validated', 2), updated_at = now()
   WHERE task_id = 'task_a' AND version = 1;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'allowed move did not apply'; END IF;
  -- A stale version matches nothing.
  UPDATE titan.smart_tasks SET state = 'approved', version = 3, task = pg_temp.task_json('task_a', a, 'approved', 3), updated_at = now()
   WHERE task_id = 'task_a' AND version = 1;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'stale version update applied'; END IF;
  -- Moves the orchestrator cannot make are refused by the trigger.
  BEGIN
    UPDATE titan.smart_tasks SET state = 'succeeded', version = 3, task = pg_temp.task_json('task_a', a, 'succeeded', 3), updated_at = now()
     WHERE task_id = 'task_a';
    RAISE EXCEPTION 'validated -> succeeded was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'smart task transition%' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE titan.smart_tasks SET state = 'approved', version = 5, task = pg_temp.task_json('task_a', a, 'approved', 5), updated_at = now()
     WHERE task_id = 'task_a';
    RAISE EXCEPTION 'version jump was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'smart task version%' THEN RAISE; END IF;
  END;
  -- The copied columns must agree with the task body.
  BEGIN
    UPDATE titan.smart_tasks SET state = 'approved', version = 3, task = pg_temp.task_json('task_a', a, 'executing', 3), updated_at = now()
     WHERE task_id = 'task_a';
    RAISE EXCEPTION 'state and task body disagreeing was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  -- Append-only and no deletes.
  BEGIN DELETE FROM titan.smart_tasks WHERE task_id = 'task_a'; RAISE EXCEPTION 'task delete was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN UPDATE titan.smart_task_events SET contract_version = '9.9.9'; RAISE EXCEPTION 'event update was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN DELETE FROM titan.smart_task_events; RAISE EXCEPTION 'event delete was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN DELETE FROM titan.smart_task_results; RAISE EXCEPTION 'result delete was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;

-- Organisation B sees none of A's rows, cannot change them, and cannot take A's task id.
DO $$
DECLARE b uuid := '00000000-0000-4000-8000-0000000004b2'; c integer;
BEGIN
  PERFORM set_config('titan.organisation_id', b::text, true);
  SELECT count(*) INTO c FROM titan.smart_tasks; IF c <> 0 THEN RAISE EXCEPTION 'B sees % tasks', c; END IF;
  SELECT count(*) INTO c FROM titan.smart_task_events; IF c <> 0 THEN RAISE EXCEPTION 'B sees % events', c; END IF;
  SELECT count(*) INTO c FROM titan.smart_task_results; IF c <> 0 THEN RAISE EXCEPTION 'B sees % results', c; END IF;
  UPDATE titan.smart_tasks SET state = 'failed', version = 3, task = pg_temp.task_json('task_a', b, 'failed', 3), updated_at = now()
   WHERE task_id = 'task_a';
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'B changed A''s task'; END IF;
  INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at)
  VALUES ('task_a', b, 'requested', 1, pg_temp.task_json('task_a', b, 'requested', 1), now(), now())
  ON CONFLICT (task_id) DO NOTHING;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'B took A''s task id'; END IF;
  -- A new task for B must start in requested at version 1.
  BEGIN
    INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at)
    VALUES ('task_b', b, 'succeeded', 1, pg_temp.task_json('task_b', b, 'succeeded', 1), now(), now());
    RAISE EXCEPTION 'task created in succeeded was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
RESET ROLE;

-- As the table owner (RLS bypassed by the superuser running this script), identity fields stay immutable.
DO $$
BEGIN
  BEGIN
    UPDATE titan.smart_tasks SET organisation_id = '00000000-0000-4000-8000-0000000004b2' WHERE task_id = 'task_a';
    RAISE EXCEPTION 'organisation change was accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM NOT LIKE 'smart task identity%' THEN RAISE; END IF;
  END;
END $$;

\echo 'smart tasks (0040): all checks passed'
ROLLBACK;
