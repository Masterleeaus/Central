-- Migration 0031: Front Desk site bindings and single-use pairing codes (issues #186, #189).
-- Applied after 0030. Migrations 0001 to 0030 are not edited.
--
-- Scope of change:
--   * titan.front_desk_sites: one row per WordPress site. The primary key makes one company per site. Many sites may
--     share one organisation. Only a hash of the per-site secret is stored, never the secret.
--   * titan.front_desk_pairing_codes: one row per pairing code. Only a hash of the code is stored. A code is single use.
--   * titan.front_desk_request_nonces: replay keys for signed requests, kept until they expire.
--   * No grant, row-level security policy or trigger is created here. The owner approves the role that reads and
--     writes these tables before any route uses them.
BEGIN;

CREATE TABLE IF NOT EXISTS titan.front_desk_sites (
  site_id text PRIMARY KEY CHECK (site_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  plan_level text NOT NULL DEFAULT 'free' CHECK (plan_level IN ('free', 'assistant', 'agent_team')),
  secret_sha256 text CHECK (secret_sha256 IS NULL OR secret_sha256 ~ '^[0-9a-f]{64}$'),
  paired_at timestamptz NOT NULL DEFAULT now(),
  rotated_at timestamptz,
  revoked_at timestamptz,
  CHECK ((status = 'active') = (secret_sha256 IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS front_desk_sites_organisation_idx ON titan.front_desk_sites (organisation_id);

CREATE TABLE IF NOT EXISTS titan.front_desk_pairing_codes (
  code_sha256 text PRIMARY KEY CHECK (code_sha256 ~ '^[0-9a-f]{64}$'),
  organisation_id uuid NOT NULL REFERENCES titan.organisations (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  consumed_site_id text CHECK (consumed_site_id IS NULL OR consumed_site_id ~ '^[A-Za-z0-9_.-]{1,64}$'),
  CHECK (expires_at > created_at),
  CHECK ((consumed_at IS NULL) = (consumed_site_id IS NULL))
);

CREATE TABLE IF NOT EXISTS titan.front_desk_request_nonces (
  nonce_key text PRIMARY KEY CHECK (char_length(nonce_key) BETWEEN 1 AND 200),
  expires_at timestamptz NOT NULL
);

COMMIT;
