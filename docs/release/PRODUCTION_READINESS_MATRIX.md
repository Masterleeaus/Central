# Production operations and release readiness matrix

Issue: Central #142 (P1). Related: Central #74, #82, #83, #95, #103, #105, #106, #140.

Release status: **NOT READY.** Source inclusion is not production readiness. No staged end-to-end run, backup restore, or live Logto check is recorded for any app. The release gates are in `docs/release/SHARED_POSTGRES_ACCEPTANCE_GATE.md` (#82) and `docs/release/STAGING_GO_NO_GO_CHECKLIST.md` (#160).

## Matrix

Values: `yes`, `partial`, `no`. Tested is `yes` only with a recorded command or run link in the Evidence column.

## Matrix table

| App | Implemented | Connected | Tested | Blocked by | Evidence |
|---|---|---|---|---|---|
| Central | partial | no | partial | Live Logto (R-07), supported PostgreSQL (R-09), owner keys | Unit tests exist in `apps/control-api` and `packages/config-engine`. No staged run recorded. |
| Scheduled | partial | no | no | Product id decision (R-27), Logto application (R-03) | Conformance tests in `tests/conformance/scheduled`. Not run against a shared database. |
| Sorted | no | no | no | Identity and tenancy decision (#160 item 13), Logto application (R-02), link signing (R-25) | None. Product repository work. |
| Skilled | no | no | no | Logto application (R-02), link key `skilled-key-2026` (R-23), link signing (R-25) | None. Product repository work. |
| Supercharged | no | no | no | Logto application (R-02), Assistant and Agent handlers (Supercharged #489) | None. Product repository work. |

## Task status for issue #142

| Task | State | Blocked by |
|---|---|---|
| One integrated deployment topology, hostnames, TLS, secret stores, credentials, schema and role separation, queues, release order | Not done. Partly in `docs/INTERSERVER_RELEASE_ARCHITECTURE.md` and `deploy/`. | Owner: DNS, TLS, secret store (R-10, R-11, R-18). |
| Health and readiness probes, versioned contract negotiation, verified Scheduled origin | Not done for the five apps. | Product repositories. Scheduled origin is owner input (R-27). |
| Disposable one-database install and smoke suites for all products | Not run. | Supported PostgreSQL (R-09); owner. |
| Three cross-product journeys | Not run. | Depends on the apps above being connected. |
| Security, backup and restore, two-company RLS, failure injection, revocation, webhooks, queue replay, drift, load and observability gates | Not run. Only `tests/sql` RLS scripts and the #82 gate script exist. | Owner: restore drill (R-20). |
| Release matrix per app with exact commands and failures | This document. Updated 2026-12-09. | Evidence for each row. |

## Commands for the evidence column

- Central unit tests: `npm test` at the repository root (runs the build first; see `package.json`).
- Shared PostgreSQL gate: `node tools/shared_postgres_acceptance_gate.mjs --evidence <file>`, which is BLOCKED without evidence.
- Matrix checker: `node --test tests/test_release_docs.mjs`.

## Owner-only items

These need a person with the access. An agent cannot complete them from the repositories:

- Logto tenant and applications, and the M2M client (R-03 to R-07).
- DNS, TLS and the secret store (R-18 and the deployment topology row).
- Supported PostgreSQL instance and restore drill (R-09, R-20).
- Release sign-off and go/no-go decision (#160 item 18).
