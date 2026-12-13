# Smart task orchestration (issue #159)

Status: **implemented, off by default, not mounted on any route.** The state machine, the in-memory store and the
PostgreSQL store (migration `0040_smart_tasks.sql`) are in this repository. The flag `central.smart_task_orchestration`
(`apps/control-api/src/config-declarations.mjs`) defaults to off. No HTTP route calls the orchestrator yet.

Code: `apps/control-api/src/smart-task-orchestration.mjs` (state machine, memory store) and
`apps/control-api/src/smart-task-orchestration-pg.mjs` (PostgreSQL store). Tests:
`apps/control-api/test/smart-task-orchestration.test.mjs`, `apps/control-api/test/smart-task-orchestration-pg.test.mjs`,
`tests/sql/smart_tasks.sql` (CI, real PostgreSQL). `apps/control-api/test/smart-task-docs.test.mjs` keeps this file in
step with the code.

## Contract version

Contract version: `0.1.0` (`SMART_TASK_CONTRACT_VERSION`). It covers the task, event and receipt shapes below and is
carried on every event as `contractVersion`. Bump it when any of those shapes changes. Draft: not yet agreed with the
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

- `create` (policy: `scope`, `maxAttempts` 1-10, default 3, `approvalTtlMs` 1 s to 24 h, default 15 min,
  `compensatable`), `validate` (`allowedScopes` from Front Desk), `approve` (approver must differ from requester),
  `pause`, `resume`, `start`, `succeed` (needs a receipt with `outcome: completed`), `fail`, `retry`, `escalate`,
  `compensate` (needs a compensatable policy and a receipt), `read`.
- A prompt or a plan is never a completed task. Only `succeeded` with a `completed` executor receipt counts
  (`isCompletedTask`, `countCompletedTasks`).

Codes: `feature_disabled`, `invalid_request`, `not_found`, `duplicate_task`, `invalid_policy`, `scope_not_permitted`,
`self_approval_refused`, `invalid_transition`, `approval_expired`, `receipt_required`, `retries_exhausted`,
`not_compensatable`, `stale_version`.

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
- A guard trigger refuses identity changes, versions that do not go up by one, and moves not in the table above.

## Manual intervention

`escalate` moves a failed task to `manual_intervention`, which is terminal. There is no operator route yet; an
operator reads the task and its events (`listEvents` on the PostgreSQL store) for one organisation.

## Not done

- No route, worker or executor calls the orchestrator. Wiring it to Front Desk needs the flag owner and the API shape.
- Events are kept in `titan.smart_task_events`. They are not copied to the shared outbox (`titan.outbox_events`); that
  needs an event registry entry and an owner decision.
- Retention of events and results is not set.
- Plan limits (owner decision 2026-12-13: Standard AI up to 200 Smart Tasks a day per app, Unlimited AI fair use of
  150,000 a month, own AI keys not limited) are plan data in `plan-catalogue.ts` (`smartTaskAllowance`), not enforced
  or metered here. Central only counts completed tasks with receipts; tasks carry no app id. What enforcement needs is
  in [SUBSCRIPTIONS.md](SUBSCRIPTIONS.md#smart-task-limits).
- Release status has not been measured on staging. Cross-links: integration master #149, Front Desk plugin issue #1
  (Front Desk repository, not checked from here).
