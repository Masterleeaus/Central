# Front Desk to Central company identity mapping (contract, issue #186)

Status: contract and code for the receiver side. Code: `apps/control-api/src/front-desk-company-mapping.mjs`. Tests:
`apps/control-api/test/front-desk-company-mapping.test.mjs`. Related: Central #82, #103, #152, #189; Front Desk #285, #347.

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

## 4. Site binding

- Central holds one row per site: `site_id` to `organisation_id` (UUID), with `status` (`active` or `revoked`) and
  `revoked_at`. Migration `migrations/0031_front_desk_sites.sql` defines the site, pairing code and request nonce tables. It grants nothing to any role.
- Each site has at most one active company. Many sites may belong to one company (one company, several sites).
- The plugin holds the same `site_id` and the company UUID it was paired with. The plugin never stores the Central
  company UUID as its own `company_id`.
- The hosted adapter stores the canonical UUID next to the local integer, keyed by site. It does not rewrite the local
  integer (section 7).

Receiver rule (`resolveRequestCompany`): load the binding for the request's site id. Refuse when it is missing,
revoked, for another site, or holds a value that is not a UUID. If the request names a company, it must equal the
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

Signature: HMAC-SHA256, lower-case hex, over the canonical JSON of the context (the signing format in `docs/EVENTS.md`,
Signing), keyed with that site's secret (the same per-site secret as pairing, issue #189). The verifier checks, in
order: shape, contract, company id, audience, site, signature (constant time), time window, nonce replay. The nonce
is recorded only after every other check passes.

Refusal reasons: `invalid_site`, `invalid_context`, `unsupported_contract`, `site_local_id_not_company`,
`invalid_company`, `audience_mismatch`, `site_mismatch`, `bad_signature`, `from_future`, `expired`, `lifetime_invalid`,
`replayed`. Refusals are returned as `{ok: false, reason}` and never change state.

## 6. Lifecycle of a site binding

| Event | Result |
| --- | --- |
| Connect (first pairing) | `planSiteBinding` returns `create`. A binding and a per-site secret are created. |
| Re-pair, same company | `rotate`. A new secret replaces the old one. The old secret stops verifying. |
| Company change | `company_change_required`. Refused. The owner must disconnect first. Any reassignment is an explicit owner action, not a re-pair. |
| Disconnect | Binding status becomes `revoked` and the secret is cleared. Local bookings, customers and integer ids stay as they are. |
| Key rotation | Same as re-pair (`rotate`). No change to the binding. |
| Plugin upgrade or downgrade | The binding and ids do not change. Contract versions are negotiated; an unknown version is refused. |
| Recovery | After a revoke, a new pairing code creates a new binding (`create`). The old context and nonces expire. |

Company change, the recovery route for a lost secret, and retention of revoked rows are owner decisions. Their defaults
above are recorded here until the owner decides.

## 7. Local identity is kept

- Front Desk integer ids on bookings, customers and other local rows stay as they are. They are not rewritten as
  platform ids.
- The hosted adapter maps `(site_id, local integer id)` to the Central company UUID and to its own records. A local id
  is only ever read inside its site.
- Any response that crosses sites carries the canonical UUID, never a local integer.

## 8. Test coverage

`apps/control-api/test/front-desk-company-mapping.test.mjs` covers:

- valid mapping and a valid signed context resolving to the UUID;
- wrong company (`company_mismatch`), and an altered company id that breaks the signature;
- cross-site access (a context for another site, and a binding for another site);
- missing mapping and revoked mapping;
- replay of a context, and a refused context not using up its nonce;
- multiple sites bound to one company, each only for its own site;
- integer ids in a context, a request, or a stored binding (never a company);
- malformed identifiers (lower-case rule, nil UUID, non-UUID text);
- company change refused on re-pair;
- a verifier with no usable secret refuses to run.

## 9. Not done here

- The migration does not create grants or row-level security. The owner must approve the role that reads it.
- No route is mounted. The pairing route (issue #189) uses this contract once mounted.
- The Front Desk plugin's `central-pairing/1` wire format and this `tzfd-tenant-context/1` context are not the same
  contract. The plugin side must be aligned before a live exchange (see `docs/integration/` and issue #189).
