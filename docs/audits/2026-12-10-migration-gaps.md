# Migration gap audit: 10 December 2026

**Issue:** #188. **Branch:** agent/w4-09. **Scope:** `migrations/`. No migration file was added, renamed or changed.

**Gap.** `migrations/` has 34 files, numbered 0001 to 0028 and 0030 to 0035. Number 0029 is missing. This is the only gap.

**History (from git, also in `database/README.md`).**
- Commit `950d558` added `migrations/0029_activity_events_scheduled_source.sql`.
- Commit `ec48238` renamed that file to `migrations/0030_activity_events_scheduled_source.sql` and left nothing at 0029. Its message says 0029 was used by a superuser guard on another branch. No such file exists in any branch or tag in this repository.
- `database/README.md` records 0029 as retired (decided 2026-12-09).

**Check.** `tests/test_migration_gap_allowlist.py` allow-lists 0029 only. It fails on a duplicate number, on any other gap, on a file name that does not match `NNNN_name.sql`, and on a stale allow-list entry (0029 gets a file).

**Owner decisions needed.**
- Whether 0029 stays retired or is filled. Filling it or renumbering any migration is an owner decision. Do not do either as a routine change.
- Before any change, check the migration ledger (`public.schema_migrations`) in every shared environment. If a row with version 29 was written from the `950d558` file, the runner will refuse that ledger because it has an applied version with no file. That needs a reviewed ledger repair. This repository cannot see those databases.

**Overlap.** `tests/test_migrate.py` already fails on gaps and duplicates other than 0029. The new test is a standalone check of the same rule, so either test can be removed later without losing coverage.

**Tests run.** `python3 -m unittest discover -s tests -p 'test_migration_gap_allowlist.py' -v`: 4 of 4 pass.
