# Wave 2 audit: closed issues with no task checklist (2026-12-09)

Scope: Masterleeaus/Central issues listed in #168. Checked with a closed-issue query on the issues API (no `- [` lines in the body, pull requests excluded). The query returned exactly the 11 issues named in #168: 13, 19, 21, 22, 23, 30, 31, 33, 69, 73, 75.

Method: read each issue body, then checked the claimed work in this repo (branch agent/w2-11, based on main). Narrow tests were run: 89 Python deploy tests (test_preflight, test_operator_env, test_hostnames) and 73 Node tests (logto-membership-cache, oidc-cookie-policy, oidc-callback-contract, env-template, oidc-discovery). Verdicts: Confirmed = claim matches code and a test covers it; Partly = fix present but a gap or an unchecked step remains.

## Results

| Issue | Claim (short) | Evidence | Verdict |
| --- | --- | --- | --- |
| #13 | Logto membership check pages the full member list on every call | `packages/control-plane/src/logto-management.ts` now uses a bounded TTL cache (30 s default, max 5 min, denials not cached). `packages/control-plane/test/logto-membership-cache.test.mjs` includes a 2,400-member test. Passed. | Confirmed |
| #19 | Python bytecode committed | No `.pyc` or `__pycache__` file is tracked now. Untracking commit found in history (not separately checked). `.gitignore` line 8 has `__pycache__/` but no `*.pyc` pattern, so a stray `.pyc` outside a `__pycache__` folder would not be ignored. | Partly: tree is clean, `*.pyc` pattern missing |
| #21 | No deploy artifacts for the live server | `deploy/central.service` (EnvironmentFile, User placeholder), `deploy/outbox-worker.service`, `deploy/env.example`, `deploy/OPERATIONS.md` (secret storage, start/stop/rollback). `apps/control-api/src/server.mjs` handles SIGTERM and SIGINT. PR #48 is merged on GitHub. | Confirmed (CI run of PR #48 not checked) |
| #22 | Staging hostnames do not match the server | `deploy/staging.example.json` uses `auth.titanzero.io`; no `identity.` host remains. `academy` is in `deferred_apps` and is not in `provisioned_hostnames`, so the Academy domain is dropped from this phase. `deploy/tests/test_hostnames.py` covers hostnames. | Confirmed |
| #23 | `preflight.py` fragile and cannot pass here | `deploy/preflight.py`: `--upstream` is an explicit input; checks iterate by key name (`for k in NEEDED`); live app dirs come from config (`live_app_dirs`). `deploy/tests/test_preflight.py` has one test per failure case. Passed. | Confirmed |
| #30 | OIDC endpoints built by appending paths to the issuer | `apps/control-api/src/oidc-login.mjs` reads endpoints from discovery metadata. It requires an exact issuer match, HTTPS, trusted origins, no redirects, a size limit and a timeout. `oidc-discovery.test.mjs` present and passing. | Confirmed |
| #31 | Session cookies not host-only or strict | `apps/control-api/src/oidc-cookie-policy.mjs`: Path=/, Secure, HttpOnly, SameSite Lax or Strict, no Domain, bounded Max-Age, unknown attributes rejected. `oidc-cookie-policy.test.mjs` passing. | Confirmed |
| #33 | Callback path in registration differs from the mounted adapter | `packages/control-plane/src/applications.ts` defines one path contract (`oidcCallbackPath`). `apps/control-api/src/oidc-http-adapter.mjs` and `app-registration-config.mjs` both use it. `apps/control-api/test/oidc-callback-contract.test.mjs` covers exact URI, near-match rejection and per-app isolation. Passed. | Confirmed |
| #69 | PRs #62, #64, #66 green but not on main | Merge commits `48cd2f8` (#62), `06147ca` (#64) and `c3415d7` (#66) are ancestors of main. PRs are closed and merged on GitHub. Not checked: the fresh-build comparison of `packages/control-plane/dist`, and CI on main. | Partly: merges confirmed, dist and CI not verified |
| #73 | Operator config values and preflight check | `deploy/env.example` has the operator block with the owner values as examples and placeholders; `deploy/preflight.py` `OPERATOR_ID_KEYS` check; `deploy/tests/test_operator_env.py` covers each missing and placeholder value. Owner steps are in `deploy/OPERATIONS.md`. Tenant-admin role IDs commit `86349b0` is on main. Passed. | Confirmed |
| #75 | One checked template for every secret and key variable | `deploy/env.example` has a variable table with owner and secret columns. `apps/control-api/test/env-template.test.mjs` parses the table and scans `apps/control-api/src` for `TITAN_*` names. Passed. | Confirmed |

Counts: Confirmed 9. Partly 2 (#19, #69). Not confirmed 0.

## Not verified

- #21: CI result of PR #48 and the live host itself. This is a repo-artifact check only.
- #69: fresh build of `packages/control-plane/dist` compared with the committed copy, and CI on main. A full build was not run (memory limit on this machine).
- #13: the 113-test control-plane suite was not rerun; only the cache test file was run. The load test uses a fake Logto client, not the live Logto API.
- #22: live DNS and the DirectAdmin domain list were not checked.
- #31: browser behaviour in production was not checked.
- #30: a live Logto discovery document was not fetched.
- #75: only the template test was run, not the full control-api suite.
- #19: the commit that untracked the files was not identified.
