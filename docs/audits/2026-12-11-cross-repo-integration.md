# Cross-repo Central integration audit (issue #29)

Date: 2026-12-11
Scope: read-only check of the four product checkouts against Central's integration points. No product repository was changed, pushed or tested here. File paths are relative to each checkout root.

Four integration points are checked for each product: sign-in start and callback, pairing or account link use, entitlement check, and logout.

Status words used below:
- wired: called from a production route or startup path.
- flag-off: wired, but only mounts when a feature flag is on (default off in every product).
- not wired: code exists, but no production code calls it.
- stub: a placeholder that always refuses.
- missing: no code found.

## Product checkouts

- Sorted: /home/user/masterleeaus/sorted (repository Masterleeaus/Sorted, product id `sorted`).
- Supercharged: /home/user/Supercharged (repository Masterleeaus/Supercharged, product id `supercharged`). This is not one of the three masterleeaus clones. It is a git checkout with origin Masterleeaus/Supercharged, so it was read here.
- LMS: /home/user/masterleeaus/skilled (repository Masterleeaus/Skilled, product id `lms`).
- Scheduled: /home/user/masterleeaus/scheduled (repository Masterleeaus/Scheduled, product id `scheduled`). Its Central link package is `@scheduled/central-link`, at scheduled/scheduled/.

## Sorted

- Sign-in start: apps/web/app/api/central/sign-in/route.ts. Status: flag-off (TITAN_SORTED_CENTRAL_ENABLED).
- Sign-in callback: apps/web/app/api/central/callback/route.ts, using finishCentralSignIn in apps/web/lib/central/sorted-sign-in.ts. Status: wired, but it never signs anyone in. The callback passes no local-user lookup, so the default returns no user and every callback fails. Biggest gap: no Central-to-local account link store exists yet.
- Pairing or account link use: apps/web/lib/auth/central-account-resolver.ts (maps company to account, then calls the DB function app_central_resolve_account_link) and apps/web/lib/central/link-assertion.ts (signLinkAssertion). Status: not wired. Nothing in apps/web calls either one. The link table migration is still pending at docs/pending/210_central_account_identity_links.sql.
- Entitlement check: packages/central-client/src/entitlements.ts (createEntitlementReader, for jobs:read and visits:read). Status: not wired. No caller in apps/web.
- Logout: apps/web/app/api/v1/auth/logout/route.ts. Status: local only. It clears the session cookie and does not end anything in Central.

## Supercharged

- Sign-in start and callback: server/routes/core/central-sso-routes.ts, with handlers in server/infrastructure/central-sso/http-handlers.ts and oidc-flow.ts. Mounted from server/routes.ts only when CENTRAL_SSO_ENABLED is true. Status: flag-off.
- Pairing or account link use: server/infrastructure/central-sso/link-query.ts (tenant-scoped read of the link) and server/infrastructure/central-sso/account-resolver.ts (company binding and link revision check). Status: wired into the callback. The link assertion signer, server/infrastructure/central-link/link-assertion.ts, has no caller in any handler.
- Entitlement check: server/routes/core/central-sso-routes.ts passes authoriseCentral as a function that always returns false, with the note "no endpoint contract in this repo yet (#194)". Status: stub, fails closed. Biggest gap: no Central entitlement endpoint is defined or called.
- Logout: no Central logout route. The only reference is globalLogoutUrl in server/infrastructure/central-sso/config.ts and oidc-flow.ts, and no route uses it. Status: missing.

## LMS (Skilled repository)

- Sign-in start and callback: apps/backend/src/modules/auth/central/central-routes.ts (GET /auth/titan/academy/start and /callback). Mounted by apps/backend/src/modules/auth/central/central-sso.mount.ts from apps/backend/src/app.ts only when CENTRAL_SSO_ENABLED is true. Status: flag-off. On success the callback issues a normal refresh session.
- Pairing or account link use: apps/backend/src/modules/auth/central/central-link.ts (resolveCentralLogin, linkCentralIdentity, unlinkCentralIdentity). Matches by verified subject, requires an active company membership and an eligible account. The callback uses it. Status: flag-off. The companyRef mapping in apps/backend/src/modules/auth/central-lms-link.ts and central-lms-contract.ts has no production caller. Biggest gap: the companyRef mapping required by the issue is not wired.
- Entitlement check: apps/backend/src/modules/auth/central-session-revalidation.ts and central-account-resolution.ts describe a fresh Central entitlement check. The callback does not run it, and the revalidation module has no production importer. Status: not wired.
- Logout: apps/backend/src/modules/auth/auth.controller.ts logout (the existing local refresh-token logout, with no Central call). Central-side logout is in apps/backend/src/modules/auth/central-session-http.ts and central-browser-lifecycle.ts. Neither is imported by production code. Status: local only in production.

## Scheduled

- Sign-in start and callback: core/routes/web.php (auth/titan/login and auth/titan/callback), handled by core/app/Http/Controllers/Central/CentralSignInController.php with the OIDC code in core/app/Central/Oidc/CentralSignIn.php. Status: flag-off (CENTRAL_SIGNIN_ENABLED, default off).
- Pairing or account link use: core/app/Central/Link/DatabaseCentralUserLinkResolver.php. The callback uses it to find the local user by issuer, subject and organisation, and rejects inactive users. Status: wired behind the flag. The `@scheduled/central-link` package (scheduled/scheduled/src/link-assertion.js, tenant.js, nonce-store.js) has its own tests, but no Laravel code or script imports it. Status of the package: not wired.
- Entitlement check: missing. No entitlement code was found in core/app, core/routes, core/config or the scheduled/ package.
- Logout: core/routes/web.php (POST auth/titan/logout) and CentralSignInController::logout. It ends the local session only, and it works whether sign-in is on or off. Status: local only.

## Biggest gap per product

- Sorted: the sign-in callback can never succeed, because no Central-to-local account link store exists.
- Supercharged: the entitlement check is a stub that always refuses (issue #194).
- LMS: the companyRef account mapping is not wired, and the entitlement check is not run.
- Scheduled: there is no entitlement check at all.

## Cross-product points

- Central logout is missing in all four products. Each one ends only its local session.
- Each product's Central sign-in code is behind a flag that defaults to off in the code. This audit did not check the deployed flag values.
- The companyRef, company_id and account_id keys are taken from the issue text. Each owning product still has to verify them.
