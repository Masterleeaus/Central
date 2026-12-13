# Subscription lifecycle and entitlements

Status: implemented as a provider-agnostic core in `packages/control-plane`, with a PayPal adapter and webhook route that
are off by default (`TITAN_BILLING_PROVIDER` unset). The plan catalogue holds the owner's real plans and prices
(owner decision 2026-12-13, "Plans and prices" below).

Billing provider: PayPal (owner decision, 2026-12-13). Items marked
**TO DECIDE** are open product, finance or security decisions. The code does not invent answers to them.

## Boundaries

- Payment credentials, card data and bank details never enter this repository or its database. A provider adapter
  receives the provider's signed webhook body and turns it into a `ProviderEvent`: identifiers, a state, a plan id,
  add-on ids and dates. Nothing else is read or stored.
- The webhook signing secret is loaded by the caller from its own secret store. It is passed in per call and is never
  logged, stored or committed here.
- Entitlements change only through `CentralProvisioner` (`src/provisioning.ts`), with the revision the change was
  computed from. Nothing in this feature writes SQL to `titan.entitlements` directly.

## Modules (`packages/control-plane/src`)

| Module | Role |
| --- | --- |
| `subscription-model.ts` | States, the transition table, and the pure mapping from a snapshot to one entitlement change per application. |
| `plan-catalogue.ts` | Declared plans and add-ons, validated when the module loads. Resolves a plan and add-ons to features per application. |
| `webhook-verifier.ts` | HMAC-SHA256 over the raw body, a timestamp tolerance, and constant-time comparison. |
| `billing-adapter.ts` | The adapter interface a provider implements: `verify` and `parse`. |
| `subscription-lifecycle.ts` | The service: verify, dedupe, order, check the transition, map, mutate through the provisioning port, record. |
| `billing-ledger-pg.ts` | PostgreSQL ledger (migration 0015) and entitlement reader (through the organisation-scoped read snapshot). |
| `paypal-billing-adapter.ts` | PayPal adapter: offline signature check, CRC32, and the PayPal subscription to snapshot mapping. |
| `paypal-certificate-cache.ts` | Fetches and caches PayPal's signing certificate for an allowed URL, through an injected fetch. |
| `paypal-api-client.ts` | Reads one subscription from PayPal's REST API for a renewal (client-credentials token, cached). |
| `provisioning.ts` | `entitlement_update` now also accepts `features` and `expiresAt`, and revokes sessions on any reduction. |

## State model

States: `trial`, `active`, `grace` (payment failed), `cancelled`, `refunded`, `expired`.

A subscription may start in `trial` or `active`. Transitions allowed by `SUBSCRIPTION_TRANSITIONS`:

| From \ To | trial | active | grace | cancelled | refunded | expired |
| --- | --- | --- | --- | --- | --- | --- |
| (none) | yes | yes | no | no | no | no |
| trial | yes | yes | yes | yes | yes | yes |
| active | no | yes | yes | yes | yes | yes |
| grace | no | yes | yes | yes | yes | yes |
| cancelled | no | yes | no | yes | yes | yes |
| refunded | no | no | no | no | yes | no |
| expired | no | no | no | no | no | yes |

A self-transition (for example `active` to `active`) is a renewal or a date update. `refunded` and `expired` are terminal:
a later event cannot move a subscription back to an access state. A new paid period after expiry is a new subscription id.

## Mapping to entitlements

Each snapshot produces one change per application (`field`, `desk`, `academy`). Features are the union of the plan and
its add-ons for that application, sorted. An application the plan does not cover maps to `revoked` with no features.

Plans are sold per app (owner decision 2026-12-13), so an organisation can hold several subscriptions. The lifecycle
therefore writes only the applications the event's plan and add-ons cover (`coveredApplications`): a Supercharged
subscription never revokes the `field` entitlement a Sorted subscription pays for. A plan that grants nothing yet
(Front Desk, Scheduled, Synced, Solo) records the subscription state and writes no entitlement. Known limits: a plan
change inside one subscription from one app to another leaves the old app's entitlement until its `expires_at` (the
paid period end); and two subscriptions for the same app in one organisation share one entitlement row, so the later
event wins.

| Subscription state | Entitlement state | Features | expires_at |
| --- | --- | --- | --- |
| trial | `trialing` | granted | `trialEndsAt` (required) |
| active | `active` | granted | `periodEndsAt` (required; renewal moves it forward) |
| grace | `active` | granted | `graceEndsAt` (required). **TO DECIDE**: grace length and who sets it |
| cancelled, with `accessEndsAt` | `active` | granted | `accessEndsAt` |
| cancelled, no `accessEndsAt` | `revoked` | none | null. **TO DECIDE**: immediate or end-of-period cancellation |
| refunded | `revoked` | none | null. **TO DECIDE**: partial refunds and disputes/chargebacks (not modelled) |
| expired | `expired` | none | null |

A missing required date is a rejected event, not an open-ended grant. An unknown plan or add-on is rejected.

## Plans and prices (owner decision 2026-12-13)

