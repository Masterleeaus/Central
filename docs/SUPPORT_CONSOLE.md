# Support console read API (issue #39)

Status: read-only API and tests. Mounted only when the operator plane is on AND both `TITAN_SUPPORT_ROLE_IDS` and
`TITAN_SUPPORT_GRANT_KEY` are set (see `deploy/env.example`). Otherwise `/v1/support/` answers 404. Not a UI. Live
product health is available when `TITAN_SUPPORT_PRODUCT_PROBES=1` (off by default). Provisioning progress is not
available yet and is reported as unavailable.

## Routes

| Method and path | Who | Result |
| --- | --- | --- |
| `GET /v1/support/organisations?logto_organisation_id=` | support role | Exact lookup. Returns the Central organisation id only. |
| `POST /v1/support/grants` `{organisationId, reason}` | support role | Issues a grant for one organisation. `reason` is one of `setup_diagnosis`, `integration_health`, `provisioning_check`. |
| `GET /v1/support/organisations/{id}` | support role and a grant for `{id}` | Overview: organisation, membership counts, entitlements per product, link state counts, recent activity (20), and source freshness. |

Any other method returns 405. Any other path under `/v1/support/` returns 404. No route writes except the audit
record of the call itself. Admin routes are unchanged and do not accept a support grant.

## Authority

The support role is checked by the existing Logto operator authoriser (`createLogtoOperatorAuthoriser` in
`apps/control-api/src/admin.mjs`), configured with a separate list of support role IDs. Role IDs come from operator
configuration (`TITAN_SUPPORT_ROLE_IDS`, checked inside the operator organisation), not from code. Setting the
support variables while the operator plane is off stops startup. Authority is checked on every request. Removing the role takes effect on the next read,
even while a grant is still valid. An unreachable authoriser returns 503 and no data.

Note: the Logto verifier caches a positive membership result for its configured TTL, so the authority decision can
lag a role change by up to that TTL.

## Grants: signed, short-lived, one organisation

Choice: a server-signed value (HMAC-SHA256), not a stored grant. This needs no migration.

- Payload: subject, organisation id, scope `support:read`, issued-at, expiry, and a random id. No personal data.
- Lifetime: 600 seconds by default, at most 900 seconds. A grant is refused at its expiry second.
- Clock skew: a grant is accepted up to 60 seconds before its issued-at time.
- Bound to the subject that requested it and to one organisation. A grant for another organisation or another subject
  is refused.
- Refusal reasons are logged and written to the audit trail as `denied`: `grant_missing`, `grant_malformed`,
  `grant_bad_signature`, `grant_expired`, `grant_not_yet_valid`, `grant_subject_mismatch`,
  `grant_organisation_mismatch`.
- Trade-off: a grant cannot be revoked before it expires. Its lifetime is the bound. Role removal is still caught on
  every read.
- The signing key must be at least 32 bytes and is supplied by the operator (`TITAN_SUPPORT_GRANT_KEY`). It is never
  logged or returned. A placeholder or short value stops startup, naming only the variable.

## Audit

Every call that reaches a support route is recorded in `titan.activity_events` (migration 0011), against the
organisation it concerns, with no data values in the detail:

- `support.organisation.lookup`, `support.organisation.view`, `support.grant.issue`: outcome `success`, written
  before the data is read or the grant is returned. If the record cannot be written, the request fails with 503.
- Denials: outcome `denied`, with the reason code. Written only when the organisation exists. This is best effort and
  does not change the response.

Limit: a lookup that matches no organisation cannot be recorded, because the events table requires an organisation.
Those attempts are written to the structured log only (`support_lookup_unmatched`, no values).

## Live data and unavailable data

- `sources.central`: live, read from Central's database on the request, in one snapshot.
- `sources.activity`: live.
- `products[].health`: live only when a product status provider is supplied and answers in time. Otherwise
  `unavailable` with reason `not_integrated`, `not_configured`, `product_unreachable`, `timeout` or `invalid_response`.
  Product responses are reduced to a status, a checked-at time and, when the status is not `ok`, a reason code from the
  probe list. No other product field is kept.
