-- Migration 0044: Front Desk plan levels from billing, and Smart Task limits per app (owner decisions 2026-12-13).
-- Applied after 0043. Earlier migrations are not edited.
--
-- Part 1. Front Desk plan level writer.
--   * Role titan_front_desk_billing (NOLOGIN NOINHERIT), granted to the service login titan_central_app. It is the only
--     role that may change titan.front_desk_sites.plan_level. Migration 0037 keeps the pairing role from changing it;
--     nothing here widens the pairing role.
--   * titan.front_desk_sites.plan_level_until: when the paid level ends (null for free, or for a level set by hand).
--     GET /api/tzfd/entitlements reports 'free' once it has passed, even if no billing event arrived.
--   * titan.front_desk_plan_grants: one row per Front Desk subscription (provider, subscription id): the level it gives
--     the organisation and until when, with the billing position it was computed from (replay and ordering).
--   * titan.front_desk_plan_level_audit: append-only, one row for every change of a site's plan level.
--   * The billing role reads only the non-secret columns of front_desk_sites (never secret_sha256), updates only
--     plan_level and plan_level_until, and only for sites of the organisation in titan.organisation_id that are
--     provisioned or active. No DELETE anywhere.
--
-- Part 2. Billing: the plan and access end of each subscription.
--   * titan.billing_subscriptions.plan_id and access_until (nullable; rows before this migration have neither).
--     Written by the billing ledger (titan_trusted_writer, which already holds table-level SELECT, INSERT, UPDATE).
--
-- Part 3. Smart Task limits.
--   * titan.smart_tasks.product_id: the app (plan catalogue product) a task runs for. Nullable: tasks created before
--     this migration, or without a product, have none. It must agree with task->>'productId' and cannot change.
--   * titan.smart_task_usage: tasks admitted per organisation, product and period (Australia/Melbourne day or month).
--     The counter only goes up by one. '_account' counts every product of the organisation (per-account fair use).
--   * titan.smart_task_current_plans(uuid): SECURITY DEFINER, read only. Plan ids of the scoped organisation's
--     subscriptions whose access has not ended. EXECUTE for titan_smart_tasks only.
--
-- Rollback (nothing else depends on these objects):
--   DROP FUNCTION titan.smart_task_current_plans(uuid); DROP TABLE titan.smart_task_usage;
--   ALTER TABLE titan.smart_tasks DROP COLUMN product_id; (and restore the 0040 smart_tasks_guard body)
--   ALTER TABLE titan.billing_subscriptions DROP COLUMN plan_id, DROP COLUMN access_until;
--   DROP TABLE titan.front_desk_plan_level_audit, titan.front_desk_plan_grants;
--   ALTER TABLE titan.front_desk_sites DROP COLUMN plan_level_until; DROP OWNED BY titan_front_desk_billing;
--   DROP ROLE titan_front_desk_billing;
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_front_desk_pairing') THEN
    RAISE EXCEPTION 'migration 0044 requires role titan_front_desk_pairing from migration 0037';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_smart_tasks') THEN
    RAISE EXCEPTION 'migration 0044 requires role titan_smart_tasks from migration 0040';
  END IF;
END
$$;

-- Part 1 -----------------------------------------------------------------------------------------------------------

DO $front_desk_billing_role$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_front_desk_billing') THEN
    CREATE ROLE titan_front_desk_billing NOLOGIN NOINHERIT;
  END IF;
END $front_desk_billing_role$;
-- The NOINHERIT service login can SET LOCAL ROLE only after explicit membership.
GRANT titan_front_desk_billing TO titan_central_app;
GRANT USAGE ON SCHEMA titan TO titan_front_desk_billing;

ALTER TABLE titan.front_desk_sites ADD COLUMN plan_level_until timestamptz;
ALTER TABLE titan.front_desk_sites
  ADD CONSTRAINT front_desk_sites_free_has_no_end CHECK (plan_level <> 'free' OR plan_level_until IS NULL);

