"""Inventory check: database/table-registry.csv against the canonical CREATE TABLE statements.

Scope is the canonical chain under database/migrations/. The legacy /migrations chain is not
covered here: the database README keeps it separate and it is not registered in this file.

Two directions are enforced:
- every table a canonical migration creates must have a registry row, and
- every registry row must name a table that some canonical migration creates.

Known exceptions go in the two allow-lists below. Each entry needs a reason. The lists are
empty today, so any drift in either direction fails the test.
No database is needed.
"""
import csv
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CANONICAL = ROOT / 'database' / 'migrations'
REGISTRY = ROOT / 'database' / 'table-registry.csv'

CREATE_RE = re.compile(r'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)\s*\(', re.IGNORECASE)

# Tables a canonical migration creates that are deliberately not in the registry.
# Format: table name -> reason. Empty today.
ALLOWED_UNREGISTERED = {}

# Registry rows whose table no canonical migration creates (for example a planned table).
# Format: table name -> reason. Empty today.
ALLOWED_UNCREATED = {}


def created_tables_in(sql_text):
    return set(CREATE_RE.findall(sql_text))


def canonical_creates(migrations_dir):
    """Map each table created by a canonical migration to the migration files that create it."""
    creates = {}
    for path in sorted(migrations_dir.glob('*.sql')):
        for table in created_tables_in(path.read_text(encoding='utf-8')):
            creates.setdefault(table, set()).add(path.name)
    return creates


def registry_tables(registry_path):
    with registry_path.open(newline='', encoding='utf-8') as handle:
        return [row['table'] for row in csv.DictReader(handle)]


def inventory_gaps(created, registered, allow_unregistered=None, allow_uncreated=None):
    """Return (unregistered, uncreated) after applying the allow-lists.

    created: iterable of table names that migrations create.
    registered: iterable of table names in the registry (duplicates are reported by the other test).
    """
    allow_unregistered = allow_unregistered or {}
    allow_uncreated = allow_uncreated or {}
    created = set(created)
    registered = set(registered)
    unregistered = sorted((created - registered) - set(allow_unregistered))
    uncreated = sorted((registered - created) - set(allow_uncreated))
    return unregistered, uncreated


class TableRegistryInventoryTests(unittest.TestCase):
    def test_every_canonical_table_has_a_registry_row(self):
        created = canonical_creates(CANONICAL)
        unregistered, _ = inventory_gaps(created, registry_tables(REGISTRY), ALLOWED_UNREGISTERED, ALLOWED_UNCREATED)
        self.assertEqual(unregistered, [], f'created by a migration but missing from the registry: {unregistered}')

    def test_every_registry_row_has_a_creating_migration(self):
        created = canonical_creates(CANONICAL)
        _, uncreated = inventory_gaps(created, registry_tables(REGISTRY), ALLOWED_UNREGISTERED, ALLOWED_UNCREATED)
        self.assertEqual(uncreated, [], f'registry row with no creating canonical migration: {uncreated}')

    def test_allow_lists_only_name_tables_that_are_still_relevant(self):
        created = canonical_creates(CANONICAL)
        registered = set(registry_tables(REGISTRY))
        for table, reason in ALLOWED_UNREGISTERED.items():
            with self.subTest(table=table):
                self.assertTrue(reason, 'an allow-list entry needs a reason')
                self.assertIn(table, created, 'stale allow-list entry: no migration creates this table')
                self.assertNotIn(table, registered, 'stale allow-list entry: table is now registered')
        for table, reason in ALLOWED_UNCREATED.items():
            with self.subTest(table=table):
                self.assertTrue(reason, 'an allow-list entry needs a reason')
                self.assertIn(table, registered, 'stale allow-list entry: table is not in the registry')
                self.assertNotIn(table, created, 'stale allow-list entry: a migration now creates this table')

    def test_gap_logic_reports_missing_and_extra_tables(self):
        # Synthetic check so the test is known to fail when it should.
        unregistered, uncreated = inventory_gaps(
            created={'titan.a', 'titan.b'},
            registered={'titan.b', 'titan.c'},
        )
        self.assertEqual(unregistered, ['titan.a'])
        self.assertEqual(uncreated, ['titan.c'])

    def test_gap_logic_respects_allow_lists(self):
        unregistered, uncreated = inventory_gaps(
            created={'titan.a', 'titan.b'},
            registered={'titan.b', 'titan.c'},
            allow_unregistered={'titan.a': 'reason'},
            allow_uncreated={'titan.c': 'reason'},
        )
        self.assertEqual(unregistered, [])
        self.assertEqual(uncreated, [])


if __name__ == '__main__':
    unittest.main()
