"""State versus status map in database/README.md (issue #182), checked against the migrations' CHECK constraints.

For every column named in the map, the test finds the last CHECK (column IN (...)) that defines it, in either a
CREATE TABLE block or an ALTER TABLE ... ADD CONSTRAINT, and compares the values and the file number with the README.
No database is needed.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
README = ROOT / 'database' / 'README.md'
LEGACY = ROOT / 'migrations'
CANONICAL = ROOT / 'database' / 'migrations'
HEADING = '## State versus status map (issue #182)'


def last_check_values(chain_dir, table, column):
    """Return (values, version) of the last CHECK (column IN (...)) for table.column in the chain, or None."""
    found = None
    col = re.escape(column)
    check = rf'CHECK\s*\(\s*{col}\s+IN\s*\(([^)]*)\)\)'
    for path in sorted(chain_dir.glob('[0-9][0-9][0-9][0-9]_*.sql')):
        text = path.read_text(encoding='utf-8')
        version = int(path.name[:4])
        hits = []
        for block in re.finditer(rf'CREATE TABLE (?:IF NOT EXISTS )?{re.escape(table)}\s*\((.*?)\n\);', text, re.S):
            line = re.search(rf'^\s*{col} text[^\n]*?{check}', block.group(1), re.M)
            if line:
                hits.append((block.start(), line.group(1)))
        for alter in re.finditer(rf'ALTER TABLE {re.escape(table)}\s+ADD CONSTRAINT \w+\s+{check}', text):
            hits.append((alter.start(), alter.group(1)))
        if hits:
            _, raw = max(hits)
            found = (re.findall(r"'([a-z_]+)'", raw), version)
    return found


def parse_cell(cell):
    """'active, blocked (0001)' -> (['active', 'blocked'], 1). 'none' -> None."""
    cell = cell.strip()
    if cell == 'none':
        return None
    match = re.fullmatch(r'([a-z_, ]+) \((\d{4})\)', cell)
    assert match, cell
    return [v.strip() for v in match.group(1).split(',')], int(match.group(2))


def parse_column(cell):
    cell = cell.strip()
    if cell == 'none':
        return None
    match = re.fullmatch(r'`(titan\.[a-z_]+)\.([a-z_]+)`', cell)
    assert match, cell
    return match.group(1), match.group(2)


def map_tables():
    text = README.read_text(encoding='utf-8')
    start = text.index(HEADING)
    end = text.index('\n## ', start + len(HEADING))
    rows = [line for line in text[start:end].splitlines() if line.startswith('| ') and not line.startswith('| ---')]
    mapped = [r for r in rows if len(r.strip('|').split('|')) == 5 and not r.startswith('| Legacy column')]
    unmapped = [r for r in rows if len(r.strip('|').split('|')) == 2 and not r.startswith('| Legacy column')]
    return mapped, unmapped


def row_mismatches(legacy_col, legacy_cell, canonical_col, canonical_cell):
    problems = []
    for chain, col, cell in ((LEGACY, legacy_col, legacy_cell), (CANONICAL, canonical_col, canonical_cell)):
        column = parse_column(col)
        expected = parse_cell(cell)
        if column is None or expected is None:
            if (column is None) != (expected is None):
                problems.append(f'{col}: column and values must both be none')
            continue
        actual = last_check_values(chain, *column)
        if actual != expected:
            problems.append(f'{col}: README says {expected}, migrations say {actual}')
    return problems


class StateStatusMap(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mapped, cls.unmapped = map_tables()

    def test_map_has_the_core_rows(self):
        legacy = [parse_column(r.strip('|').split('|')[0]) for r in self.mapped]
        for table in ('titan.identities', 'titan.organisations', 'titan.memberships', 'titan.entitlements',
                      'titan.local_account_links'):
            self.assertIn(table, [c[0] for c in legacy if c])
        self.assertGreaterEqual(len(self.unmapped), 5)

    def test_every_mapped_row_matches_the_check_constraints(self):
        for row in self.mapped:
            legacy_col, legacy_cell, canonical_col, canonical_cell, _ = row.strip('|').split('|')
            with self.subTest(row=legacy_col.strip() + ' -> ' + canonical_col.strip()):
                self.assertEqual(row_mismatches(legacy_col, legacy_cell, canonical_col, canonical_cell), [])

    def test_every_unmapped_row_matches_the_check_constraints(self):
        for row in self.unmapped:
            col, cell = row.strip('|').split('|')
            with self.subTest(column=col.strip()):
                self.assertEqual(last_check_values(LEGACY, *parse_column(col)), parse_cell(cell))

    def test_rows_marked_same_values_really_have_the_same_values(self):
        for row in self.mapped:
            legacy_col, legacy_cell, _, canonical_cell, rule = row.strip('|').split('|')
            if 'Same values' in rule:
                with self.subTest(column=legacy_col.strip()):
                    self.assertEqual(sorted(parse_cell(legacy_cell)[0]), sorted(parse_cell(canonical_cell)[0]))

    def test_canonical_only_values_are_named_in_the_rule(self):
        for row in self.mapped:
            legacy_col, legacy_cell, _, canonical_cell, rule = row.strip('|').split('|')
            legacy = parse_cell(legacy_cell)
            if legacy is None:
                continue
            extra = sorted(set(parse_cell(canonical_cell)[0]) - set(legacy[0]))
            for value in extra:
                with self.subTest(column=legacy_col.strip(), value=value):
                    self.assertIn(f'`{value}`', rule)


class ExtractorNegativeCases(unittest.TestCase):
    def test_a_wrong_value_list_is_reported(self):
        problems = row_mismatches('`titan.identities.state`', 'active, blocked, deleted (0001)',
                                  '`titan.identities.status`', 'active, blocked (0001)')
        self.assertEqual(len(problems), 1)
        self.assertIn('titan.identities.state', problems[0])

    def test_a_stale_file_number_is_reported(self):
        # link_reviews.state is redefined by 0018; citing 0014 is stale.
        self.assertNotEqual(last_check_values(LEGACY, 'titan.link_reviews', 'state'), (['open', 'approved', 'rejected'], 14))
        self.assertEqual(last_check_values(LEGACY, 'titan.link_reviews', 'state'), (['open', 'approved', 'rejected'], 18))

    def test_altered_constraint_wins_over_create_table(self):
        self.assertEqual(last_check_values(LEGACY, 'titan.front_desk_sites', 'status'), (['provisioned', 'active', 'revoked'], 32))

    def test_unknown_column_has_no_values(self):
        self.assertIsNone(last_check_values(LEGACY, 'titan.identities', 'status'))
        self.assertIsNone(last_check_values(CANONICAL, 'titan.identities', 'state'))

    def test_none_column_with_values_is_reported(self):
        self.assertTrue(row_mismatches('none', 'active (0001)', '`titan.identities.status`', 'active, blocked (0001)'))


if __name__ == '__main__':
    unittest.main()
