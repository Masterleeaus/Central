# Staging and production go/no-go checklist

Issue: Central #160 (P0 release). Owns the cross-product acceptance. Product work stays in the owning repository.

Status: **OPEN.** Every box is unticked. A box is ticked only when the linked evidence exists and was checked. This document does not imply that any deployment has happened or is approved.

Rule: a release is blocked while any box is unticked, any capability is claimed without a test, or any cross-company access or dual booking write is found.

Owner-only items are marked **[owner]**. An agent cannot complete them from the repositories.

## Passes

- [ ] **1. Ownership and contract matrix.** Evidence: a published matrix listing Central (identity, entitlements, migrations), Scheduled (bookings), Sorted (jobs, quotes, invoices), Skilled (courses, competencies), Supercharged (communications, AI, agents) and Front Desk (standalone booking and integrated interface). It also maps the six public brands (Supercharged, Sorted, Skilled, Synced, Scheduled, Solo) to backend authority or experience surface. Current state: `docs/release/PRODUCTION_READINESS_MATRIX.md` covers the five backend products and maps the six brands (section "Brand map"). Synced and Solo authority, and the Skilled, Scheduled, Synced and Solo hosts, are TO DECIDE (owner). The cross-repo ownership matrix is not complete.
  Automated evidence: `docs/release/PRODUCTION_READINESS_MATRIX.md`, checked by `tests/test_release_docs.mjs`. Covers the five backend products only. Brand mapping: none yet.
- [ ] **2. One physical PostgreSQL database.** Evidence: a live schema reconciliation per product, plus the gate `tools/shared_postgres_acceptance_gate.mjs` passing with SPG-01 to SPG-03. Blocked by no supported disposable instance. **[owner]** DBA.
  Automated evidence: `tools/shared_postgres_acceptance_gate.mjs`, tested by `tests/test_shared_postgres_acceptance_gate.mjs`. The live run against a disposable instance is owner-only.
- [ ] **3. Bootstrap, upgrade, drift, rollback and backup/restore.** Evidence: CI logs from a fresh bootstrap of all five products, a drift run, a rollback rehearsal and a restore from a real backup, each linked with commit and run ID. Gate SPG-04 and SPG-05. Not run. **[owner]** DBA, Host operator.
  Automated evidence: `tests/test_migrate.py` and `tests/test_migrate_shared.py` cover migration paths. Fresh bootstrap, drift, rollback and restore logs are owner-only.
- [ ] **4. Central OIDC for all five products.** Evidence: sign-in, PKCE, audience check, company selection, membership and role enforcement, global logout, revocation, and company switch, run against a real Logto staging tenant. Blocked: `real_logto_verified` is `false` in `deploy/staging.example.json`. **[owner]** Logto admin.
  Automated evidence: `tests/test_verify_logto_pin.py` and `tests/test_verify_logto_source.py` cover the Logto pin only. The sign-in flow on a real tenant is owner-only.
- [ ] **5. Plan and entitlement denial at the server.** Evidence: test runs showing denial on expired, revoked, missing and unavailable plan state, and free features still working. No staging run is recorded.
  Automated evidence: none yet.
- [ ] **6. Front Desk pairing.** Evidence: a consent-based pairing to a verified Central company, and Assistant and Agent Team calls that use the signed `tzfd-ai/1` contract. Not run. Product work in Supercharged and Front Desk.
  Automated evidence: none yet.
- [ ] **7. Front Desk connector.** Evidence: hosted endpoint test covering nonce and replay, payload limits, tenant binding, provider outage fallback and cancellation downgrade. Local booking still works and no second Pro plugin is installed. Not run.
  Automated evidence: none yet.
- [ ] **8. Supercharged Assistant and Agent Team handlers.** Evidence: real handler runs for approval, stop and receipt controls, and company isolation. Tracked in Supercharged #489. Not run.
  Automated evidence: none yet.
- [ ] **9. Generic connectors.** Evidence: per-company credentials, declared scopes, health and failure handling, and proof that connectors cannot bypass Central or product authority. Tracked in Supercharged #476 and #477. Not run.
  Automated evidence: none yet.
- [ ] **10. Scheduled is the only booking writer.** Evidence: availability, holds, booking commit, change and callback tests on the shared company identity and PostgreSQL contract. Not run. Product work in Scheduled.
  Automated evidence: `tests/conformance/scheduled/booking-conformance.test.mjs` covers booking created, cancelled and rescheduled events, duplicates and tenant mismatch. Availability and holds are not covered.
- [ ] **11. Booking to job lifecycle.** Evidence: Scheduled booking event to Sorted job and dispatch, then completion evidence, then invoice and payment record. Replay, retry and duplicate events must be idempotent. Not run.
  Automated evidence: none yet.
- [ ] **12. Skilled competency gate.** Evidence: approved or expiring competency events affect Sorted and Scheduled eligibility only after assessor evidence and a versioned, company-scoped contract check. Not run.
  Automated evidence: none yet.
- [ ] **13. Sorted identity and tenancy decision.** Evidence: README, canonical docs, Central ADR-009 and Central #26 and #29 agree; a migration decision for Dovetails and Titan Go data is recorded. **[owner]** Platform owner. Decision not made.
  Automated evidence: owner-only.
- [ ] **14. Positive and adversarial integration tests.** Evidence: test run covering two-company isolation, wrong tenant, missing scope, stale session, revoked plan, replay, duplicate event, denied approval, provider outage, retry and standalone mode. Not run.
  Automated evidence: `tests/conformance/scheduled/booking-conformance.test.mjs` covers part of this (duplicates and tenant mismatch). Other scenarios: none yet.
- [ ] **15. Privacy, consent, retention and cost.** Evidence: deletion and export, retention rules, AI and SMS or voice usage display, audit receipts, and support escalation tested across the journey. Retention decisions are owner items (see `docs/integration/READINESS.md` R-19). **[owner]** Legal and privacy reviewer.
  Automated evidence: `tests/test_retention_purge.py` covers the purge job only (export before delete, dry run). Consent, AI and SMS usage display, and the retention decisions are owner-only.
- [ ] **16. Website and README accuracy.** Evidence: each catalogue entry marked planned, tested, hosted or deployed, matching a recorded test. Not checked.
  Automated evidence: `tests/docs-links.test.mjs` checks links only. Catalogue status against recorded tests: none yet.
- [ ] **17. CI and contract suites.** Evidence: green CI runs against disposable PostgreSQL and test providers, with commit, run link and environment for each gate. Partly available: `npm test` in this repository. Cross-repo runs not recorded.
  Automated evidence: `package.json` (script `test`, and `test:conformance`). Cross-repo runs: none yet.
- [ ] **18. Staging rehearsal and go/no-go record.** Evidence: staging rehearsal log, migration and rollback plan, observability and incident owners, dated go/no-go decision signed by the platform owner. **[owner]** Platform owner. Not started.
  Automated evidence: owner-only.

## Current result

No go decision. Items 2, 3, 4, 13, 15 and 18 need owner action first. Items 6 to 12 need work in the owning repositories.

## How to tick a box

1. Link the evidence next to the item (commit, command, run URL, environment).
2. Confirm the evidence passes its own gate or test.
3. Tick the box in a commit that refers to this file. The coordinator updates the GitHub issue.
