# Smart task orchestration (issue #159)

Status: **implemented, off by default, not mounted on any route.** The state machine, the in-memory store, the
PostgreSQL store (migration `0040_smart_tasks.sql`) and plan limits (migration 0044) are in this repository. The flag `central.smart_task_orchestration`
(`apps/control-api/src/config-declarations.mjs`) defaults to off. No HTTP route calls the orchestrator yet.

Code: `apps/control-api/src/smart-task-orchestration.mjs` (state machine, memory store) and
`apps/control-api/src/smart-task-orchestration-pg.mjs` (PostgreSQL store), `apps/control-api/src/smart-task-limits.mjs`
(limits). Tests: `apps/control-api/test/smart-task-orchestration.test.mjs`,
`apps/control-api/test/smart-task-orchestration-pg.test.mjs`, `apps/control-api/test/smart-task-limits.test.mjs`,
`apps/control-api/test/smart-task-limits-pg.test.mjs`, `tests/sql/smart_tasks.sql` and `tests/sql/smart_task_limits_0044.sql`
(CI, real PostgreSQL). `apps/control-api/test/smart-task-docs.test.mjs` keeps this file in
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

## Tenancy and replay

- Every command checks that the task belongs to `organisationId`. Another organisation gets `not_found`.
- Replay keys include the organisation, so one organisation's stored result is never returned to another.
- Task ids are unique across organisations, so `create` with an id another organisation holds answers
  `duplicate_task`. Owner decision open: scope ids per organisation instead (security review 2026-12-10, item 4).
- The module does not check which roles may approve (item 5 of the same review). The caller must.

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

- No route, worker or executor calls the orchestrator. Wiring it to Front Desk needs the flag owner and the API shape.
- Events are kept in `titan.smart_task_events`. They are not copied to the shared outbox (`titan.outbox_events`); that
  needs an event registry entry and an owner decision.
- Retention of events and results is not set.
- Limits are enforced only where the orchestrator runs, and nothing mounts it yet. What happens at the fair-use line
  (refuse, as built, or warn or slow down) is open; see [SUBSCRIPTIONS.md](SUBSCRIPTIONS.md#smart-task-limits).
- Release status has not been measured on staging. Cross-links: integration master #149, Front Desk plugin issue #1
  (Front Desk repository, not checked from here).
