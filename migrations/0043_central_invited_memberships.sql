-- Migration 0043: find a person's open invitations at Central sign-in (issue #34, owner decision 2026-12-13).
-- Applied after 0042. Earlier migrations are not edited.
--
-- A company administrator invites someone by email from the Central admin page. Logto sends the sign-up email and
-- Central records the membership with state 'invited'. When the person first signs in to Central, the sign-in turns
-- each invited membership into 'active' through the trusted provisioning path (audited, revision-checked).
-- The sign-in runs as titan_central_discovery, which cannot read memberships, so it needs this one narrow function.
--
-- Scope of change:
--   * titan.central_invited_memberships(p_logto_subject text): SECURITY DEFINER, read only. Returns membership id,
--     organisation id and revision of the subject's 'invited' memberships in active organisations, for an active
--     identity, at most 129 rows. No email, role or other person's row is returned.
--   * Access: EXECUTE for titan_central_discovery only (migration 0021). PUBLIC gets nothing.
--
-- Rollback: DROP FUNCTION titan.central_invited_memberships(text); (nothing depends on it).
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'titan_central_discovery') THEN
    RAISE EXCEPTION 'migration 0043 requires role titan_central_discovery from migration 0021';
  END IF;
END
$$;

CREATE FUNCTION titan.central_invited_memberships(p_logto_subject text)
RETURNS TABLE (membership_id uuid, organisation_id uuid, revision bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, titan
AS $$
 SELECT m.id, m.organisation_id, m.revision::bigint
 FROM titan.identities AS i
 JOIN titan.memberships AS m ON m.identity_id = i.id
 JOIN titan.organisations AS o ON o.id = m.organisation_id
 WHERE i.logto_subject = p_logto_subject
   AND i.state = 'active'
   AND o.state = 'active'
   AND m.state = 'invited'
   AND (m.expires_at IS NULL OR m.expires_at > now())
 ORDER BY m.organisation_id, m.id
 LIMIT 129;
$$;

REVOKE ALL ON FUNCTION titan.central_invited_memberships(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION titan.central_invited_memberships(text) TO titan_central_discovery;
COMMENT ON FUNCTION titan.central_invited_memberships(text) IS
  'Central sign-in: the verified subject''s own invited memberships, so the first sign-in can accept them (issue #34). Restricted execution role.';

COMMIT;
