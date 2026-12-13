# Production operations and release readiness matrix

Issue: Central #142 (P1). Related: Central #74, #82, #83, #95, #103, #105, #106, #140.

Release status: **NOT READY.** Source inclusion is not production readiness. No staged end-to-end run, backup restore, or live Logto check is recorded for any app. The release gates are in `docs/release/SHARED_POSTGRES_ACCEPTANCE_GATE.md` (#82) and `docs/release/STAGING_GO_NO_GO_CHECKLIST.md` (#160).

## Matrix

Values: `yes`, `partial`, `no`. Tested is `yes` only with a recorded command or run link in the Evidence column.

## Matrix table

| App | Implemented | Connected | Tested | Blocked by | Evidence |
|---|---|---|---|---|---|
| Central | partial | no | partial | Live Logto (R-07), supported PostgreSQL (R-09), owner keys | Unit tests exist in `apps/control-api` and `packages/config-engine`. No staged run recorded. |
| Scheduled | partial | no | no | Logto application (R-03): setup tool built (#192/#201); run on server; connected only after `deploy/GO_LIVE.md` step 8 | Central sign-in merged in Scheduled #86. Conformance tests in `tests/conformance/scheduled`. Not run against a shared database. |
| Sorted | partial | no | no | Identity and tenancy decision (#160 item 13), Logto application (R-02): setup tool built (#192/#201); run on server, link signing (R-25); connected only after `deploy/GO_LIVE.md` step 8 | Central sign-in merged in Sorted #141. No Sorted code in this repo. |
| Skilled | partial | no | no | Logto application (R-02): setup tool built (#192/#201); run on server, link key `skilled-key-2026` (R-23), link signing (R-25); connected only after `deploy/GO_LIVE.md` step 8 | Central sign-in merged in Skilled #359 and #360. No Skilled code in this repo. |
| Supercharged | no | no | no | Logto application (R-02): setup tool built (#192/#201); run on server, Assistant and Agent handlers (Supercharged #489) | no code in this repo |
| Synced | no | no | no | Product not built or deployed; Logto setup run (`deploy/GO_LIVE.md`) | Registered in Central (`tests/product-integration-consistency.test.mjs`). No product code in this repo. |
| Solo | no | no | no | Product not built or deployed; Logto setup run (`deploy/GO_LIVE.md`) | Registered in Central (`tests/product-integration-consistency.test.mjs`). No product code in this repo. |

## Front Desk (WordPress plugin)

Front Desk is the one WordPress plugin, not a backend app, so it has its own row. Same values as above.

| App | Implemented | Connected | Tested | Blocked by | Evidence |
|---|---|---|---|---|---|
| Front Desk | partial | no | partial | Pairing is off until `TITAN_FRONT_DESK_PAIRING_ENABLED=1` on the server; no route or screen to mint a pairing code yet (`docs/integration/FRONT_DESK_COMPANY_IDENTITY_MAPPING.md` section 9); plugin contract alignment (#189) | Plugin side in Front Desk #544. Central pairing and plan levels from Central PRs #196 and #201, unit tests `apps/control-api/test/front-desk-pairing.test.mjs` and `apps/control-api/test/front-desk-plan-levels.test.mjs`. No live pairing recorded. |

## Brand map (issue #160 task 1)

The six public At.Work brands, mapped to what backs them. Names come from `README.md`, `docs/CONNECT_YOUR_APPS.md`,
`docs/INTERSERVER_RELEASE_ARCHITECTURE.md` and `deploy/hostnames.json`. A value no repository document settles is
marked TO DECIDE. The Synced and Solo app hosts are reversible defaults chosen before go-live (2026-12-13), marked
`decided_by: worker` in `deploy/hostnames.json`; the owner can change them.

| Brand | Public site | App host | Backend product id (legacy id) | Backend authority or experience surface | Plugin app upgrade |
|---|---|---|---|---|---|
| Supercharged | superchargedat.work | app.superchargedat.work | supercharged (desk) | Backend authority: communications, AI and agent execution | yes |
| Sorted | sortedat.work | app.sortedat.work | sorted (field) | Backend authority: jobs, quotes and invoices | yes |
| Skilled | skilledat.work | app.skilledat.work | lms (academy) | Backend authority: courses and verified competencies | yes |
| Synced | TO DECIDE | app.syncedat.work | synced (none) | Backend authority: the Synced product, registered in Central with its own id. What it backs is for the owner to confirm (an older note names a Synced mode inside Supercharged, Supercharged #48). | no |
| Scheduled | scheduledat.work | app.scheduledat.work | scheduled (none) | Backend authority: bookings and calendar | yes |
| Solo | TO DECIDE | app.soloat.work | solo (none) | Backend authority: the Solo product, registered in Central with its own id. What it backs is for the owner to confirm. | no |

How the brands differ from the other two groups:

- **Seven backend products:** Central, Scheduled, Sorted, Skilled (product id lms), Supercharged, Synced and Solo. Central
  is the identity, company and migration authority and is not an At.Work brand. Synced and Solo are registered in Central
  (sign-in, plans, launcher, revocation) but their products are not built or deployed yet.
- **Four plugin app upgrades:** Supercharged, Scheduled, Sorted and Skilled. They are four of the six optional upgrades in
  the one Front Desk plugin; the other two, Assistant and Agent Team, are hosted service upgrades, not apps
  (`docs/CORE7_ISSUE_ARCHITECTURE_TRIAGE_2026-11-15.md`).

## Task status for issue #142

| Task | State | Blocked by |
|---|---|---|
| One integrated deployment topology, hostnames, TLS, secret stores, credentials, schema and role separation, queues, release order | Not done. Partly in `docs/INTERSERVER_RELEASE_ARCHITECTURE.md` and `deploy/`. | Owner: DNS, TLS, secret store (R-10, R-11, R-18). |
| Health and readiness probes, versioned contract negotiation, verified Scheduled origin | Not done for the five apps. | Product repositories. Scheduled origin is owner input (R-27). |
| Disposable one-database install and smoke suites for all products | Not run. | Supported PostgreSQL (R-09); owner. |
| Three cross-product journeys | Not run. | Depends on the apps above being connected. |
| Security, backup and restore, two-company RLS, failure injection, revocation, webhooks, queue replay, drift, load and observability gates | Not run. Only `tests/sql` RLS scripts and the #82 gate script exist. | Owner: restore drill (R-20). |
| Release matrix per app with exact commands and failures | This document. Updated 2026-12-13. | Evidence for each row. |

## Commands for the evidence column

- Central unit tests: `npm test` at the repository root (runs the build first; see `package.json`).
- Shared PostgreSQL gate: `node tools/shared_postgres_acceptance_gate.mjs --evidence <file>`, which is BLOCKED without evidence.
- Matrix checker: `node --test tests/test_release_docs.mjs`.

## Owner-only items

These need a person with the access. An agent cannot complete them from the repositories:

- Logto tenant and applications, and the M2M client (R-03 to R-07). The setup tool that creates the applications is built (#192/#201); it has to be run on the server (`deploy/GO_LIVE.md` steps 1 to 4).
- DNS, TLS and the secret store (R-18 and the deployment topology row).
- Supported PostgreSQL instance and restore drill (R-09, R-20).
- Release sign-off and go/no-go decision (#160 item 18).
