"""Tests for the database-table export of the retention purge (issues #16 and #36, migration 0041).

Owner decision 2026-11-18: rows removed by the retention purge are exported to a database table. No database is used
here: the purge tool runs against a fake runner that records every SQL script. The database behaviour of migration 0041
is tested against real PostgreSQL by tests/sql/retention_export_0041.sql (CI step "Retention export table tests").
"""
import hashlib
import importlib.util
import io
import re
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / 'migrations' / '0041_retention_exports.sql'
SQL_TEST = ROOT / 'tests' / 'sql' / 'retention_export_0041.sql'
ROLLBACK = ROOT / 'database' / 'retention' / 'rollback_0041.sql'
SALT = '0123456789abcdef0123456789abcdef-test'


def load(name, rel):
    spec = importlib.util.spec_from_file_location(name, ROOT / rel)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


purge = load('retention_purge_table', 'tools/retention_purge.py')
migrate = load('migrate_table', 'tools/migrate.py')


class FakeRunner:
    """Answers the table checks, and returns scripted counts for export batches."""

    def __init__(self, batches=None, export_table_present=True, fail_on_batch=False):
        self.scripts = []
        self.batches = list(batches or [])
        self.export_table_present = export_table_present
        self.fail_on_batch = fail_on_batch

    def __call__(self, sql):
        self.scripts.append(sql)
        if 'export_table_present' in sql:
            return 't\n' if self.export_table_present else 'f\n'
        if 'to_regclass' in sql:
            return ''.join(f'{t.table}|t\n' for t in purge.TARGETS)
        if 'retention_export_batch' in sql:
            if self.fail_on_batch:
                raise purge.PurgeError('psql failed; check the role membership and the migration 0028 state')
            return f'{self.batches.pop(0) if self.batches else 0}\n'
        raise AssertionError(f'unexpected script: {sql[:80]}')

    def batch_scripts(self):
        return [s for s in self.scripts if 'retention_export_batch' in s]


def run(argv, runner, env=None):
    out, err = io.StringIO(), io.StringIO()
    with redirect_stdout(out), redirect_stderr(err):
        code = purge.main(argv, runner=runner, env=env if env is not None else {purge.SALT_ENV: SALT})
    return code, out.getvalue(), err.getvalue()


class ExportTableOptions(unittest.TestCase):
    def test_export_table_moves_rows_in_batches(self):
        r = FakeRunner(batches=[2, 1, 0, 0, 0])  # activity: 2 then 1 (short batch stops); audit and smart tasks: 0
        code, out, err = run(['--execute', '--export-table', '--batch-size', '2'], r)
        self.assertEqual(code, 0, err)
        self.assertEqual(len(r.batch_scripts()), 5)
        self.assertIn('exported 3 row(s) from titan.activity_events to titan.retention_exports', out)
        self.assertIn('exported 0 row(s) from titan.provisioning_audit', out)

    def test_every_batch_is_one_transaction_as_purger_with_cutoff(self):
        r = FakeRunner(batches=[0, 0])
        run(['--execute', '--export-table', '--retention-days', '30'], r)
        for s in r.batch_scripts():
            self.assertTrue(s.startswith('BEGIN;'))
            self.assertIn('SET LOCAL ROLE titan_retention_purger;', s)
            self.assertIn('make_interval(days => 30)', s)
            self.assertTrue(s.rstrip().endswith('COMMIT;'))
            self.assertNotRegex(s, r'\b(DELETE|UPDATE|TRUNCATE|DROP)\b')
        sources = [re.search(r"retention_export_batch\('([a-z_]+)'", s).group(1) for s in r.batch_scripts()]
        self.assertEqual(sources, ['activity_events', 'provisioning_audit', 'smart_task_events', 'smart_task_results'])

    def test_salt_is_sent_hex_encoded_and_never_raw(self):
        r = FakeRunner(batches=[0, 0])
        run(['--execute', '--export-table'], r)
        for s in r.batch_scripts():
            self.assertNotIn(SALT, s)
            self.assertIn(SALT.encode().hex(), s)

    def test_quote_in_salt_cannot_break_the_statement(self):
        salt = "x' ; DROP TABLE titan.organisations; --" + 'y' * 32
        sql = purge.build_table_batch_sql(365, purge.TARGETS[0], 100, salt)
        self.assertNotIn("'; DROP", sql)
        self.assertRegex(sql, r"decode\('[0-9a-f]+', 'hex'\)")

    def test_missing_export_table_stops_before_any_batch(self):
        r = FakeRunner(export_table_present=False)
        code, _, err = run(['--execute', '--export-table'], r)
        self.assertEqual(code, 1)
        self.assertIn('migration 0041', err)
        self.assertEqual(r.batch_scripts(), [])

    def test_short_or_missing_salt_is_refused_before_any_sql(self):
        for env in ({}, {purge.SALT_ENV: ''}, {purge.SALT_ENV: 'short'}):
            with self.subTest(env=env):
                r = FakeRunner()
                code, _, err = run(['--execute', '--export-table'], r, env=env)
                self.assertEqual(code, 2)
                self.assertIn(purge.SALT_ENV, err)
                self.assertNotIn('short', err.replace(purge.SALT_ENV, ''))
                self.assertEqual(r.scripts, [])

    def test_both_export_targets_are_refused(self):
        r = FakeRunner()
        code, _, err = run(['--execute', '--export-table', '--export-dir', '/tmp/never'], r)
        self.assertEqual(code, 2)
        self.assertIn('not both', err)
        self.assertEqual(r.scripts, [])

    def test_execute_without_any_export_is_refused(self):
        r = FakeRunner()
        code, _, err = run(['--execute'], r)
        self.assertEqual(code, 2)
        self.assertIn('--export-table', err)
        self.assertEqual(r.scripts, [])

    def test_dry_run_with_export_table_needs_no_salt_and_moves_nothing(self):
        def dry(sql):
            if 'to_regclass' in sql:
                return ''.join(f'{t.table}|t\n' for t in purge.TARGETS)
            self.assertTrue(sql.startswith('BEGIN READ ONLY'))
            return 'titan.activity_events|0||\ntitan.provisioning_audit|0||\n'
        code, out, _ = run(['--export-table'], dry, env={})
        self.assertEqual(code, 0)
        self.assertIn('DRY RUN', out)

    def test_batch_failure_exits_1_without_leaking_url(self):
        r = FakeRunner(fail_on_batch=True)
        code, _, err = run(['--execute', '--export-table'], r)
        self.assertEqual(code, 1)
        self.assertNotIn('postgresql://', err)


