import hashlib
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOCK = ROOT / 'deploy' / 'migration-checksums.lock.json'
LEGACY_IDENTITY = ROOT / 'migrations' / '0001_control_plane_draft.sql'
CANONICAL_IDENTITY = ROOT / 'database' / 'migrations' / '0001_shared_company_core.sql'


def _current_files():
    for chain in ('migrations', 'database/migrations'):
        for path in sorted((ROOT / chain).glob('[0-9][0-9][0-9][0-9]_*.sql')):
            yield f'{chain}/{path.name}', path


class ChecksumFreeze(unittest.TestCase):
    def setUp(self):
        self.lock = json.loads(LOCK.read_text(encoding='utf-8'))['files']

    def test_every_locked_file_still_exists_unchanged(self):
        for rel, expected in self.lock.items():
            path = ROOT / rel
            self.assertTrue(path.is_file(), f'locked migration missing: {rel}')
            actual = hashlib.sha256(path.read_bytes()).hexdigest()
            self.assertEqual(actual, expected, f'locked migration changed: {rel}')

    def test_no_migration_file_is_unlocked(self):
        # A new migration must be added to the lock deliberately, in the same review.
        for rel, _ in _current_files():
            self.assertIn(rel, self.lock, f'migration not in checksum lock: {rel}')

    def test_canonical_0001_is_frozen(self):
        self.assertIn('database/migrations/0001_shared_company_core.sql', self.lock)
        self.assertIn('database/migrations/0013_scheduled_product_registration.sql', self.lock)


class IdentityStatusMap(unittest.TestCase):
    """Legacy titan.identities.state and canonical titan.identities.status use the same values."""

    @staticmethod
    def _check_values(path, column):
        text = path.read_text(encoding='utf-8')
        block = re.search(r'CREATE TABLE (?:IF NOT EXISTS )?titan\.identities \((.*?)\n\);', text, re.S)
        assert block, f'no identities table in {path.name}'
        match = re.search(rf'\b{column} text[^,\n]*CHECK \({column} IN \(([^)]*)\)\)', block.group(1))
        assert match, f'no {column} check in {path.name}'
        return sorted(re.findall(r"'([a-z]+)'", match.group(1)))

    def test_state_to_status_is_a_one_to_one_rename(self):
        legacy = self._check_values(LEGACY_IDENTITY, 'state')
        canonical = self._check_values(CANONICAL_IDENTITY, 'status')
        self.assertEqual(legacy, ['active', 'blocked'])
        self.assertEqual(canonical, legacy)


if __name__ == '__main__':
    unittest.main()
