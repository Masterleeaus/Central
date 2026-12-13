# Security review: round 3 code (2026-12-10)

Scope (apps/control-api/src):
- front-desk-pairing.mjs and front-desk-pairing-pg.mjs
- privacy-ledger.mjs
- session-revocation-receiver.mjs and session-security.mjs
- admin.mjs, support.mjs and the support config in operator-config.mjs
- smart-task-orchestration.mjs
- supercharged-session-adapter.mjs (not mounted by server.mjs)

Checks run for each file: missing auth or origin checks, secrets or codes in logs or responses, timing-unsafe comparisons, unbounded input, SQL built by string concatenation, missing tenant scoping.

Result: no SQL built from user input (all values are bound parameters; the only interpolated values are numeric placeholders). Secret comparisons use timingSafeEqual with a length check first. Pairing codes and site secrets are never logged or returned. Support and admin routes check bearer token, then role, then grant or tenant before any read.

## Fixed in this commit

Each fix has a test that failed before the change and passes after.

1. High: cross-tenant replay in smart-task-orchestration.mjs (run, around lines 97-112). The idempotency lookup ran before the organisation check, so a caller in one organisation who knew another organisation's task id and idempotency key got that task's stored result back. The replay key now includes the organisation id. The orchestrator is closed by default (feature gate), so no live exposure is known. Test: "an idempotency key from one organisation never replays another organisation's result".

2. Low: inherited object keys in privacy-ledger.mjs (lines 77, 94, 119). A provider named "constructor" or "__proto__" threw a TypeError on grant. A subrequest named "toString" was accepted and written to the ledger. Both now use own-property checks. Tests: two new cases in privacy-ledger.test.mjs.

3. Low: inherited object key in session-revocation-receiver.mjs (line 22). A product named "constructor" built a receiver with a function as its application id. It is now refused at construction. Test: added to session-revocation-receiver.test.mjs.

4. Low: admin.mjs tenant route (line 139). An envelope with no command object threw a TypeError and fell through to a generic 503. It now answers 400 invalid_command. Test: added to admin.test.mjs.

5. Low: admin.mjs error logging (lines 149, 186, 205). Raw error objects were passed to the logger, so database error details could reach logs. Only the error class is logged now, as the other admin log lines already do. Test: added to admin.test.mjs (asserts no error detail reaches the logger).

Test results (narrow runs only, no full suite, no full tsc):
- Module test files for admin, support, front-desk, privacy, smart-task, session, metrics, config-admin, link-review, tenant-admin, operator and product-registry: 319 tests, 315 pass, 0 fail, 4 skipped. The skipped tests were already skipped before this change.
- Before the fixes, the new tests failed (1 each in smart-task, privacy (2), revocation receiver, admin (2)).

## Needs a decision (no code changed)

1. admin.mjs line 145. The tenant route passes operatorAuthorityVerified: true for any verified bearer token. The real check is left to the tenant authoriser inside provisionTenant (operator-config.mjs, createTenantProvisioning). That check is believed to be the only gate, but the flag name says the opposite. Decide: rename the flag, or add a test that proves a non-admin token is refused by the authoriser.

2. front-desk-pairing.mjs lines 52-59. The x-tzfd-* headers get freshness and format checks only. They are not signed. FRONT_DESK_PAIRING.md says the signed headers are "not built here". The pairing code is the only credential on the pair route, and TLS is the only protection for the headers. Decide: build the HMAC headers before the plugin ships, or accept TLS as the control.

3. front-desk-pairing.mjs lines 96 and 131. The per-site rate limit runs before authentication. Anyone who knows a site id can use up its 60 requests per minute and block the real site. Decide: key the limit by client address and site together, or count only requests that pass the secret check.

4. smart-task-orchestration.mjs lines 142-145. The create command checks for a duplicate task id across all organisations, so a caller can tell that another company's task id exists (it gets duplicate_task). Decide: scope task ids by organisation, or accept the signal.

5. smart-task-orchestration.mjs lines 175-182. The module checks only that the approver differs from the requester. It has no role check. Decide: which roles may approve, and whether the caller or the module enforces it.

6. support.mjs lines 63-88. Support grants last up to 15 minutes, can be used any number of times in that window, and cannot be revoked early (the jti is never recorded). Authority is re-checked on each read, so removing the role stops access at once. Decide: accept this (documented in the file header), or record used jti values.

7. support.mjs line 38 and rate-limit.mjs. The support rate limit is in-process and its values are marked "owner decision pending". The reverse proxy must enforce the same limit in production. Decide: the production limit values and where they are set.

8. privacy-ledger.mjs lines 55 and 89. There is no PostgreSQL store yet, and production ingestion is blocked until the owner sets productionAttested. This is documented. Decide: when the store and its migration are scheduled. No migration was made in this review.

## Reviewed, no finding

- supercharged-session-adapter.mjs: returns null unless enabled is exactly true. Link lookups are fixed to the Supercharged application and fail closed on storage errors. Nothing is mounted, so no route is exposed.
- session-security.mjs: tenant mismatch, revocation generation, access and local account are checked on every request. The account switch revokes the old session before issuing a new one.
- front-desk-pairing-pg.mjs: all statements are parameterised. Completion of a pairing runs in one transaction and matches the organisation and the provisioned secret.
- support.mjs: the lookup, grant and overview routes each require the support role. The overview checks the grant subject, organisation and expiry, then writes the audit record before reading data (fails closed).
