# Shared PostgreSQL acceptance gate: check map

Date: 2026-12-10. Issue: Central #82. Gate script: `tools/shared_postgres_acceptance_gate.mjs`. Gate test: `tests/test_shared_postgres_acceptance_gate.mjs`.

Result: the gate is still BLOCKED. This map does not change any pass criteria. It shows which file and test back each check.

## How to read each check

- Automated: the enforcing test runs in this repository with no database. Anyone can run it.
- Owner-only: the check needs a live PostgreSQL run (a disposable instance, a restore, or a bootstrap). An agent cannot satisfy it. The owner or DBA must run it and record the evidence.

The map test is `tests/test_acceptance_gate_map.mjs`. It fails if a check has no file, if a listed file is missing, or if a check has no status.

## SPG-01 Canonical database version, connection topology, ownership registry, migration sequence

- Status: automated
- Files:
  - `database/table-registry.csv`
  - `database/migrations/0001_shared_company_core.sql`
  - `database/README.md`
- Tests:
  - `tests/test_table_registry.py`
  - `tests/test_migration_chains.py`
- Note: the registry is checked against the migration files only. It is not yet checked against a live schema.

## SPG-02 Company ID mapped to verified memberships; no user-supplied tenant IDs; cross-organisation tests

- Status: owner-only
- Files:
  - `database/migrations/0004_verified_company_lookup.sql`
  - `tests/sql/shared_company_verified_lookup.sql`
  - `tests/sql/shared_company_legacy_mapping.sql`
  - `apps/control-api/test/front-desk-company-mapping.test.mjs`
  - `apps/control-api/test/central-company-authority.test.mjs`
- Tests:
  - `tests/sql/shared_company_verified_lookup.sql` (needs a live database)
  - `apps/control-api/test/front-desk-company-mapping.test.mjs` (unit part, runs without a database)
- Note: the cross-organisation membership SQL has not been run against a fresh database.

## SPG-03 Least-privilege per-service roles, RLS and scoped worker access

- Status: owner-only
- Files:
  - `database/migrations/0002_shared_company_rls.sql`
  - `packages/config-engine/sql/0003_rls.sql`
  - `tests/sql/shared_company_rls.sql`
  - `tests/sql/rls_two_tenant.sql`
  - `tests/sql/login_role_path.sql`
  - `tests/test_login_role_path.py`
- Tests:
  - `tests/test_login_role_path.py` (skips without a database unless `TITAN_REQUIRE_DB_TESTS=1`)
  - `tests/sql/rls_two_tenant.sql` (needs a live database)
- Note: role names are still an owner decision (DBA).

## SPG-04 Fresh bootstrap, drift and collision detection, rollback/restore rehearsal, cross-tenant negative tests

- Status: owner-only
- Files:
  - `tools/migrate_shared.py`
  - `tests/test_migrate_shared.py`
  - `tests/sql/shared_migration_registry.sql`
  - `tests/sql/shared_backfill_rollback.sql`
  - `tests/test_retention_purge_0028_db.py`
- Tests:
  - `tests/test_migrate_shared.py` (simulates the registry only; runs without a database)
  - `tests/sql/shared_backfill_rollback.sql` (rollback rehearsal, needs a live database)
- Note: the five-product bootstrap is not yet in `database/migrations`.

## SPG-05 Logto PostgreSQL compatibility, upgrade path, backup and restore

- Status: owner-only
- Files:
  - `docs/UPSTREAM.md`
  - `tools/verify_logto_pin.py`
  - `tools/verify_logto_source.py`
  - `tests/test_verify_logto_pin.py`
  - `tests/test_verify_logto_source.py`
  - `tests/test_upstream_pin.py`
- Tests:
  - `tests/test_verify_logto_pin.py` (pin check, runs without a database)
  - The restore drill has no test file. It is owner work (DBA, host operator).
- Note: the live server runs PostgreSQL 13.23, which `docs/UPSTREAM.md` does not list as supported.

## SPG-06 Cross-repository contract matrix with recorded commands, evidence and no failing gaps

- Status: automated
- Files:
  - `docs/release/PRODUCTION_READINESS_MATRIX.md`
  - `tests/test_release_docs.mjs`
  - `tools/cross-product-contract/validate.mjs`
  - `tools/cross-product-contract/examples.test.mjs`
- Tests:
  - `tests/test_release_docs.mjs`
  - `tools/cross-product-contract/examples.test.mjs`
- Note: the matrix is not complete (#142), so the gate stays BLOCKED.

## Counts

- Automated: 2 (SPG-01, SPG-06)
- Owner-only: 4 (SPG-02, SPG-03, SPG-04, SPG-05)

## Owner decisions

- Classification rule above (decided 2026-12-10, agent default; owner may change it).
- Map written as lists, not a table, for readability.