All prices are Australian dollars per month, GST included, except Skilled, which is per course. The prices in
`plan-catalogue.ts` (`offer`) are display and reference data only: Central never charges from them. PayPal charges its
own plan's price, and each PayPal plan id maps to one Central plan id through `TITAN_PAYPAL_PLAN_MAP`. Keep the PayPal
plan prices equal to this table. `test/plan-catalogue.test.mjs` checks the catalogue against it.

### Front Desk hosted AI (for the Front Desk WordPress plugin)

Cancelling returns the site to the free plugin.

| Plan id | Plan | A$ / month |
| --- | --- | --- |
| `frontdesk_assistant_light` | AI Assistant, Light | 19 |
| `frontdesk_assistant_standard` | AI Assistant, Standard | 29 |
| `frontdesk_assistant_heavy` | AI Assistant, Heavy | 39 |
| `frontdesk_agent_team_light` | AI Agent Team, Light | 79 |
| `frontdesk_agent_team_standard` | AI Agent Team, Standard | 99 |
| `frontdesk_agent_team_heavy` | AI Agent Team, Heavy | 129 |

- **AI Assistant** includes: answers site enquiries, guided booking, drafts replies and quotes for the owner to approve,
  owner summaries, handover to a person, replies in the customer's language. No text messages.
- **AI Agent Team** includes everything in the Assistant, plus: books, moves and cancels appointments, collects quote
  details, approved follow-ups and callbacks, and asks the owner before decisions. SMS and voice use the owner's own
  Twilio and are not live yet.
- Light, Standard and Heavy are usage levels. The owner set no Smart Task numbers for them.

### Apps (per app, per month, three AI options each)

| App | Your own AI keys | Standard AI | Unlimited AI |
| --- | --- | --- | --- |
| Scheduled (ScheduledAt.Work) | `scheduled_byo_keys` 49 | `scheduled_standard_ai` 59 | `scheduled_unlimited_ai` 89 |
| Supercharged | `supercharged_byo_keys` 99 | `supercharged_standard_ai` 129 | `supercharged_unlimited_ai` 179 |
| Sorted | `sorted_byo_keys` 49 | `sorted_standard_ai` 59 | `sorted_unlimited_ai` 99 |
| Synced (SyncedAt.Work) | `synced_byo_keys` 49 | `synced_standard_ai` 59 | `synced_unlimited_ai` 99 |
| Solo (SoloAt.Work) | `solo_byo_keys` 49 | `solo_standard_ai` 79 | `solo_unlimited_ai` 149 |

Skilled (SkilledAt.Work, the LMS): `skilled_course`, A$59 per course.

- **Your own AI keys:** the customer's own AI provider keys; Central sets no Smart Task limit.
- **Standard AI:** up to 200 Smart Tasks a day per app (`STANDARD_AI_SMART_TASKS_PER_DAY`).
- **Unlimited AI:** fair use of 150,000 Smart Tasks a month (`UNLIMITED_AI_FAIR_USE_SMART_TASKS_PER_MONTH`), counted
  per app for now. **OPEN (owner):** per app or across the whole account. It is one setting,
  `UNLIMITED_AI_FAIR_USE_SCOPE` in `plan-catalogue.ts` (`'per_app'` today); every Unlimited AI plan reads it.

### What each plan grants

| Plans | Application id | Features granted |
| --- | --- | --- |
| `sorted_*` | `field` | `session:open`, `clients:read`, `jobs:read`, `visits:read`, `team:read` |
| `supercharged_*` | `desk` | `session:open`, `communications:read`, `agents:read` |
| `skilled_course` | `academy` | `session:open`, `courses:read`, `learners:read`, `certificates:read` |
| `scheduled_*` | `scheduled` | `session:open`, `bookings:read` (only when `TITAN_BILLING_CANONICAL_GRANTS` lists `scheduled`) |
| `synced_*` | `synced` | `session:open` (only when `TITAN_BILLING_CANONICAL_GRANTS` lists `synced`) |
| `solo_*` | `solo` | `session:open` (only when `TITAN_BILLING_CANONICAL_GRANTS` lists `solo`) |
| `frontdesk_*` | not an application | nothing (pending, see Front Desk below) |

The three AI options of an app grant the same features; they differ in price and Smart Task allowance only. The
granted features are `session:open` plus every key `product-entitlement-map.json` maps for that application. Scheduled,
Synced and Solo use their product id as application id (`canonicalRegistry` in `applications.ts`, integration before
go-live, 2026-12-13) and grant `session:open` plus the keys the product registry declares for them (Scheduled:
`bookings:read`). Their rows need migrations 0039 (`scheduled`) and 0045 (`synced`, `solo`). They are written only for
the ids in `TITAN_BILLING_CANONICAL_GRANTS` (comma list from `scheduled`, `synced`, `solo`; unset is off). With the
setting on, Central checks at startup that the database allows each listed id and refuses to start otherwise, and an
access reduction bumps that app's session generation and emits `session_revoked`, as for the other apps. Unset, their
subscriptions are recorded and grant nothing, as before.

