-- Migration 0032: Front Desk site provisioning state (issue #189).
-- Applied after 0031. Migrations 0001 to 0031 are not edited.
--
-- Adds status 'provisioned': the operator has created the site and its secret hash, but no site owner has paired it yet.
-- A provisioned site holds a secret hash, like an active site. A revoked site holds none (unchanged).
BEGIN;

ALTER TABLE titan.front_desk_sites DROP CONSTRAINT front_desk_sites_status_check;
ALTER TABLE titan.front_desk_sites DROP CONSTRAINT front_desk_sites_check;

ALTER TABLE titan.front_desk_sites
  ADD CONSTRAINT front_desk_sites_status_check CHECK (status IN ('provisioned', 'active', 'revoked'));
ALTER TABLE titan.front_desk_sites
  ADD CONSTRAINT front_desk_sites_secret_state_check CHECK ((status IN ('provisioned', 'active')) = (secret_sha256 IS NOT NULL));

COMMIT;
