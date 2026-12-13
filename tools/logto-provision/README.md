# Logto setup tool

One run creates everything Central and the six apps need in Logto, and writes each app's settings file. The
step-by-step runbook is [deploy/GO_LIVE.md](../../deploy/GO_LIVE.md) (Steps 2 to 4 and 9).

```sh
node tools/logto-provision/cli.mjs --config /etc/titan-central/logto-provision.json                      # plan, offline
node tools/logto-provision/cli.mjs --config FILE --env-file /etc/titan-central/central.env --check     # read Logto, change nothing
node tools/logto-provision/cli.mjs --config FILE --env-file /etc/titan-central/central.env --apply --out-dir /etc/titan-central/logto
```

The config is `deploy/logto-provision.example.json`: Central's address and one address per app. Products are
`sorted`, `supercharged`, `lms`, `scheduled`, `synced` and `solo` (`plan.mjs`). Front Desk is not a Logto app; it
connects by site pairing (`docs/integration/FRONT_DESK_PAIRING.md`).

## What it creates in Logto

| Object | Per | Value |
|---|---|---|
| Sign-in app (Traditional) | Central | redirect `/auth/central/callback`; after sign-out `/` and `/auth/titan/signed-out` |
| Sign-in app (Traditional) | app | redirect `/auth/titan/<id>/callback`; after sign-out `/` and `/auth/titan/<id>/logout` |
| API resource | app | `urn:titan-central:app:<product>` (sign-in audience) |
| API resource | app | `urn:titan-central:product:<product>`, scopes `service:call` and `config:read` |
| Role and M2M app | app | `titan-<product>-service`, with both scopes |

`<id>` is the legacy id where one exists (`field`, `desk`, `academy`), otherwise the product id. Re-running changes
nothing and corrects drifted redirect addresses.

## What it writes (`--out-dir`, directory 0700, files 0600)

| File | Contents |
|---|---|
| `central.env` | issuer, JWKS, audiences, product origins, launcher origins, trusted origins, Central sign-in client; a commented `TITAN_BILLING_CANONICAL_GRANTS` line |
| `outbox-worker.env` | `TITAN_OUTBOX_SECRET_SESSION_REVOKED_<PRODUCT>` per app, and an example route per app |
| `<product>.env` | `TITAN_PRODUCT_ID`, `TITAN_CENTRAL_ORIGIN`, `TITAN_CENTRAL_API_BASE`, issuer, JWKS, `TITAN_OIDC_AUDIENCE`, client id and secret, redirect and sign-out addresses, service client, `TITAN_SESSION_REVOCATION_APPLICATION_ID`, `TITAN_SESSION_REVOCATION_SECRET`, `TITAN_LINK_ASSERTION_APPLICATION_ID` |

Secrets:

- Logto client secrets come from Logto when this run creates the app. If the app already existed, the saved value
  in the previous file is kept, or the line is left empty with a note.
- Session sign-out route secrets are generated here at run time (32 random bytes, hex). The same value goes into the
  app's file and `outbox-worker.env`. A later run keeps the saved value.
- Link signing keys are never generated or held by Central. Each app makes its own Ed25519 key pair and gives Central
  the public key (`docs/LINKING.md`).
- Nothing secret is printed, and nothing secret is in this repository.

Tests: `npm run test:logto-provision`, and `npm run test:products` for the cross-file check.
