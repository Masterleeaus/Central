# Deployment contract: feature negotiation and mode transitions

Status: draft (contract version `0.2.0-draft`, issue #179). The machine-readable source is
`deploy/DEPLOYMENT_CONTRACT.json`. `deploy/tests/test_deployment_contract.py` checks that this page, the JSON and the
code agree. Nothing here has been run against a live deployment.

There are two modes. **Unified**: Central is the identity authority and the products share one PostgreSQL database.
**Standalone**: one product runs with its own identity authority and its own database, without any sibling.

## Feature negotiation (`feature_negotiation`)

- **How:** Central calls `GET /titan/v1/health` and `GET /titan/v1/version` on each product
  (`packages/control-plane/src/product-probe.ts`). The version answer carries `contractVersion` and `capabilities`.
- **Baseline:** every product declares `health`, `version` and `tenant-link:verify`.
- **Declared today** (`packages/control-plane/src/product-registry.ts`):

  | Product | Extra capabilities |
  | --- | --- |
  | sorted | `jobs:read`, `visits:read` |
  | supercharged | `communications:read`, `agents:read` |
  | lms | `courses:read`, `certificates:read` |
  | scheduled | `bookings:read` |
  | synced | none yet |
  | solo | none yet |

- **Version:** today the reported version must equal the registry version exactly (`contract_version_mismatch`
  otherwise). The target rule is "same major version"; moving to it is an owner decision.
- **Incompatible or unreachable:** the probe reports `healthy: false` with a reason code. Access checks, entitlements
  and OIDC plans never read the probe, and no product fails to start.
- **Unknown capability:** treated as absent. The caller takes its degraded path.
- **By mode:** in unified mode a cross-product feature is used only when the sibling's probe is healthy and the sibling
  reports the capability. In standalone mode no sibling is probed (`not_configured`), so every cross-product feature
  is absent.

## Mode transitions (`transitions`, `transition_rules`)

Two directions: `standalone-to-unified` and `unified-to-standalone`. Steps and rollback for each are in the JSON.

Rules for both directions:

- `company_id` never changes. Legacy keys map through `titan.application_company_links` and are never re-bound.
- Applied migrations are never edited. Source and target are at the same chain version before data moves.
- `titan.identities` rows are never copied. Each side links accounts to its own identity authority.
- One product moves at a time. Writes for it are frozen from the backup until cutover.
- Revocations recorded during the freeze are applied on the target before cutover.
- Sessions from the source identity authority are not honoured by the target; users sign in again.
- Before: a verified backup (restored once to a scratch database), passing acceptance suites on the target, and owner
  approval naming the product, the direction and the rollback window.
- Check: per-company row counts, per-table checksums, one company per legacy key, and the cross-product journey suite
  for a unified target.

**TO DECIDE (owner):** the rollback window, and the version rule. No transition has been run.
