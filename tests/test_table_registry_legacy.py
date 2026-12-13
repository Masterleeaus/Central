"""Checks database/table-registry-legacy.csv against the legacy migrations/ chain.

The canonical registry (database/table-registry.csv) covers database/migrations only. This file covers the
legacy chain that is still the active source for Central's current tables. No database is needed: every
legacy CREATE TABLE must be listed once, with an owner, a tenant key and the file that creates it.
"""
import csv
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEGACY = ROOT / 'migrations'
REGISTRY = ROOT / 'database' / 'table-registry-legacy.csv'

COLUMNS = ['table', 'owner', 'scope', 'tenant_key', 'source', 'status']
SCOPE_KEY = {'organisation': 'organisation_id', 'unkeyed': 'none', 'runner-ledger': 'none'}
CREATE_RE = re.compile(r'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)\s*\(', re.IGNORECASE)


class LegacyTableRegistry(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with REGISTRY.open(newline='', encoding='utf-8') as handle:
            reader = csv.DictReader(handle)
            assert reader.fieldnames == COLUMNS, reader.fieldnames
            cls.rows = list(reader)
        cls.creates = {}
        for path in sorted(LEGACY.glob('*.sql')):
            text = path.read_text(encoding='utf-8')
            for name in CREATE_RE.findall(text):
                cls.creates.setdefault(name.split('.')[-1], path.name)

    def test_every_legacy_create_table_is_registered_once(self):
        names = [row['table'].split('.')[-1] for row in self.rows if row['scope'] != 'runner-ledger']
        self.assertEqual(len(names), len(set(names)), 'duplicate legacy table in registry')
        self.assertEqual(set(names), set(self.creates), 'registry and legacy CREATE TABLE statements differ')

    def test_each_source_file_exists_and_creates_the_table(self):
        for row in self.rows:
            if row['scope'] == 'runner-ledger':
                continue
            with self.subTest(table=row['table']):
                path = ROOT / row['source']
                self.assertTrue(path.is_file(), row['source'])
                self.assertEqual(path.parent, LEGACY)
                created = {n.split('.')[-1] for n in CREATE_RE.findall(path.read_text(encoding='utf-8'))}
                self.assertIn(row['table'].split('.')[-1], created)

    def test_scope_and_tenant_key_agree(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                self.assertIn(row['scope'], SCOPE_KEY)
                self.assertEqual(row['tenant_key'], SCOPE_KEY[row['scope']])

    def test_every_row_is_owned_by_central_and_marked_legacy_active(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                self.assertEqual(row['owner'], 'Central')
                self.assertEqual(row['status'], 'legacy-active')

    def test_runner_ledger_row_points_at_the_runner(self):
        ledger = [r for r in self.rows if r['scope'] == 'runner-ledger']
        self.assertEqual([r['table'] for r in ledger], ['public.schema_migrations'])
        runner = (ROOT / ledger[0]['source']).read_text(encoding='utf-8')
        self.assertIn('public.schema_migrations', runner)

    def test_no_legacy_table_claims_company_id(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                self.assertNotEqual(row['tenant_key'], 'company_id')


if __name__ == '__main__':
    unittest.main()
