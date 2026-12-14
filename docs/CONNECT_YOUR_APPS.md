# Connect your apps and plugins to Titan Central

**Status: integration guide, 13 December 2026.** It says how each app signs in through Central and what each one still needs. It does not claim that any app is live on Central yet. Server steps are in [deploy/GO_LIVE.md](../deploy/GO_LIVE.md).

## Two addresses, never swapped

| What | Address | Where it goes |
| --- | --- | --- |
| **Logto issuer** (the identity provider: sign-in pages, tokens, keys) | `https://auth.titanzero.io/oidc` (keys at `https://auth.titanzero.io/oidc/jwks`) | `TITAN_OIDC_ISSUER`, `TITAN_OIDC_JWKS_URI` in every file; an SDK's `endpoint` is the same address without `/oidc` |
| **Titan Central** (company list, access check, pairing, events) | `https://titanzero.pro` | `TITAN_CENTRAL_ORIGIN` and `TITAN_CENTRAL_API_BASE` in each product file, `TITAN_CENTRAL_BROWSER_ORIGIN` in `central.env`, `TZSEM_CENTRAL_URL` in the Front Desk plugin |

A token's `iss` is always the Logto issuer. Central's address never appears as an issuer, and Logto's address never serves the access check. `tools/logto-provision` writes both exactly as above.

## How one login works

1. A person opens any app (for example SuperchargedAt.Work) and taps **Sign in**.
2. The app sends them to Logto (issuer `https://auth.titanzero.io/oidc`), the identity provider behind Central.
3. They sign in once. Logto keeps its own session cookie.
4. Logto sends them back to the app's callback, `https://<app origin>/auth/titan/<app id>/callback`, with a one-time code.
5. The app swaps the code for tokens on its server, then asks Central whether this person may use this app for this company:
   `GET https://titanzero.pro/v1/access/check`.
6. When they open a second app, Logto already knows them, so step 3 is skipped. That is the single login.

Central decides **who belongs to which company and which apps they may open**. Each app still keeps its own session and checks Central at its own server. No app trusts a company ID sent by the browser, and none uses an email address as proof of company.

## What each app is given

`tools/logto-provision` creates the Logto side and writes one settings file per app into `/etc/titan-central/logto/` on the server (root-only). Copy each file's values into that app's own secret store. Never commit them.

| App | Logto application | Callback (exact) | User audience | Service audience | Settings file |
| --- | --- | --- | --- | --- | --- |
| Central (launcher) | Titan Central | `https://titanzero.pro/auth/central/callback` | — | — | `central.env` |
| SortedAt.Work | SortedAt.Work | `<sorted origin>/auth/titan/field/callback` | `urn:titan-central:app:sorted` | `urn:titan-central:product:sorted` | `sorted.env` |
| SuperchargedAt.Work | SuperchargedAt.Work | `<supercharged origin>/auth/titan/desk/callback` | `urn:titan-central:app:supercharged` | `urn:titan-central:product:supercharged` | `supercharged.env` |
| SkilledAt.Work | SkilledAt.Work | `<skilled origin>/auth/titan/academy/callback` | `urn:titan-central:app:lms` | `urn:titan-central:product:lms` | `lms.env` |
| ScheduledAt.Work | ScheduledAt.Work | `<scheduled origin>/auth/titan/scheduled/callback` | `urn:titan-central:app:scheduled` | `urn:titan-central:product:scheduled` | `scheduled.env` |
| SyncedAt.Work | SyncedAt.Work | `<synced origin>/auth/titan/synced/callback` | `urn:titan-central:app:synced` | `urn:titan-central:product:synced` | `synced.env` |
| SoloAt.Work | SoloAt.Work | `<solo origin>/auth/titan/solo/callback` | `urn:titan-central:app:solo` | `urn:titan-central:product:solo` | `solo.env` |
| Front Desk WordPress plugin | none (site pairing, see below) | — | — | — | per-site secret |

The `field`, `desk` and `academy` app IDs are the stored legacy IDs for Sorted, Supercharged and Skilled. Do not rename them in tokens, routes or the database. Scheduled, Synced and Solo use their product id.

App addresses are in `deploy/hostnames.json` and the example setup config `deploy/logto-provision.example.json`. The Synced and Solo addresses (`app.syncedat.work`, `app.soloat.work`) are reversible defaults chosen before go-live.
After sign-out, Logto accepts both `<app origin>/` and `<app origin>/auth/titan/<app id>/logout`.

Every product file holds the same names, so any stack can read them:

