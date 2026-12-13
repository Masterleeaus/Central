# Titan Central: handover for agents

Status date: 2026-12-10. Branch: `claude/relaxed-cerf-7w15jc`. Draft PR #191.
No active users yet. This document describes the TARGET configuration. Items marked OPEN need an owner decision. Do not invent values for them.

Never write secrets, passwords, tokens or keys into this repo or any doc. Refer to them by name only.

## 1. What Central is

Central is the platform login and control plane for the Titan products. It provides:
- Logto-based sign-in (OIDC) for all products, and a product launcher.
- Organisation and user administration.
- Subscriptions and entitlements per product.
- Pairing of Front Desk WordPress sites to a company.
- Session revocation and global logout across products.
- Privacy ledger, audit events and support console.
- Event outbox and cross-product data contracts.

Products that connect to Central:
| Product | Link name (code) | Public host (target) | Notes |
|---|---|---|---|
| Sorted (field) | `field` | sortedat.work | Field service |
| Supercharged (desk) | `desk` | superchargedat.work | Front Desk WordPress plugin is the pairing client |
| LMS / Skilled (academy) | `academy` | OPEN: confirm host | Other repo |
| Scheduled | `scheduled` | app.scheduledat.work | Other repo |
| Synced | `synced` | app.syncedat.work (reversible default) | Not built yet |
| Solo | `solo` | app.soloat.work (reversible default) | Not built yet |
| Titan Desk | (desk runtime) | app.superchargedat.work | Node app on this server |
| AI FSM / Trade | (ai-fsm runtime) | app.sortedat.work | Node app on this server |

## 2. Repositories

| Repo | Role | Branch |
|---|---|---|
| Masterleeaus/Central | This repo: control API, control plane, launcher, contracts, migrations | `claude/relaxed-cerf-7w15jc` |
| Masterleeaus/supercharged | Supercharged product | `claude/relaxed-cerf-7w15jc` |
| Masterleeaus/titan-zero-trades-front-desk | Front Desk WordPress plugin (read only for Central work) | `claude/relaxed-cerf-7w15jc` |

Inside Central:
- `apps/control-api`: HTTP API (login, pairing, entitlements, logout, service decisions, support, admin).
- `apps/launcher`: product launcher.
- `packages/control-plane`: identity, entitlements, link assertions, feature flags, provisioning. Built output is in `dist/` and must be rebuilt with tsc, which needs a machine with enough memory.
- `packages/config-engine`: config declarations and rollout evaluation.
- `contracts/`: cross-product schemas, event contracts, test vectors.
- `migrations/`: numbered SQL migrations 0001 to 0036 (0029 retired). `database/migrations/` is a separate chain. Which chain is authoritative is OPEN.
- `deploy/`: proxy templates (nginx and Apache), deploy checks.
- `docs/`: design, audits (`docs/audits/2026-12-10-*`), runbooks, release checklists.

## 3. Production server (current state)

Host: AlmaLinux 9.9, DirectAdmin control panel, Apache 2.4.71 web server, CSF firewall. Node 22.23.4, npm 10.9.9.

Central code location on the server: `/home/admin/apps/titan-central/` with `source/`, `deployment/` and `backups/`. `source/` is not confirmed to match the branch above. Verify before deploying.

Running containers (Docker):
- `titan-central-logto-1`: Logto 1.45.0, bound to 127.0.0.1 ports 3100 (app) and 3101 (admin). Logto is Central's sign-in and identity service (owner confirmed).
- `titan-central-postgres-1`: PostgreSQL 17 (internal only). Logto's database today. Which databases it holds has not been checked.
- `anythingllm`: 127.0.0.1:3002. Not part of Central.

