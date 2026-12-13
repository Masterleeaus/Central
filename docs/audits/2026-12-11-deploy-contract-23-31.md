# Deploy contract, issue #181, tasks 23 to 31

Date: 2026-12-11
Branch: agent/w5-06
Source: GitHub issue #181 (read only; nothing ticked, closed or commented on GitHub)

## Summary

- Done with repo evidence: 26, 27, 28 (new test added), 29, 30.
- Evidence present, needs owner confirmation: 24, 25, 31.
- Owner-only, not done: 23.
- Test runs: control-api narrow suite 148 pass, 0 fail, 9 skipped (feature-flag PostgreSQL tests need TITAN_FLAG_TEST_DATABASE_URL, not set here). New wiring test 2 of 2 pass. SQL tests not run here (no PostgreSQL in this session); they run in CI.

## Task status

Task 23. Scheduled #7: product ID and source not confirmed.
- Status: OWNER-ONLY. Not done.
- Note: GitHub issue #7 is closed and its title is "[High] No row-level security and no two-tenant isolation tests", which does not match the Scheduled item. The reference in #181 may point to a different number. Owner to confirm.

Task 24. Resolve 95 main-only commits against the #49 branch.
- Status: evidence present, owner to confirm.
- Evidence: merge commit 2c24f44 (PR #49) is in history. Commit 5a3c9ee records the integration review. The 95-commit count was not recomputed here.

Task 25. Three-way reconcile against merge base and full CI before mainline merge.
- Status: evidence partial, owner to confirm.
- Evidence: latest main runs (d73101f) show success, but they are "Daily host checks" runs, not the full CI workflow. The full CI run for the integration head was not found in this session.

Task 26. PR #84 negative SQL tests for unknown product IDs.
- Status: done in repo.
- Evidence: tests/sql/shared_scheduled_product_registration.sql (rejects unknown product in entitlements, company links and user links). Wired in .github/workflows/ci.yml line 229.

Task 27. PR #84 Scheduled positive and negative SQL registration tests.
- Status: done in repo.
- Evidence: tests/sql/shared_scheduled_product_registration.sql (positive inserts, constraint check) and tests/sql/shared_scheduled_rls.sql. Migration database/migrations/0013_scheduled_product_registration.sql. Wired in ci.yml lines 229 and 232.
- Note: PR #84 reads as closed and not draft on GitHub. Whether it is merged is owner's call.

Task 28. server.mjs keeps both route sets.
- Status: done. Gap closed in this pass.
- Evidence: apps/control-api/src/server.mjs imports and mounts the product registry, config read, feature flags, service decision handler, link keys, and the browser router with canonical company source.
- Added: apps/control-api/test/deploy-contract-route-wiring.test.mjs. One startup test checks that the browser router, service decision route, config read route and access check stay mounted together. A second test checks that those routes return 404 when their settings are off.

Task 29. app.mjs keeps activity logging and the concurrency limiter.
- Status: done.
- Evidence: apps/control-api/test/app.test.mjs (concurrency limit test), apps/control-api/test/access-activity.test.mjs and activity-history.test.mjs. All pass.
- Only change against main: respond and withTimeout moved to shared-helpers.mjs with the same logic.

Task 30. oidc-state-pg.mjs keeps role-scoped transactions.
- Status: done.
- Evidence: apps/control-api/src/oidc-state-pg.mjs still calls withRoleTransaction on every statement. Its only change against main is that digest now comes from shared-helpers.mjs (same SHA-256 hex). Tests: oidc-state-pg.test.mjs, central-oidc-state-pg.test.mjs, role-transaction.test.mjs all pass.

Task 31. Confirm merge-base hunks and test merged server and identity paths.
- Status: tests done, final declaration is owner-only.
- Done here: diffed server.mjs, app.mjs and oidc-state-pg.mjs against origin/main (d73101f). Ran the narrow server, app, OIDC and identity tests listed above. All pass.
- Owner-only: declaring PR #49 safe to merge.

## Owner-only items

- Task 23: confirm Scheduled product ID and source, and which issue number is meant by #7.
- Task 25: confirm the full CI run for the integration head.
- Task 31: decide whether PR #49 is declared safe.
- PR #84: decide whether it leaves draft or is treated as merged (GitHub shows it closed and not draft).

## Not run here

- SQL tests (tests/sql/*.sql) need a PostgreSQL database. CI runs them.
- Full tsc was not run (memory limit on this machine).
