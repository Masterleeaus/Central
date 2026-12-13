# Front Desk pairing and entitlements, contract central-pairing/1 (issue #189)

> Owner decisions 2026-12-09: the contract is central-pairing/1, matching the Front Desk plugin on main. The pairing response does NOT carry the per-site secret. The operator provisions the secret with `tools/front-desk-sites/cli.mjs provision` (shown once, only its hash is stored), then the site owner pairs with a code. Pairing only binds a provisioned site; it never creates a secret. The reply carries the eight signed fields and the HMAC signature headers the plugin verifies (`front-desk-signature.mjs`).

Status: built and tested. Mounted in `server.mjs` only when `TITAN_FRONT_DESK_PAIRING_ENABLED=1` (off by default). No
live exchange has run.
Code: `apps/control-api/src/front-desk-pairing.mjs` (handler, operator steps, in-memory store), `front-desk-pairing-pg.mjs`
(Postgres store, migrations 0031, 0032, 0037), `front-desk-pairing-mount.mjs` (settings and startup checks),
`front-desk-signature.mjs` (signed replies), `tools/front-desk-sites/cli.mjs` (operator command). Tests:
`apps/control-api/test/front-desk-*.test.mjs`, `tools/front-desk-sites/test/`, `tests/sql/front_desk_pairing_grants.sql`.
Identity rules: `FRONT_DESK_COMPANY_IDENTITY_MAPPING.md` (issue #186).

## Contract (settled 2026-12-09)

The owner settled the contract on 2026-12-09, and PR #191 merged it on 2026-12-13: `central-pairing/1`, body
`{contract, site, nonce, code}`, and no secret in the response, matching the Front Desk plugin on `main`. PR #190, which
used `tzfd-pair/1` and returned the secret, was closed in favour of it.

## POST /api/tzfd/pair

Request headers: `X-TZFD-Contract: central-pairing/1`, `X-TZFD-Site` (`^[A-Za-z0-9_.-]{1,64}$`), `X-TZFD-Timestamp` (Unix
seconds, within 300 s of Central's clock), `X-TZFD-Nonce` (32 lower-case hex), `Content-Type: application/json`.

Request body (at most 4096 bytes), exactly these four fields:

```json
{"contract":"central-pairing/1","site":"<site id, same as the header>","nonce":"<same 32 hex as the header>","code":"<single-use code>"}
```

Response 200 (`Cache-Control: no-store`): the eight fields below as compact JSON in this order, with `X-TZFD-Nonce`
(the request's nonce), `X-TZFD-Timestamp` and `X-TZFD-Signature: sha256=<hex>`, the HMAC-SHA256 of
`<timestamp>.<nonce>.<raw body>` with the per-site secret:

```json
{"contract":"central-pairing/1","site":"<site id>","company_uuid":"<company>","operations":["hosted.request"],
 "nonce":"<32 hex>","issued_at":1780000000,"expires_at":1780000600,"feature_endpoint":"https://..."}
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

Headers: `Authorization: Bearer <site secret>`, `X-TZFD-Contract`, `X-TZFD-Site`, `X-TZFD-Timestamp`, `X-TZFD-Nonce`.
The plugin picks the reply with `X-TZFD-Contract`. There is no default: any other value is 400 `unsupported_contract`.

**`tzfd-entitlements/2` (issue #156, signed).** Response 200, six fields in this order, signed like the pairing reply
(`X-TZFD-Timestamp`, `X-TZFD-Nonce` = the request's nonce, `X-TZFD-Signature` = HMAC-SHA256 of
`<timestamp>.<nonce>.<raw body>` with the site secret):

```json
{"contract":"tzfd-entitlements/2","site":"<site id>","plan_level":"assistant","nonce":"<32 hex>","issued_at":1780000000,"expires_at":1780000300}
```

`expires_at` is `issued_at` + 300 seconds, or the end of the paid level (`plan_level_until`) when that comes first. A
paid level that ends within the current second is reported as `free`. The plugin should check, in this order: the
signature (constant time), the timestamp (within 300 s), the nonce it sent, the site, the contract, and that
`expires_at` has not passed; then trust `plan_level` no longer than `expires_at`. `verifyFrontDeskEntitlementsResponse`
in `front-desk-signature.mjs` is the reference check.

**`tzfd-entitlements/1` (unchanged, for the merged plugin).** Front Desk PR #544 (`TZSEM_Central_Entitlements`) sends
`X-TZFD-Contract: tzfd-entitlements/1` and accepts only that contract in the body, so it keeps getting exactly what it
got before: unsigned, no expiry.

```json
{"contract":"tzfd-entitlements/1","site":"<site id>","plan_level":"free"}
```

Retire `/1` once the plugin asks for `/2` (Front Desk repository).

`plan_level` is one of `free`, `assistant`, `agent_team`. It comes from the site row (`plan_level`). The bearer secret is
checked against the stored SHA-256 in constant time. A secret for one site never reads another site. The migration
defaults it to `free`. With
`TITAN_FRONT_DESK_BILLING_ENABLED=1`, a PayPal subscription to one of the six Front Desk plans of 2026-12-13
(`frontdesk_assistant_*`, `frontdesk_agent_team_*`) sets it for every site of the subscribing organisation, and the
read returns `free` once that access has ended (migration 0044); see
[SUBSCRIPTIONS.md](../SUBSCRIPTIONS.md#front-desk-hosted-plans-and-retired-pro-controls-issue-153). The response shape
does not change.

Errors: 400 for bad headers or an unknown contract, 401 for a missing, wrong or revoked credential (a revoked site gets no
signed reply), 409 for a replayed nonce, 503 when the stored plan is unknown.

## POST /api/tzfd/checkout

Off unless `TITAN_FRONT_DESK_CHECKOUT_ENABLED=1`. Starts a PayPal subscription for a paired site and returns only
PayPal's approve link (contract `tzfd-checkout/1`). Details: [SUBSCRIPTIONS.md](../SUBSCRIPTIONS.md#front-desk-checkout-issue-157).

## Operator steps

Run them with `tools/front-desk-sites/cli.mjs` on the Central server, as root (so it can keep the files' owner):

```sh
cd /opt/titan-central/current
node tools/front-desk-sites/cli.mjs provision --env-file /etc/titan-central/central.env --site <site id> --company <company UUID> [--site-url https://<WordPress address>]
node tools/front-desk-sites/cli.mjs mint-code --env-file /etc/titan-central/central.env --company <company UUID> [--ttl-minutes 15]
node tools/front-desk-sites/cli.mjs rotate    --env-file /etc/titan-central/central.env --site <site id> --company <company UUID>
node tools/front-desk-sites/cli.mjs revoke    --env-file /etc/titan-central/central.env --site <site id> --company <company UUID>
node tools/front-desk-sites/cli.mjs set-site-url --env-file /etc/titan-central/central.env --site <site id> --company <company UUID> --site-url https://<WordPress address>
```

- It uses `TITAN_CENTRAL_DATABASE_URL` and the `titan_front_desk_pairing` role, like the service.
- A secret (provision, rotate) or pairing code (mint-code) is printed once on standard output and nowhere else: not in a
  log, not on standard error, not kept. It refuses to print one unless standard output is a terminal
  (`--allow-non-terminal` overrides). Provision prints the two `wp-config.php` lines for the site.
- Provision and rotate also write the secret into `TITAN_FRONT_DESK_SITE_SECRETS_FILE` (new file, mode 600, old owner kept,
  renamed into place), so pairing works with no restart. Revoke removes the site from it and from the site addresses
  file. `--site-url` records the WordPress address checkout needs in `TITAN_FRONT_DESK_SITE_URLS_FILE`.
  `--no-file-update` leaves both files alone. Exit 0 done, 1 done but a file was not changed (the message says which),
  2 refused.

The steps underneath are functions in `front-desk-pairing.mjs`, called with the Postgres store. Each takes the site id
and the company (`organisation_id`), and refuses a site of another company.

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
| `TITAN_FRONT_DESK_RESPONSE_LIFETIME_SECONDS` | no | Lifetime of the signed pairing reply, 1 to 3600, default 600. |
| `TITAN_FRONT_DESK_CHECKOUT_ENABLED` | | `1` mounts `POST /api/tzfd/checkout` too (needs PayPal billing and `TITAN_FRONT_DESK_BILLING_ENABLED=1`, see SUBSCRIPTIONS.md). |
| `TITAN_FRONT_DESK_SITE_URLS_FILE` | with checkout | JSON file `{"<site id>": "https://<WordPress address>"}` that the operator command keeps. Not secret. Read on each checkout. |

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
- `front-desk-entitlements-checkout.test.mjs`: `/2` signed reply and its reference check, tampered body, header, nonce,
  site or secret, expired and stale replies, `expires_at` capped at the paid end (also after a billing refresh), revoked
  site, replay, `/1` unchanged; checkout as listed in SUBSCRIPTIONS.md.
- `front-desk-checkout-mount.test.mjs`: checkout off by default, startup checks, end to end with a fake PayPal.
- `tools/front-desk-sites/test/front-desk-sites.test.mjs`: the operator command with an in-memory store and a fake pool:
  secret and code printed once and only on standard output, refused when standard output is not a terminal, only hashes
  stored, files updated (mode 600, other sites kept) or left alone when broken, other company refused, revocation final,
  every statement under `titan_front_desk_pairing`.

## Not done (owner or later work)

- An admin screen for the operator steps, and minting codes from one. Today there is the command above; the owner
  decides who mints codes and how they reach the site owner.
- The nginx location for `/api/tzfd/` and a proxy rate limit (behind the proxy the per-address limit sees one address)
  are a separate change under `deploy/proxy`; check they are live before switching the flag on.
- The plugin asking for `tzfd-entitlements/2` and checking its signature and expiry (Front Desk repository); then retire
  `/1` here.
- Recovery of a revoked site id, and site transfer between companies, are owner decisions.
- Live staging pairing and entitlements test, which needs the hosted endpoint and the plugin on the agreed contract.