class SubjectHashMatchesAccessAudit(unittest.TestCase):
    def test_vector_matches_hash_subject(self):
        # hashSubject('retention-subject-0041', SALT) in apps/control-api/src/access-audit.mjs; the SQL test checks the
        # same vector against titan.retention_subject_hash.
        expected = hashlib.sha256(f'{SALT}:retention-subject-0041'.encode()).hexdigest()[:32]
        self.assertEqual(expected, '7c3cbd759aa8e0fb5420eb35443a9b6c')
        self.assertIn(expected, SQL_TEST.read_text(encoding='utf-8'))
        self.assertIn("coalesce(p_salt, '') || ':' || p_subject", MIGRATION.read_text(encoding='utf-8'))


class MigrationZeroFortyOne(unittest.TestCase):
    def setUp(self):
        self.text = MIGRATION.read_text(encoding='utf-8')

    def test_discovered_as_one_transaction(self):
        found = {m.version: m for m in migrate.discover(ROOT / 'migrations')}
        self.assertIn(41, found)
        self.assertEqual(found[41].name, 'retention_exports')
        migrate._check_transaction_shape(MIGRATION.name, self.text)

    def test_grants_are_narrow(self):
        self.assertIn('REVOKE ALL ON titan.retention_exports FROM PUBLIC;', self.text)
        self.assertIn('GRANT INSERT ON titan.retention_exports TO titan_retention_purger;', self.text)
        self.assertIn('GRANT SELECT ON titan.retention_exports TO titan_retention_export_reader;', self.text)
        self.assertNotRegex(self.text, r'GRANT[^;]*(UPDATE|DELETE|TRUNCATE)[^;]*retention_exports')
        self.assertNotRegex(self.text, r'GRANT[^;]*TO (PUBLIC|titan_tenant_app|titan_trusted_writer|titan_trusted_reader)')
        self.assertNotRegex(self.text, r'GRANT titan_retention_export_reader TO')

    def test_append_only_and_forced_rls(self):
        self.assertIn('ALTER TABLE titan.retention_exports FORCE ROW LEVEL SECURITY;', self.text)
        self.assertIn('BEFORE UPDATE OR DELETE ON titan.retention_exports', self.text)
        self.assertIn('BEFORE TRUNCATE ON titan.retention_exports', self.text)
        self.assertIn('WITH CHECK (exported_by = current_user)', self.text)

    def test_raw_personal_keys_are_refused_by_check(self):
        for key in ('actor_id', 'actor_subject', 'command_digest', 'reason'):
            self.assertIn(f"'{key}'", self.text)
        self.assertIn('record ?| ARRAY[', self.text)

    def test_export_and_delete_counts_must_match(self):
        self.assertIn('IF archived <> cardinality(ids) OR removed <> archived THEN', self.text)

    def test_sql_test_rolls_back_and_rollback_file_exists(self):
        sql = SQL_TEST.read_text(encoding='utf-8')
        self.assertIn('\nBEGIN;\n', sql)
        self.assertTrue(sql.rstrip().endswith('ROLLBACK;'))
        self.assertIn('retention export 0041: all checks passed', sql)
        rb = ROLLBACK.read_text(encoding='utf-8')
        self.assertIn('DROP TABLE IF EXISTS titan.retention_exports;', rb)
        self.assertIn('DELETE FROM public.schema_migrations WHERE version = 41;', rb)

    def test_ci_runs_the_sql_test(self):
        ci = (ROOT / '.github' / 'workflows' / 'ci.yml').read_text(encoding='utf-8')
        self.assertIn('tests/sql/retention_export_0041.sql', ci)


if __name__ == '__main__':
    unittest.main()
