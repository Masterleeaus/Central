# Customer onboarding and product provisioning (issue #41)

Status: design note from a code read on branch agent/w5-15. No code was changed. Nothing in this note is a claim that the issue is done.

## Summary

The core state machine exists and has tests. It is not reachable by anyone yet. There is no HTTP route, no CLI, no UI, no production owner-proof verifier, and no code that wires the onboarding service to the real provisioning stack at startup. The issue's acceptance criteria are therefore met at the service and database level only, and not end to end.

## Steps (as designed in code)

1. Operator or owner starts an onboarding. The request carries an idempotency key, a Logto organisation ID, an organisation name, and the list of products (desk, field, academy). Optional existing accounts can be supplied, each with a product-signed assertion. There is no email field, and the request is refused if one is supplied.
2. The owner proves control of their identity. The owner's Logto subject is taken from the authenticated principal. An owner-proof verifier returns a digest of the evidence, and the digest is stored. The onboarding moves from pending to verified.
3. The operator provisions. Core records are created first: organisation, identity, membership. Then one entitlement per selected product. Then an account link for any existing account, which needs the product-signed assertion. Every write goes through the trusted provisioning port, which checks operator authority, Logto, and writes the audit record.
4. Each product reports a result: succeeded, or failed with one of four structured codes (not_authorised, conflict, account_link_review, provisioning_unavailable). Free text is never stored.
5. If every product succeeded and the owner membership and organisation exist, the onboarding moves to provisioned, which is terminal. Otherwise it moves to failed with a core or product failure code.
6. A failed onboarding can be resumed. It moves back to verified, and products that already succeeded are not granted again. The request must be sent again and its digest must match.
7. A failed onboarding can be rolled back once, but only after every grant and link it made has been revoked. A rolled-back onboarding cannot resume.

## States

Four states, defined in packages/control-plane/src/onboarding.ts (ONBOARDING_STATES):

- pending: created, owner not yet proven.
- verified: owner proof recorded. Provisioning may run.
- provisioned: every selected product succeeded. Terminal.
- failed: a core or product step failed. Can resume to verified, or be rolled back once.

Allowed moves: pending to verified or failed; verified to provisioned or failed; failed to verified; provisioned to nothing. A rolled-back flag is a separate marker on a failed onboarding, not a fifth state.

## Code that exists

Control plane, state and service:
- packages/control-plane/src/onboarding.ts. State machine, service (start, proveOwner, provision, rollback, progressForOwner, progressForOrganisation), derived IDs for idempotency, structured failure codes, tenant checks.
- packages/control-plane/src/onboarding-pg.ts. Postgres store (PostgresOnboardingStore).
- packages/control-plane/src/index.ts. Re-exports both modules. This is the only wiring.
- migrations/0017_customer_onboarding.sql. Tables titan.onboardings, titan.onboarding_product_results, titan.onboarding_events. Trigger titan.onboarding_before_update is the state authority. Row-level security by organisation. Append-only audit trigger.

Provisioning used by onboarding:
- packages/control-plane/src/provisioning.ts. CentralProvisioner and the command kinds (identity, organisation, membership, entitlement, link, link_relink, and the update and revoke kinds).
- packages/control-plane/src/trusted-provisioning.ts. TrustedProvisioningService, the only mutation path for access.
- apps/control-api/src/product-link-workflow.mjs and product-link-assertion-check.mjs. Product-signed link assertion checks (issue #37).

Tests (all passing on the existing build, see below):
- packages/control-plane/test/onboarding.test.mjs. 17 tests. Covers idempotent start, key reuse refused, duplicate prevention, owner proof required, no email matching, resume without re-granting, structured failures, rollback, tenant isolation, trusted-path only. Includes a state-machine test (line 369) that checks the code's transitions match the migration trigger exactly.
- apps/control-api/test/onboarding-postgres.test.mjs. Postgres store test. Skipped without a database.

Run result: `node --test packages/control-plane/test/onboarding.test.mjs` gives 17 of 17 passing. This runs against the existing packages/control-plane/dist build. I did not rebuild dist, because the package test script runs a full build.

Lower-level provisioning in apps/control-api/src (admin.mjs, operator-config.mjs, support.mjs and others) matches the word "provision" but has no onboarding route.

## What is missing

1. No production owner-proof verifier. The only implementations are test stubs (`verify: async () => undefined`). Without one, proveOwner always fails, so no onboarding can reach verified.
2. No API surface. No route in apps/control-api/src, no CLI, no UI calls start, proveOwner, provision, rollback or progress.
3. No composition. Nothing builds OnboardingService with the real TrustedProvisioningService, CentralProvisioner, Logto checks and Postgres store.
4. No product-side reporting. The per-product result is produced by the central provisioner. Nothing lets a product report its own success or failure.
5. No owner-facing progress view over HTTP. progressForOwner exists in the service only.
6. No retry policy beyond manual resume. No limit on attempts, no backoff, no alert on a stuck failed onboarding.
7. No end-to-end test. No test runs the full flow from start to provisioned through real routes, with a real database and Logto.
8. No support or operator process for rollback in the runbook.

## Owner decisions needed

These change behaviour. Each one has a default in the code or in this note, so work can continue, but each needs sign-off.

1. Owner proof evidence. What counts as proof that the owner controls the identity: a fresh Logto login, a one-time code sent to a verified address, or an operator check? The code leaves this open. Default in this note: a fresh authenticated Logto session, recorded as a digest.
2. Who can start an onboarding. The operator only, or the customer through self-serve? Default in code: the owner can start and prove, the operator alone can provision and roll back.
3. Products in the first release. Code allows desk, field and academy. Confirm all three are in scope for the first release.
4. Existing account linking. Include it in the first release, or defer? It needs a product-signed assertion from each product. Default in this note: defer, so the first flow creates new accounts only.
5. Rollback policy. Only an operator can roll back, and only once, from failed. Confirm this, and say what happens to a customer who never resolves a failed onboarding.
6. Required business fields. Code accepts only the organisation name and the Logto organisation ID. Confirm no other field (for example country or billing contact) is needed now.
7. Audit retention. How long titan.onboarding_events is kept.

## Recorded decisions (date 2026-12-11)

- Onboarding states are taken from the existing code. No new states were invented.
- No new state-machine test was added, because onboarding.test.mjs line 369 already covers the transitions against the migration trigger.
- Owner decisions above are listed with defaults. None has been approved.
