# Titan Central documentation

- [Repository overview](../README.md) and [contributor workflow](../CONTRIBUTING.md).
- [Architecture decisions](../TITAN_ARCHITECTURE_DECISIONS.md).
- [Platform integration handbook](INTEGRATION_HANDBOOK.md): cross-product authority, booking handoffs, identity, failure handling and acceptance gates.
- [Seven-repository platform map](PLATFORM_MAP.md): product responsibilities and documentation hierarchy.
- [Go live: one login for every app](../deploy/GO_LIVE.md): Logto setup tool, settings, database and first sign-in, as copy-paste server steps.
- [Connect your apps](CONNECT_YOUR_APPS.md): how Supercharged, Front Desk, Laravel, Next.js and other apps sign in through Central.
- [Deployment operations](../deploy/OPERATIONS.md) and [proxy configuration](../deploy/proxy/README.md).
- [Canonical company database](../database/README.md), distinct from legacy access migrations.
- [Central launcher](../apps/control-api/CENTRAL_LAUNCHER.md) and [configuration engine](../packages/config-engine/README.md).
- [Brand/workspace reconciliation](central-brand-workspace-reconciliation.md).
- [Cross-product data contract](CROSS_PRODUCT_DATA_CONTRACT.md) for shared entities, identifiers and event shapes.

Historical pass records remain under `docs/records/pass`. Their deployment assumptions and naming describe historical snapshots; current code, migration checksums and reviewed contracts govern current behavior. Logto remains an external identity runtime.
