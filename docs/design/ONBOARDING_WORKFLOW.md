# Customer onboarding and product provisioning (issue #41)

Status: design note, updated on branch worker/onboarding. Nothing in this note is a claim that the issue is done.

## Summary

The state machine, an owner-proof verifier, HTTP routes and the startup wiring now exist and have tests. The routes are off by default. Set `TITAN_ONBOARDING_ENABLED=1` on Central to mount them; it needs the operator plane, a database and link key sets (`TITAN_LINK_KEYS_FILE` or `TITAN_LINK_KEYS_JSON`), and startup fails if any is missing. No end-to-end run against a real database and Logto has been done.

## Routes (apps/control-api/src/onboarding-http.mjs)

All take a Logto bearer token. The owner is always the token's subject, never a body field.

- `POST /v1/onboarding`: owner starts (or retries) an onboarding.
- `GET /v1/onboarding/{id}`: owner reads progress and per-product results.
- `POST /v1/onboarding/{id}/owner-proof`: owner sends `{"evidence": "..."}`.
- `POST /v1/onboarding/provision`: operator provisions (same request body as start).
- `POST /v1/onboarding/{id}/rollback`: operator rolls back a failed onboarding.

Operator routes need the same operator authority as `/v1/admin`. Errors are fixed codes only. Digests are never returned. The routes share the per-IP rate limit.

## Owner proof (packages/control-plane/src/onboarding-owner-proof.ts)

The owner proves control by sending a product-signed link assertion, checked by the existing LinkAssertionVerifier (no new crypto). Evidence is JSON with exactly `applicationId`, `localUserId`, `localAccountId` and `assertion`. The assertion's subject and organisation must be the onboarding's own. Its nonce is spent, so an assertion works once. The stored digest covers the onboarding, the product's key set, the nonce and the assertion hash.

## Scheduled, Synced and Solo

Scheduled, Synced and Solo are optional products. Each is off unless its origin and audience are both set: `TITAN_SCHEDULED_ORIGIN` and `TITAN_SCHEDULED_AUDIENCE` (validated by `scheduled-settings.mjs`), `TITAN_SYNCED_ORIGIN` and `TITAN_SYNCED_AUDIENCE`, `TITAN_SOLO_ORIGIN` and `TITAN_SOLO_AUDIENCE` (`readOnboardingProductGates` in operator-config.mjs). When off, start and provision refuse it and the provisioner refuses its commands. Migration 0039 lets the database accept `scheduled`; migration 0045 accepts `synced` and `solo` entitlements and links, and migration 0046 accepts them as onboarding products (up to six). Central sign-in (discovery and the selected-company recheck) accepts an active or trialing entitlement for any of the six products, so a company whose only plan is Scheduled, Synced or Solo can sign in.

## Retry cap

A failed onboarding resumes only while every unfinished product has had fewer than 5 attempts (`DEFAULT_MAX_PRODUCT_ATTEMPTS`, option `maxProductAttempts`). At the cap, provision answers 409 `retry_limit` and makes no provisioning call. When a product reaches the cap, and on each refused retry, Central logs `onboarding_stuck_failed` with the onboarding id, company id, and each stuck product's name, attempt count and failure code. The way out is rollback, then a new onboarding once the cause is fixed. There is no backoff and no automatic alert; the log line is what to alert on.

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

1. Done: owner-proof verifier (see above).
2. Done: HTTP routes. There is still no CLI or UI.
3. Done: composition in operator-config.mjs (OnboardingService, Postgres store, TrustedProvisioningService, CentralProvisioner, Logto checks), limited to the command kinds onboarding needs.
4. No product-side reporting. The per-product result is produced by the central provisioner. Nothing lets a product report its own success or failure.
5. Done: owner progress over HTTP (`GET /v1/onboarding/{id}`).
6. Partly done: a retry cap (5 attempts per product) and the `onboarding_stuck_failed` log line. Still missing: backoff, and an alert wired to that log line (an operations task).
7. No end-to-end test. No test runs the full flow from start to provisioned through real routes, with a real database and Logto.
8. Partly done: deploy/GO_LIVE.md "Optional: turn on onboarding" says how to find a stuck onboarding and roll it back. No fuller support runbook.
9. Done: Synced and Solo as onboarding products (migration 0046), gated like Scheduled. Done: sign-in recheck accepts every product's entitlement, matching discovery.
10. Onboarding grants each product an entitlement with no features. The plan (billing) grants the features, including `session:open`; onboarding alone does not open a session.

## Owner decisions needed

These change behaviour. Each one has a default in the code or in this note, so work can continue, but each needs sign-off.

1. Owner proof evidence. What counts as proof that the owner controls the identity: a fresh Logto login, a one-time code sent to a verified address, or an operator check? The code leaves this open. Default in code now: a product-signed link assertion for the owner's own product account, recorded as a digest. A fresh Logto session alone is not accepted.
2. Who can start an onboarding. The operator only, or the customer through self-serve? Default in code: the owner can start and prove, the operator alone can provision and roll back.
3. Products in the first release. Code allows desk, field and academy, and Scheduled, Synced and Solo when each is configured. Confirm which are in scope.
4. Existing account linking. Include it in the first release, or defer? It needs a product-signed assertion from each product. Default in this note: defer, so the first flow creates new accounts only.
5. Rollback policy. Only an operator can roll back, and only once, from failed. Confirm this, and say what happens to a customer who never resolves a failed onboarding. The retry cap (5) is a default; confirm it.
6. Required business fields. Code accepts only the organisation name and the Logto organisation ID. Confirm no other field (for example country or billing contact) is needed now.
7. Audit retention. How long titan.onboarding_events is kept.

## Recorded decisions (date 2026-12-11)

- Onboarding states are taken from the existing code. No new states were invented.
- No new state-machine test was added, because onboarding.test.mjs line 369 already covers the transitions against the migration trigger.
- Owner decisions above are listed with defaults. None has been approved.