GRANT SELECT (site_id, organisation_id, status, plan_level, plan_level_until) ON titan.front_desk_sites TO titan_front_desk_billing;
GRANT UPDATE (plan_level, plan_level_until) ON titan.front_desk_sites TO titan_front_desk_billing;
CREATE POLICY front_desk_sites_billing_read ON titan.front_desk_sites
  FOR SELECT TO titan_front_desk_billing
  USING (organisation_id = titan.current_organisation_id());
CREATE POLICY front_desk_sites_billing_level ON titan.front_desk_sites
  FOR UPDATE TO titan_front_desk_billing
  USING (organisation_id = titan.current_organisation_id() AND status IN ('provisioned', 'active'))
  WITH CHECK (organisation_id = titan.current_organisation_id() AND status IN ('provisioned', 'active'));

CREATE TABLE titan.front_desk_plan_grants (
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
  subscription_id text NOT NULL CHECK (length(subscription_id) BETWEEN 1 AND 256),
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  plan_id text NOT NULL CHECK (plan_id ~ '^frontdesk_[a-z0-9_]{1,54}$'),
  plan_level text NOT NULL CHECK (plan_level IN ('free', 'assistant', 'agent_team')),
  until timestamptz,
  position_at timestamptz NOT NULL,
  position_event_id text NOT NULL CHECK (length(position_event_id) BETWEEN 1 AND 256),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subscription_id),
  CHECK ((plan_level = 'free') = (until IS NULL))
);
CREATE INDEX front_desk_plan_grants_organisation_idx ON titan.front_desk_plan_grants (organisation_id);

