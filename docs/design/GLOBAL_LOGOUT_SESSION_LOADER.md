# Global logout: session loader design (issue #6)

Status: SUPERSEDED IN PART (2026-12-11). Option A was chosen and built: migration 0035 stores the sealed ID token, `central-logout-loader.mjs` builds `loadSession(req)`, and `apps/control-api/src/server.mjs` passes `authenticateSession` when `TITAN_GLOBAL_LOGOUT_ENABLED=1`. The sections below describe the state before that work and are kept for history. Still owner-only: the three-app live logout test on staging. Original date: 2026-12-09.

## What is blocked

`apps/control-api/src/server.mjs` builds `createGlobalLogoutMount({... authenticateSession: undefined })`.
With `TITAN_GLOBAL_LOGOUT_ENABLED=1` the mount throws, so startup fails. This is deliberate. The gate stays off until a loader exists.

## What the existing code expects

1. `createGlobalLogoutHandler` (oidc-global-logout.mjs) needs `authenticateSession(req)`, which resolves to
   `{idTokenHint, scopes: [{logtoSubject, organisationId}]}` or `null`.
2. `createLogoutSessionAuthenticator` (oidc-id-token-store.mjs) builds that from `loadSession(req)`, which must resolve to
   `{sessionId, logtoSubject, scopes, sealedIdToken}` or `null`. It opens the sealed ID token with `createIdTokenVault`
   (needs `TITAN_OIDC_STATE_KEY`). Every failure returns `null`, so the route answers 401.

## The gap

The Central session record (`central-session.mjs`, `createCentralSessionManager`) stores only:

    {identityId, companyId, expiresAt, revoked}

It has no `sealedIdToken`, no `logtoSubject` and no scopes. The sealed ID token is written only to the
organisation-selection store during sign-in (`oidc-http-adapter.mjs`, lines ~121-122), keyed by `selectionHash`,
with a short TTL. It is never copied to the long-lived session. So after sign-in there is nothing to send as
`id_token_hint`.

## Options

A. **Keep the sealed ID token on the Central session (recommended).**
   - At issue time, seal the ID token with `vault.seal({idToken, sessionId, subject})` and store it on the session record,
     together with `logtoSubject` and the verified organisation scopes.
   - `loadSession(req)` reads the Central session cookie, runs `store.find`, and returns the record in the shape above.
   - Needs: a store column for the sealed token (new migration, numbered after the current head), and a
     check that the sealed-token lifetime matches the session lifetime (`MAX_AGE`).
   - Risk: a stored sealed token is one more secret at rest. It is protected by the same state key that protects the
     other sealed values, so key rotation must cover it.

B. **Log out the current company only.** Same storage change as A, but `scopes` is limited to the current company.
   Smaller data, but a user with several companies stays signed in to the others.

C. **Skip `id_token_hint`.** Not viable: Logto needs it for RP-initiated logout, and the current code refuses to build
   the end-session URL without it.

## Questions for the owner (one at a time)

1. Option A or B: should logout end every company the user is signed in to, or only the current one?
2. Is storing a sealed ID token on the session acceptable under ADR-004/ADR-005, given the key-rotation duty?
3. Lifetime: Logto may reject an expired `id_token_hint`. Do we accept an expired hint, or re-authenticate first?
4. Which `applicationId` does the Central launcher use for the vault? It must be in the `APPS` set, or the vault refuses to build.

## Proposed implementation (after the answers above)

- Add the sealed-token column and a migration (new number, never edit an applied one).
- Extend `central-session.mjs` to store and return `{sealedIdToken, logtoSubject, scopes}`.
- Write `createCentralLogoutLoader({sessionManager, vault})` returning `loadSession(req)`, with tests using fakes.
- Pass `authenticateSession` from `server.mjs` only when the gate is on. Keep the fail-closed startup check.
- Live proof needs the three-app test in #6 (owner-only, staging).

## Not in this change

No code, no migration, no startup change. Review this doc first.
