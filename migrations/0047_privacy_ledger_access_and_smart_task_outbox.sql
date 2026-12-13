-- Migration 0047: privacy ledger access (issue #158) and smart task outbox copy and retention (issue #159).
-- Applied after 0045 (and after 0046, which touches only onboarding tables; nothing here depends on it).
-- Earlier migrations are not edited.
--
-- Part 1, privacy ledger (titan.privacy_ledger_entries, migration 0034):
--   * titan_privacy_ledger: new NOLOGIN NOINHERIT role, used only by privacy-ledger-pg.mjs through SET LOCAL ROLE.
--     Granted to the service login titan_central_app. SELECT and INSERT on the ledger table only. No UPDATE or DELETE.
--   * Row-level security, ENABLE and FORCE, keyed by titan.organisation_id (titan.current_organisation_id(), 0006).
--     No scope: no rows and no writes (fail closed).
--   * A trigger refuses UPDATE and DELETE (row level) and TRUNCATE (statement level) for every role, the owner included.
--   * The product CHECK is widened to synced and solo (scheduled was already listed).
--   * One data request per organisation and request id (unique index), so two instances cannot open the same request.
-- Part 2, membership role lookup:
--   * titan.scoped_member_role(uuid, text): SECURITY DEFINER, read only. The role of one active member of the scoped
--     organisation, or NULL. EXECUTE for titan_privacy_ledger and titan_smart_tasks only. Used to check that a consent
--     or data request comes from an owner or admin, and that only an owner or admin approves a smart task.
-- Part 3, smart task events in the shared outbox (docs/EVENTS.md, smart_task_changed v1):
--   * titan_smart_tasks may SELECT and INSERT its own organisation's smart_task_changed rows in titan.outbox_events,
--     so the event copy is written in the same transaction as the task move. Nothing else in the outbox.
-- Part 4, retention of smart task events and results (1 year, the decided audit retention, docs/RETENTION.md):
--   * titan_retention_purger may SELECT and DELETE titan.smart_task_events and titan.smart_task_results rows older than
--     titan.retention_cutoff (recorded_at). With no cutoff set, nothing matches.
--   * titan.retention_exports accepts the two tables as sources (tenant-keyed), and titan.retention_export_batch moves
--     a minimised copy of each row into it before deleting it. Results keep only ok and code: the stored task body can
--     hold member subjects, so it is not exported.
--
-- Rollback (nothing else depends on these objects; the ledger and export rows stay):
--   DROP TRIGGER privacy_ledger_entries_append_only, privacy_ledger_entries_no_truncate ON titan.privacy_ledger_entries;
--   DROP POLICY privacy_ledger_tenant_select, privacy_ledger_tenant_insert ON titan.privacy_ledger_entries;
--   ALTER TABLE titan.privacy_ledger_entries NO FORCE ROW LEVEL SECURITY, DISABLE ROW LEVEL SECURITY;
--   DROP INDEX titan.privacy_ledger_entries_data_request_idx; DROP FUNCTION titan.scoped_member_role(uuid, text);
--   DROP POLICY outbox_events_smart_tasks_select, outbox_events_smart_tasks_insert ON titan.outbox_events;
--   DROP POLICY smart_task_events_retention_select, smart_task_events_retention_delete ON titan.smart_task_events;
--   DROP POLICY smart_task_results_retention_select, smart_task_results_retention_delete ON titan.smart_task_results;
--   restore the 0041 body of titan.retention_export_batch; DROP OWNED BY titan_privacy_ledger; DROP ROLE titan_privacy_ledger.
BEGIN;

DO $$
BEGIN
  IF to_regclass('titan.privacy_ledger_entries') IS NULL THEN
    RAISE EXCEPTION 'migration 0047 requires titan.privacy_ledger_entries from migration 0034';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_smart_tasks') THEN
    RAISE EXCEPTION 'migration 0047 requires role titan_smart_tasks from migration 0040';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_retention_purger') THEN
    RAISE EXCEPTION 'migration 0047 requires role titan_retention_purger from migration 0028';
  END IF;
  IF to_regclass('titan.retention_exports') IS NULL THEN
    RAISE EXCEPTION 'migration 0047 requires titan.retention_exports from migration 0041';
  END IF;
END
$$;

-- Part 1 -----------------------------------------------------------------------------------------------------------

DO $privacy_role$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_privacy_ledger') THEN
    CREATE ROLE titan_privacy_ledger NOLOGIN NOINHERIT;
  END IF;
END $privacy_role$;
-- The NOINHERIT service login can SET LOCAL ROLE only after explicit membership.
GRANT titan_privacy_ledger TO titan_central_app;
GRANT USAGE ON SCHEMA titan TO titan_privacy_ledger;

REVOKE ALL ON titan.privacy_ledger_entries FROM PUBLIC;
GRANT SELECT, INSERT ON titan.privacy_ledger_entries TO titan_privacy_ledger;
GRANT USAGE ON SEQUENCE titan.privacy_ledger_entries_seq_seq TO titan_privacy_ledger;

ALTER TABLE titan.privacy_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE titan.privacy_ledger_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY privacy_ledger_tenant_select ON titan.privacy_ledger_entries FOR SELECT TO titan_privacy_ledger
  USING (organisation_id = titan.current_organisation_id());
CREATE POLICY privacy_ledger_tenant_insert ON titan.privacy_ledger_entries FOR INSERT TO titan_privacy_ledger
  WITH CHECK (organisation_id = titan.current_organisation_id());

CREATE FUNCTION titan.reject_privacy_ledger_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'titan.privacy_ledger_entries is append-only: % is not permitted', TG_OP;
END
$$;
CREATE TRIGGER privacy_ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON titan.privacy_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION titan.reject_privacy_ledger_change();
CREATE TRIGGER privacy_ledger_entries_no_truncate
  BEFORE TRUNCATE ON titan.privacy_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION titan.reject_privacy_ledger_change();

-- 0034 named the column CHECK privacy_ledger_entries_product_check. Widened, never narrowed: existing rows still pass.
ALTER TABLE titan.privacy_ledger_entries DROP CONSTRAINT IF EXISTS privacy_ledger_entries_product_check;
ALTER TABLE titan.privacy_ledger_entries ADD CONSTRAINT privacy_ledger_entries_product_check CHECK (
  product IS NULL OR product IN ('sorted', 'supercharged', 'scheduled', 'skilled', 'front_desk', 'synced', 'solo'));

CREATE UNIQUE INDEX privacy_ledger_entries_data_request_idx
  ON titan.privacy_ledger_entries (organisation_id, (entry->>'requestId'))
  WHERE kind = 'data_request';

COMMENT ON TABLE titan.privacy_ledger_entries IS
  'Append-only privacy ledger (issue #158). Role titan_privacy_ledger only (SELECT, INSERT), tenant RLS (migration 0047).';

-- Part 2 -----------------------------------------------------------------------------------------------------------

-- The role of one active member of the organisation the calling transaction is scoped to. Nothing else.
CREATE FUNCTION titan.scoped_member_role(p_organisation_id uuid, p_logto_subject text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, titan
AS $$
 SELECT m.role
 FROM titan.identities AS i
 JOIN titan.memberships AS m ON m.identity_id = i.id
 JOIN titan.organisations AS o ON o.id = m.organisation_id
 WHERE m.organisation_id = p_organisation_id
   AND p_organisation_id = titan.current_organisation_id()
   AND i.logto_subject = p_logto_subject
   AND i.state = 'active'
   AND o.state = 'active'
   AND m.state = 'active'
   AND (m.expires_at IS NULL OR m.expires_at > now())
 LIMIT 1;
$$;
REVOKE ALL ON FUNCTION titan.scoped_member_role(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION titan.scoped_member_role(uuid, text) TO titan_privacy_ledger, titan_smart_tasks;
COMMENT ON FUNCTION titan.scoped_member_role(uuid, text) IS
  'Role of one active member of the scoped organisation, or NULL (migration 0047). Restricted execution roles.';

-- Part 3 -----------------------------------------------------------------------------------------------------------

GRANT SELECT, INSERT ON titan.outbox_events TO titan_smart_tasks;
CREATE POLICY outbox_events_smart_tasks_select ON titan.outbox_events FOR SELECT TO titan_smart_tasks
  USING (organisation_id = titan.current_organisation_id() AND event_type = 'smart_task_changed');
CREATE POLICY outbox_events_smart_tasks_insert ON titan.outbox_events FOR INSERT TO titan_smart_tasks
  WITH CHECK (organisation_id = titan.current_organisation_id() AND event_type = 'smart_task_changed'
              AND source_product = 'central' AND status = 'pending');

-- Part 4 -----------------------------------------------------------------------------------------------------------

GRANT SELECT, DELETE ON titan.smart_task_events, titan.smart_task_results TO titan_retention_purger;
CREATE POLICY smart_task_events_retention_select ON titan.smart_task_events FOR SELECT TO titan_retention_purger
  USING (recorded_at < NULLIF(current_setting('titan.retention_cutoff', true), '')::timestamptz);
CREATE POLICY smart_task_events_retention_delete ON titan.smart_task_events FOR DELETE TO titan_retention_purger
  USING (recorded_at < NULLIF(current_setting('titan.retention_cutoff', true), '')::timestamptz);
CREATE POLICY smart_task_results_retention_select ON titan.smart_task_results FOR SELECT TO titan_retention_purger
  USING (recorded_at < NULLIF(current_setting('titan.retention_cutoff', true), '')::timestamptz);
CREATE POLICY smart_task_results_retention_delete ON titan.smart_task_results FOR DELETE TO titan_retention_purger
  USING (recorded_at < NULLIF(current_setting('titan.retention_cutoff', true), '')::timestamptz);

ALTER TABLE titan.retention_exports DROP CONSTRAINT IF EXISTS retention_exports_source_table_check;
ALTER TABLE titan.retention_exports ADD CONSTRAINT retention_exports_source_table_check CHECK (
  source_table IN ('activity_events', 'provisioning_audit', 'smart_task_events', 'smart_task_results'));
ALTER TABLE titan.retention_exports DROP CONSTRAINT retention_exports_tenant_key;
ALTER TABLE titan.retention_exports ADD CONSTRAINT retention_exports_tenant_key CHECK (
  (source_table IN ('activity_events', 'smart_task_events', 'smart_task_results')) = (organisation_id IS NOT NULL));

-- Same body as migration 0041 for activity_events and provisioning_audit, plus the two smart task tables.
-- source_key for the smart task tables (which have text keys) is the md5 of the table name and key, as a uuid.
CREATE OR REPLACE FUNCTION titan.retention_export_batch(p_source text, p_batch integer, p_salt text) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  cutoff timestamptz := NULLIF(current_setting('titan.retention_cutoff', true), '')::timestamptz;
  ids uuid[];
  keys text[];
  wanted integer;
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
    wanted := cardinality(ids);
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
    wanted := cardinality(ids);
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
  ELSIF p_source = 'smart_task_events' THEN
    SELECT array_agg(v.event_id) INTO keys FROM (
      SELECT e.event_id FROM titan.smart_task_events e
      WHERE e.recorded_at < cutoff ORDER BY e.recorded_at, e.seq LIMIT p_batch
    ) v;
    IF keys IS NULL THEN RETURN 0; END IF;
    wanted := cardinality(keys);
    INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, actor_hash, record)
    SELECT 'smart_task_events', md5('smart_task_events:' || e.event_id)::uuid, e.occurred_at, e.organisation_id, NULL,
      jsonb_build_object(
        'event_id', e.event_id,
        'task_id', e.task_id,
        'type', e.type,
        'from_state', e.from_state,
        'to_state', e.to_state,
        'contract_version', e.contract_version,
        'recorded_at', e.recorded_at)
    FROM titan.smart_task_events e WHERE e.event_id = ANY (keys);
    GET DIAGNOSTICS archived = ROW_COUNT;
    DELETE FROM titan.smart_task_events e WHERE e.event_id = ANY (keys);
    GET DIAGNOSTICS removed = ROW_COUNT;
  ELSIF p_source = 'smart_task_results' THEN
    SELECT array_agg(v.k) INTO keys FROM (
      SELECT r.task_id || ':' || r.replay_key_sha256 AS k FROM titan.smart_task_results r
      WHERE r.recorded_at < cutoff ORDER BY r.recorded_at, r.task_id, r.replay_key_sha256 LIMIT p_batch
    ) v;
    IF keys IS NULL THEN RETURN 0; END IF;
    wanted := cardinality(keys);
    INSERT INTO titan.retention_exports (source_table, source_key, occurred_at, organisation_id, actor_hash, record)
    SELECT 'smart_task_results', md5('smart_task_results:' || r.task_id || ':' || r.replay_key_sha256)::uuid,
      r.recorded_at, r.organisation_id, NULL,
      jsonb_build_object(
        'task_id', r.task_id,
        'replay_key_sha256', r.replay_key_sha256,
        'ok', r.result->'ok',
        'code', r.result->'code')
    FROM titan.smart_task_results r WHERE r.task_id || ':' || r.replay_key_sha256 = ANY (keys);
    GET DIAGNOSTICS archived = ROW_COUNT;
    DELETE FROM titan.smart_task_results r WHERE r.task_id || ':' || r.replay_key_sha256 = ANY (keys);
    GET DIAGNOSTICS removed = ROW_COUNT;
  ELSE
    RAISE EXCEPTION 'retention export: unknown source table';
  END IF;
  IF archived <> wanted OR removed <> archived THEN
    RAISE EXCEPTION 'retention export: archived % rows and deleted % rows, expected %', archived, removed, wanted;
  END IF;
  RETURN removed;
END
$$;
REVOKE ALL ON FUNCTION titan.retention_export_batch(text, integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION titan.retention_export_batch(text, integer, text) TO titan_retention_purger;

COMMIT;
