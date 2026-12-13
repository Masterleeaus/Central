# Front Desk pairing and entitlements, contract central-pairing/1 (issue #189)

> Owner decisions 2026-12-09: the contract is central-pairing/1, matching the Front Desk plugin on main. The pairing response does NOT carry the per-site secret. The operator provisions the secret with `provisionSiteSecret` (shown once, only its hash is stored), then the site owner pairs with a code. Pairing only binds a provisioned site; it never creates a secret. The plugin still needs the eight signed response fields and HMAC signature headers (not built here).

Status: built and tested. Mounted in `server.mjs` only when `TITAN_FRONT_DESK_PAIRING_ENABLED=1` (off by default). No
live exchange has run.
Code: `apps/control-api/src/front-desk-pairing.mjs` (handler, operator steps, in-memory store), `front-desk-pairing-pg.mjs`
(Postgres store, migrations 0031, 0032, 0037), `front-desk-pairing-mount.mjs` (settings and startup checks). Tests:
`apps/control-api/test/front-desk-*.test.mjs`, `tests/sql/front_desk_pairing_grants.sql`.
Identity rules: `FRONT_DESK_COMPANY_IDENTITY_MAPPING.md` (issue #186).

## Contract (settled 2026-12-09)

The owner settled the contract on 2026-12-09, and PR #191 merged it on 2026-12-13: `central-pairing/1`, body
`{contract, site, nonce, code}`, and no secret in the response, matching the Front Desk plugin on `main`. PR #190, which
used `tzfd-pair/1` and returned the secret, was closed in favour of it.

## POST /api/tzfd/pair

Request headers: `X-TZFD-Contract: central-pairing/1`, `X-TZFD-Site` (`^[A-Za-z0-9_.-]{1,64}$`), `X-TZFD-Timestamp` (Unix
seconds, within 300 s of Central's clock), `X-TZFD-Nonce` (32 lower-case hex), `Content-Type: application/json`.

Request body (at most 4096 bytes), exactly these three fields:

```json
{"contract":"central-pairing/1","site":"<site id, same as the header>","nonce":"<same 32 hex as the header>","code":"<single-use code>"}
```

Response 200 (`Cache-Control: no-store`), with `X-TZFD-Nonce` echoed and a current `X-TZFD-Timestamp`:

```json
{"contract":"central-pairing/1","site":"<site id>","status":"paired","feature_endpoint":"https://..."}
```

| Status | Reason |
| --- | --- |
| 400 | Bad headers, stale timestamp, bad nonce, extra or missing fields, malformed code. |
| 403 | `pairing_refused`: the code is unknown, used, or expired. One answer for all three, so a caller learns nothing. |
| 405 | Wrong method. |
| 409 | `company_change_required` (the site is bound to another company) or `replayed` (nonce seen). |
| 413 | Body over 4096 bytes. |
| 415 | Content type is not JSON. |
| 429 | Rate limit (20 per minute per address, 60 per minute per site by default). |

Behaviour:

- Codes are minted by `mintPairingCode` for one business account (`organisation_id`), valid for 15 minutes by default
  (60 s to 24 h allowed). Only the SHA-256 of a code is stored. The code is single use: completion marks it consumed in
  the same transaction that writes the site.
- Only a site the operator provisioned with `provisionSiteSecret` can be paired. Pairing binds that site to the company
  and never creates, rotates or returns a secret. A revoked site is refused. A site bound to another company is refused
  until the owner disconnects it.
- The secret is shown once, by `provisionSiteSecret`, to the operator. Only its SHA-256 is stored. Logs record the
  outcome and the decision, never the code or the secret.
- `feature_endpoint` must be `https`, with no credentials, query or fragment. The handler will not start otherwise.
  The path is not decided: `superchargedat.work` is the host in the issue, and the path is an open owner item.

## GET /api/tzfd/entitlements

Headers: `Authorization: Bearer <site secret>`, `X-TZFD-Contract: tzfd-entitlements/1`, `X-TZFD-Site`,
`X-TZFD-Timestamp`, `X-TZFD-Nonce`.

Response 200:

```json
{"contract":"tzfd-entitlements/1","site":"<site id>","plan_level":"free"}
```

`plan_level` is one of `free`, `assistant`, `agent_team`. It comes from the site row (`plan_level`). The bearer secret is
checked against the stored SHA-256 in constant time. A secret for one site never reads another site. Shape is provisional
until it is agreed with Front Desk (#285). The migration defaults it to `free`. With
`TITAN_FRONT_DESK_BILLING_ENABLED=1`, a PayPal subscription to one of the six Front Desk plans of 2026-12-13
(`frontdesk_assistant_*`, `frontdesk_agent_team_*`) sets it for every site of the subscribing organisation, and the
read returns `free` once that access has ended (migration 0044); see
[SUBSCRIPTIONS.md](../SUBSCRIPTIONS.md#front-desk-hosted-plans-and-retired-pro-controls-issue-153). The response shape
does not change.

Errors: 400 for bad headers, 401 for a missing, wrong or revoked credential, 409 for a replayed nonce, 503 when the
stored plan is unknown.

## Operator steps

All are functions in `front-desk-pairing.mjs`, called with the Postgres store. Each takes the site id and the company
(`organisation_id`), and refuses a site of another company.

- `provisionSiteSecret`: creates the site and returns its secret once. Only the SHA-256 is stored.
- `rotateSiteSecret`: returns a new secret once and stores only its hash. The old secret stops working at once: the
  entitlement endpoint answers 401 and pairing answers 503 until the new secret is in the secrets file. Put the new secret
  in the site's `wp-config.php` and in the secrets file. A revoked site cannot be rotated.
- `revokeSite`: disconnects a site. Status becomes `revoked` and the secret hash is cleared, so entitlements answer 401
  and pairing answers 403 without using the code. Revocation is final for that site id: it cannot be paired, rotated or
  provisioned again. Remove the site from the secrets file too.
- `mintPairingCode`: one single-use code for a company.

## Database access (migration 0037)

The store runs every statement inside `SET LOCAL ROLE titan_front_desk_pairing` (NOLOGIN, NOINHERIT). The service login
`titan_central_app` is a member and holds no privilege on the tables itself. Row-level security is enabled and forced on
all three tables, and PUBLIC has no access.

| Table | The role may | The role may not |
| --- | --- | --- |
| `front_desk_sites` | read; insert `provisioned` rows; update status, paired, rotated, revoked and secret hash of a live row | change company, plan level or site id; delete; touch a revoked row |
| `front_desk_pairing_codes` | read; insert unconsumed codes valid at most 24 h; mark a code consumed once | un-consume; delete |
| `front_desk_request_nonces` | read; insert; delete expired keys | delete a live key |

A site is looked up by its id before any company is known, as with Central browser sessions (0019), so reads are not
filtered by company. The company check is in the queries: every update matches the site id and the company.

## Settings (deploy/env.example)

| Variable | Required when on | Meaning |
| --- | --- | --- |
| `TITAN_FRONT_DESK_PAIRING_ENABLED` | | `1` mounts both routes. Unset or `0` is off. Anything else fails startup. |
| `TITAN_FRONT_DESK_FEATURE_ENDPOINT` | yes | https URL returned to the plugin. No credentials, port, query or fragment. |
| `TITAN_FRONT_DESK_OPERATIONS` | yes | Comma-separated operations signed into the pairing reply. Use `hosted.request`: the plugin needs it for hosted AI (its `OPERATION_HOSTED`), and without it hosted AI stays off on every paired site. |
| `TITAN_FRONT_DESK_SITE_SECRETS_FILE` | yes | Path to a JSON file `{"<site id>": "<64 hex secret>"}`, owned by the service user, `chmod 600`. Read on each pairing, so a rotation needs no restart. |
| `TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS` | no | Lifetime of the signed reply, 1 to 3600, default 600. |

The database is the main Central pool (`TITAN_CENTRAL_DATABASE_URL`). With the flag on, startup stops with one message
naming every missing or invalid setting. It also stops if the secrets file cannot be read, is not valid, or can be read
by group or other users, or if the service login cannot switch to `titan_front_desk_pairing` and read the three tables.

## Verification

- `front-desk-pairing.test.mjs`: pairing, single use, expiry, unknown code, site mismatch, company change, rotation,
  replay, stale timestamp, bad contract or nonce, extra fields, body and method limits, per-site entitlements, rate
  limits, https-only endpoint, logs without code or secret. 
- `front-desk-site-lifecycle.test.mjs`: rotate and revoke, old secret refused, other company refused, revocation final.
- `front-desk-pairing-mount.test.mjs`: off by default, every missing setting named, unsafe secrets file refused, database
  not ready refused, every store statement inside the role, end to end pair, rotate and revoke, server wiring.
- `front-desk-pairing-pg.test.mjs`: Postgres store (single use, company change not burning the code, expiry, nonce once,
  rotate, revoke, no direct privilege for the login). CI runs it on a migrated database `titan_stores_ci`, logged in as
  `titan_central_app`. Skipped locally unless `FRONT_DESK_TEST_DATABASE_URL` is set.
- `tests/sql/front_desk_pairing_grants.sql`: role, membership, forced RLS, column grants and each refused write.
  CI runs it against the migrated database.

## Not done (owner or later work)

- An admin screen or command for the operator steps. Today they are functions only.
- The nginx proxy has no location for `/api/tzfd/` yet, and behind the proxy the per-address limit sees one address.
  Add the location and a proxy rate limit before switching the flag on.
- Recovery of a revoked site id, and site transfer between companies, are owner decisions.
- Live staging pairing and entitlements test, which needs the hosted endpoint and the plugin on the agreed contract.
- Minting codes from an admin screen. The owner decides who mints codes and how they are shown to the site owner.
