# Front Desk to Central company identity mapping (contract, issue #186)

Status: contract and code for the receiver side. Code: `apps/control-api/src/front-desk-company-mapping.mjs` (identifiers,
binding, tenant context) and `apps/control-api/src/front-desk-pairing.mjs` (`rotateSiteSecret`, `revokeSite`). Tests:
`apps/control-api/test/front-desk-company-mapping.test.mjs`, `apps/control-api/test/front-desk-site-lifecycle.test.mjs`,
`tests/sql/front_desk_pairing_grants.sql` (CI, real PostgreSQL). Related: Central #82, #103, #152, #189; Front Desk #285, #347.

## 1. The rule

A Front Desk integer `company_id` and a Central company UUID are different things. They are never cast, copied,
compared or used as each other. A request reaches a Central company only through a site binding (section 4) and, for a
signed request, a verified tenant context (section 5). An integer in a request, a payload or a local row never selects
a company.

## 2. Identifiers

| Identifier | Owner | Form | Meaning |
| --- | --- | --- | --- |
| Central company id | Central | Lower-case UUID, not nil (`organisations.id`) | The canonical company. The only value stored as a company in Central and in the hosted adapter. |
| Logto organisation id | Central (Logto) | Text (`organisations.logto_organisation_id`) | The organisation claim in a verified identity. It resolves to the Central company UUID by lookup, never by parsing. |
| Front Desk site id | Front Desk site | `^[A-Za-z0-9_.-]{1,64}$` | Identifies one WordPress site. Sent as `X-TZFD-Site`. |
| Front Desk company_id | Front Desk site | Integer (currently `1` on every site) | Local to that site. It is kept on local rows and is never sent as a company identifier. |

## 3. Resolving an identity to a Central company

1. The OIDC identity is verified (issuer and subject) by the existing Central sign-in.
2. The organisation claim is looked up in `titan.organisations` by `logto_organisation_id`. The result is a Central
   company UUID.
3. Membership is checked in Central (`titan.memberships`, active and not expired), as the discovery code already does.
4. Only then does the identity hold a company context. A claim that does not match a membership is refused.

The UUID that comes out of step 2 is the value used from then on. It is not built from the claim text.

### 3.1 Which company a sign-in lands in (owner decision 2026-12-13)

- One company: Central signs the person in to it with no list.
- Several companies: Central shows a list to pick from. The last choice is remembered and shown first, preselected;
  the person still confirms, and live membership is rechecked. A company the person has left is never preselected.
- Apps that sign in through Central get the company chosen in Central's list. They must not pick their own company,
  and must not take one from a token claim, a query string or a form field.
- Supercharged's current rule (use the linked company, error if more than one) is to be replaced: when the person has
  more than one company, send them to Central's list instead of failing. That change is made in the Supercharged
  repository, not here.
- Front Desk sites are not affected: a site is bound to one company by pairing (section 4), not by a person's choice.

## 4. Site binding

- Central holds one row per site (`titan.front_desk_sites`): `site_id` to `organisation_id` (UUID), with `status`
  (`provisioned`, `active` or `revoked`), the SHA-256 of the site secret (`secret_sha256`, present only while
  provisioned or active), `rotated_at` and `revoked_at`. Migrations `0031_front_desk_sites.sql` and
  `0032_front_desk_site_provisioning.sql` define it. They grant nothing to any role.
- Each site has at most one active company. Many sites may belong to one company (one company, several sites).
- The plugin holds the same `site_id` and the company UUID it was paired with. The plugin never stores the Central
  company UUID as its own `company_id`.
- The hosted adapter stores the canonical UUID next to the local integer, keyed by site. It does not rewrite the local
  integer (section 7).

Receiver rule (`resolveRequestCompany`): load the binding for the request's site id. Refuse when it is missing, not
`active` (a provisioned site that is not paired yet is refused with `revoked_mapping` too), for another site, or holds a
value that is not a UUID. If the request names a company, it must equal the
binding's UUID. An integer named in the request is refused with `site_local_id_not_company`.

## 5. Tenant context contract `tzfd-tenant-context/1`

Central (or the hosted adapter) issues a signed context for one site. Its fields are exactly:

