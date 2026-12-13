# Smart task orchestration (issue #159)

Status: **implemented, off by default.** The state machine, the in-memory store, the PostgreSQL store (migration
`0040_smart_tasks.sql`), plan limits (migration 0044), the product routes and the outbox copy (migration 0047) are in
this repository. The routes are mounted only when `TITAN_SMART_TASKS_ENABLED=1` (see [Routes](#routes)). The declared
flag `central.smart_task_orchestration` (`apps/control-api/src/config-declarations.mjs`) also defaults to off; the
routes do not read it, the environment variable is the only switch.

Code: `apps/control-api/src/smart-task-orchestration.mjs` (state machine, memory store) and
`apps/control-api/src/smart-task-orchestration-pg.mjs` (PostgreSQL store), `apps/control-api/src/smart-task-limits.mjs`
(limits), `apps/control-api/src/smart-task-http.mjs` and `smart-task-mount.mjs` (routes). Tests:
`apps/control-api/test/smart-task-orchestration.test.mjs`, `smart-task-http.test.mjs`, `smart-task-outbox-pg.test.mjs`,
`apps/control-api/test/smart-task-orchestration-pg.test.mjs`, `apps/control-api/test/smart-task-limits.test.mjs`,
`apps/control-api/test/smart-task-limits-pg.test.mjs`, `tests/sql/smart_tasks.sql`, `tests/sql/smart_task_limits_0044.sql`
and `tests/sql/smart_task_outbox_0047.sql` (CI, real PostgreSQL). `apps/control-api/test/smart-task-docs.test.mjs` keeps this file in
step with the code.

## Contract version

Contract version: `0.2.0` (`SMART_TASK_CONTRACT_VERSION`). It covers the task, event and receipt shapes below and is
carried on every event as `contractVersion`. 0.2.0 added `productId` to the task. Bump it when any of those shapes changes. Draft: not yet agreed with the
Front Desk plugin.

## States

`requested`, `validated`, `approved`, `executing`, `failed`, `paused`, `succeeded`, `compensated`, `manual_intervention`.

| From | To |
| --- | --- |
| requested | validated, failed |
| validated | approved, failed, paused |
| approved | executing, failed, paused |
| executing | succeeded, failed |
| failed | approved, compensated, manual_intervention |
| paused | validated, approved, failed |

`succeeded`, `compensated` and `manual_intervention` are terminal. Resume returns a paused task to the state it was
paused from, or to `failed` when its approval expired while paused. Migration 0040 refuses any other move in the
database too.

## Commands

All commands take `organisationId`, `taskId`, `actorId` and an optional `idempotencyKey`. Each answers
`{ ok: true, task }` or `{ ok: false, code }`.

- `create` (`productId`: the app the task runs for, one of the plan catalogue products, required when limits are on;
  policy: `scope`, `maxAttempts` 1-10, default 3, `approvalTtlMs` 1 s to 24 h, default 15 min, `compensatable`), `validate` (`allowedScopes` from Front Desk), `approve` (approver must differ from requester),
  `pause`, `resume`, `start`, `succeed` (needs a receipt with `outcome: completed`), `fail`, `retry`, `escalate`,
  `compensate` (needs a compensatable policy and a receipt), `read`.
- A prompt or a plan is never a completed task. Only `succeeded` with a `completed` executor receipt counts
  (`isCompletedTask`, `countCompletedTasks`).

Codes: `feature_disabled`, `invalid_request`, `not_found`, `duplicate_task`, `invalid_policy`, `scope_not_permitted`,
`self_approval_refused`, `invalid_transition`, `approval_expired`, `receipt_required`, `retries_exhausted`,
`not_compensatable`, `stale_version`, `product_required`, `daily_limit_reached`, `monthly_limit_reached`.

## Routes

Mounted by `smart-task-mount.mjs` only when `TITAN_SMART_TASKS_ENABLED=1`. Then the service refuses to start unless
`TITAN_SMART_TASKS_PRODUCTS` (products whose service tokens may call), `TITAN_SMART_TASKS_SCOPES` (the policy scopes a
task may name), the OIDC issuer and JWKS, the Central database and migrations 0040, 0044 and 0047 are in place.

| Route | Does |
| --- | --- |
| `POST /v1/smart-tasks` | `create`, then `validate` against `TITAN_SMART_TASKS_SCOPES`. 201, or 200 on replay. |
| `GET /v1/smart-tasks/<taskId>` | `read` one task of the caller's organisation. |
| `POST /v1/smart-tasks/<taskId>/approve` | `approve`. The approver must be an owner or admin (below). |
| `POST /v1/smart-tasks/<taskId>/result` | Executor report: `status` `executing`, `succeeded` (with receipt), `failed` or `compensated` (with receipt). |
| `POST /v1/smart-tasks/<taskId>/escalate` | `escalate` a failed task to `manual_intervention`. |

- Callers: a product service token (`urn:titan-central:product:<id>` audience). The organisation is the token's
  `titan_organisation_id` claim, never the body. The task's app (`productId`) is the calling product (`lms` is
  `skilled`); a body naming another app is refused with `product_mismatch` (403).
- Approval: only an active `owner` or `admin` member of the token's organisation may approve (owner review, decision).
  The role is read from `titan.memberships` through `titan.scoped_member_role` (migration 0047). Anyone else gets
  `approver_not_permitted` (403). The orchestrator still refuses self-approval and expired approvals.
- Limits stay as built: a task over the daily limit or the fair-use line is refused (429, nothing stored).
- Status codes: 400 for `invalid_request`, `invalid_policy`, `receipt_required`, `product_required`; 404 `not_found`;
  422 `scope_not_permitted`; 429 limits; 503 `store_unavailable` (only the error class is logged); other refusals 409.
- No routes for `pause`, `resume`, `retry` or `compensate` without a result. Front Desk has no service token (it pairs
  per site), so it cannot call these routes yet.

## Limits

Owner decision 2026-12-13: Standard AI up to 200 Smart Tasks a day per app; Unlimited AI fair use of 150,000 a month,
counted per app; own AI keys (BYO) not capped by Central. The numbers are plan data (`smartTaskAllowance` in
`plan-catalogue.ts`).

- On when the orchestrator gets a `limits` source (`createPostgresSmartTaskLimits({ pool })` for PostgreSQL). Without
  one, nothing changes: no app id needed, nothing counted.
- With limits on, `create` needs `productId` (else `product_required`). The allowance comes from the organisation's
  current plan for that app: a subscription whose access has not ended (`titan.billing_subscriptions.plan_id` and
  `access_until`, written by the PayPal route from migration 0044). Several plans for one app: the most generous one.
- No current plan for the app: no limit, as before (the task is still counted). Subscriptions last changed before
  migration 0044 have no plan id until their next billing event.
- Calendar: Australia/Melbourne days and months. A day is midnight to midnight there; a month starts on the 1st.
- A task is counted once, when it is created, in the same write as the task row; retries do not count again and a
  failed task still counts. Counting is one conditional upsert per counter (`titan.smart_task_usage`), so two tasks
  created at once cannot both take the last place.
- Over the limit, `create` answers `{ ok: false, code, detail }` and stores nothing. `daily_limit_reached` (Standard AI)
  or `monthly_limit_reached` (Unlimited AI fair use); `detail` has `productId`, `period`, `periodStart` and `limit`.
- Fair-use scope is one constant, `UNLIMITED_AI_FAIR_USE_SCOPE` (`per_app`). `per_account` counts every app of the
  organisation towards one monthly total (counter `_account`) and needs no migration.

## Events

One event per state change: `{ eventId: "<taskId>:<version>", type: "smart_task.<state>", organisationId, taskId,
from, to, at, contractVersion }`. Keyed by `eventId`, so a replayed write adds nothing. `onEvent` receives each event
for observability; a failing observer never changes the task.

Outbox copy (migration 0047; mounted routes with `TITAN_SMART_TASKS_OUTBOX=1`, default off): each event is also
written to `titan.outbox_events` as
`smart_task_changed` v1 from `central` (registry entry in [EVENTS.md](EVENTS.md#smart-task-events-issue-159)), in the
same transaction as the task row and its event. If the outbox write fails, neither the task change nor the event is
kept. The outbox idempotency key is `smart_task:<organisationId>:<eventId>`, so a replay adds no second row. The
payload has ids, states, times and the app only: no task body, actor or receipt. Turn the copy on only once an outbox
route lists `smart_task_changed` for the organisation: the publisher keeps each organisation's events in order, so an
unrouted row holds back that organisation's later events (`session_revoked` included) until it goes dead.

## Retention

Owner decision (audit retention): 1 year. `tools/retention_purge.py` purges `titan.smart_task_events` and
`titan.smart_task_results` rows whose `recorded_at` is older than the cutoff (default 365 days), with
`titan_retention_purger` rights from migration 0047. `--export-table` keeps a minimised copy in
`titan.retention_exports` (events: ids, type, states, contract version, time; results: `ok` and `code` only). Task rows
(`titan.smart_tasks`) are not purged. See [RETENTION.md](RETENTION.md).

## Tenancy and replay

- Every command checks that the task belongs to `organisationId`. Another organisation gets `not_found`.
- Replay keys include the organisation, so one organisation's stored result is never returned to another.
- Task ids are unique across organisations, so `create` with an id another organisation holds answers
  `duplicate_task`. Owner decision open: scope ids per organisation instead (security review 2026-12-10, item 4).
- The module does not check which roles may approve (item 5 of the same review). The mounted route does: owner or
  admin only (see [Routes](#routes)).

## PostgreSQL store (migration 0040)

- Tables: `titan.smart_tasks`, `titan.smart_task_events` (append-only), `titan.smart_task_results` (replay).
- Role: `titan_smart_tasks` (NOLOGIN, granted to `titan_central_app`). No other role has access. No DELETE grant.
- Row-level security on all three tables, keyed by `titan.organisation_id`. No scope: no rows and no writes.
- Each store call is one transaction: `SET LOCAL ROLE titan_smart_tasks`, a 5 s statement timeout, the organisation
  scope as a bound parameter. The task row and its event are written in the same transaction, so a failed move leaves
  neither behind.
- Organisation ids must be `titan.organisations` uuids. Replay keys are stored as SHA-256 digests.
- Migration 0044 adds `titan.smart_tasks.product_id` (nullable for older tasks, must match the task, cannot change),
  `titan.smart_task_usage` (only goes up by one, no DELETE) and `titan.smart_task_current_plans(uuid)` (read only,
  EXECUTE for `titan_smart_tasks` only, returns only the scoped organisation's plans). The role still cannot read
  billing tables directly.
- A guard trigger refuses identity changes, versions that do not go up by one, and moves not in the table above.

## Manual intervention

`escalate` moves a failed task to `manual_intervention`, which is terminal. There is no operator route yet; an
operator reads the task and its events (`listEvents` on the PostgreSQL store) for one organisation.

## Not done

- The executor (Supercharged) and the products' callers are in other repositories; nothing calls the routes yet.
- Front Desk has no service token, so it cannot create tasks through these routes.
- No outbox route sends `smart_task_changed` to a consumer yet (`tools/outbox-routes`), so the copy stays off.
- Task ids are still unique across organisations (open decision above). No operator route for `manual_intervention`.
- Release status has not been measured on staging. Cross-links: integration master #149, Front Desk plugin issue #1
  (Front Desk repository, not checked from here).
