# Shared PostgreSQL acceptance gate

Issue: Central #82 (P0). Related: Central #43, #24, #29, #140; Sorted #26, #15; Skilled #68, #175; Supercharged #51, #124; Scheduled #1.

Status: **BLOCKED**. No staging or disposable-instance evidence is recorded in this repository, so the gate does not pass. Nothing here claims that the shared database is production-ready.

## What the gate is

`tools/shared_postgres_acceptance_gate.mjs` checks evidence records. It does not start PostgreSQL and does not run the product test suites. It fails closed:

- No evidence file, an unreadable file, a missing gate, an unknown gate id, or any record that is not `passed` gives verdict `BLOCKED` and exit code 1.
- Each record must carry a full git commit SHA, the exact command that ran, a passing test count of at least 1, zero failures, the named disposable PostgreSQL environment, and an https link to the CI run or a `sha256:` digest of its log.
- Placeholder text (for example `TBD`, `pending`) is rejected.

Run it with:

    node tools/shared_postgres_acceptance_gate.mjs --evidence <path-to-evidence.json>

Exit 0 means PASS. Any other result means the shared database is not accepted.

Test it with:

    node --test tests/test_shared_postgres_acceptance_gate.mjs

## Evidence file shape

One object keyed by gate id. Keep the file outside the repository or out of git; it must not contain credentials.

    {
      "SPG-01": {
        "status": "passed",
        "commit": "<40-character git SHA>",
        "command": "<exact command that ran>",
        "passed": 12,
        "failed": 0,
        "environment": "<disposable PostgreSQL name and version>",
        "evidence_ref": "https://<CI run URL>"
      }
    }

## Gates

| Gate | What must be proven | Evidence still missing |
|---|---|---|
| SPG-01 | Canonical database version, connection topology, schema and table ownership registry, migration sequence. | Registry is in `database/table-registry.csv`, but there is no recorded run that checks it against each product's live schema. |
| SPG-02 | `company_id` maps to verified memberships only. Tenant IDs are never accepted from the user. Cross-organisation membership tests pass. | Shared core `0001` to `0004` exist. No CI run of the cross-organisation tests against a fresh database is recorded. |
| SPG-03 | Least-privilege role per service, RLS, scoped worker access, and safe cross-product joins or API boundaries. | RLS SQL exists under `tests/sql/`. No per-service role run is recorded. Owner decision needed on role names (DBA). |
| SPG-04 | Fresh bootstrap of all five products, drift and collision detection, rollback and restore rehearsal, cross-tenant negative tests. | Not run. Five-product bootstrap is not yet in `database/migrations`. |
| SPG-05 | Logto PostgreSQL compatibility, version upgrade path, backup and restore. | Live server runs PostgreSQL 13.23, which `docs/UPSTREAM.md` says is not a supported foundation. A supported instance and restore drill are owner or DBA work. |
| SPG-06 | Cross-repository contract matrix with recorded commands, evidence and no failing gaps. | Matrix is held in `docs/release/PRODUCTION_READINESS_MATRIX.md` (issue #142). It is not complete. |

## Owner-only work (agents cannot do these)

- Provision a supported, disposable PostgreSQL instance and give its name and version (DBA).
- Choose the per-service role names and the Logto database separation (DBA, Platform owner).
- Run the restore drill on a real backup and record the run (DBA, Host operator).
- Sign off the five-product table ownership and the canonical company mapping (Platform owner, product owners).
- Decide Sorted's product identity and tenancy direction (#160 item 13).

## Next step for this gate

1. Run the CI jobs above on a disposable instance.
2. Write one evidence record per gate with the real commit, command and run URL.
3. Run the gate script. Only a PASS verdict may be reported as passed. Do not edit the checklist box on GitHub by hand; the coordinator does that.

Decisions recorded 2026-12-09:
- The gate reads evidence files and never reads a database. A passing unit test alone cannot satisfy SPG-04 or SPG-05, because they need a real restore or bootstrap run.
- The gate treats an unknown gate id as a blocker, so a typo cannot hide a missing gate.