**OPEN:** Skilled is priced per course. A PayPal subscription plan is monthly; whether a course is sold as a PayPal
plan, a one-off order, or something else, and how a course reaches Central, is not decided. `skilled_course` grants
`academy` access while its subscription snapshot is active, like any plan.

## Plan catalogue

Plans and add-ons share one id space. Each grants features per application and, for plans, carries an `offer` (price
and description). Validation at load:

- ids match `^[a-z][a-z0-9_]{0,63}$` and are unique across plans and add-ons;
- every product is a known application (`field`, `desk`, `academy`);
- every feature is one the application's registry declares (the actions in `applications.ts`), listed once;
- every plan and add-on grants at least one product, except a plan whose offer gives `pendingGrants` (why it grants
  nothing yet); `pendingGrants` beside a grant is refused; there is at least one plan;
- every declared plan has an offer: product, display name, a positive whole `amountCents`, `currency` `AUD`,
  `gstIncluded` true, `interval` `month` or `course`, description, included and not-included items, AI option and the
  matching Smart Task allowance (200 a day for Standard AI, 150,000 a month for Unlimited AI with the scope setting,
  none for own keys); a Front Desk plan names its `planLevel` (`assistant` or `agent_team`) and usage level and has no
  AI option; unknown offer fields are refused. Add-ons carry no offer.

Errors list every problem at once. There are no add-ons today.

### Product keys (issue #104)

The keys each product checks are the owner-role actions in `applications.ts`. Each one is granted by the plans listed
in `product-entitlement-map.json` (`plans`), and `test/product-entitlement-keys.test.mjs` checks allowed and denied for
every key.

| Product (application id) | Keys | Granted by |
| --- | --- | --- |
| Sorted (`field`) | `session:open`, `session:continue`, `clients:read`, `jobs:read`, `visits:read`, `team:read` | `sorted_*` |
| Supercharged (`desk`) | `session:open`, `session:continue`, `communications:read`, `agents:read` | `supercharged_*` |
| LMS, repository Skilled (`academy`) | `session:open`, `session:continue`, `courses:read`, `learners:read`, `certificates:read` | `skilled_course` |
| Scheduled (`scheduled`) | `session:open`, `session:continue`, `bookings:read` | `scheduled_*` |
| Synced (`synced`) | `session:open`, `session:continue` | `synced_*` |
| Solo (`solo`) | `session:open`, `session:continue` | `solo_*` |