CREATE TABLE titan.front_desk_plan_level_audit (
  seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  site_id text NOT NULL CHECK (site_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  from_level text NOT NULL CHECK (from_level IN ('free', 'assistant', 'agent_team')),
  to_level text NOT NULL CHECK (to_level IN ('free', 'assistant', 'agent_team')),
  until timestamptz,
  source text NOT NULL CHECK (source IN ('billing_event', 'read_check')),
  provider text CHECK (provider IS NULL OR length(provider) BETWEEN 1 AND 64),
  subscription_id text CHECK (subscription_id IS NULL OR length(subscription_id) BETWEEN 1 AND 256),
  -- sha256 hex of the provider event id; the raw id is not copied here.
  event_ref text CHECK (event_ref IS NULL OR event_ref ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((source = 'billing_event') = (provider IS NOT NULL AND subscription_id IS NOT NULL AND event_ref IS NOT NULL))
);
CREATE INDEX front_desk_plan_level_audit_site_idx ON titan.front_desk_plan_level_audit (organisation_id, site_id, seq);

REVOKE ALL ON titan.front_desk_plan_grants, titan.front_desk_plan_level_audit FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON titan.front_desk_plan_grants TO titan_front_desk_billing;
GRANT SELECT, INSERT ON titan.front_desk_plan_level_audit TO titan_front_desk_billing;
GRANT USAGE ON SEQUENCE titan.front_desk_plan_level_audit_seq_seq TO titan_front_desk_billing;

ALTER TABLE titan.front_desk_plan_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_plan_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY front_desk_plan_grants_billing ON titan.front_desk_plan_grants FOR ALL TO titan_front_desk_billing
  USING (organisation_id = titan.current_organisation_id())
  WITH CHECK (organisation_id = titan.current_organisation_id());

ALTER TABLE titan.front_desk_plan_level_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.front_desk_plan_level_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY front_desk_plan_level_audit_read ON titan.front_desk_plan_level_audit FOR SELECT TO titan_front_desk_billing
  USING (organisation_id = titan.current_organisation_id());
CREATE POLICY front_desk_plan_level_audit_record ON titan.front_desk_plan_level_audit FOR INSERT TO titan_front_desk_billing
  WITH CHECK (organisation_id = titan.current_organisation_id());

COMMENT ON TABLE titan.front_desk_plan_grants IS
  'Front Desk plan level each subscription gives its organisation, with the billing position (migration 0044). Role titan_front_desk_billing only.';
COMMENT ON TABLE titan.front_desk_plan_level_audit IS
  'Append-only record of every Front Desk site plan level change (migration 0044).';

-- Part 2 -----------------------------------------------------------------------------------------------------------

ALTER TABLE titan.billing_subscriptions
  ADD COLUMN plan_id text CHECK (plan_id IS NULL OR plan_id ~ '^[a-z][a-z0-9_]{0,63}$'),
  ADD COLUMN access_until timestamptz;

-- Part 3 -----------------------------------------------------------------------------------------------------------

ALTER TABLE titan.smart_tasks
  ADD COLUMN product_id text CHECK (product_id IS NULL OR product_id IN
    ('frontdesk', 'scheduled', 'supercharged', 'sorted', 'synced', 'solo', 'skilled'));
ALTER TABLE titan.smart_tasks
  ADD CONSTRAINT smart_tasks_product_matches CHECK (product_id IS NOT DISTINCT FROM task->>'productId');
CREATE INDEX smart_tasks_product_idx ON titan.smart_tasks (organisation_id, product_id, created_at);

-- Same body as 0040, plus product_id as an identity field.
CREATE OR REPLACE FUNCTION titan.smart_tasks_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.task_id IS DISTINCT FROM OLD.task_id
     OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.product_id IS DISTINCT FROM OLD.product_id THEN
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

CREATE TABLE titan.smart_task_usage (
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  product_id text NOT NULL CHECK (product_id IN
    ('frontdesk', 'scheduled', 'supercharged', 'sorted', 'synced', 'solo', 'skilled', '_account')),
  period text NOT NULL CHECK (period IN ('day', 'month')),
  period_start date NOT NULL CHECK (period = 'day' OR extract(day FROM period_start) = 1),
  used integer NOT NULL CHECK (used BETWEEN 1 AND 10000000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organisation_id, product_id, period, period_start)
);

CREATE FUNCTION titan.smart_task_usage_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.organisation_id IS DISTINCT FROM OLD.organisation_id OR NEW.product_id IS DISTINCT FROM OLD.product_id
     OR NEW.period IS DISTINCT FROM OLD.period OR NEW.period_start IS DISTINCT FROM OLD.period_start THEN
    RAISE EXCEPTION 'smart task usage keys are immutable';
  END IF;
  IF NEW.used <> OLD.used + 1 THEN
    RAISE EXCEPTION 'smart task usage only goes up by one';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER smart_task_usage_guard BEFORE UPDATE ON titan.smart_task_usage
  FOR EACH ROW EXECUTE FUNCTION titan.smart_task_usage_guard();

REVOKE ALL ON titan.smart_task_usage FROM PUBLIC;
GRANT SELECT, INSERT ON titan.smart_task_usage TO titan_smart_tasks;
GRANT UPDATE (used, updated_at) ON titan.smart_task_usage TO titan_smart_tasks;
ALTER TABLE titan.smart_task_usage ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.smart_task_usage FORCE ROW LEVEL SECURITY;
CREATE POLICY smart_task_usage_tenant ON titan.smart_task_usage FOR ALL TO titan_smart_tasks
  USING (organisation_id = titan.current_organisation_id())
  WITH CHECK (organisation_id = titan.current_organisation_id());
COMMENT ON TABLE titan.smart_task_usage IS
  'Smart Tasks admitted per organisation, product and Australia/Melbourne day or month (migration 0044). Only goes up.';

-- Plans whose access has not ended, for the organisation the calling transaction is scoped to. Nothing else.
CREATE FUNCTION titan.smart_task_current_plans(p_organisation_id uuid)
RETURNS TABLE (plan_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, titan
AS $$
 SELECT DISTINCT s.plan_id
 FROM titan.billing_subscriptions AS s
 WHERE s.organisation_id = p_organisation_id
   AND p_organisation_id = titan.current_organisation_id()
   AND s.plan_id IS NOT NULL
   AND s.state IN ('trial', 'active', 'grace', 'cancelled')
   AND s.access_until > now()
 ORDER BY s.plan_id
 LIMIT 64;
$$;
REVOKE ALL ON FUNCTION titan.smart_task_current_plans(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION titan.smart_task_current_plans(uuid) TO titan_smart_tasks;
COMMENT ON FUNCTION titan.smart_task_current_plans(uuid) IS
  'Smart Task limits: plan ids of the scoped organisation''s subscriptions with access now (migration 0044). Restricted execution role.';

COMMIT;
