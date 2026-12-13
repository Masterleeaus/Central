# Deployment contract, issue #179, tasks 1 to 11 (2026-12-11)

Issue: Masterleeaus/Central #179 (unified and standalone deployment contract).
Branch: agent/w5-04. Scope: this repository only. No GitHub issue, label, PR or comment was changed.
Nothing was pushed. No server, DNS, live Logto tenant or product repository was touched.

## Result in one view

- Done as contract or templates in this repo: tasks 2, 3, 4, 5, 10 (Central part), 8 (this document).
- Done with evidence, owner review still open: tasks 1, 7, 11.
- Partly done: task 6 (native PostgreSQL runs for the Central chains; five-product suites still missing).
- Not done, owner-only: task 9 (ADR-003 supersede), owner sign-off on task 1, and the product-side work in task 5 and task 6.

## Task status

Task 1. Two-mode contract (unified and standalone).
- Status: done as a draft; owner review still required.
- Evidence: deploy/DEPLOYMENT_CONTRACT.json, sections "modes", "startup_dependencies", "optional_adapters". Tests in deploy/tests/test_deployment_contract.py pass.
- Owner-only: approve the dual-mode decision.

Task 2. Tenant namespace, mapping across modes, safe transitions, revocation.
- Status: contract done (version 0.2.0-draft). Product-side enforcement not verified.
- Evidence: contract sections "tenant_namespace" (mapping_table, transition_rule), "transitions" (standalone-to-unified, unified-to-standalone, each with steps and rollback), "revocation" (membership, entitlement, company link, user link).
- SQL evidence: migrations/0023_central_session_access_revocation.sql triggers. tests/sql/central_session_access_revocation.sql passed on native PostgreSQL 16 (see task 6).
- Open: access-check cache lifetime value (owner); product-side enforcement (other repositories).

Task 3. Portable per-product migrations.
- Status: contract done. Product chains are in other repositories and were not checked.
- Evidence: contract section "migrations" (canonical_chain, legacy_chain, standalone_rule, unified_rule). Runners: tools/migrate_shared.py (canonical) and tools/migrate.py (legacy). Both chains were applied to separate databases, never to one database.
- Finding: the old contract key "central_chain" pointed to migrations/, the legacy chain. ADR-009 and database/README.md name database/migrations/ as the target chain. The key is replaced by two explicit keys.

Task 4. Optional adapters, feature negotiation, degraded mode, startup.
- Status: contract done. Product code is not in this repo.
- Evidence: contract sections "optional_adapters" (two adapters, both optional, each with degraded behaviour), "startup_dependencies" (required list empty), new "feature_negotiation" (baseline capabilities health, version, tenant-link:verify; unknown capability treated as absent).
- Templates: each standalone env template sets TITAN_CENTRAL_ORIGIN empty and the central adapter flag to 0. Tests check this.

Task 5. Packaging and deployment templates (standalone products and unified), with secrets, roles, backups, observability and health checks.
- Status: templates done as placeholders. Not verified by the owning products.
- Evidence: deploy/templates/manifest.json (targets: unified, sorted, scheduled, lms, supercharged). Per product: deploy/templates/<product>.env.example, deploy/templates/<product>.service. Unified: deploy/templates/unified.env.example plus the existing deploy/central.service and deploy/env.example.
- Checks in deploy/tests/test_deployment_templates.py (static): placeholders only, one product prefix per env file, every secret listed in the manifest, no connection string with a password, unit reads only its own env file, unit has SIGTERM shutdown and hardening, no role or database name shared between products, backup retention and restore drill declared, alerts declared.
- Owner-only: confirm variable names, start commands, health paths and role names with each product. Confirm backup policy (see decisions D2 to D4 below).

Task 6. Five standalone clean-install and functional suites, plus unified clean-install and cross-product journey suites, on native PostgreSQL.
- Status: partly done for Central's two chains. Not done for the products.
- Done on a scratch native PostgreSQL 16 cluster on 2026-12-11 (run as an unprivileged user, temporary data directory, not a shared server):
  - Canonical chain: tools/migrate_shared.py applied 13 migrations (0001 to 0013). A second run applied 0.
  - Canonical SQL tests passed: shared_company_core, shared_company_rls (clean install of 0001 and 0002), shared_scheduled_rls, shared_migration_registry, shared_scheduled_product_registration.
  - Legacy chain: tools/migrate.py applied 34 files (0001 to 0028 and 0030 to 0035; 0029 retired). The CI role titan_central_app was created first, as CI does. A second run applied 0.
  - Legacy SQL tests passed: rls_two_tenant, central_session_access_revocation, session_revocation_rls, outbox (after the same trusted-role grant that CI uses).
