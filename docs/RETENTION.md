# Retention policy (partly decided)

Status: PARTLY DECIDED. Owner decision: **1 year (365 days)** for audit rows (section 1), activity history (section 6)
and Smart Task events and results (section 10).
Nothing else in this document is settled policy. Items marked **TO DECIDE**
need a legal, privacy or owner decision before they are implemented or relied on. Items marked **CURRENT** describe
behaviour that the code already has. A purge job exists (`tools/retention_purge.py`, migrations 0028 and 0041, issue #16). It is dry-run by default, uses a 365-day cutoff by default, exports rows before any delete (to the `titan.retention_exports` table, owner decision 2026-11-18, or to a file), and has not been run against any live database.

## Scope

Titan Central API (`apps/control-api`) and its PostgreSQL schema `titan` (migrations 0001 to 0007).
It covers three kinds of record: audit rows, login state and session revocations, and service logs.
Metrics are in-process counters and hold no personal data, so they have no retention period.

## 1. Audit rows (`titan.provisioning_audit`)

Each provisioning write records `request_id`, `actor_subject` (the Logto subject of the operator),
`authority_reference`, `command_kind`, `command_digest` (not the command body), `subject_id` and `created_at`.

- **CURRENT:** rows are append-only as far as the code is concerned. Nothing deletes them.
- **Proposed:** keep audit rows for a fixed period, then remove them by a scheduled job in bounded batches.
- **DECIDED (owner):** retention period of **1 year** for audit rows. The owner did not state the point from which
  the year is counted; that detail is still open. The period is decided; the purge itself is still Proposed (below).
- **TO DECIDE (legal):** whether `actor_subject` and `subject_id` are personal data for this purpose, and whether an
  erasure request can be honoured by pseudonymisation rather than deletion while the audit duty runs.
- **DECIDED (owner):** audit rows are exported to a file before any delete. `tools/retention_purge.py --execute`
  requires `--export-dir` and writes every eligible row to a new 0600 CSV file before its first DELETE.
- **DECIDED (owner, 2026-11-18):** the export goes to a database table, `titan.retention_exports` (migration 0041).
  `--execute --export-table` moves a minimised copy of each row into it and deletes the row in the same
  transaction (section 7). The file export (`--export-dir`) is kept as an option.
- **TO DECIDE (owner):** how long export rows are kept, and how long any export files are kept. Nothing deletes
  export rows today.

Access decisions (allow and deny) are also written to `titan.activity_events` (section 6), one row each. They
are still in the service log (section 3). Their retention period is the same as for audit rows above: **1 year**
(owner decision, see section 6).

## 2. Login state and session revocations

**Login state (`titan.titan_oidc_login_states`).**

- **CURRENT:** a row expires no later than 10 minutes after creation. Consuming a row deletes it. A cleanup
  function deletes expired rows in bounded batches. Expired rows are treated as invalid even before cleanup.
- **CURRENT:** the control API starts a timer at startup (`apps/control-api/src/oidc-state-prune-schedule.mjs`)
  that runs that cleanup every 5 minutes under the restricted writer role. The timer is unref'd, does not
  overlap runs, reports failures as `oidc_state_prune_failed` and retries on the next tick. It stops on shutdown.
- **Not decided:** the owner's 1-year decision does not cover login state. Its retention period is still undecided.
- **Still open (issue #11):** a staging database check that expired rows are pruned on the live schedule, and
  alerting on repeated `oidc_state_prune_failed` events. Login state holds sealed nonce and verifier values, so
  it must not be kept longer than needed.

**Session revocations (`titan.titan_session_revocations`).**

- **CURRENT:** one row per (application, subject, organisation), holding a generation counter and `revoked_at`.
  Rows are not deleted.
- **Proposed:** a revocation row is needed for as long as a session that predates it could still be valid.
  Keep each row for at least the longest session or refresh-token lifetime configured in Logto, then remove it.
- **TO DECIDE (owner):** the longest session lifetime that applies, which fixes the minimum for this table.
- **Not decided:** the owner's 1-year decision does not cover session revocations. Their retention period is still undecided.

## 3. Service logs

- **CURRENT:** structured JSON logs go to stderr, which systemd captures in the journal (`journalctl -u titan-central`).
  The logger drops token, subject, email, code, state and secret-looking fields, and reduces errors to their class name.
- **Proposed:** keep journal data for a short fixed period (for example 30 days), then let journald rotate it out.
- **TO DECIDE (owner):** the journal period, and whether logs are shipped to a central store. A central store
  changes who can read the logs and needs its own decision. The owner's 1-year decision does not cover service
  logs; their retention period is still undecided.
- **TO DECIDE (legal):** whether IP addresses in reverse-proxy access logs (kept by Apache or nginx, outside this
  service) fall under the same period. This service does not log client IP addresses.

## 4. Metrics

- **CURRENT:** counters live in process memory on `GET /metrics`, bound to 127.0.0.1, and reset on restart.
  Labels are fixed (decision, denial reason code, rate-limit scope, Logto result). No tenant, subject,
  organisation or token value is recorded.
- **Required:** the reverse proxy must not forward `/metrics` to the public internet. The loopback bind does not
  stop a proxy on the same host from forwarding it.

## 5. Backups and erasure

- **TO DECIDE (owner):** backup retention for the `titan_central` database, and whether it follows section 1 or
  a shorter period.
- **TO DECIDE (legal):** how an erasure request for an operator or subject is handled across audit rows, backups
  and logs, and who approves it.

## 6. Activity history (`titan.activity_events`, migration 0011)

- **CURRENT:** rows are append-only. No role has UPDATE, DELETE or TRUNCATE, and a trigger rejects them for every role. Nothing in the code deletes rows.
- **CURRENT:** every access decision (allow and deny) from `GET /v1/access/check` is recorded here, with actor
  `central-access-check`, action `access.check`, the requested application and action, the reason code, and the
  role (allow only). The Logto subject, the token and raw error text are not stored. Requests that make no decision
  (401, 400, 429, 503) are not recorded.
- **CURRENT (Central browser login, when `TITAN_CENTRAL_BROWSER_ENABLED=1`):** a successful sign-in is recorded as
  `login.succeeded`, and a sign-in refused at the company recheck as `login.denied` (reason `company_access_denied`).
  Each row carries the company as organisation and target, actor `central-oidc-login`, and no subject, token or cookie.
  Not recorded: refusals before a company is chosen (no trusted organisation to attach), multi-company selection,
  and errors that stop the login before the recheck. Those stay in the log only.
- **CURRENT, recorder outage policy (fail open, fail visible):** a recording failure never changes the access
  response. The response waits at most 2 seconds for the recorder, then goes out. Each failure writes one
  `activity_record_failed` log line with the error class only. There is no retry and no queue, so a decision whose
  row was not written is missing from this table; the log line is the only trace. A timed-out insert may still
  commit, so such a decision can appear here and also in the log. Decisions for an organisation that is not in
  `titan.organisations` cannot be recorded (foreign key), and are logged as failures.
- **TO DECIDE (owner):** whether a missing row for a decision is acceptable, or whether access must wait for the
  recorder (fail closed). The current choice favours availability and keeps the response shape fixed.
- **CURRENT:** each row holds identifiers, an outcome and a detail object of at most 1,024 bytes, redacted before insert. Credentials and email addresses are refused, and personal-data keys are removed. Actor and target fields refuse address-shaped values.
- **Proposed:** a purge run by the owner, outside the application, that removes rows older than the retention period. It must be the only path that deletes rows, must be bounded in batches, and must be recorded. Section 7 describes the job that implements this. It is not run.
- **DECIDED (owner):** retention period of **1 year**, the same as section 1. Rows are exported to a file before the purge deletes them (section 7). The owner did not state the point
  from which the year is counted; that detail is still open.
- **DECIDED (owner, 2026-11-18):** the retention export goes to the database table `titan.retention_exports` (section 7).
- **TO DECIDE (owner):** whether a separate customer-facing export is needed (for example to a customer's own store) and in what format. The current reader returns one organisation's events, newest first, in pages of 100, and is the basis for any such export.
- **TO DECIDE (owner):** which roles may read activity. Tenant users should see events their role permits. Support operators should see only what their role permits, and each read should be audited. **CURRENT:** one operator read path exists: the support console (`GET /v1/support/organisations/{id}`, [docs/SUPPORT_CONSOLE.md](SUPPORT_CONSOLE.md)) shows an organisation's 20 most recent events to a support role holding a short-lived grant for that one organisation, and each read is itself recorded as `support.organisation.view`. It is off unless the operator plane and the support settings are on. No tenant-user read path exists yet.

## 7. Purge job (issue #16)

- **CURRENT (implemented, not run):** `tools/retention_purge.py` deletes `titan.activity_events`, `titan.provisioning_audit`,
  and (from migration 0047) `titan.smart_task_events` and `titan.smart_task_results` rows older than `--retention-days` (default **365**, the 1-year decision in sections 1 and 6). It is a dry run unless `--execute` is passed. Each batch is one
  transaction, run as `titan_retention_purger`, bounded by the same cutoff in the database (migration 0028).
- **CURRENT (export before delete):** `--execute` requires `--export-dir DIR`. The job first writes every row older than the
  cutoff in both tables to a new CSV file in `DIR` (mode 0600, never overwritten). Only after all exports succeed does it run any DELETE. An export failure deletes nothing.
- **CURRENT (tested):** `tests/sql/retention_purge_0028.sql`, run by CI against real PostgreSQL through `tests/test_retention_purge_0028_db.py`. It checks that a purger deletes only rows older than the cutoff, that no cutoff means no rows, and that a non-member role is refused for every change.
- **Finding (owner decision):** on PostgreSQL 16 the role that creates `titan_retention_purger` is automatically a member of it. The 0028 carve-out checks membership, so that creating role (the migration owner) passes the carve-out when a cutoff is set. The DELETE is still limited to rows older than the cutoff. Decide whether the carve-out should also require `current_user <> session owner`, or whether the owner's access is accepted. The test does not assert either way.
- **Review:** review the carve-out before applying the migration to any database.
- Rollback for the migration: `database/retention/rollback_0028.sql`.

## 8. Export table (migration 0041, owner decision 2026-11-18)

- **CURRENT (implemented, not run on a live database):** `tools/retention_purge.py --execute --export-table` calls
  `titan.retention_export_batch` once per batch. In one transaction, as `titan_retention_purger`, the function copies
  each row older than the cutoff into `titan.retention_exports` and deletes it. If the copied and deleted counts differ,
  or a row was already exported, the transaction rolls back and nothing is deleted.
- **Minimised, like `access-audit.mjs`:** a subject actor (`activity_events.actor_id`, `provisioning_audit.actor_subject`)
  is kept only as `actor_hash`, the first 32 hex characters of sha256(salt + ':' + subject), the same hash as the access
  log. The salt is `TITAN_ACCESS_AUDIT_SALT` and must be at least 32 characters. Service actor names are kept.
  `command_digest` is kept only as its sha256. The free-text `reason` is dropped; only whether it was present is kept.
  A CHECK refuses an export record that carries the raw keys.
- **Kept:** source table and key, time, organisation (activity rows), action, target, source product, outcome,
  correlation id, the already-redacted detail object, and provenance (`recorded_by`, `exported_by`).
- **Access:** append-only (no UPDATE, DELETE or TRUNCATE for any role, enforced by a trigger), FORCE row-level security.
  The purger may only insert. A new NOLOGIN role `titan_retention_export_reader` may read; no login is a member.
  Tenant, trusted writer and trusted reader roles have no access.
- **Note:** the salt reaches the database as a hex-encoded function argument. Do not run the export with
  statement logging (`log_statement = all`) switched on, or the salt is written to the server log.
- **CURRENT (tested):** `tests/sql/retention_export_0041.sql` (CI, real PostgreSQL) and `tests/test_retention_export_table.py`.
- **Order:** apply 0041 only after 0037 to 0040; `tools/migrate.py` refuses a pending version below an applied one.
- Rollback: `database/retention/rollback_0041.sql` (it drops the export table, so copy it first).

## 9. Privacy ledger (`titan.privacy_ledger_entries`, migrations 0034 and 0047, issue #158)

Consent grants and withdrawals, operator permissions, data requests and their per-product results, and exceptions.
Each entry holds ids, the purpose, provider and region disclosures, the actor's subject, role and scopes, and an HMAC
receipt. Routes: `TITAN_PRIVACY_LEDGER_ENABLED=1` only (off by default; `deploy/GO_LIVE.md`).

- **CURRENT:** append-only. Role `titan_privacy_ledger` (migration 0047) may only insert and read, per organisation
  (forced row-level security). A trigger refuses UPDATE, DELETE and TRUNCATE for every role, the table owner included.
  Nothing purges ledger rows; `tools/retention_purge.py` does not touch them.
- **CURRENT:** production ingestion stays refused (`productionAttested` is false in the mount). Lifting it is a code
  change after the legal sign-off below.
- **TO DECIDE (legal):** how long ledger entries are kept. Consent evidence may need to outlive the 1-year audit period.
- **TO DECIDE (legal):** whether an erasure request reaches ledger rows (they hold the actor's subject), and whether
  pseudonymisation is enough. Any erasure needs a new, reviewed carve-out in the append-only trigger.
- **TO DECIDE (legal):** the compliant agreements and data minimisation review that allow production ingestion, and the
  provider and region disclosures (`TITAN_PRIVACY_LEDGER_PROVIDERS`).
- **CURRENT (tested):** `tests/sql/privacy_ledger_grants.sql` (CI, real PostgreSQL), `privacy-ledger*.test.mjs`.

## 10. Smart Task events and results (migrations 0040 and 0047, issue #159)

- **DECIDED (owner, audit retention):** **1 year** for `titan.smart_task_events` (state changes) and
  `titan.smart_task_results` (stored replay answers), counted from `recorded_at`.
- **CURRENT (implemented, not run):** `tools/retention_purge.py` purges both, as `titan_retention_purger` (grants and
  cutoff policies from migration 0047). Before 0047 is applied the job skips them.
- **Minimised export:** `--export-table` keeps, for an event: event id, task id, type, from and to state, contract
  version and time; for a result: whether it was ok and its refusal code. The task body, actor, receipt and stored
  answer are not kept. The file export (`--export-dir`) writes whole rows, as for the other tables.
- **CURRENT:** task rows (`titan.smart_tasks`) are not purged; they hold each task's current state.
- **TO DECIDE (owner):** whether finished task rows are purged too, and after how long.
- **CURRENT (tested):** `tests/sql/smart_task_outbox_0047.sql` (CI, real PostgreSQL), `tests/test_retention_purge.py`,
  `tests/test_retention_export_table.py`.

## Open items summary

| Item | Owner of decision |
| --- | --- |
| Retention period for login state, session revocations, service logs and backups (not covered by the 1-year decision) | Owner |
| Point from which the 1-year period is counted (audit rows and activity history) | Owner |
| Whether audit rows hold personal data; pseudonymisation | Legal |
| Whether access decisions need an audit table | Owner |
| Longest session lifetime (revocation retention floor) | Owner |
| Customer-facing activity export format and read roles; who gets `titan_retention_export_reader` | Owner |
| How long `titan.retention_exports` rows are kept | Owner |
| Privacy ledger retention, erasure of ledger rows, production ingestion sign-off (section 9) | Legal and owner |
| Point from which the Smart Task year is counted, and retention of task rows (section 10) | Owner |
| Journal retention period; central log store | Owner |
| Proxy access-log IP retention | Legal |
| Backup retention and erasure handling | Legal and owner |