Host services:
- PostgreSQL 13.23 on 127.0.0.1:5432, with databases `titan_desk` and `ai_fsm`. Neither has a migration ledger yet.
- MySQL/MariaDB on 0.0.0.0:3306. Not in CSF's allowed list, so blocked from outside. TARGET: bind to 127.0.0.1.
- `titan-desk.service`: Titan Desk, WorkingDirectory `/home/admin/apps/desk`, start script `start-production.sh`, port 3001. Currently not answering on 3001. Must be fixed before the move.
- `ai-fsm.service`: AI FSM, port 3000 on 127.0.0.1. Answers with a 307 redirect.
- Port 5000 (node) on all interfaces: owner must identify it.
- Mail (Dovecot, Exim), DNS (named), FTP (pure-ftpd), SSH on 22.

Public hostnames (current, to verify):
- `titanzero.pro`: `/` returns 302. `/api/tzfd/pair` returns 404 (route not deployed). `/metrics` returns 404. **`/v1/admin` returns 200 publicly. This must be denied at the proxy.** The repo templates deny it (see section 7), but the live DirectAdmin config does not.
- `desk.titanzero.io`: current Titan Desk address (to be retired).
- `trade.titanzero.io`: current AI FSM address (to be retired).

Domains on the server (all DNS zones are managed here):
- `superchargedat.work`, `sortedat.work` (both live, both with `public_html`). `app.superchargedat.work` and `app.sortedat.work` already resolve to this server but are not yet set up as subdomains.

## 4. Target hostnames and move plan

Decided by owner:
1. Titan Desk moves to `app.superchargedat.work`.
2. AI FSM moves to `app.sortedat.work`.
3. Old addresses (`desk.titanzero.io`, `trade.titanzero.io`) are retired, with no redirect.

Steps (not done yet):
1. Backups are done in `/root/backup-app-move-2026-12-09/` (`desk.env`, `ai-fsm.env`, `httpd.conf.bak`).
2. Fix Titan Desk so it answers on 3001.
3. Create the `app` subdomain under each domain in DirectAdmin, with a Let's Encrypt certificate.
4. Add a reverse proxy in the Apache config for each subdomain: Titan Desk to 127.0.0.1:3001, AI FSM to 127.0.0.1:3000.
5. Set `APP_URL` (and `APP_BASE_URL` for AI FSM) to the new hostnames in each `.env`, then restart the services.
6. Remove the old hostnames.
7. Verify each new hostname returns the expected status and that old ones fail.

## 5. Central configuration (target)

Ports and routes:
- Login start/callback: `/auth/central/callback` (only redirect target allowed; see section 6).
- Front Desk pairing: `POST /api/tzfd/pair`, contract `central-pairing/1`. Response carries eight signed fields, signed with `X-TZFD-Timestamp`, `X-TZFD-Nonce` and `X-TZFD-Signature` (HMAC-SHA256 over the exact body bytes). Response never includes the per-site secret.
- Academy service decisions: `POST /v1/integrations/academy/decision`.
- Global logout: fails closed unless `Sec-Fetch-Site` is exactly `same-origin` and `Origin` matches the trusted origin. No query string, no body.
- Private, never public: `/metrics`, `/internal/*`, `/v1/admin/*`. Deny at the proxy with 404.

Environment variable names (values stay on the server; names listed for reference):
- `TITAN_GLOBAL_LOGOUT_ENABLED`: target `1` once the logout loader is verified in staging. Currently off by design. The server refuses to start with it on and no session loader.
- `TITAN_OUTBOX_ROUTES`: operator-set route config for session-revoked events.
- `TITAN_ALLOW_INSECURE_LOCALHOST`: must be UNSET in production.
- `SUPPORT_RATE_LIMIT`: 30 requests per 60 seconds today.
- Front Desk per-site and per-address pairing limits: in code, see `front-desk-pairing.mjs`.
- Pairing signing: needs `signing.operations` (owner list) and a secret lookup from the operator's secret store. Pairing returns 503 without them.
- Feature flag `central.smart_task_orchestration`: default off. Owner name "central-team" is a placeholder.
- Test-only variables (never set in production): `FRONT_DESK_TEST_DATABASE_URL`, `PRIVACY_LEDGER_TEST_DATABASE_URL`.

Operator-level values that are OPEN:
- Owner for the smart-task flag.
- Real `signing.operations` list.
- Logout "all companies" is decided; the sealed ID token is stored on the Central session (see migration 0035).

