"""Gap check for migrations/ (issue #188).

Migration 0029 is missing from migrations/. database/README.md records it as retired (decided
2026-12-09). Filling or renumbering it is an owner decision, and the ledger must be checked first.
See docs/audits/2026-12-10-migration-gaps.md.

This test fails on:
- a duplicate migration number in migrations/;
- a gap in the numbering that is not in KNOWN_GAPS;
- an entry in KNOWN_GAPS that is no longer a gap (the owner must then update this list);
- a file name that does not match NNNN_name.sql, because it could hide a gap.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / 'migrations'

NAME_RE = re.compile(r'^(\d{4})_[A-Za-z0-9_-]+\.sql$')

# OWNER DECISION NEEDED: whether 0029 is filled or stays retired. Do not add a file at 0029 or
# renumber any migration until the migration ledger has been checked (see the audit document).
KNOWN_GAPS = frozenset({29})

# Numbers handed out to parallel changes that land separately (0041, the retention export, may land before 0037 to 0040).
# A reserved number may be a gap or a file; neither fails. Remove a number here once its migration is on main.
# tools/migrate.py refuses a pending version below an applied one, so do not apply 0041 to a database before
# 0037 to 0040 are merged and applied.
RESERVED_IN_FLIGHT = frozenset({37, 38, 39, 40})


def read_versions():
    versions = []
    bad_names = []
    for path in sorted(MIGRATIONS.glob('*.sql')):
        match = NAME_RE.match(path.name)
        if match:
            versions.append(int(match.group(1)))
        else:
            bad_names.append(path.name)
    return versions, bad_names


def find_gaps(versions):
    present = set(versions)
    return sorted(set(range(min(present), max(present) + 1)) - present)


class MigrationGapAllowlistTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.versions, cls.bad_names = read_versions()

    def test_every_migration_file_name_is_numbered(self):
        self.assertEqual(self.bad_names, [], 'migration file names must match NNNN_name.sql')

    def test_no_duplicate_migration_numbers(self):
        seen = sorted(self.versions)
        duplicates = sorted({v for v in seen if seen.count(v) > 1})
        self.assertEqual(duplicates, [], f'duplicate migration numbers: {duplicates}')

    def test_no_gap_outside_the_allowlist(self):
        gaps = find_gaps(self.versions)
        new_gaps = [g for g in gaps if g not in KNOWN_GAPS and g not in RESERVED_IN_FLIGHT]
        self.assertEqual(new_gaps, [], f'new gap in migrations/ (not allow-listed): {new_gaps}')

    def test_allowlisted_gaps_are_still_gaps(self):
        gaps = set(find_gaps(self.versions))
        stale = sorted(KNOWN_GAPS - gaps)
        self.assertEqual(stale, [],
                         f'allow-listed gap now has a file, update KNOWN_GAPS after the owner decision: {stale}')


if __name__ == '__main__':
    unittest.main()
