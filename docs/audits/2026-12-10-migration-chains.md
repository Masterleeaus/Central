# Migration chains audit: 10 December 2026

**Issue:** #182. **Branch:** agent/w3-13. **Scope:** `migrations/` and `database/migrations/`. No migration file was added or changed.

**Check.** `tests/test_migration_chains.py` reads both chains and `database/README.md`. It reports the numbers in each chain, file names that exist in both chains with different content, migration numbers used in both chains under different names, and whether the README names one chain as authoritative. It fails only on a divergence that is not in the `KNOWN_DIVERGENCES` list at the top of the file.

**Findings today.**
- `migrations/` has 32 files. Numbers run 0001 to 0033. Number 0029 is missing.
- `database/migrations/` has 13 files. Numbers run 0001 to 0013. No gaps.
- No file name appears in both chains, so there is no same-name, different-content case.
- Numbers 0001 to 0013 are used in both chains, each with a different file name. For example, `0001_control_plane_draft.sql` and `0001_shared_company_core.sql`. Both chains are ordered by number, so the same number means two different migrations.
- `database/README.md` does not name one authoritative chain. It calls `/migrations` "the active legacy source" and says `database/migrations` is the "new clean-install chain". The table test calls `database/migrations` "canonical". The README says the two chains must not be applied to the same database, and CI tests each on its own database.

**Owner decision needed.** The repository owner must decide which chain is authoritative: `migrations/` or `database/migrations/`. The decision should be written into `database/README.md`. Until then, the test lists these as known divergences:
- `same-number:0001` to `same-number:0013`
- `authority:not-stated`

**Decisions (2026-12-10).**
- The test reports and does not fail on today's divergences. It fails only on a new one.
- A README line counts as naming an authoritative chain only when it mentions a migration chain, uses the word "authoritative", "canonical" or "source of truth", and names one of the two chain paths.
- Gaps in numbering are reported but not treated as divergence.
- Files not matching `NNNN_name.sql` would fail the numbering test. None exist today.

**Tests run.**
- `python3 -m unittest tests/test_migration_chains.py`: 3 of 3 pass.
- Removing one entry from `KNOWN_DIVERGENCES` makes the new-divergence test fail, as intended.
- `python3 tests/test_migration_chains.py --report` prints the full report.