- Not done: the five standalone clean-install suites and the unified cross-product journey suite. They are not in this repository. Owner or product CI must run them.

Task 7. Inventory of open PRs mapped to the contract.
- Status: done for Central. Other repositories not checked (see below).
- Central open PRs on 2026-12-11:
  - #191 (draft, "integrate agent team work"): 216 files. It adds deploy/DEPLOYMENT_CONTRACT.json, deploy tests, migrations 0031 to 0035, and tools for shared Postgres acceptance. This branch already contains that content. Mapping: deploy contract, migration chain. Overlaps this work on deploy/DEPLOYMENT_CONTRACT.json.
  - #190: adds POST /api/tzfd/pair and migrations/0031_tzfd_pairing.sql. Collision: #191 adds migrations/0031_front_desk_sites.sql. Two different files share number 0031 in the legacy chain. Do not merge either without a renumbering decision (owner).
  - #172: checklist closure rule. One file. No deployment overlap.
- Merged: #46 and #49 (both merged into main). Their migrations are the two chains in task 11.
- Other repositories (Sorted, Supercharged, Skilled, Scheduled): this session cannot read them (GitHub access not enabled for three of them; Supercharged returned 65 open PRs). The overlap list in docs/integration/FIVE_PRODUCT_PR_RECONCILIATION_2026-11-15.md is a snapshot from 2026-11-15 and was not re-checked.

Task 8. Source-backed capability matrix, unresolved blockers, test evidence.
- Status: done in this document.
- Capability matrix (what the repo proves):
  - Central product registry: 4 products plus central, product ids match (deploy/tests/test_deployment_contract.py).
  - Central access revocation SQL: migration 0023 and its SQL test (passed natively).
  - Canonical chain: 10 tables, registry matches (tests/test_table_registry.py, passed).
  - Legacy chain: 30 titan tables plus the runner ledger, now registered (tests/test_table_registry_legacy.py, passed).
  - Native PostgreSQL: canonical and legacy chains applied, re-run idempotent, SQL tests passed (see task 6).
  - Templates: 4 standalone products and unified, placeholders only (deploy/tests/test_deployment_templates.py, passed).
