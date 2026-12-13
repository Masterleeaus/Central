-- Disposable PostgreSQL regression check for migration 0044, parts 2 and 3 (Smart Task limits).
-- Must run after migrations 0015, 0040 and 0044. All fixtures are rolled back; do not run against production.
-- Checks: usage counters are reachable only by titan_smart_tasks, scoped to one organisation, and only go up by one;
-- tasks carry an app id that matches their jsonb and cannot change; titan.smart_task_current_plans runs only for
-- titan_smart_tasks and returns only the scoped organisation's plans with access now.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
  ('00000000-0000-4000-8000-0000000044a1', 'smart-task-limit-a', 'active'),
  ('00000000-0000-4000-8000-0000000044b2', 'smart-task-limit-b', 'active');
INSERT INTO titan.billing_subscriptions (provider, subscription_id, organisation_id, state, position_at, position_event_id, plan_id, access_until) VALUES
  ('paypal', 'I-LIMIT-A1', '00000000-0000-4000-8000-0000000044a1', 'active', now(), 'WH-1', 'sorted_standard_ai', now() + interval '20 days'),
  ('paypal', 'I-LIMIT-A2', '00000000-0000-4000-8000-0000000044a1', 'cancelled', now(), 'WH-2', 'scheduled_unlimited_ai', now() + interval '2 days'),
  ('paypal', 'I-LIMIT-A3', '00000000-0000-4000-8000-0000000044a1', 'active', now(), 'WH-3', 'synced_unlimited_ai', now() - interval '1 second'),
  ('paypal', 'I-LIMIT-A4', '00000000-0000-4000-8000-0000000044a1', 'refunded', now(), 'WH-4', 'solo_unlimited_ai', now() + interval '20 days'),
  ('paypal', 'I-LIMIT-A5', '00000000-0000-4000-8000-0000000044a1', 'active', now(), 'WH-5', NULL, now() + interval '20 days'),
  ('paypal', 'I-LIMIT-B1', '00000000-0000-4000-8000-0000000044b2', 'active', now(), 'WH-6', 'supercharged_byo_keys', now() + interval '20 days');

CREATE FUNCTION pg_temp.task_json(task_id text, org uuid, product text) RETURNS jsonb
LANGUAGE sql AS $$
  SELECT jsonb_build_object('taskId', task_id, 'organisationId', org::text, 'state', 'requested', 'version', 1, 'productId', product)
$$;