| Name | Meaning |
| --- | --- |
| `TITAN_OIDC_ISSUER` | `https://auth.titanzero.io/oidc` |
| `TITAN_OIDC_CLIENT_ID`, `TITAN_OIDC_CLIENT_SECRET` | The app's own Logto sign-in client. Secret stays on the app server. |
| `TITAN_OIDC_REDIRECT_URI` | The exact callback above. |
| `TITAN_OIDC_RESOURCE` | Send as `resource` when signing in, so the access token is a JWT for this app's audience. |
| `TITAN_OIDC_SCOPES` | `openid profile email` |
| `TITAN_SERVICE_TOKEN_URL`, `TITAN_SERVICE_CLIENT_ID`, `TITAN_SERVICE_CLIENT_SECRET`, `TITAN_SERVICE_RESOURCE` | Machine-to-machine token for server-to-server calls to Central. Logto takes `resource`, not `audience`. |
| `TITAN_CENTRAL_ORIGIN`, `TITAN_CENTRAL_API_BASE` | `https://titanzero.pro` |
| `TITAN_PRODUCT_ID`, `TITAN_OIDC_AUDIENCE` | The product id and its sign-in audience. |
| `TITAN_SESSION_REVOCATION_APPLICATION_ID`, `TITAN_SESSION_REVOCATION_SECRET` | The app id in signed `session_revoked` events, and the route secret that signs them (generated on the server; the outbox worker holds the same value). See `apps/control-api/src/session-revocation-receiver.mjs`. |
| `TITAN_CENTRAL_HANDBACK_SECRET` | The key that signs the company Central hands back after its company list (64 hex characters, used as 32 bytes; `central.env` holds the same value as `TITAN_CENTRAL_HANDBACK_SECRET_<PRODUCT>`). See [Coming back from Central's company list](#coming-back-from-centrals-company-list). |
| `TITAN_LINK_ASSERTION_APPLICATION_ID` | The app id Central expects on signed account links. The app makes its own Ed25519 key and gives Central only the public key ([LINKING.md](LINKING.md)). |

## The access check every app calls

```http
GET https://titanzero.pro/v1/access/check?organisation_id=<company UUID>&application=desk&action=session:open
Authorization: Bearer <the user's access token for urn:titan-central:app:supercharged>
```

| Answer | Meaning |
| --- | --- |
| `200 {"allowed":true,"role":"owner","reason":"allowed"}` | Open the session with that role. |
| `403 {"allowed":false,"role":null,"reason":"..."}` | Refuse. Do not fall back to a local login in integrated mode. |
| `401` | Token missing, expired, wrong issuer or wrong audience. Sign in again. |
| `429` / `503` | Too many requests, or Central cannot decide. Fail closed and retry later. |

`application` is `field`, `desk` or `academy`, or `scheduled`, `synced` or `solo` where Central turns them on. Actions per role are in `packages/control-plane/src/applications.ts` (for example `session:open`, `jobs:read`, `communications:read`).

Scheduled, Synced and Solo are accepted only when both are true on Central (`apps/control-api/src/access-check-applications.mjs`); otherwise the route answers `400 invalid_parameters`, as before:

- the product is listed in `TITAN_BILLING_CANONICAL_GRANTS`, so its plans write entitlements ([SUBSCRIPTIONS.md](SUBSCRIPTIONS.md)), and
- its sign-in audience is set: `TITAN_SCHEDULED_AUDIENCE`, `TITAN_SYNCED_AUDIENCE` or `TITAN_SOLO_AUDIENCE` (`urn:titan-central:app:<product>`).

Scheduled answers `session:open`, `session:continue` and `bookings:read`; Synced and Solo answer `session:open` and `session:continue`. Every app answers `session:continue` wherever it answers `session:open`. The token must be for that product's own audience.

## Coming back from Central's company list

A person who belongs to several companies chooses one on Central's list. A product that sent them there gets them back, with the chosen company, in a form it can check. Central's side is off unless `TITAN_CENTRAL_HANDBACK_ENABLED=1` and the product has a key (`TITAN_CENTRAL_HANDBACK_SECRET_<PRODUCT>` in `central.env`, the same value as `TITAN_CENTRAL_HANDBACK_SECRET` in the product's file).

1. **Send.** The product stores a random `state` (16 to 128 characters of `A-Z a-z 0-9 _ -`) in its own short-lived, HTTP-only cookie and redirects to

   `https://titanzero.pro/auth/central/start?return_to=<encoded return address>&state=<state>`

   `return_to` must be exactly the product's sign-in start, `<launcher origin>/auth/titan/<app id>/start` (for example `https://app.scheduledat.work/auth/titan/scheduled/start`). The launcher origin is the one in `central.env` (`TITAN_CENTRAL_<PRODUCT>_ORIGIN`). Any other address, a query on it, a repeated or unknown parameter, or a bad state is refused with `400 unexpected_login_parameters` before sign-in, so the start cannot be used to send people elsewhere. Without parameters the start behaves as before and lands on Central's own launcher.
2. **Choose.** Central signs the person in, shows the companies they may use for that product, and records the choice. The request rides in a sealed, host-only cookie bound to the same sign-in, so another browser or an older sign-in cannot use it, and it lasts 10 minutes.
3. **Return.** Central redirects to `return_to?central_company=<token>`. The token is a compact JWS, HS256 with the product's key:

   | Claim | Value |
   | --- | --- |
   | `iss` | Central's address, `https://titanzero.pro` (the product's `TITAN_CENTRAL_ORIGIN`) |
   | `aud` | the product id (`TITAN_PRODUCT_ID`: `sorted`, `supercharged`, `lms`, `scheduled`, `synced`, `solo`) |
   | `sub` | the person's Logto subject |
   | `organisation_id` | the chosen Central company UUID |
   | `purpose` | `company_choice` |
   | `iat`, `exp` | seconds; valid for 300 seconds |
   | `jti` | random; the product may keep it to refuse a second use |
   | `state` | the product's `state`, when it sent one |
4. **Verify.** On its start route the product accepts `central_company` only if the signature checks with its key (hex-decoded to 32 bytes, constant-time compare), `alg` is `HS256`, `iss`, `aud` and `purpose` match, `exp` is in the future, and `state` equals its cookie. It keeps `{sub, organisation_id}` for this sign-in only and starts its normal Logto sign-in.
5. **Use.** At its callback, the product uses that company only if the stored `sub` equals the ID token's `sub` and the company is one of the person's linked companies there. It still calls the access check for that `organisation_id` before it opens a session. The token is a choice, not access.

The reference signer and verifier are `signCompanyChoice` and `verifyCompanyChoice` in `apps/control-api/src/company-handback.mjs`. A product never trusts a company id from a plain query value or a form field.

## Ending sessions when access ends

Central signs a `session_revoked` event whenever a person's access to a product is reduced: a membership or role change, an entitlement removed or paused, or a plan that lapses through billing (a PayPal subscription that is cancelled, suspended or past its grace period sets the entitlement off and emits the event for each member). Each product receives it at its own inbound path, recorded in Central (`packages/control-plane/src/product-endpoints.ts`):

| Product | Inbound path | Status |
| --- | --- | --- |
| SortedAt.Work | `/api/integrations/central/session-revoked` | confirmed in the product |
| SkilledAt.Work | `/api/titan/central/outbox` | confirmed in the product |
| ScheduledAt.Work | `/api/central/events` (behind `CENTRAL_EVENTS_ENABLED`) | confirmed in the product |
| SuperchargedAt.Work | not published yet | pending |
| SyncedAt.Work, SoloAt.Work | not built yet | pending |

The outbox worker needs one route per product per company. Generate them, never write them by hand:

```sh
node tools/outbox-routes/cli.mjs --env-file /etc/titan-central/central.env \
  --routes-file /etc/titan-central/outbox-worker.env --company <company UUID> [--company ...] [--product scheduled ...]
```

It reads each product's origin from `central.env`, keeps the routes you already have, and prints the new `TITAN_OUTBOX_ROUTES` line. When one company has more than one product it also prints `TITAN_OUTBOX_FAN_OUT=1`, which lets one event go to every route for that company, each signed with its own key (off by default). Products with no published path are listed as skipped. Secrets are named, never printed. A plan that simply runs out with no billing event (no provider message at the end of a grace period) emits nothing; the access check still refuses with `entitlement_expired` at the product's next check.

## SuperchargedAt.Work (Node, Express)

Repository: [Masterleeaus/Supercharged](https://github.com/Masterleeaus/Supercharged). The sign-in code is already there in `server/infrastructure/central-sso/`, off by default behind `CENTRAL_SSO_ENABLED`. See its `docs/CENTRAL_SUPERCHARGED_SSO.md`.

1. Copy `supercharged.env` into Supercharged's secret store. The file already uses Supercharged's own names (`CENTRAL_OIDC_*`, `CENTRAL_SERVICE_*`, `CENTRAL_API_BASE_URL`) as well as the shared ones.
2. Mount the callback at `/auth/titan/desk/callback`, the path Central registered. Supercharged's notes propose `/auth/central/callback`; if you keep that path, add it to `extraRedirectUris` for `supercharged` in the provisioning config and run `--apply` again.
3. Keep `CENTRAL_SSO_ENABLED=false` until a staging sign-in passes, then set it to `true`.

Answers to the open items in Supercharged's notes, from this repository:

- **Service token parameter:** Logto's client-credentials grant takes `resource=urn:titan-central:product:supercharged`. The provisioning run grants that client the `service:call` scope on it.
- **ID token audience:** in Logto the ID token `aud` is the app's client ID. The settings file therefore sets Supercharged's `TITAN_DESK_AUDIENCE` to the Supercharged client ID. Central's own `TITAN_DESK_AUDIENCE` is the API audience `urn:titan-central:app:supercharged`. They are different variables on different servers.
- **JWT access tokens:** Logto issues a JWT access token when the sign-in request carries `resource`. Without it the access token is opaque and Central's access check refuses it.
- **Company claim:** Logto puts organisation IDs in the ID token only when the `urn:logto:scope:organizations` scope is requested, and those are Logto organisation IDs, not Central company UUIDs. Take the company from Central's company choice, not from a token claim. A person with several companies picks from Central's list, which shows their last choice first (owner decision 2026-12-13). Supercharged's current rule (use the linked company, error if more than one) should be replaced by sending the person to Central's list. See [docs/integration/FRONT_DESK_COMPANY_IDENTITY_MAPPING.md](integration/FRONT_DESK_COMPANY_IDENTITY_MAPPING.md), section 3.1.

## Front Desk WordPress plugin

Repository: [Titan-Zero-Trades-Front-Desk](https://github.com/Masterleeaus/Titan-Zero-Trades-Front-Desk). The plugin works on its own with no Central account. It joins Central by **pairing the site to a company**, not by a user sign-in, using contract `central-pairing/1` (its `docs/CENTRAL-COMPANY-PAIRING.md`).

1. The Central operator provisions the site and its per-site secret (64 hex characters) on the Central server:

   ```sh
   node tools/front-desk-sites/cli.mjs provision --env-file /etc/titan-central/central.env --site <site id> --company <company UUID> --site-url https://<WordPress address>
   ```

   It prints the two `wp-config.php` lines below once (the secret is stored only as a hash, and written to Central's
   site secrets file), and refuses to print into a pipe. Server steps: [deploy/GO_LIVE.md](../deploy/GO_LIVE.md), Step 9,
   "Front Desk sites".
2. On the WordPress server, add to `wp-config.php` (never into the database or a post):

   ```php
   define( 'TZSEM_CENTRAL_SITE_ID', 'the site id from the operator' );
   define( 'TZSEM_CENTRAL_SITE_SECRET', 'the 64 hex secret from the operator' );
   // Only if you were given another Central address. Default: https://titanzero.pro
   // define( 'TZSEM_CENTRAL_URL', 'https://titanzero.pro' );
   ```

   The plugin pairs at `TZSEM_CENTRAL_URL` + `/api/tzfd/pair`. `TZSEM_AI_PAIRING_ENDPOINT` still overrides the whole pairing address, for testing only. The older `TZFD_*` names are no longer read.
3. The site owner gets a single-use pairing code (15 minutes). Today the operator mints it with
   `node tools/front-desk-sites/cli.mjs mint-code --env-file /etc/titan-central/central.env --company <company UUID>`;
   who mints codes later (an admin screen) is an owner decision. The site owner enters it on the plugin's **AI Services**
   page and taps **Connect**.
4. The status shows connected, the company and the expiry. Local bookings keep working if Central is offline.
5. Later: `rotate` (new secret, printed once, old one stops at once; replace the `wp-config.php` line), `revoke`
   (disconnect for good) and `set-site-url`, same command. The plugin reads its plan from `GET /api/tzfd/entitlements`
   (`tzfd-entitlements/1` today; `/2` is signed and expires, for the plugin to move to) and, with checkout on, can start
   a PayPal checkout at `POST /api/tzfd/checkout` (button still to be built in the plugin).

**Central side:** `POST /api/tzfd/pair` (`front-desk-pairing.mjs`, merged in [#191](https://github.com/Masterleeaus/Central/pull/191)) speaks `central-pairing/1` and never returns a secret, which matches the plugin. The other version, [#190](https://github.com/Masterleeaus/Central/pull/190), was closed. The route is mounted by `server.mjs` only when `TITAN_FRONT_DESK_PAIRING_ENABLED=1` (off by default); settings are in [FRONT_DESK_PAIRING.md](integration/FRONT_DESK_PAIRING.md). Set `TITAN_FRONT_DESK_OPERATIONS=hosted.request`: that is the operation the plugin needs for hosted AI, and without it hosted AI stays off on every paired site.

**Optional, signing in to wp-admin with your Central login:** this is separate from pairing. Install a standard OpenID Connect client plugin on the WordPress site, create one more **Traditional web** application in the Logto console, and paste the redirect URI that the plugin shows on its settings page. Use issuer `https://auth.titanzero.io/oidc`, scopes `openid profile email`. Keep at least one local WordPress administrator so you can still sign in if Logto is down.

## Laravel apps (ScheduledAt.Work)

ScheduledAt.Work is one Laravel app (ADR-009). It already has a Central route behind `CENTRAL_SIGNIN_ENABLED`, off by default.

1. Use Logto's official PHP SDK (`composer require logto/sdk`) rather than writing the OIDC exchange by hand.
2. Read `scheduled.env` values from Laravel's `.env` on the server: endpoint is `TITAN_OIDC_ISSUER` without `/oidc`, plus client ID, secret and `TITAN_OIDC_RESOURCE`.
3. Routes: `GET /auth/titan/scheduled/start` calls the SDK sign-in with `TITAN_OIDC_REDIRECT_URI`; `GET /auth/titan/scheduled/callback` calls the SDK callback handler, then the access check, then logs the matching local user in with Laravel's own session.
4. Map the Logto subject (`sub`) to a local user through a link table, never by email.
5. Keep the old password login for staff recovery only, off the public site in integrated mode.

## Next.js apps (SortedAt.Work, SkilledAt.Work)

1. Use Logto's official Next.js SDK (`@logto/next`).
2. Config from the settings file: `endpoint` is the issuer without `/oidc`, `appId`, `appSecret`, `baseUrl` is the app origin, `resources: [TITAN_OIDC_RESOURCE]`, a random `cookieSecret` of at least 32 characters, `cookieSecure: true`.
3. Serve the callback at the registered path (`/auth/titan/field/callback` for Sorted, `/auth/titan/academy/callback` for Skilled) and pass that same URL as the redirect URI when signing in.
4. After sign-in, get the access token for `TITAN_OIDC_RESOURCE` on the server and call the access check before opening the app session.

## Other Node apps

`apps/control-api/src/oidc-http-adapter.mjs` and `oidc-login.mjs` in this repository are a framework-neutral Authorization Code + PKCE flow with one-use state, cookie policy and organisation choice. A Node app can mount them on its own `/auth/titan/<app>/start` and `/callback` paths instead of writing its own.

## Sign out

Each app clears its own session, then sends the browser to Logto's end-session endpoint with a registered post-logout URI (`<app origin>/` or `<app origin>/auth/titan/<app id>/logout`). Central-wide global sign-out (`POST /auth/titan/global-logout`, landing at `https://titanzero.pro/auth/titan/signed-out`) is built, including Central's own session loader, and is off until the operator turns it on with `TITAN_GLOBAL_LOGOUT_ENABLED=1` ([GO_LIVE step 8a](../deploy/GO_LIVE.md)). The allowed app origins are the three legacy ones plus Scheduled, Synced and Solo when their origins are set. Still open: a browser POST from an app's own domain is cross-site and is refused today, and the live test across the apps is the owner's (Central [#6](https://github.com/Masterleeaus/Central/issues/6)).

## Still open before every app can switch on

| Item | Where |
| --- | --- |
| Each product verifies the company hand-back token (Central's side is built, off by default) | Sorted, Skilled, Scheduled, Supercharged |
| Scheduled, Synced and Solo in the access check route: built, on with `TITAN_BILLING_CANONICAL_GRANTS` and the product's audience | Central #100 |
| Supercharged's inbound session revocation path | Supercharged |
| Synced and Solo products built and deployed at their addresses | product owners |
| Switch on the Front Desk pairing route (operator command built; proxy location and a staging run left) | Central #189, #152 |
| Front Desk plugin: ask for `tzfd-entitlements/2` and add the checkout button | Front Desk repository |
| Each product's local account links | Sorted #38, Supercharged #193, Skilled #71 |
| One real staging sign-in per app, then the go/no-go checklist | Central #141, #160 |