`session:continue` is checked on every protected request by `apps/control-api/src/session-security.mjs`. Every plan
that grants `session:open` also grants it, and every role that may open a session may continue it (2026-12-13).
Scheduled, Synced and Solo plans write their entitlement rows only for the apps listed in
`TITAN_BILLING_CANONICAL_GRANTS` (PRs #200 and #201).

Default deny: a product with no active or trialing entitlement, an expired one, or one whose plan does not grant the
key is refused (`entitlement_missing`, `entitlement_expired` or `feature_denied`).

Price ids map to catalogue ids in the adapter, never the other way round.

## Smart Task limits

The allowance of each plan is data: `smartTaskAllowance(PLAN_CATALOGUE, planId)` returns `{ kind: 'own_keys' }`,
`{ kind: 'daily_limit', perDay: 200, scope: 'per_app' }` or `{ kind: 'monthly_fair_use', perMonth: 150000, scope }`.

**Enforced where Smart Tasks are created** (`apps/control-api/src/smart-task-limits.mjs`, migration 0044; details in
[SMART_TASKS.md](SMART_TASKS.md#limits)). The Smart Task routes (`TITAN_SMART_TASKS_ENABLED=1`, off by default) mount
the orchestrator with this limits source; while they are off, no customer is limited.

- Each task carries the app it runs for (`productId`, `titan.smart_tasks.product_id`).
- Tasks are counted when created, per organisation, app and Australia/Melbourne day (Standard AI) or calendar month
  (Unlimited AI, per app; per account if `UNLIMITED_AI_FAIR_USE_SCOPE` changes). Own-keys plans are never limited.
- The plan comes from the organisation's subscriptions whose access has not ended: the PayPal route now records each
  subscription's `plan_id` and `access_until` in `titan.billing_subscriptions`. No current plan: no limit, as before.
  Subscriptions last changed before migration 0044 have no plan id until their next event.
- Over the limit, a new task is refused with `daily_limit_reached` or `monthly_limit_reached`. Counting is a conditional
  upsert in the same transaction as the task, so concurrent creates cannot exceed the limit.
- Open (owner): whether Unlimited AI fair use should refuse, as built, or warn or slow down instead.

## Front Desk hosted plans and retired Pro controls (issue #153)

The Front Desk WordPress plugin (shown to customers as Scheduling & Enquiries Manager) has one free local plugin and two
paid hosted services: **Assistant** and **Agent Team**. Central records which one a site has in
`titan.front_desk_sites.plan_level` (`free`, `assistant` or `agent_team`, migration `0031`), and the plugin reads it from
`GET /api/tzfd/entitlements` ([FRONT_DESK_PAIRING.md](integration/FRONT_DESK_PAIRING.md)).

Retired, by the owner's one-plugin policy of 2026-11-15. Central has none of these and must not add them:

- a paid Pro extension, its download, its update channel or its licence key;
- hosted AI sold as a fourth plan beside Free, Assistant and Agent Team;
- any control that switches off or limits the local Free booking features in WordPress.

Still required for the two hosted plans: signed billing events (the webhook rules below), the site binding from pairing,
consent, and an audit row for every change. Cancelling, a grace period running out or a refund changes `plan_level`
back to `free` and never stops the plugin itself.

**Prices:** the owner's decision of 2026-12-13 (Light, Standard and Heavy for each, "Plans and prices" above) replaces the
single prices of 2026-11-18 (Assistant A$29, Agent Team A$99; the same amounts are now the Standard levels). Central keeps the prices
as display data only. Billing provider: PayPal (owner decision, 2026-12-13). Central starts a Front Desk checkout
(`POST /api/tzfd/checkout`, below); the button that calls it is in the plugin repository.

**Wired** (off unless `TITAN_FRONT_DESK_BILLING_ENABLED=1`, which needs `TITAN_BILLING_PROVIDER=paypal`):

- Each `frontdesk_*` plan names its `plan_level`; `frontDeskPlanLevelForSnapshot` gives the level for a subscription
  snapshot (`assistant` or `agent_team` while trial, active, grace or cancelled with a paid end; `free` after a refund,
  expiry or cancellation without one).
- The PayPal route, after the lifecycle has applied an event for a `frontdesk_*` plan and in the same transaction, sets
  `plan_level` and `plan_level_until` on the organisation's paired sites (`apps/control-api/src/front-desk-plan-levels*.mjs`).
  Other plans never touch `plan_level`. Each subscription keeps one grant with its billing position
  (`titan.front_desk_plan_grants`), so a duplicate or older event changes nothing; a failed write leaves the event
  `pending` for redelivery. Several Front Desk subscriptions: the highest level still running wins.
- Every site level change is audited in `titan.front_desk_plan_level_audit` (from, to, until, the subscription and a
  digest of the event id).
- Lapse with no event: `GET /api/tzfd/entitlements` recomputes the level from the grants and writes `free` back (audited
  as `read_check`). Even without that step the route reports `free` once `plan_level_until` has passed.
- Database: migration 0044 adds the role `titan_front_desk_billing` (UPDATE of `plan_level` and `plan_level_until`
  only, the scoped organisation's live sites only, no secret hashes). The pairing role still cannot change the level.
- The plugin reads the level with `tzfd-entitlements/2` (signed, expires within 300 s and never after the paid end) or,
  until it moves to `/2`, the unchanged `tzfd-entitlements/1` ([FRONT_DESK_PAIRING.md](integration/FRONT_DESK_PAIRING.md)).

**Binding (default, reversible):** one Front Desk subscription covers every site paired to the organisation in its
PayPal `custom_id`, including sites paired later. Chosen for the build on 2026-12-13, not an owner decision. Changing to
one subscription per site needs checkout to name the site and a site column on the grant; nothing else moves.

**Left:**

1. Owner question: one subscription per site, or one per organisation for all its sites (built as the latter).
2. The usage level (Light, Standard, Heavy) is not in `tzfd-entitlements/1` or `/2`, which return `plan_level` only. Telling the
   plugin or the hosted AI service the usage level needs a contract change agreed with the Front Desk repository.
3. A subscription that changes from a Front Desk plan to a non-Front-Desk plan keeps its last Front Desk grant until
   that grant's end. PayPal plan changes within one subscription are not expected.
4. Not yet run against PayPal sandbox or staging.

## Front Desk checkout (issue #157)

`POST /api/tzfd/checkout`, contract `tzfd-checkout/1` (`front-desk-pairing.mjs`, mounted by `front-desk-pairing-mount.mjs`).
Off unless `TITAN_FRONT_DESK_CHECKOUT_ENABLED=1`. With it on, startup also needs `TITAN_FRONT_DESK_PAIRING_ENABLED=1`,
`TITAN_BILLING_PROVIDER=paypal` with every PayPal setting, `TITAN_FRONT_DESK_BILLING_ENABLED=1` (without it a paid plan
would never reach the site), at least one `frontdesk_*` plan in `TITAN_PAYPAL_PLAN_MAP` with each mapped from exactly one
PayPal plan, and a valid `TITAN_FRONT_DESK_SITE_URLS_FILE`. Startup names every missing item.

Request: the same headers as the entitlements read (`Authorization: Bearer <site secret>`, `X-TZFD-Contract:
tzfd-checkout/1`, `X-TZFD-Site`, `X-TZFD-Timestamp`, `X-TZFD-Nonce`) and `Content-Type: application/json`, with exactly
`{"contract":"tzfd-checkout/1","site":"<site id>","nonce":"<the header nonce>","plan":"frontdesk_assistant_standard"}`.

What Central does:

1. Checks the site is paired (`active`) and the secret matches, then records the nonce, so a replay never reaches PayPal.
2. Maps the plan through `TITAN_PAYPAL_PLAN_MAP`. A plan that is not a mapped `frontdesk_*` plan is refused.
3. Refuses the level the site already has, and a lower level while a higher one is running (no second subscription,
   no double charge). Moving from Assistant to Agent Team is allowed; cancelling the Assistant subscription in PayPal is
   then the customer's step (the higher level wins meanwhile).
4. Calls PayPal `POST /v1/billing/subscriptions` with `custom_id` = the site's company id, `PayPal-Request-Id` derived
   from the site and nonce, and return and cancel addresses on the site's own registered WordPress address:
   `<address>/wp-admin/admin.php?page=tzsem-ai-services&tzsem_checkout=return` (or `=cancel`).
5. Returns only the approve link, signed like the entitlements reply:
   `{"contract":"tzfd-checkout/1","site":...,"nonce":...,"issued_at":...,"expires_at":...,"approve_url":"https://www.paypal.com/..."}`.

The return to the site proves nothing. `plan_level` changes only when the verified PayPal webhook for that subscription
arrives (`BILLING.SUBSCRIPTION.ACTIVATED`), through the Front Desk plan level writer above. Logs carry the outcome and the
plan id, never the approve link, PayPal ids, the secret or the nonce.

| Status | Meaning |
| --- | --- |
| 200 | Signed reply with `approve_url` (`https://www.paypal.com/...`, or `www.sandbox.paypal.com` with the sandbox API). |
| 400 | Bad headers, body or fields; `plan_not_available` for a plan that is not mapped. |
| 401 | Missing or wrong secret, site revoked or not paired yet. |
| 405, 413, 415, 429 | Wrong method, body over 4096 bytes, not JSON, rate limit. |
| 409 | `replayed` nonce, `plan_already_active`, `higher_plan_active` (both with the current `plan_level`). |
| 502 | `checkout_refused`: PayPal refused the request (for example an inactive plan). |
| 503 | `payment_provider` (PayPal unreachable or a bad answer, `retry-after: 60`), `site_url_not_registered`. |

Site addresses: `node tools/front-desk-sites/cli.mjs set-site-url --site <id> --company <UUID> --site-url https://...`
(or `--site-url` on `provision`) writes `TITAN_FRONT_DESK_SITE_URLS_FILE`. They are kept in a file rather than a
database column so this needs no migration; a column on `front_desk_sites` is the later home if the owner wants it.

Tests: `apps/control-api/test/front-desk-entitlements-checkout.test.mjs` (plan not in the map, replayed nonce, revoked
or unpaired site, PayPal outage 503 and refusal 502, already on the plan, lower while higher, upgrade allowed, no
address, nothing granted by the checkout itself), `front-desk-checkout-mount.test.mjs` (startup checks, end to end with a
fake PayPal), `packages/control-plane/test/paypal-create-subscription.test.mjs` (request body, input checks before any
call, 401 retry, approve link host).

Left: the plugin's button and return screen (Front Desk repository); a PayPal sandbox run; renewal, cancel and plan
change from inside the plugin (PayPal's own subscription pages for now); one subscription per site instead of per
company (owner question above).

## Webhook verification

Header: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`. One or more `v1` values are accepted (for secret rotation).

Order of checks: header present, header well formed, **signature** (constant time), then **timestamp**. Checking the
signature first means the timestamp check never acts on unsigned content. The tolerance is 300 seconds on either side.
A secret shorter than 32 characters is refused. Real providers have their own schemes; an adapter implements its own
`verify` and may call `verifyWebhookSignature`.

Rejected deliveries (`missing_signature`, `malformed_signature`, `bad_signature`, `stale_timestamp`, `future_timestamp`)
return before any parsing or storage. They are not recorded in the database. **TO DECIDE**: whether to log them
(and for how long, see `RETENTION.md`).

## PayPal

Code: `paypal-billing-adapter.ts`, `paypal-certificate-cache.ts`, `paypal-api-client.ts`, and the route in
`apps/control-api/src/paypal-billing-mount.mjs`.

**Signature.** PayPal signs `<transmission id>|<transmission time>|<webhook id>|<CRC32 of the raw body, unsigned decimal>`
with RSA-SHA256. Only `paypal-auth-algo: SHA256withRSA` is accepted. The certificate URL must be https, with no credentials,
port, query or fragment, on `api.paypal.com`, `api-m.paypal.com`, `api.sandbox.paypal.com` or `api-m.sandbox.paypal.com`, under
`/v1/notifications/certs/`. The route fetches it (redirects refused, 5 second timeout, at most 10 fetches a minute), keeps it
only if it parses as an X.509 certificate with an RSA key that is valid now, and caches it for up to 24 hours. Signature
first, then the transmission time (300 seconds either way). Extra reject codes: `unsupported_algorithm`,
`certificate_url_not_allowed`, `certificate_unavailable`.

**Mapping** (`snapshotFromSubscription`, used both for webhook resources and for a subscription fetched from PayPal's API).
`BILLING.SUBSCRIPTION.*` events (including `UPDATED` and `RE-ACTIVATED`) are read from their own resource, and
`PAYMENT.SALE.COMPLETED` is a renewal (below). `custom_id` must be our organisation id (a UUID). PayPal plan ids map to catalogue plan ids through
`TITAN_PAYPAL_PLAN_MAP`; an unmapped plan is `invalid_payload`. The ordering time is the later of the subscription's
`status_update_time` and the event's `create_time`, because PayPal does not move `status_update_time` for a failed payment
or a plan change.

| PayPal | Snapshot |
| --- | --- |
| ACTIVE, a TRIAL cycle and no REGULAR cycle completed | `trial` until `next_billing_time` |
| ACTIVE | `active` until `next_billing_time` |
| ACTIVE with `BILLING.SUBSCRIPTION.PAYMENT.FAILED`, or SUSPENDED | `grace` until the event time plus `TITAN_PAYPAL_GRACE_DAYS` (default 7) |
| CANCELLED | `cancelled`, access to `next_billing_time` when PayPal still gives one, otherwise revoked now |
| EXPIRED | `expired` |
| APPROVAL_PENDING, APPROVED, any other status or event type | `invalid_payload` |

**Renewals.** PayPal sends `PAYMENT.SALE.COMPLETED` for each paid billing cycle, with only the subscription id in
`resource.billing_agreement_id` (`I-` form). After the signature check passes (never before), the adapter's `resolve` step
fetches `GET /v1/billing/subscriptions/{id}` and applies it as a normal event: event id = the webhook event id, organisation
= the fetched `custom_id`, snapshot from `snapshotFromSubscription`, ordering time = the later of the webhook `create_time`
and the subscription's `status_update_time`. An ACTIVE subscription moves `periodEndsAt` (and the entitlement expiry) to
the new `next_billing_time`. Replay, ordering and transition rules are unchanged: a replayed renewal is `duplicate`, an
older one is ignored, and a renewal for an expired or refunded subscription is `transition_not_allowed`, so it cannot
re-enable access. The API client: OAuth2 client credentials, token cached until 5 minutes before it expires, a 401
refreshes it once; 5 second timeout, redirects refused, 64 KiB response cap; the id must match `^I-[A-Za-z0-9]{1,64}$`
before any URL is built; API base only `https://api-m.paypal.com` or `https://api-m.sandbox.paypal.com`. A fetch or token
failure records nothing and answers 503 with `retry-after: 60`, so PayPal redelivers. A subscription PayPal does not know
(404), or a fetched one whose `custom_id` is not a UUID or whose plan is not mapped, is `invalid_payload` (400). A replayed
renewal still reads the subscription once before the ledger answers `duplicate`.

**Responses.** 200 for applied, duplicate and ignored (out of order). 400 for `invalid_payload`, `transition_not_allowed`,
`organisation_mismatch` and `mapping_invalid`. 401 for any signature or certificate failure. 413 over 64 KiB. 503 when the
certificate cannot be fetched or PayPal's API cannot be read for a renewal, and 500 when processing fails (the event stays
pending). PayPal retries any non-2xx answer. Logs carry the outcome code only, never the body, headers, tokens or secrets.

**Wiring.** `SubscriptionLifecycle` with `PostgresBillingLedger`, `PostgresEntitlementReader` and `CentralProvisioner` on the
main Central pool, actor `billing:paypal`. Startup checks that the service login can read both billing tables as
`titan_trusted_writer`. TO DECIDE item 9 (an authority policy around billing writes) still applies.

### Turning on PayPal billing

Settings (startup stops with a message naming any that are missing or invalid):

- `TITAN_BILLING_PROVIDER=paypal`
- `TITAN_PAYPAL_WEBHOOK_ID`: the webhook id from the PayPal dashboard.
- `TITAN_PAYPAL_PLAN_MAP`: JSON object, PayPal plan id to catalogue plan id, e.g. `{"P-...": "sorted_standard_ai"}`. Every
  value must be a plan in `plan-catalogue.ts` (the list is in `deploy/GO_LIVE.md` step 10). A PayPal plan id still
  containing `REPLACE` (the `deploy/env.example` placeholder) stops startup.
- `TITAN_PAYPAL_GRACE_DAYS`: optional, 1 to 90, default 7.
- `TITAN_PAYPAL_API_BASE`: optional, `https://api-m.paypal.com` (default) or `https://api-m.sandbox.paypal.com`.
- `TITAN_PAYPAL_CLIENT_ID`: the REST app's client id.
- `TITAN_PAYPAL_CLIENT_SECRET_FILE`: absolute path to a file holding only the REST app's secret, readable by the service
  user only (chmod 600; startup refuses group or other access). It is read again for each new token, so a rotation
  needs no restart.

PayPal dashboard (developer.paypal.com, the live or sandbox app):

1. Create the subscription plans, and put each plan id into `TITAN_PAYPAL_PLAN_MAP`.
2. Checkout sets the subscription's `custom_id` to the organisation id. For Front Desk, Central's checkout route does
   this ("Front Desk checkout" above); other apps still need their own checkout.
3. Add a webhook pointing at `https://titanzero.pro/billing/paypal/webhook` for `BILLING.SUBSCRIPTION.ACTIVATED`,
   `BILLING.SUBSCRIPTION.UPDATED`, `BILLING.SUBSCRIPTION.RE-ACTIVATED`, `BILLING.SUBSCRIPTION.SUSPENDED`,
   `BILLING.SUBSCRIPTION.CANCELLED`, `BILLING.SUBSCRIPTION.EXPIRED`, `BILLING.SUBSCRIPTION.PAYMENT.FAILED` and
   `PAYMENT.SALE.COMPLETED`. Leave out `BILLING.SUBSCRIPTION.CREATED`: it carries APPROVAL_PENDING, which is answered
   400 and retried.
4. Copy the webhook id into `TITAN_PAYPAL_WEBHOOK_ID`, the REST app's client id into `TITAN_PAYPAL_CLIENT_ID` and its
   secret into the secret file, and restart the service. Server steps: [deploy/GO_LIVE.md](../deploy/GO_LIVE.md).

Notes:

- A refund alone does not revoke access. Cancelling the subscription in PayPal does.
- Each paid renewal (`PAYMENT.SALE.COMPLETED`) moves access to the subscription's new `next_billing_time`, see "Renewals" above.
- The six `frontdesk_*` plans are in the catalogue. Front Desk's `plan_level` is not an entitlement, so they grant no
  entitlement. With `TITAN_FRONT_DESK_BILLING_ENABLED=1` their subscriptions set `plan_level` ("Front Desk hosted plans" above).
- Each applied event records the subscription's `plan_id` and `access_until` (migration 0044), which Smart Task limits read.

## Processing one verified event

1. Parse with the adapter. A parse failure is `invalid_payload` and is not stored.
2. Take the per-subscription lock (session advisory lock on one connection). Two deliveries for one subscription never interleave.
3. Record the event in `titan.billing_events` as `pending`, or find it already recorded.
   - Already recorded with a final disposition: `duplicate`. Nothing changes.
   - Still `pending` (an earlier attempt failed): processed again. Each write is idempotent (see below).
4. If the subscription is bound to another organisation: `rejected_organisation`.
5. Ordering. Position is `(occurredAt, providerEventId)`. An event older than the last applied position is
   `ignored_out_of_order`. The last applied event itself is re-run, which is how crash recovery works.
6. Transition check against the recorded state. A disallowed transition is `rejected_transition`.
7. Mapping. A mapping error is `rejected_invalid`.
8. For each application: read the entitlement row (with its revision). If it already matches the target, write nothing.
   Otherwise write through `CentralProvisioner` with `expectedRevision` set to the revision read. A concurrent change makes
   the write fail with a revision conflict, and nothing is written. A row that does not exist is created only for
   `trialing` or `active` with features. A trial is created and then updated once.
9. Advance the subscription position, then record `applied` with the request ids written.

If step 8 or 9 fails, the transaction rolls back, the event stays `pending`, and the caller returns a non-2xx response so
the provider redelivers. Request ids are derived from the provider event id, the application and the step. A replay of
a partly applied event finds the entitlements already at target and writes nothing.

Concurrency: the lock serialises one subscription inside this process and across processes that use the same database.
The revision check independently protects each entitlement row.

## Revocation

`CentralProvisioner.apply` bumps the session revocation generation for every member of the organisation, for the affected
application, in the same transaction as the row change and the audit record. This is the same table and upsert that
`revokeAll` uses in `apps/control-api`. A reduction is any of:

- the state leaves `active` or `trialing` (refund, expiry, cancellation without an access end, pause, revoke);
- a feature present before is absent now;
- the expiry moves earlier, or changes from open-ended to a date.

Adding features, keeping the same set, or extending the expiry does not revoke. If the bump fails, the row change and
the audit record roll back with it (tested with a fake database).

## Audit trail

- `titan.provisioning_audit`: one row per applied entitlement command. The request id is derived from the provider event.
- `titan.billing_events`: one row per verified event, with its disposition, a reason, and the request ids it wrote.
  There is one row per provider event id, so a duplicate delivery points at the row it already has. Ignored and rejected events are kept here. The raw provider payload is not stored.
- `titan.billing_subscriptions`: the last applied state and position for each provider subscription, and the owning organisation.

## Database changes

Migration `0015_billing_events.sql` adds the two tables above, with grants to `titan_trusted_writer` only. It is needed
because `provisioning_audit` records only applied commands and keys on request id, so it cannot store an ignored event.
Nothing else stores the last applied position per subscription, and without it the ordering rule cannot be enforced.
Migration numbers 0010 to 0014 are unused. The runner applies versions in ascending order and does not need them to be contiguous.

Migration `0044_front_desk_plan_levels_and_smart_task_limits.sql` adds `plan_id` and `access_until` to
`titan.billing_subscriptions` (nullable), the Front Desk billing role, grant and audit tables, `plan_level_until` on
`titan.front_desk_sites`, and the Smart Task usage table and plan lookup. Its header gives the rollback.

## Testing

`packages/control-plane/test`: `plan-catalogue.test.mjs` (the owner plans and prices, grants, Smart Task allowances, Front
Desk plan levels, and every offer validation refusal), `subscription-model.test.mjs` (transitions, mapping, catalogue), `subscription-webhook.test.mjs`
(signature failure, timestamp tolerance, malformed headers), `subscription-lifecycle.test.mjs` (replay, grace, cancellation,
refund, out-of-order and tie ordering, organisation mismatch, pending recovery, stale revision, feature removal revoking
sessions, per-app subscriptions not revoking each other, plans with pending grants writing nothing), `entitlement-reduction.test.mjs` (what counts as a reduction, atomic rollback, validation) and
`billing-ledger-pg.test.mjs` (the ledger statements, lock, and transaction role). Front Desk levels:
`apps/control-api/test/front-desk-plan-levels.test.mjs` and `front-desk-plan-levels-pg.test.mjs` (non-Front-Desk plans,
replay, two organisations, lapse at read, real PostgreSQL), `tests/sql/front_desk_plan_levels_0044.sql` (grants, scope,
the pairing role still cannot write the level). Smart Task limits: `smart-task-limits.test.mjs`,
`smart-task-limits-pg.test.mjs` and `tests/sql/smart_task_limits_0044.sql`. PayPal: `paypal-billing-adapter.test.mjs` (CRC32 vectors,
certificate URL rules, valid, wrong key, tampered body, wrong webhook id, stale and future time, bad certificate host,
missing certificate, each status mapping, unmapped plan, non-UUID `custom_id`, one run through the lifecycle),
`paypal-certificate-cache.test.mjs`, `paypal-api-client.test.mjs` (api base and id checks, token caching and expiry, 401
refresh, failures, size cap), `paypal-renewal.test.mjs` (renewal extends access, replay, cancelled then expired, out of
order, fetch failure, unknown subscription, unverified delivery makes no call, UPDATED and RE-ACTIVATED), and
`apps/control-api/test/paypal-billing-mount.test.mjs` (off by default, startup checks including API base, secret file
mode and plan-map placeholders, every response code including renewal 503 and 400, server wiring). Keys and certificates are generated inside the tests; none is committed.

The lifecycle tests run the real `CentralProvisioner` and `PostgresEntitlementReader` against a fake database that routes
their SQL (`test/helpers/fake-control-db.mjs`). The fake provider and the in-memory ledger are test-only.

Against a real PostgreSQL 16, migrations 0001 to 0009 and 0015 apply cleanly, the repository's login-role and RLS SQL
suites pass on a fresh database, and the ledger's SQL statements run as `titan_trusted_writer` with the expected results.
The TypeScript ledger has not been run against a real database; it has only the fake-pool tests.

## TO DECIDE

1. Grace length. For PayPal this service sets `graceEndsAt` from `TITAN_PAYPAL_GRACE_DAYS` (default 7). Owner: product and finance.
2. Cancellation: access to the paid period end, or revoke at once. The code does the former when `accessEndsAt` is given.
3. Reactivation: `cancelled` to `active` is allowed (before access ends). Confirm.
4. Trial length, conversion, and whether a trial can be refunded.
5. Plans and prices: decided 2026-12-13 ("Plans and prices"). Still open: any further keys for Scheduled, Synced and
   Solo once those products check more than the keys above; how Skilled's per-course price is sold; add-ons (none decided). Unlimited AI fair use is
   counted per app (owner decision 2026-12-13); what happens at the line (refuse, as built, or warn) is open.
6. More than one subscription in one organisation covering the same application. The model has one entitlement row per
   organisation and application, so the last applied subscription wins for that application. Decide whether this is allowed.
7. Ordering key. Current rule: provider `occurredAt`, then event id. Prefer a provider sequence number if one exists.
8. Expiry without a provider event. Access already ends at `expires_at` through the access check, but the row keeps its
   state until an event arrives. Decide whether a scheduled sweep should set `expired`.
9. Authority for webhook-driven writes. `TrustedProvisioningService` requires an operator actor whose authority was verified,
   which a webhook is not. The lifecycle takes a `ProvisioningPort`, and the composition that wraps it with an authority
   policy for billing actors is not built.
10. Retention of `billing_events`, and whether to store or log rejected deliveries (`RETENTION.md`).
11. Dead letters: a delivery that keeps failing stays `pending` and is retried by the provider. Decide the retry limit and
    alerting.
12. Partial refunds, disputes and chargebacks. Currently only a full refund (`refunded`) is modelled.
13. Webhook secret rotation policy (which secret is current, and how long the old one stays valid).
14. Provider: PayPal (owner decision, 2026-12-13). The adapter and route exist and are off by default, renewals included.
    The plan map can name every catalogue plan. The `plan_level` writer is built, off by default. Open: Front Desk site
    binding (built as one subscription for all the organisation's sites; "Front Desk hosted plans").
