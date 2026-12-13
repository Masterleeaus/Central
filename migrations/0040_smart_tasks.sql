-- Migration 0040: PostgreSQL store for smart task orchestration (issue #159).
-- Applied after the migrations before it. Earlier migrations are not edited.
--
-- Scope of change:
--   * titan.smart_tasks: one row per task. The full task is kept in task (jsonb); state, version and the keys are
--     copied out so they can be checked, indexed and guarded. task_id is unique across organisations, as in the
--     in-memory store (apps/control-api/src/smart-task-orchestration.mjs).
--   * titan.smart_task_events: append-only event log, one row per state change, keyed by event_id so a replayed
--     write adds nothing. Written in the same transaction as the task row (smart-task-orchestration-pg.mjs).
--   * titan.smart_task_results: stored command results for idempotent replay, keyed by task and a SHA-256 digest of
--     the organisation-scoped replay key.
--   * A trigger refuses any state change the orchestrator cannot make (the edge list below matches SMART_TASK_EDGES,
--     checked by apps/control-api/test/smart-task-orchestration-pg.test.mjs), a version that does not go up by one,
--     and any change to task_id, organisation_id or created_at.
--
-- Roles and grants:
--   * titan_smart_tasks: new NOLOGIN NOINHERIT role used only by smart-task-orchestration-pg.mjs through SET LOCAL
--     ROLE. Granted to the service login titan_central_app (created before migrations, see ci.yml).
--     smart_tasks: SELECT, INSERT, UPDATE. smart_task_events and smart_task_results: SELECT, INSERT. No DELETE on any.
--   * No other role gets a grant. titan_tenant_app, titan_trusted_reader and titan_trusted_writer cannot read or
--     write these tables.
--
-- Row-level security (ENABLE and FORCE on all three tables), keyed by the transaction-local titan.organisation_id
-- read by titan.current_organisation_id() (0006). With no scope set, no row is visible and every write is refused
-- (fail closed). A malformed scope raises an error in the uuid cast (fail closed).
--
-- Not done here (owner decisions): retention for events and results, and whether task ids should be unique per
-- organisation instead of globally.
BEGIN;

DO $smart_task_role$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_smart_tasks') THEN
    CREATE ROLE titan_smart_tasks NOLOGIN NOINHERIT;
  END IF;
END $smart_task_role$;
-- The NOINHERIT service login can SET LOCAL ROLE only after explicit membership.
GRANT titan_smart_tasks TO titan_central_app;

CREATE TABLE titan.smart_tasks (
  task_id text PRIMARY KEY CHECK (task_id ~ '^[A-Za-z0-9:_-]{1,128}$'),
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  state text NOT NULL CHECK (state IN ('requested', 'validated', 'approved', 'executing', 'failed', 'paused',
                                       'succeeded', 'compensated', 'manual_intervention')),
  version integer NOT NULL CHECK (version BETWEEN 1 AND 1000000),
  task jsonb NOT NULL CHECK (jsonb_typeof(task) = 'object' AND octet_length(task::text) <= 16384),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (updated_at >= created_at),
  -- The copied columns must agree with the stored task.
  CHECK (task->'taskId' = to_jsonb(task_id)
         AND lower(task->>'organisationId') = organisation_id::text
         AND task->'state' = to_jsonb(state)
         AND task->'version' = to_jsonb(version))
);
CREATE INDEX smart_tasks_organisation_idx ON titan.smart_tasks (organisation_id, updated_at);

CREATE FUNCTION titan.smart_tasks_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'smart task identity fields are immutable';
  END IF;
  IF NEW.version <> OLD.version + 1 THEN
    RAISE EXCEPTION 'smart task version must increase by one';
  END IF;
  -- Allowed moves (SMART_TASK_EDGES). Terminal states have none.
  IF (OLD.state, NEW.state) NOT IN (
       ('requested', 'validated'), ('requested', 'failed'),
       ('validated', 'approved'), ('validated', 'failed'),
       ('approved', 'executing'), ('approved', 'failed'),
       ('executing', 'succeeded'), ('executing', 'failed'),
       ('failed', 'approved'), ('failed', 'compensated'), ('failed', 'manual_intervention'),
       ('validated', 'paused'), ('approved', 'paused'),
       ('paused', 'validated'), ('paused', 'approved'),
       ('paused', 'failed')
     ) THEN
    RAISE EXCEPTION 'smart task transition % -> % is not allowed', OLD.state, NEW.state;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER smart_tasks_guard BEFORE UPDATE ON titan.smart_tasks
  FOR EACH ROW EXECUTE FUNCTION titan.smart_tasks_guard();

-- A new task always starts in requested at version 1.
ALTER TABLE titan.smart_tasks ADD CONSTRAINT smart_tasks_insert_shape CHECK (version > 1 OR state = 'requested');

CREATE TABLE titan.smart_task_events (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  event_id text NOT NULL UNIQUE CHECK (event_id ~ '^[A-Za-z0-9:_-]{1,128}:[0-9]{1,7}$'),
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  task_id text NOT NULL REFERENCES titan.smart_tasks (task_id),
  type text NOT NULL CHECK (type ~ '^smart_task\.[a-z_]{1,32}$'),
  from_state text CHECK (from_state IS NULL OR from_state IN ('requested', 'validated', 'approved', 'executing',
                         'failed', 'paused', 'succeeded', 'compensated', 'manual_intervention')),
  to_state text NOT NULL CHECK (to_state IN ('requested', 'validated', 'approved', 'executing', 'failed', 'paused',
                                             'succeeded', 'compensated', 'manual_intervention')),
  contract_version text NOT NULL CHECK (contract_version ~ '^[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}$'),
  event jsonb NOT NULL CHECK (jsonb_typeof(event) = 'object' AND octet_length(event::text) <= 4096),
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK (type = 'smart_task.' || to_state),
  CHECK (event->'eventId' = to_jsonb(event_id) AND event->'taskId' = to_jsonb(task_id))
);
CREATE INDEX smart_task_events_task_idx ON titan.smart_task_events (organisation_id, task_id, seq);

CREATE TABLE titan.smart_task_results (
  task_id text NOT NULL CHECK (task_id ~ '^[A-Za-z0-9:_-]{1,128}$'),
  replay_key_sha256 text NOT NULL CHECK (replay_key_sha256 ~ '^[0-9a-f]{64}$'),
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object' AND octet_length(result::text) <= 32768),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, replay_key_sha256)
);
CREATE INDEX smart_task_results_organisation_idx ON titan.smart_task_results (organisation_id, recorded_at);

REVOKE ALL ON titan.smart_tasks, titan.smart_task_events, titan.smart_task_results FROM PUBLIC;
GRANT USAGE ON SCHEMA titan TO titan_smart_tasks;
GRANT SELECT, INSERT, UPDATE ON titan.smart_tasks TO titan_smart_tasks;
GRANT SELECT, INSERT ON titan.smart_task_events, titan.smart_task_results TO titan_smart_tasks;
GRANT USAGE ON SEQUENCE titan.smart_task_events_seq_seq TO titan_smart_tasks;
-- The foreign keys to titan.organisations are checked with the table owner's rights, so no grant on it is needed.

ALTER TABLE titan.smart_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.smart_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY smart_tasks_tenant ON titan.smart_tasks FOR ALL TO titan_smart_tasks
  USING (organisation_id = titan.current_organisation_id())
  WITH CHECK (organisation_id = titan.current_organisation_id());

ALTER TABLE titan.smart_task_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.smart_task_events FORCE ROW LEVEL SECURITY;
CREATE POLICY smart_task_events_tenant_select ON titan.smart_task_events FOR SELECT TO titan_smart_tasks
  USING (organisation_id = titan.current_organisation_id());
CREATE POLICY smart_task_events_tenant_insert ON titan.smart_task_events FOR INSERT TO titan_smart_tasks
  WITH CHECK (organisation_id = titan.current_organisation_id());

ALTER TABLE titan.smart_task_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.smart_task_results FORCE ROW LEVEL SECURITY;
CREATE POLICY smart_task_results_tenant_select ON titan.smart_task_results FOR SELECT TO titan_smart_tasks
  USING (organisation_id = titan.current_organisation_id());
CREATE POLICY smart_task_results_tenant_insert ON titan.smart_task_results FOR INSERT TO titan_smart_tasks
  WITH CHECK (organisation_id = titan.current_organisation_id());

COMMENT ON TABLE titan.smart_tasks IS 'Smart task orchestration state (issue #159). Dedicated role titan_smart_tasks only, tenant RLS.';
COMMENT ON TABLE titan.smart_task_events IS 'Append-only smart task events, one per state change, idempotent by event_id.';
COMMENT ON TABLE titan.smart_task_results IS 'Smart task command results for idempotent replay, keyed by a digest of the scoped key.';

COMMIT;