## 6. Login and OIDC (target)

- Logto is the identity provider (Docker, localhost ports 3100/3101).
- Each product's own server must create its login with `redirectCheckFor(registry, app)`. Until it does, that product's login refuses to start (correct, fail-closed behaviour).
- Redirect URIs are exact: each app's own callback on its own origin. No other app accepts it.
- Global logout ends every company the user is signed into (owner decision, option A).
- PKCE verifier state is pruned by a 5-minute job. Failure logs `oidc_state_prune_failed` with error class and SQLSTATE only, never the message.
- Still needed before go-live: Logto applications and M2M clients for each product. These are owner-only. Not created yet.
- `TITAN_ALLOW_INSECURE_LOCALHOST` must be unset.

## 7. Proxy (target)

The repo templates are the source of truth:
- `deploy/proxy/nginx/locations.conf`
- `deploy/proxy/apache/titan-central-vhost.conf`

Both deny `/metrics`, `/internal/` and `/v1/admin` (exact and sub-paths) with 404 and never proxy them. The live DirectAdmin Apache config (`/usr/local/directadmin/data/users/admin/httpd.conf`) must be brought in line with these templates. Currently it is not.

## 8. Database (target)

- One physical PostgreSQL database for all sites, with per-product schemas and one migration ledger (issue #140). Owner direction (2026-11-18, repeated 2026-12-10): all apps use the same database; no app gets a separate one. Logto keeps its own separate database on the same server (owner decision, 2026-12-13): it is an outside login service that changes its own tables on upgrade, and keeping it apart protects password hashes and lets the apps and the logins be backed up and restored separately. Logto needs PostgreSQL 14 or newer; the host PostgreSQL is 13, so whichever server holds the Logto database must be upgraded first (today it is the Docker PostgreSQL 17 container, which already qualifies).
- Current state: Logto's data is in the Docker PostgreSQL 17 container. Titan Desk and AI FSM each have their own database on host PostgreSQL 13 (`titan_desk`, `ai_fsm`). OPEN: which instance hosts the single database, and how the Titan Desk and AI FSM data moves into it.
- Migrations: apply in order, each in its own transaction. Current repo chain 0001–0036 (0029 retired).
- Migration 0031 (front desk sites), 0032 (provisioned state), 0033 (session revocation scheduled), 0034 (privacy ledger), 0035 (central session sealed ID token), 0036 (purge of pre-seal login-state rows, issue #11).
- Migrations 0031–0035 are tested on PostgreSQL 16 locally. Not yet tested on the production PostgreSQL 13 or 17. Test before applying.
- `schema_migrations` ledger: check every database before any change. A row with version 29 would need a reviewed repair.
- Company boundary: company identifiers are UUIDs. Tables that lack `company_id` are listed in `docs/audits/2026-12-10-table-inventory.md`. The 29 legacy tables are not in the registry. OPEN: whether to register them.

## 9. Products and entitlements

Mapped (in `packages/control-plane/product-entitlement-map.json`):
- Sorted (field): `session:open`, `session:continue`, `clients:read`, `jobs:read`, `visits:read`, `team:read`.
- Supercharged (desk): `session:open`, `session:continue`, `communications:read`, `agents:read`.
- LMS (academy): `session:open`, `session:continue`, `courses:read`, `learners:read`, `certificates:read`.
- `session:continue` (checked on every session) is granted by every plan and role that grants `session:open` (issue #104).

Gaps (must be decided before go-live):
- Scheduled, Synced and Solo use their product id as application id and grant `session:open` and `session:continue` (Scheduled also `bookings:read`)
  when `TITAN_BILLING_CANONICAL_GRANTS` lists them (migrations 0039 and 0045). OPEN: any further keys.
- Plans and prices: decided 2026-12-13 (`docs/SUBSCRIPTIONS.md`, 22 plans in `plan-catalogue.ts`). OPEN: Front Desk plan
  level writer and site binding, Skilled per-course sales, Unlimited AI fair-use scope, Smart Task limit enforcement.
- Subscription states: trial, active, past_due (named `grace` in code), cancelled, expired. OPEN: grace length and owner, cancel now or at period end, reactivation, trial length, refunds and chargebacks, expiry sweep.

Entitlement overrides: company ids are lower-cased once before any rollout decision (fixed in pass 4).

## 10. Events, revocation and contracts

- Event signing: HMAC-SHA256 over canonical JSON, `signature` field, no other header except content-type (see `docs/EVENTS.md`).
- Link assertions: EdDSA compact JWS with Ed25519 keys.
- Freshness checks (24 h age, 5 min future skew): applied only to Scheduled events today. OPEN: extend to all sources (issue #146).
- Session revocation: sender accepts only `field`, `desk`, `academy`, `scheduled` and generation 1 or more. Receiver accepts only schema version 1.
- Cross-product schemas: `contracts/cross-product/v1/` with examples. Owners of Sorted and LMS must confirm the draft shapes for customer, property, job, learner and certification (flagged in each schema with `$comment`).
- Test vectors: `contracts/vectors/v1/MANIFEST.json`, checked by `packages/control-plane/test/contract-vectors-manifest.test.mjs`.

## 11. Security status

Fixed in pass 3–4 (see checklist and `docs/audits/2026-12-10-security-review.md`):
- Cross-tenant replay in smart-task orchestration (feature off by default).
- Logout route requires exact `same-origin`.
- Pairing per-site limit runs after authentication. Dot-only site ids refused.
- Access decisions logged with hashed subject, no secrets.
- CI workflows have no literal passwords (per-run values only).

Open security items (owner decisions):
- Front Desk pairing headers are not HMAC-signed on the request path. The response signing is done.
- Support grants are reusable until expiry (600 seconds). Single-use needs a store.
- Fixed-window rate limiter allows up to 2x at a window boundary.
- Access-decision subject hash is unsalted by default. Set a salt in production.
- Smart-task approver roles and duplicate-signal scope (`smart-task-orchestration.mjs`).
- Pairing site-secret source.
- Live `/v1/admin` is public on `titanzero.pro`.

## 12. Current repo status

- Integration branch head: `9fb7b9a` (pass 4 merged, pushed).
- PR #191: draft, CI green on the pushed head. Owner decides when to mark ready.
- Open GitHub issues: 63. Closed in pass 3 and pass 4: none. Issues need owner items done before closing.
- Test status on the merged head: control-api 1,323 pass / 0 fail / 21 skipped (need a database); control-plane 684 of 684; launcher 67 of 67; config-engine 188 of 188; root Python OK; deploy Python OK; release docs 13 of 13; events conformance 11 of 11.
- Full `tsc` must not be run on the 8 GB machine. Use narrow `node --test` runs.

## 13. Owner-only steps (agents cannot do these)

1. Create Logto applications and M2M clients for each product.
2. Create real secrets, pairing secrets and the CI secret names if a stronger password is wanted.
3. Set DNS and TLS for the new hostnames (domain registrar, and DirectAdmin subdomains with Let's Encrypt).
4. Choose and provision the production PostgreSQL. Confirm the migration ledger.
5. Staging run of migrations 0031–0035 and the live three-app login test.
6. Decide the open items in sections 4 to 11.
7. Approve PR #191 and the merge to main.
8. Close issues only after their checklist is complete.

## 14. Working rules for agents

- Work in a git worktree, one branch per agent (`agent/<name>`). Commit locally with the two trailers below. Do not push or open PRs unless the owner asks.
- Trailers: `Co-Authored-By: Claude <noreply@anthropic.com>` and `Claude-Session: https://claude.ai/code/session_01XhDtc8Tw5PYDfBQY6n7dac`. No model names anywhere in commits, code or docs.
- Tick and close nothing on GitHub. Comment on GitHub only if the owner asks.
- Do not create migrations unless the task says so. Migration numbers are reserved (see section 8).
- Record every behaviour-changing decision with the date in `/home/claude/supercharged-fixes-checklist.md` (outside the repo) and in the relevant doc.
- Never print secret values. Print names only.
