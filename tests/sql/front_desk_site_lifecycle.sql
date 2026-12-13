-- Disposable PostgreSQL test for Front Desk site rotation and disconnect (issue #186, migrations 0031 and 0032).
-- Runs the same UPDATE statements as apps/control-api/src/front-desk-site-lifecycle.mjs. All fixtures roll back.
\set ON_ERROR_STOP on
BEGIN;
INSERT INTO titan.organisations (id, logto_organisation_id, state) VALUES
 ('0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d', 'fd_test_org_a', 'active'),
 ('5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f', 'fd_test_org_b', 'active');
INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256) VALUES
 ('fd-test-one', '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d', 'active', repeat('a', 64)),
 ('fd-test-two', '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d', 'provisioned', repeat('b', 64));
DO $$
DECLARE n integer; r record;
BEGIN
 -- Rotation by another company changes nothing.
 UPDATE titan.front_desk_sites SET secret_sha256 = repeat('c', 64), rotated_at = now()
  WHERE site_id = 'fd-test-one' AND organisation_id = '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f'
    AND status IN ('provisioned', 'active');
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'another company rotated a site'; END IF;
 -- Rotation by the bound company replaces the hash and keeps the binding.
 UPDATE titan.front_desk_sites SET secret_sha256 = repeat('c', 64), rotated_at = now()
  WHERE site_id = 'fd-test-one' AND organisation_id = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d'
    AND status IN ('provisioned', 'active');
 GET DIAGNOSTICS n = ROW_COUNT;
 SELECT * INTO r FROM titan.front_desk_sites WHERE site_id = 'fd-test-one';
 IF n <> 1 OR r.secret_sha256 <> repeat('c', 64) OR r.rotated_at IS NULL OR r.status <> 'active' THEN
  RAISE EXCEPTION 'rotation did not replace the secret hash'; END IF;
 -- Revoke clears the secret and records the time; the table constraints accept it.
 UPDATE titan.front_desk_sites SET status = 'revoked', secret_sha256 = NULL, revoked_at = now()
  WHERE site_id = 'fd-test-one' AND organisation_id = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d'
    AND status IN ('provisioned', 'active');
 GET DIAGNOSTICS n = ROW_COUNT;
 SELECT * INTO r FROM titan.front_desk_sites WHERE site_id = 'fd-test-one';
 IF n <> 1 OR r.status <> 'revoked' OR r.secret_sha256 IS NOT NULL OR r.revoked_at IS NULL THEN
  RAISE EXCEPTION 'revoke did not clear the site'; END IF;
 -- A revoked site is neither rotated nor revoked again.
 UPDATE titan.front_desk_sites SET secret_sha256 = repeat('d', 64), rotated_at = now()
  WHERE site_id = 'fd-test-one' AND organisation_id = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d'
    AND status IN ('provisioned', 'active');
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 0 THEN RAISE EXCEPTION 'a revoked site was rotated'; END IF;
 -- A provisioned site can be revoked too.
 UPDATE titan.front_desk_sites SET status = 'revoked', secret_sha256 = NULL, revoked_at = now()
  WHERE site_id = 'fd-test-two' AND organisation_id = '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d'
    AND status IN ('provisioned', 'active');
 GET DIAGNOSTICS n = ROW_COUNT;
 IF n <> 1 THEN RAISE EXCEPTION 'a provisioned site was not revoked'; END IF;
 -- The constraints refuse a revoked site that keeps a secret, and a live site without one.
 BEGIN
  UPDATE titan.front_desk_sites SET secret_sha256 = repeat('e', 64) WHERE site_id = 'fd-test-one';
  RAISE EXCEPTION 'a revoked site kept a secret';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
 BEGIN
  INSERT INTO titan.front_desk_sites (site_id, organisation_id, status, secret_sha256)
   VALUES ('fd-test-three', '0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d', 'active', NULL);
  RAISE EXCEPTION 'an active site without a secret was stored';
 EXCEPTION WHEN check_violation THEN NULL;
 END;
END $$;
ROLLBACK;
DO $$
BEGIN
 IF EXISTS (SELECT 1 FROM titan.front_desk_sites WHERE site_id LIKE 'fd-test-%')
 THEN RAISE EXCEPTION 'front desk lifecycle test persisted fixtures'; END IF;
END $$;
\echo front desk site rotation and revoke passed