| Field | Rule |
| --- | --- |
| `contract` | `tzfd-tenant-context/1`. Any other value is refused. |
| `audience` | `tzfd-front-desk`. Any other value is refused. |
| `siteId` | Must equal the site the request came from. |
| `companyId` | Canonical company UUID. An integer is refused. |
| `issuedAt`, `expiresAt` | UTC instants ending in `Z`. Lifetime at most 300 seconds. Clock skew allowed 60 seconds. |
| `nonce` | 32 lower-case hex characters. Single use for the site until `expiresAt`. |
| `scope` | What the context allows. Tokens separated by one space, sorted, no duplicates, at least one (section 5.1). |

Signature: HMAC-SHA256, lower-case hex, over the canonical JSON of the context (the signing format in `docs/EVENTS.md`,
Signing), keyed with that site's secret (the same per-site secret as pairing, issue #189). The verifier checks, in
order: shape, contract, company id, audience, site, signature (constant time), scope, time window, nonce replay. The
nonce is recorded only after every other check passes. A context without `scope`, or with any extra field, is refused
as `invalid_context`.

Refusal reasons: `invalid_site`, `invalid_context`, `unsupported_contract`, `site_local_id_not_company`,
`invalid_company`, `audience_mismatch`, `site_mismatch`, `bad_signature`, `invalid_scope`, `unknown_scope`,
`scope_not_granted`, `scope_insufficient`, `from_future`, `expired`, `lifetime_invalid`, `replayed`. Refusals are
returned as `{ok: false, reason}` and never change state. A verified context returns `{ok, companyId, siteId, scope}`.

### 5.1 Scope (least privilege)

Known scopes (`TENANT_CONTEXT_SCOPES`): `entitlements.read` (the entitlements route) and `hosted.request` (the pairing
`operations` example). No wildcard exists. The receiver passes two settings to `verifyTenantContext`:

- `grantedScopes`: the scopes this site is allowed. Required, non-empty, known scopes only.
- `requiredScope`: the one scope this request needs. Required, and it must be in `grantedScopes`.

Wrong receiver settings throw (a configuration error, fail closed). For a correctly signed context:

| Context scope | Result |
| --- | --- |
| Malformed (empty, unsorted, duplicate, wrong separator, upper case, not a string) | `invalid_scope` |
| Holds a token that is not a known scope | `unknown_scope` |
| Holds a known scope the site is not granted (widened) | `scope_not_granted` |
| Does not include `requiredScope` | `scope_insufficient` |

Scope is checked after the signature, so a caller without the site secret cannot learn what a site is granted. Example:

```json
{"audience":"tzfd-front-desk","companyId":"0b9e4c1a-2d3f-4a5b-8c6d-7e8f9a0b1c2d","contract":"tzfd-tenant-context/1",
 "expiresAt":"2026-06-01T10:04:00.000Z","issuedAt":"2026-06-01T10:00:00.000Z","nonce":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
 "scope":"hosted.request","siteId":"site-one"}
```

`scope` was added to `tzfd-tenant-context/1` before any issuer or route exists, so no live context lacks it.