-- Catalog: only the smart task role reaches the counters and the plan lookup.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'titan' AND c.relname = 'smart_task_usage' AND c.relrowsecurity AND c.relforcerowsecurity) THEN
    RAISE EXCEPTION 'row-level security is not enabled and forced on titan.smart_task_usage';
  END IF;
  IF has_table_privilege('public', 'titan.smart_task_usage', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('titan_central_app', 'titan.smart_task_usage', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('titan_tenant_app', 'titan.smart_task_usage', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('titan_trusted_reader', 'titan.smart_task_usage', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('titan_trusted_writer', 'titan.smart_task_usage', 'SELECT,INSERT,UPDATE,DELETE')
     OR has_table_privilege('titan_front_desk_billing', 'titan.smart_task_usage', 'SELECT,INSERT,UPDATE,DELETE') THEN
    RAISE EXCEPTION 'a role other than titan_smart_tasks can reach titan.smart_task_usage';
  END IF;
  IF has_table_privilege('titan_smart_tasks', 'titan.smart_task_usage', 'DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'the smart task role may delete usage';
  END IF;
  IF has_column_privilege('titan_smart_tasks', 'titan.smart_task_usage', 'organisation_id', 'UPDATE')
     OR has_column_privilege('titan_smart_tasks', 'titan.smart_task_usage', 'period_start', 'UPDATE') THEN
    RAISE EXCEPTION 'the smart task role may move a usage row';
  END IF;
  IF has_function_privilege('public', 'titan.smart_task_current_plans(uuid)', 'EXECUTE')
     OR has_function_privilege('titan_central_app', 'titan.smart_task_current_plans(uuid)', 'EXECUTE')
     OR has_function_privilege('titan_tenant_app', 'titan.smart_task_current_plans(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('titan_smart_tasks', 'titan.smart_task_current_plans(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'titan.smart_task_current_plans must run only for titan_smart_tasks';
  END IF;
  IF has_table_privilege('titan_smart_tasks', 'titan.billing_subscriptions', 'SELECT') THEN
    RAISE EXCEPTION 'the smart task role reads billing_subscriptions directly';
  END IF;
END $$;

SET LOCAL ROLE titan_smart_tasks;

-- No scope: no plans, no counters, no writes.
DO $$
DECLARE c integer;
BEGIN
  SELECT count(*) INTO c FROM titan.smart_task_current_plans('00000000-0000-4000-8000-0000000044a1');
  IF c <> 0 THEN RAISE EXCEPTION 'plans returned without a scope'; END IF;
  BEGIN
    INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
      VALUES ('00000000-0000-4000-8000-0000000044a1', 'sorted', 'day', current_date, 1);
    RAISE EXCEPTION 'usage written without a scope';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

SELECT set_config('titan.organisation_id', '00000000-0000-4000-8000-0000000044a1', true);
DO $$
DECLARE plans text[]; c integer;
BEGIN
  -- Running plans only: active and cancelled-with-access; not ended, refunded or plan-less rows.
  SELECT array_agg(plan_id ORDER BY plan_id) INTO plans FROM titan.smart_task_current_plans('00000000-0000-4000-8000-0000000044a1');
  IF plans IS DISTINCT FROM ARRAY['scheduled_unlimited_ai', 'sorted_standard_ai'] THEN
    RAISE EXCEPTION 'unexpected current plans: %', plans;
  END IF;
  -- Asking for another organisation from this scope returns nothing.
  SELECT count(*) INTO c FROM titan.smart_task_current_plans('00000000-0000-4000-8000-0000000044b2');
  IF c <> 0 THEN RAISE EXCEPTION 'plans of another company returned'; END IF;

  -- Counting: insert at 1, then +1 only, never down, never moved.
  INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
    VALUES ('00000000-0000-4000-8000-0000000044a1', 'sorted', 'day', DATE '2026-12-13', 1);
  INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
    VALUES ('00000000-0000-4000-8000-0000000044a1', 'sorted', 'day', DATE '2026-12-13', 1)
    ON CONFLICT (organisation_id, product_id, period, period_start)
    DO UPDATE SET used = titan.smart_task_usage.used + 1, updated_at = now() WHERE titan.smart_task_usage.used < 2;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 1 THEN RAISE EXCEPTION 'increment under the limit did not apply'; END IF;
  INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
    VALUES ('00000000-0000-4000-8000-0000000044a1', 'sorted', 'day', DATE '2026-12-13', 1)
    ON CONFLICT (organisation_id, product_id, period, period_start)
    DO UPDATE SET used = titan.smart_task_usage.used + 1, updated_at = now() WHERE titan.smart_task_usage.used < 2;
  GET DIAGNOSTICS c = ROW_COUNT;
  IF c <> 0 THEN RAISE EXCEPTION 'increment at the limit applied'; END IF;
  BEGIN
    UPDATE titan.smart_task_usage SET used = 0 WHERE product_id = 'sorted';
    RAISE EXCEPTION 'usage went down';
  EXCEPTION WHEN raise_exception OR check_violation THEN
    IF SQLERRM = 'usage went down' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE titan.smart_task_usage SET used = used + 5 WHERE product_id = 'sorted';
    RAISE EXCEPTION 'usage jumped';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'usage jumped' THEN RAISE; END IF;
  END;
  BEGIN
    DELETE FROM titan.smart_task_usage;
    RAISE EXCEPTION 'usage deleted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
      VALUES ('00000000-0000-4000-8000-0000000044a1', 'sorted', 'month', DATE '2026-12-13', 1);
    RAISE EXCEPTION 'a month counter not starting on day 1 was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO titan.smart_task_usage (organisation_id, product_id, period, period_start, used)
      VALUES ('00000000-0000-4000-8000-0000000044b2', 'sorted', 'day', DATE '2026-12-13', 1);
    RAISE EXCEPTION 'usage written for another company';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Tasks carry the app id, matching the jsonb, and it cannot change.
  INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at, product_id)
    VALUES ('task_limit_a', '00000000-0000-4000-8000-0000000044a1', 'requested', 1,
            pg_temp.task_json('task_limit_a', '00000000-0000-4000-8000-0000000044a1', 'sorted'), now(), now(), 'sorted');
  BEGIN
    INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at, product_id)
      VALUES ('task_limit_mismatch', '00000000-0000-4000-8000-0000000044a1', 'requested', 1,
              pg_temp.task_json('task_limit_mismatch', '00000000-0000-4000-8000-0000000044a1', 'sorted'), now(), now(), 'solo');
    RAISE EXCEPTION 'a product id that disagrees with the task was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO titan.smart_tasks (task_id, organisation_id, state, version, task, created_at, updated_at, product_id)
      VALUES ('task_limit_unknown', '00000000-0000-4000-8000-0000000044a1', 'requested', 1,
              pg_temp.task_json('task_limit_unknown', '00000000-0000-4000-8000-0000000044a1', 'nope'), now(), now(), 'nope');
    RAISE EXCEPTION 'an unknown product id was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE titan.smart_tasks SET product_id = 'solo', version = 2, state = 'validated',
      task = jsonb_set(jsonb_set(task, '{productId}', '"solo"'), '{state}', '"validated"')
      WHERE task_id = 'task_limit_a';
    RAISE EXCEPTION 'a task moved to another app';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'a task moved to another app' THEN RAISE; END IF;
  END;
END $$;

-- The other company sees none of it.
SELECT set_config('titan.organisation_id', '00000000-0000-4000-8000-0000000044b2', true);
DO $$
DECLARE c integer; plans text[];
BEGIN
  SELECT count(*) INTO c FROM titan.smart_task_usage;
  IF c <> 0 THEN RAISE EXCEPTION 'company B saw company A usage'; END IF;
  SELECT array_agg(plan_id) INTO plans FROM titan.smart_task_current_plans('00000000-0000-4000-8000-0000000044b2');
  IF plans IS DISTINCT FROM ARRAY['supercharged_byo_keys'] THEN RAISE EXCEPTION 'company B plans: %', plans; END IF;
  SELECT count(*) INTO c FROM titan.smart_task_current_plans('00000000-0000-4000-8000-0000000044a1');
  IF c <> 0 THEN RAISE EXCEPTION 'company B read company A plans'; END IF;
END $$;
RESET ROLE;

-- Other roles cannot call the plan lookup.
SET LOCAL ROLE titan_tenant_app;
DO $$
BEGIN
  BEGIN
    PERFORM * FROM titan.smart_task_current_plans('00000000-0000-4000-8000-0000000044a1');
    RAISE EXCEPTION 'tenant app called the plan lookup';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;