- Unresolved blockers (from the contract, updated):
  - Dual-mode decision not signed off by the owner.
  - ADR-003 is internally mixed and needs a superseding decision (task 9).
  - Scheduled product id and source not confirmed (owner, Scheduled #1 and #7). The canonical application_company_links and entitlements checks now include scheduled on native PostgreSQL. The user-link check includes scheduled too.
  - Legacy titan.identities.state and canonical titan.identities.status not reconciled (task 11).
  - Overlapping migration numbers (0031 in #190 and #191, plus the two chains).
  - No five-product clean-install or cross-product suite.
- Test evidence (this session): deploy tests 202 run, OK. Registry and chain tests (tests/test_table_registry*.py, tests/test_migration_chains.py, tests/test_migrate_shared.py, tests/test_migration_gap_allowlist.py) 24 plus 6 run, OK. Native SQL tests: all listed in task 6, exit 0.

Task 9. Replace or supersede ADR-003 with a reviewed dual-mode decision.
- Status: not done. Owner-only.
- Why: the decision is for the owner. This session did not edit TITAN_ARCHITECTURE_DECISIONS.md.
- Facts for the review: ADR-003 first clause targets one shared database. Its later clause keeps separate application databases until cutover. docs/UPSTREAM.md and deploy/env.example cite ADR-003 for separate databases. ADR-009 requires one physical database.
- Claim to avoid: that current main already uses one database. The native test runs were scratch clusters only.

Task 10. Registry expanded to all actual product tables, with owner and migration path.
- Status: Central part done. Other products not in this repo.
- Evidence: database/table-registry-legacy.csv (31 rows: 30 legacy tables and the runner ledger). Each row has owner Central, scope (organisation, unkeyed or runner-ledger), tenant key, source file and status legacy-active. Row count and names were taken from the native legacy database catalog and checked against migrations/ CREATE TABLE statements.
- Why a second file: tests/test_table_registry.py requires the canonical registry to equal the canonical chain exactly. Mixing the legacy chain into it would break that rule.
- Open: Sorted, Supercharged, Scheduled and Skilled table lists are not in this repo. Owner or product repos must add them.
- Finding: 30 legacy tables, none with company_id. 19 use organisation_id, 11 have no tenant key. docs/audits/2026-12-10-table-inventory.md said 29. The native catalog count is 30; the difference is noted, not resolved.

Task 11. Reconcile PR #46 and #49 migrations; confirm runner, version, rollback and RLS tests.
- Status: evidence gathered. Reconciliation decision is owner-only.
- Facts: PR #46 and PR #49 are both merged into main (checked through the REST API).
- Runners: tools/migrate.py and tools/migrate_shared.py. Both re-run with "applied 0" on native PostgreSQL.
- Versions: canonical 0001 to 0013. Legacy 0001 to 0028, 0030 to 0035. 0029 is retired (docs/audits/2026-12-10-migration-gaps.md).
- Rollback: neither chain has down migrations. Rollback is a verified backup restore or a forward repair, as in deploy/OPERATIONS.md. Not tested here.
- RLS: listed tests passed on native PostgreSQL (task 6).
- Owner-only:
  - Choose the authoritative chain or the migration to the single chain (ADR-008 and ADR-009 say one ordered chain).
  - Fix the 0031 collision between #190 and #191.
  - Reconcile the identity column contracts (state versus status).
  - Decide whether a ledger repair is needed in any shared environment where version 29 was recorded.

## Decisions made without asking (please review)

- D1, 2026-12-11: Legacy registry goes in a separate CSV, not the canonical one. Reason: the existing test requires exact equality with the canonical chain.
- D2, 2026-12-11: Backup default for each standalone product: daily custom-format dump, 14 days kept, monthly restore drill, alert when the newest backup is older than 26 hours.
- D3, 2026-12-11: Role names titan_<product>_app, _migrator, _backup. Assumed, not verified by the product.
- D4, 2026-12-11: Health paths /healthz (liveness) and /readyz (readiness). Assumed, not verified by the product.
- D5, 2026-12-11: Feature negotiation: major versions must match for a capability to be used; unknown capabilities are treated as absent.
- D6, 2026-12-11: Contract bumped to 0.2.0-draft. Still marked draft.
- D7, 2026-12-11: Access-check cache lifetime left unset (owner value).
- D8, 2026-12-11: ADR-003 not edited. The contract's ADR-003 blocker text was corrected to match the file.

## Owner-only items (not done here)

1. Sign off the dual-mode decision (task 1).
2. Write and approve the superseding ADR for ADR-003 (task 9).
3. Set the access-check cache lifetime (task 2).
4. Confirm product variable names, start commands, health paths and role names (task 5).
5. Confirm or change backup defaults D2 to D4 (task 5).
6. Run five standalone clean-install suites and the unified cross-product journey suite on native PostgreSQL, in product repos or CI (task 6).
7. Reconcile the two migration chains, the 0031 collision and the identity column contract (task 11).
8. Add Sorted, Supercharged, Scheduled and Skilled tables to a registry (task 10).

## Commands run and results

- python3 -m unittest discover -s deploy/tests -p 'test_*.py': 202 tests, OK.
- python3 -m unittest discover -s tests -p 'test_table_registry*.py': 17 tests, OK.
- python3 -m unittest tests/test_migration_chains.py tests/test_table_registry.py tests/test_table_registry_inventory.py tests/test_migrate_shared.py tests/test_migration_gap_allowlist.py: 24 tests, OK (run before the new files).
- python3 -m unittest tests/test_table_registry_legacy.py: 6 tests, OK.
- Native PostgreSQL 16 scratch cluster, temporary directory, stopped afterwards: migrate_shared.py, migrate.py (both twice), and the listed SQL tests, all exit 0.