TO DECIDE (owner): which scopes each site or plan level is granted, where the grant is stored, and whether the two
scope names are final once Front Desk (#285, #347) agrees the hosted operations.

## 6. Lifecycle of a site binding

This is what the code does today. Pairing is `front-desk-pairing.mjs` (issue #189); rotation and disconnect are
`rotateSiteSecret` and `revokeSite` in the same file, operator functions with no route. The pairing and entitlement
routes are mounted only with `TITAN_FRONT_DESK_PAIRING_ENABLED=1`.

| Event | What the code does |
| --- | --- |
| Provision (operator) | `provisionSiteSecret` creates the row as `provisioned`, already bound to one company, and returns the site secret once. Only its SHA-256 is stored. A site id that already has a row (any status) is refused. |
| Connect (first pairing) | A single-use code minted for the same company moves the site to `active`. Pairing never creates, rotates or returns a secret. A code for another company gets 409 `company_change_required` and the code is not used up. |
| Re-pair, same company | Allowed while `active`. `planSiteBinding` returns `rotate` (name kept for the log); nothing changes but the used code. The secret stays the same. |
| Company change | Refused with 409 `company_change_required`. No function moves a site to another company. |
| Key rotation | `rotateSiteSecret` (provisioned or active site, same company) returns a new secret once, replaces the stored hash and sets `rotated_at`. The old secret stops at once: entitlements answer 401, tenant contexts fail `bad_signature`, and pairing answers 503 `secret_unavailable` until the signing config holds the new secret. Binding and company do not change. |
| Disconnect | `revokeSite` (provisioned or active site, same company) sets `revoked`, clears the secret hash and sets `revoked_at`. The binding then resolves to `revoked_mapping`, pairing is refused and entitlements answer 401. Returns `false` for an unknown site, another company's site or one already revoked. Local bookings, customers and integer ids are not touched. |
| Plugin upgrade or downgrade | The binding and ids do not change. Contract strings are matched exactly (`central-pairing/1`, `tzfd-entitlements/1`, `tzfd-tenant-context/1`). There is no version negotiation: an unknown version is refused. |
| Recovery | A lost secret on a live site: `rotateSiteSecret`. A revoked site: no code path. It cannot be paired, rotated or provisioned again under the same site id. |

Both lifecycle functions take the caller's company UUID (from a verified Central session) and change a site only when it
is bound to that company. An integer company id is refused.

Defaults recorded 2026-12-13, **owner review**. The code above already behaves this way, except that no screen or
route yet lets a company admin mint a code (`mintPairingCode` has no route):

- **Who claims a site (owner review):** the operator provisions a site for one company (`provisionSiteSecret`), and
  that company's admin mints the pairing code that the site uses to connect. A code for another company is refused.
- **Company change (owner review):** a site cannot move between companies. The operator disconnects it
  (`revokeSite`), and the new company pairs it as a new site id.
- **After a revoke (owner review):** a revoked site id is never reused, for any company.
- **Rotated secret (owner review):** the operator delivers the new secret to the site, as at provisioning. Central
  never sends it to the plugin over the network.

Still to decide (owner): how long revoked rows are kept.

## 7. Local identity is kept

- Front Desk integer ids on bookings, customers and other local rows stay as they are. They are not rewritten as
  platform ids.
- The hosted adapter maps `(site_id, local integer id)` to the Central company UUID and to its own records. A local id
  is only ever read inside its site.
- Any response that crosses sites carries the canonical UUID, never a local integer.

## 8. Test coverage

`apps/control-api/test/front-desk-company-mapping.test.mjs` covers:

- valid mapping and a valid signed context resolving to the UUID and its scope;
- scope: missing, malformed, unknown, widened beyond the grant, not covering the request, checked after the signature,
  and receiver settings that are missing or unknown;
- wrong company (`company_mismatch`), and an altered company id that breaks the signature;
- cross-site access (a context for another site, and a binding for another site);
- missing mapping and revoked mapping;
- replay of a context, and a refused context not using up its nonce;
- multiple sites bound to one company, each only for its own site;
- integer ids in a context, a request, or a stored binding (never a company);
- malformed identifiers (lower-case rule, nil UUID, non-UUID text);
- company change refused on re-pair;
- a verifier with no usable secret refuses to run.

`apps/control-api/test/front-desk-site-lifecycle.test.mjs` covers rotation (new secret once, hash only, old secret
refused), revoke (then refused, revocation final) and refusal for another company. `tests/sql/front_desk_pairing_grants.sql`
checks the database role, grants and row-level security in CI (migration 0037).

## 9. Not done here

What is on main: migration 0037 creates the `titan_front_desk_pairing` role, its grants and forced row-level security
on the three Front Desk tables (0044 adds the plan level tables and the `titan_front_desk_billing` role).
`POST /api/tzfd/pair` and `GET /api/tzfd/entitlements` are mounted by `server.mjs` only with
`TITAN_FRONT_DESK_PAIRING_ENABLED=1`; the proxy templates publish both with their own rate limit and a 4 KiB body cap
(`deploy/proxy/routes.json`).

Still not done:

- No route or screen for minting a pairing code, provisioning, rotating or revoking a site. These are operator
  functions in `front-desk-pairing.mjs` only.
- No issuer for `tzfd-tenant-context/1` exists yet; only the verifier.
- The plugin's `central-pairing/1` pairing exchange and this `tzfd-tenant-context/1` context are separate contracts.
  The plugin side must use the matching one before a live exchange (issue #189, Front Desk repository).
- The section 6 defaults wait for the owner's review, and the retention of revoked rows is undecided.
