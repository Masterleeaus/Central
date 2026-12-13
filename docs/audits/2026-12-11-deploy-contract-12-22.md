# Deployment contract, issue #182 tasks 12 to 22: status

Date: 2026-12-11. Issue: Masterleeaus/Central #182. Branch: agent/w5-05. Scope: the eleven checklist items in #182 (tasks 12 to 22). Migration files were not changed.

Result: 3 items are done in this repo with tests. 2 are partly done. 6 need the owner or a live environment. The 4 items the issue already ticks were checked against the repo, not re-ticked.

## Decisions made in this pass (2026-12-11)

These are defaults. The owner should confirm or change them.

- The canonical Scheduled product id is `scheduled`. It is already used in `database/migrations/0013`, in the product registry and in the contract.
- For Scheduled activity, `migrations/0030_activity_events_scheduled_source.sql` is treated as the allowance the contract refers to. The owner still has to confirm this source.
- Per-product env templates use only the key names from the contract. The owning product repository maps them to its own variable names.
- The checksum lock covers all migration files in both chains (`migrations/` and `database/migrations/`), not only `0001`.
- The identity map is a one-to-one rename: legacy `titan.identities.state` to canonical `titan.identities.status`, with the same values (`active`, `blocked`).
- A scratch PostgreSQL 16 cluster was started under `/var/tmp/w5-05-pg` (the scratchpad is not readable by the postgres user). It was stopped after the run. The directory can be deleted.

## Task status

Task 12. Verify Sorted SSO revocation and company switch before enabling the public bridge. Partly done.
- Evidence: `apps/control-api/src/session-revocation-receiver.mjs` maps `sorted` to its legacy consumer id `field`. Company switching rotates the token and never edits the old session (`apps/control-api/src/central-session.mjs`, around line 115).
- Tests: 64 of 64 pass across the session-revocation, central-company-authority and front-desk-company-mapping node tests.
- Open: a live revocation and company-switch run against Sorted, and the decision to enable the public bridge. Owner.

Task 13. Standalone login, local company authority and dedicated PostgreSQL per product. Open.
- Evidence: the contract describes standalone mode. No standalone login test exists in this repo.
- Done here: per-product env templates (`deploy/sorted.env.example`, `deploy/scheduled.env.example`, `deploy/lms.env.example`, `deploy/supercharged.env.example`) name a dedicated database and a local or external OIDC authority. They hold placeholders only. `deploy/tests/test_product_env_templates.py` checks them (pass).
- Open: running each product standalone with its own database. Owner and product repositories.

Task 14. Confirm which Scheduled source is authoritative for standalone acceptance. Owner decision.
- Evidence: `migrations/0030_activity_events_scheduled_source.sql` allows `scheduled` as an activity source. `migrations/0033_session_revocation_scheduled.sql` covers scheduled session revocation.
- Default recorded above. Owner to confirm.

Task 15. Resolve the `scheduled` product id across constraints, registry, entitlements, links and APIs. Done in repo, pending owner confirmation of the id.
- Evidence: `database/migrations/0013_scheduled_product_registration.sql` adds `scheduled` to the entitlement, company-link and user-link CHECK constraints. `deploy/tests/test_deployment_contract.py` checks the registry ids match the contract.
- Run on native PostgreSQL 16 in this pass: `tools/migrate_shared.py` applied all 13 canonical migrations (0001 to 0013) to a clean database. `tests/sql/shared_migration_registry.sql`, `tests/sql/shared_scheduled_product_registration.sql` and `tests/sql/shared_scheduled_rls.sql` each passed.
- Open: confirmation of the canonical id with the Scheduled #1 owner.

Task 16. Freeze the `0001` checksum and compare full contents and commit ancestry across both PRs. Partly done.
- Done here: `deploy/migration-checksums.lock.json` records the SHA-256 of all 47 migration files in both chains. `deploy/tests/test_migration_checksum_freeze.py` (4 tests) fails if a locked file changes, or if a new migration is not added to the lock.
- Open: comparing against PR #46 and PR #49 histories, and keeping PR #49's later migrations. Those branches are not in this checkout. Owner.

Task 17. Legacy-to-canonical identity map (`state` versus `status`), backfill verification, cutover and rollback plan. Partly done.
- Done here: the identity map (see decisions above). `deploy/tests/test_migration_checksum_freeze.py` checks both CHECK lists match `active` and `blocked`.
- Open: backfill verification, and the cutover and rollback plan. These need staging data. Owner.

Task 18. Demonstrate one actual unified PostgreSQL database, not two staging databases, plus separate standalone deployments. Open.
- Evidence: on a clean scratch PostgreSQL 16 database, the canonical chain applies in full (13 migrations). This is one disposable database, not a unified deployment with all five products.
- Open: product schemas are not moved yet (`database/README.md` says so). Owner and staging.

Task 19. Run CI and native PostgreSQL tests before merging either PR. Ticked in #182. Not re-run in CI in this pass.
- The native PostgreSQL run above reproduces the canonical chain locally. It is not a CI run.

Task 20. Scheduled 0013, runner unit tests and SQL registry passed GitHub Actions run 43020502661 on PR #84, head aab1f73. Ticked in #182. Checked against the local native run above (same results). The CI record itself was not re-fetched.

Task 21. Do not merge PR #49 into main yet. Ticked in #182. No merge done here. Owner.

Task 22. PR #46 is not mergeable. Ticked in #182. No reconciliation done here. Owner.

## Owner-only items

- Confirm the canonical Scheduled product id (task 15) and the authoritative Scheduled source (task 14).
- Run standalone deployments with dedicated databases and local authority (tasks 13 and 18).
- Run the live Sorted revocation and company-switch check, then decide on the public bridge (task 12).
- Reconcile PR #46 and PR #49, including histories and the `0001` checksum (tasks 16, 21, 22).
- Backfill verification and cutover and rollback plan for identities (task 17).
- Native PostgreSQL CI run on the final branch (task 19).
- Contract blockers still open: ADR-003 still asks for separate databases, while ADR-009 asks for one. `deploy/env.example` still names a separate `titan_central` database. Owner review.

## Tests run

- `deploy/tests/test_deployment_contract.py`: 14 of 14 pass.
- `deploy/tests/test_migration_checksum_freeze.py`: 4 of 4 pass.
- `deploy/tests/test_product_env_templates.py`: pass (see commit).
- `tests/test_migration_chains.py`, `tests/test_migrate.py`: pass.
- `apps/control-api` revocation and company-authority node tests: 64 of 64 pass.
- Native PostgreSQL 16 (scratch): canonical runner applied 13 migrations; three SQL checks passed.
- Not run: full `tsc` (memory limit), any `npm install`.
