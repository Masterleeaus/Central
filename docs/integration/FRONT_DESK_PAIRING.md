# Front Desk pairing and entitlements, contract central-pairing/1 (issue #189)

> Owner decisions 2026-12-09: the contract is central-pairing/1, matching the Front Desk plugin on main. The pairing response does NOT carry the per-site secret. The operator provisions the secret with `provisionSiteSecret` (shown once, only its hash is stored), then the site owner pairs with a code. Pairing only binds a provisioned site; it never creates a secret. The plugin still needs the eight signed response fields and HMAC signature headers (not built here).

Status: receiver side built and tested offline. Not mounted in `server.mjs`. No live exchange has run.
Code: `apps/control-api/src/front-desk-pairing.mjs` (handler and in-memory store), `front-desk-pairing-pg.mjs` (Postgres
store, migration `migrations/0031_front_desk_sites.sql`). Tests: `apps/control-api/test/front-desk-pairing*.test.mjs`.
Identity rules: `FRONT_DESK_COMPANY_IDENTITY_MAPPING.md` (issue #186).

## Contract conflict (owner decision needed)

The issue text uses `central-pairing/1` with the per-site secret in the pairing response (Design A, 2026-11-25). The Front Desk
plugin on its `main` branch (`docs/CENTRAL-COMPANY-PAIRING.md`, owner decision on #451) uses `central-pairing/1`, body
`{contract, site, nonce, code}`, eight signed response fields, and no secret in the response. The plugin refuses any
response field named `secret`. The two cannot both be right. This build follows the issue text. Until the owner picks
one, a live exchange against the plugin on `main` will be refused.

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
- A new pairing creates the site binding, or rotates the secret when the site is already bound to the same company. A
  revoked site may be paired again. A site bound to another company is refused until the owner disconnects it.
- The secret is returned once. Only its SHA-256 is stored. Logs record the outcome and the decision, never the code or
  the secret.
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
until it is agreed with Front Desk (#285). Who sets `plan_level` (billing or the owner) is an open owner decision; the
migration defaults it to `free`.

Errors: 400 for bad headers, 401 for a missing, wrong or revoked credential, 409 for a replayed nonce, 503 when the
stored plan is unknown.

## Verification

- `front-desk-pairing.test.mjs`: pairing, single use, expiry, unknown code, site mismatch, company change, rotation,
  replay, stale timestamp, bad contract or nonce, extra fields, body and method limits, per-site entitlements, rate
  limits, https-only endpoint, logs without code or secret. 
- `front-desk-pairing-pg.test.mjs`: Postgres store against migration 0031 (single use, rotation, company change not
  burning the code, expiry, nonce once). Skipped unless `FRONT_DESK_TEST_DATABASE_URL` is set. It passed against a
  throwaway PostgreSQL 16 database with migration 0031 applied.

## Not done (owner or later work)

- Mounting the routes in `server.mjs`, and the grants and row-level security for the Postgres store role.
- A revoke (disconnect) route. The site state is in the table; no handler sets it yet.
- Live staging pairing and entitlements test, which needs the hosted endpoint and the plugin on the agreed contract.
- Minting codes from an admin screen. The owner decides who mints codes and how they are shown to the site owner.
