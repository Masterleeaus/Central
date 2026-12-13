"""Checks migration 0036 (issue #11): legacy plaintext login-state rows are purged, sealed rows are kept.

Offline: reads the SQL file and the sealer source. No database is needed. A live run on staging is owner work.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / 'migrations' / '0036_oidc_login_state_legacy_purge.sql'
SEALER = ROOT / 'apps' / 'control-api' / 'src' / 'oidc-state-crypto.mjs'


def strip_sql_comments(text):
    return '\n'.join(line for line in text.splitlines() if not line.lstrip().startswith('--'))


class LoginStateLegacyPurge(unittest.TestCase):
    def setUp(self):
        self.raw = MIGRATION.read_text()
        self.sql = strip_sql_comments(self.raw)

    def test_migration_is_next_after_head(self):
        self.assertTrue(MIGRATION.is_file())
        self.assertTrue((ROOT / 'migrations' / '0035_central_session_id_token.sql').is_file())

    def test_runs_in_one_transaction(self):
        self.assertRegex(self.sql, r'(?m)^\s*BEGIN;')
        self.assertRegex(self.sql, r'(?m)^\s*COMMIT;')

    def test_deletes_only_from_login_state_table(self):
        statements = [s.strip() for s in self.sql.split(';') if s.strip() and s.strip() not in ('BEGIN', 'COMMIT')]
        self.assertEqual(len(statements), 1)
        self.assertTrue(statements[0].upper().startswith('DELETE FROM TITAN.TITAN_OIDC_LOGIN_STATES'))

    def test_keeps_sealed_rows_and_removes_others(self):
        self.assertRegex(self.sql, r"code_verifier\s+NOT LIKE\s+'v1\.%'")
        self.assertRegex(self.sql, r"nonce\s+NOT LIKE\s+'v1\.%'")
        self.assertIn(' OR ', self.sql)

    def test_no_schema_change(self):
        for keyword in ('DROP', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'TRUNCATE'):
            self.assertIsNone(re.search(rf'\b{keyword}\b', self.sql, re.IGNORECASE), keyword)

    def test_prefix_matches_sealer(self):
        source = SEALER.read_text()
        self.assertIn("const PREFIX='v1.';", source)


if __name__ == '__main__':
    unittest.main()
