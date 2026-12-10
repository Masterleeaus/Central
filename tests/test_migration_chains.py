"""Reports on the two SQL migration chains: migrations/ and database/migrations/.

Issue #182 names both chains. This test does not decide which chain is authoritative. It reports:
- the migration numbers in each chain, and any gaps;
- file names that exist in both chains with different content;
- migration numbers that exist in both chains under different file names;
- whether database/README.md names one chain as authoritative.

It fails only on a divergence that is not listed in KNOWN_DIVERGENCES. Run the report with:
    python3 tests/test_migration_chains.py --report
"""
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEGACY = ROOT / 'migrations'
CANONICAL = ROOT / 'database' / 'migrations'
README = ROOT / 'database' / 'README.md'

NUMBER_RE = re.compile(r'^(\d{4})_[A-Za-z0-9_-]+\.sql$')
# A README line counts as naming the authoritative chain only if it mentions a migration chain,
# uses one of these words, and names one of the two chain paths.
AUTHORITY_WORD_RE = re.compile(r'authoritative|canonical|source of truth', re.IGNORECASE)
CHAIN_PATH_RE = re.compile(r'migrations/|database/migrations', re.IGNORECASE)

# OWNER DECISION NEEDED: the repository owner must decide which chain is authoritative
# (migrations/ or database/migrations/). Until that is recorded in database/README.md, the
# divergences below are known and do not fail this test. Remove an entry once its divergence is
# resolved. Adding any other divergence makes the test fail.
KNOWN_DIVERGENCES = frozenset(
    [f'same-number:{number:04d}' for number in range(1, 14)]
    + ['authority:not-stated']
)


def chain_files(directory):
    return {path.name: path for path in sorted(directory.glob('*.sql'))}


def numbers_by_name(files):
    """Map each migration number to the file names that use it."""
    result = {}
    unnumbered = []
    for name in files:
        match = NUMBER_RE.match(name)
        if match:
            result.setdefault(match.group(1), []).append(name)
        else:
            unnumbered.append(name)
    return {number: sorted(names) for number, names in result.items()}, sorted(unnumbered)


def number_gaps(numbers):
    if not numbers:
        return []
    present = {int(number) for number in numbers}
    return [f'{n:04d}' for n in range(min(present), max(present) + 1) if n not in present]


def authority_lines(readme_text):
    """Return README lines that name one chain as authoritative."""
    lines = []
    for line in readme_text.splitlines():
        lowered = line.lower()
        if ('migration' in lowered or 'chain' in lowered) and AUTHORITY_WORD_RE.search(line) \
                and CHAIN_PATH_RE.search(line):
            lines.append(line.strip())
    return lines


def chain_wording_lines(readme_text):
    """Return every README line that mentions a chain, for the reader of the report."""
    return [line.strip() for line in readme_text.splitlines() if 'chain' in line.lower()]


def build_report():
    legacy = chain_files(LEGACY)
    canonical = chain_files(CANONICAL)
    readme_text = README.read_text(encoding='utf-8') if README.exists() else ''

    legacy_numbers, legacy_unnumbered = numbers_by_name(legacy)
    canonical_numbers, canonical_unnumbered = numbers_by_name(canonical)

    shared_names = sorted(set(legacy) & set(canonical))
    same_name_different_content = [
        name for name in shared_names
        if legacy[name].read_bytes() != canonical[name].read_bytes()
    ]

    same_number_different_names = sorted(
        number for number in set(legacy_numbers) & set(canonical_numbers)
        if set(legacy_numbers[number]) != set(canonical_numbers[number])
    )

    authority = authority_lines(readme_text)

    divergences = set()
    divergences.update(f'same-name:{name}' for name in same_name_different_content)
    divergences.update(f'same-number:{number}' for number in same_number_different_names)
    if not authority:
        divergences.add('authority:not-stated')

    return {
        'legacy_count': len(legacy),
        'canonical_count': len(canonical),
        'legacy_numbers': sorted(legacy_numbers),
        'canonical_numbers': sorted(canonical_numbers),
        'legacy_gaps': number_gaps(legacy_numbers),
        'canonical_gaps': number_gaps(canonical_numbers),
        'legacy_unnumbered': legacy_unnumbered,
        'canonical_unnumbered': canonical_unnumbered,
        'shared_names': shared_names,
        'same_name_different_content': same_name_different_content,
        'same_number_different_names': same_number_different_names,
        'authority_lines': authority,
        'chain_wording_lines': chain_wording_lines(readme_text),
        'divergences': divergences,
    }


def format_report(report):
    out = [
        f"migrations/: {report['legacy_count']} files, numbers {', '.join(report['legacy_numbers'])}",
        f"  gaps: {', '.join(report['legacy_gaps']) or 'none'}",
        f"database/migrations/: {report['canonical_count']} files, numbers "
        f"{', '.join(report['canonical_numbers'])}",
        f"  gaps: {', '.join(report['canonical_gaps']) or 'none'}",
        f"same file name in both chains with different content: "
        f"{', '.join(report['same_name_different_content']) or 'none'}",
        f"same number in both chains with different file names: "
        f"{', '.join(report['same_number_different_names']) or 'none'}",
        'database/README.md names an authoritative chain: '
        + ('yes' if report['authority_lines'] else 'no'),
        'README lines about chains:',
    ]
    out.extend(f'  {line}' for line in report['chain_wording_lines'])
    known = ', '.join(sorted(report['divergences'] & KNOWN_DIVERGENCES)) or 'none'
    new = ', '.join(sorted(report['divergences'] - KNOWN_DIVERGENCES)) or 'none'
    out.append(f'known divergences still present: {known}')
    out.append(f'NEW divergences (fail): {new}')
    return '\n'.join(out)


class MigrationChainTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.report = build_report()

    def test_both_chains_exist(self):
        self.assertTrue(LEGACY.is_dir(), 'migrations/ is missing')
        self.assertTrue(CANONICAL.is_dir(), 'database/migrations/ is missing')

    def test_every_file_is_numbered(self):
        self.assertEqual(self.report['legacy_unnumbered'], [])
        self.assertEqual(self.report['canonical_unnumbered'], [])

    def test_no_new_divergence(self):
        new = sorted(self.report['divergences'] - KNOWN_DIVERGENCES)
        self.assertEqual(
            new, [],
            'New migration chain divergence. Decide the authoritative chain and record it, '
            'or add the key to KNOWN_DIVERGENCES with a reason.\n\n' + format_report(self.report),
        )


if __name__ == '__main__':
    if '--report' in sys.argv:
        sys.argv.remove('--report')
        print(format_report(build_report()))
    else:
        unittest.main()