- `products[].provisioning` and `sources.productProvisioning`: Central's recorded onboarding status (issue #41),
  marked `freshness: "cached"` and `source: "central"`, so it is never mistaken for a live product answer. It is read
  through `OnboardingService.progressForOrganisationId` as `titan_trusted_reader` (migration 0017 already grants the read;
  migration 0046 adds no grant). Per product, `state` is `no_onboarding`, `not_selected`, `pending`, `provisioned` or
  `failed`, with `failureCode` (`not_authorised`, `conflict`, `account_link_review`, `provisioning_unavailable`),
  `attempts`, `accountLinkRequired`, `rolledBack` and `onboardingState`. Owner subject, company name, digests,
  idempotency key and grant ids are never returned. If the record cannot be read (error, 1500 ms timeout, or a row for
  another organisation), provisioning is `unavailable` with reason `onboarding_unavailable`, `timeout` or
  `invalid_record`, and the rest of the view is unchanged.
- `degraded`: true whenever product health is not live or provisioning is unavailable. Cached provisioning does not
  degrade the view. Central data is still returned in full.

Product outages never block the grant, authority or audit checks, which run before the product calls.

## Product health probes

`apps/control-api/src/support-product-status.mjs` wires `probeProduct` (see `docs/PRODUCT_REGISTRY.md`) in as the
status provider. It is built only when `TITAN_SUPPORT_PRODUCT_PROBES=1`; unset or `0` leaves health `not_integrated`,
and any other value stops startup. Setting it without the support variables also stops startup.

- Each overview read probes each product at its registered origin: `GET /titan/v1/health`, then `GET /titan/v1/version`.
  Products with no registered origin are not probed and show `unavailable` / `not_configured`.
- Status: `ok` when both pass; `degraded` when health passes and the version check fails (reason, for example
  `contract_incompatible`); `down` when health fails (reason `timeout`, `network_error`, `redirect`, `http_status`,
  `body_too_large`, `invalid_body` or `health_not_ok`).
- Timeouts: 600 ms per probe request, and the console bounds the whole call at 1500 ms (`timeout`).
- Nothing about the organisation, the operator or the grant is sent to the product. No credentials are sent.
  Redirects are not followed. Bodies are capped at 4096 bytes and never returned.
- The probe is a service-level check, the same for every organisation, so it exposes no tenant data. It runs only
  after the role, grant and audit checks pass. Its result is never read by access checks.
- Probes use plain `fetch`, not the Logto metrics wrapper. There is no cache: every overview read probes again, bounded
  by the per-operator rate limit.

## Rate limit

Every `/v1/support/` route is limited per operator (keyed by the verified Logto subject, so other operators are not
affected). The default is 30 requests per 60 seconds per process (`SUPPORT_RATE_LIMIT` in `src/support.mjs`). A limited
request gets 429 `rate_limited` with `Retry-After`, and it reads no data and writes no audit record. Requests without
a valid token are not counted. The limit is in process, so the reverse proxy must enforce it too in production.

## Tenant scope

Organisation reads run as `titan_trusted_reader` with `titan.organisation_id` set for the transaction, so the
row-level policies in migrations 0006, 0008 and 0011 apply. Each row is also checked against the requested
organisation in application code, and a foreign row fails the read. Lookups return at most one exact match.
Verified against PostgreSQL 16 (see the issue #39 report).

## Not in this round

- Provisioning progress reported live by the products themselves (depends on #29 and the product APIs). The view shows
  Central's own recorded onboarding status instead, marked cached.
- Product-side health and version endpoints. The probe paths are DRAFT until each product repository serves them; until
  then a probed product shows `down` (`http_status` or `network_error`).
- Any write path beyond audit records, and any exceptional-action permission. Owner review, decided 2026-12-13:
  support staff can only look. Changes happen on the company admin page (`/central/admin`) or by the operator
  (`/v1/admin/`, `/v1/onboarding/.../rollback`), so no separate support write permission is built.
