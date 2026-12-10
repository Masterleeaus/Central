"""Checks database/table-registry.csv against the canonical database/migrations chain.

No database is needed: every table the canonical chain creates must be registered once, with an
owner, a tenant scope and a source file that really creates it. Company-scoped tables must carry
company_id; global tables must not name a tenant key. CI PostgreSQL checks the SQL itself.
"""
import csv
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CANONICAL = ROOT / 'database' / 'migrations'
REGISTRY = ROOT / 'database' / 'table-registry.csv'

COLUMNS = ['table', 'owner', 'scope', 'primary_key', 'tenant_fk', 'source', 'status']
OWNERS = {'Central', 'Sorted', 'Scheduled', 'Skilled', 'Supercharged'}
SCOPES = {'global', 'company'}
STATUSES = {'implemented', 'staged'}
CREATE_RE = re.compile(r'CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_][\w.]*)\s*\(', re.IGNORECASE)


def created_tables(text):
    return set(CREATE_RE.findall(text))


def load_registry():
    with REGISTRY.open(newline='', encoding='utf-8') as handle:
        reader = csv.DictReader(handle)
        assert reader.fieldnames == COLUMNS, reader.fieldnames
        return list(reader)


class TableRegistryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.rows = load_registry()
        cls.canonical_creates = {}
        for path in sorted(CANONICAL.glob('*.sql')):
            for table in created_tables(path.read_text(encoding='utf-8')):
                cls.canonical_creates.setdefault(table, set()).add(f'database/migrations/{path.name}')

    def test_every_canonical_table_is_registered_once(self):
        names = [row['table'] for row in self.rows]
        self.assertEqual(len(names), len(set(names)), 'duplicate table in registry')
        self.assertEqual(set(names), set(self.canonical_creates), 'registry and canonical CREATE TABLE statements differ')

    def test_each_row_source_is_a_canonical_file_that_creates_the_table(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                self.assertIn(row['source'], self.canonical_creates.get(row['table'], set()))
                self.assertTrue((ROOT / row['source']).is_file())

    def test_owner_scope_and_status_use_allowed_values(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                self.assertIn(row['owner'], OWNERS)
                self.assertIn(row['scope'], SCOPES)
                self.assertIn(row['status'], STATUSES)
                self.assertTrue(row['table'].startswith('titan.'), 'shared tables live in the titan schema')

    def test_company_scope_names_company_id_and_global_scope_has_no_tenant_key(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                if row['scope'] == 'company':
                    self.assertEqual(row['tenant_fk'], 'company_id')
                    source = (ROOT / row['source']).read_text(encoding='utf-8')
                    self.assertRegex(source, r'company_id\s+uuid\s+NOT\s+NULL', 'company-scoped table must have a non-null company_id uuid')
                else:
                    self.assertEqual(row['tenant_fk'], '')

    def test_primary_key_column_is_defined_in_the_source_table(self):
        for row in self.rows:
            with self.subTest(table=row['table']):
                source = (ROOT / row['source']).read_text(encoding='utf-8')
                self.assertRegex(source, rf'\b{re.escape(row["primary_key"])}\s+uuid\b|\b{re.escape(row["primary_key"])}\s+text\b|\b{re.escape(row["primary_key"])}\s+integer\b')

    def test_staged_tables_are_not_marked_implemented(self):
        staged = {row['table'] for row in self.rows if row['status'] == 'staged'}
        self.assertEqual(staged, {'titan.central_legacy_company_links', 'titan.staging_backfill_approvals', 'titan.staging_backfill_audit'})


if __name__ == '__main__':
    unittest.main()
