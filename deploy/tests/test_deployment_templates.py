"""Checks the standalone and unified deployment templates and the v0.2 deployment contract.

No host, database or network is touched. The checks are static: placeholders only, one product per
template, no shared role or database name, optional Central adapter, and contract sections present.
"""
import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TEMPLATES = ROOT / 'deploy' / 'templates'
MANIFEST = json.loads((TEMPLATES / 'manifest.json').read_text(encoding='utf-8'))
CONTRACT = json.loads((ROOT / 'deploy' / 'DEPLOYMENT_CONTRACT.json').read_text(encoding='utf-8'))
STANDALONE = ['sorted', 'scheduled', 'lms', 'supercharged']
SAFE_VALUES = {'REPLACE_ME', '', '0', '1'}
PLACEHOLDER_RE = re.compile(r'__[A-Z_]+__')
PG_URL_WITH_PASSWORD_RE = re.compile(r'postgres(ql)?://[^\s:@/]+:[^\s@/]+@')


def env_pairs(path):
    pairs = []
    for raw in path.read_text(encoding='utf-8').splitlines():
        line = raw.strip()
        if not line or line.startswith('#'):
            continue
        key, _, value = line.partition('=')
        pairs.append((key.strip(), value.strip()))
    return pairs


def template_files():
    return sorted(p for p in TEMPLATES.iterdir() if p.is_file())


class ManifestShape(unittest.TestCase):
    def test_unified_and_every_standalone_product_are_declared(self):
        self.assertEqual(sorted(MANIFEST['targets']), sorted(['unified'] + STANDALONE))

    def test_manifest_rules_forbid_shared_roles_and_real_values(self):
        rules = MANIFEST['rules']
        self.assertTrue(rules['placeholders_only'])
        self.assertFalse(rules['secret_values_in_repository'])
        self.assertFalse(rules['database_role_shared_between_products'])
        self.assertFalse(rules['database_name_shared_between_products'])
        self.assertFalse(rules['health_probe_required_to_start'])

    def test_standalone_product_ids_match_the_contract(self):
        for name in STANDALONE:
            with self.subTest(product=name):
                self.assertEqual(MANIFEST['targets'][name]['product_id'], CONTRACT['products'][name]['product_id'])
                self.assertEqual(MANIFEST['targets'][name]['mode'], 'standalone')

    def test_every_template_file_named_in_the_manifest_exists(self):
        for name, target in MANIFEST['targets'].items():
            for key in ('service_unit', 'env_template', 'shared_env_template'):
                if key in target:
                    with self.subTest(target=name, key=key):
                        self.assertTrue((ROOT / target[key]).is_file(), target[key])


class StandaloneTemplates(unittest.TestCase):
    def test_env_template_and_unit_are_named_for_their_product(self):
        for name in STANDALONE:
            target = MANIFEST['targets'][name]
            with self.subTest(product=name):
                self.assertEqual(target['env_file'], f'/etc/titan-{name}/{name}.env')
                self.assertTrue(target['service_unit'].endswith(f'/{name}.service'))
                self.assertTrue(target['env_template'].endswith(f'/{name}.env.example'))

    def test_env_keys_belong_to_this_product_or_the_optional_central_adapter(self):
        for name in STANDALONE:
            prefix = f'TITAN_{name.upper()}_'
            with self.subTest(product=name):
                for key, _ in env_pairs(ROOT / MANIFEST['targets'][name]['env_template']):
                    self.assertTrue(key.startswith(prefix) or key == 'TITAN_CENTRAL_ORIGIN', key)

    def test_env_values_are_placeholders_or_safe_defaults_only(self):
        for name in STANDALONE:
            with self.subTest(product=name):
                for key, value in env_pairs(ROOT / MANIFEST['targets'][name]['env_template']):
                    self.assertIn(value, SAFE_VALUES, key)

    def test_every_declared_secret_is_a_placeholder_in_the_template(self):
        for name in STANDALONE:
            target = MANIFEST['targets'][name]
            pairs = dict(env_pairs(ROOT / target['env_template']))
            for secret in target['secrets']:
                with self.subTest(product=name, secret=secret):
                    self.assertEqual(pairs.get(secret), 'REPLACE_ME')

    def test_every_secret_looking_variable_is_declared_in_the_manifest(self):
        secret_like = re.compile(r'_(DATABASE_URL|SECRET|CLIENT_SECRET)$')
        for name in STANDALONE:
            target = MANIFEST['targets'][name]
            with self.subTest(product=name):
                for key, _ in env_pairs(ROOT / target['env_template']):
                    if secret_like.search(key):
                        self.assertIn(key, target['secrets'])

    def test_optional_central_adapter_is_off_and_empty_by_default(self):
        for name in STANDALONE:
            pairs = dict(env_pairs(ROOT / MANIFEST['targets'][name]['env_template']))
            with self.subTest(product=name):
                self.assertEqual(pairs['TITAN_CENTRAL_ORIGIN'], '')
                self.assertEqual(pairs[f'TITAN_{name.upper()}_CENTRAL_ADAPTER'], '0')
                self.assertTrue(MANIFEST['targets'][name]['optional_adapters'])

    def test_unit_reads_only_its_own_environment_file_and_holds_no_values(self):
        for name in STANDALONE:
            target = MANIFEST['targets'][name]
            text = (ROOT / target['service_unit']).read_text(encoding='utf-8')
            with self.subTest(product=name):
                self.assertIn(f'EnvironmentFile={target["env_file"]}', text)
                self.assertNotIn('Environment=', text.replace('EnvironmentFile=', ''))
                self.assertIsNone(PG_URL_WITH_PASSWORD_RE.search(text))
                for other in STANDALONE + ['central']:
                    if other != name:
                        self.assertNotIn(f'/etc/titan-{other}/', text)
                self.assertNotIn('central.env', text)

    def test_unit_has_loopback_hardening_and_sigterm_shutdown(self):
        for name in STANDALONE:
            text = (ROOT / MANIFEST['targets'][name]['service_unit']).read_text(encoding='utf-8')
            with self.subTest(product=name):
                for line in ('KillSignal=SIGTERM', 'NoNewPrivileges=yes', 'ProtectSystem=strict',
                             'User=__SERVICE_USER__', 'ExecStart=__EXEC_START__'):
                    self.assertIn(line, text)
                self.assertNotRegex(text, r'\bdb(name)?=|password', msg=name)

    def test_unit_placeholders_are_the_documented_set(self):
        allowed = {'__PLACEHOLDER__', '__SERVICE_USER__', '__SERVICE_GROUP__', '__APP_DIR__', '__EXEC_START__', '__PORT__'}
        for name in STANDALONE:
            text = (ROOT / MANIFEST['targets'][name]['service_unit']).read_text(encoding='utf-8')
            with self.subTest(product=name):
                self.assertTrue(set(PLACEHOLDER_RE.findall(text)) <= allowed)

    def test_health_paths_are_declared_and_referenced_by_the_unit(self):
        for name in STANDALONE:
            target = MANIFEST['targets'][name]
            text = (ROOT / target['service_unit']).read_text(encoding='utf-8')
            with self.subTest(product=name):
                self.assertEqual(target['health']['liveness'], '/healthz')
                self.assertEqual(target['health']['readiness'], '/readyz')
                self.assertIn('/healthz', text)
                self.assertIn('/readyz', text)
                self.assertFalse(target['health']['owner_verified'])


class RolesBackupsAndObservability(unittest.TestCase):
    def test_roles_are_prefixed_by_their_product_and_never_shared(self):
        seen = []
        for name in STANDALONE:
            roles = MANIFEST['targets'][name]['roles']
            for role_kind, role in roles.items():
                with self.subTest(product=name, role=role_kind):
                    self.assertTrue(role.startswith(f'titan_{name}_'), role)
            seen.extend(roles.values())
        self.assertEqual(len(seen), len(set(seen)), 'a database role is shared between products or kinds')

    def test_database_names_are_distinct_and_never_the_central_database(self):
        names = [MANIFEST['targets'][n]['database']['suggested_name'] for n in STANDALONE]
        self.assertEqual(len(names), len(set(names)))
        self.assertNotIn('titan_central', names)
        for name in STANDALONE:
            self.assertEqual(MANIFEST['targets'][name]['database']['physical'], 'dedicated PostgreSQL database')

    def test_backup_policy_has_retention_and_restore_drill(self):
        for name in STANDALONE + ['unified']:
            backups = MANIFEST['targets'][name]['backups']
            with self.subTest(target=name):
                self.assertGreaterEqual(backups['retention_days'], 7)
                self.assertTrue(backups['restore_drill'].strip())
                self.assertTrue(backups['encryption'].strip())

    def test_observability_declares_alerts_and_logs(self):
        for name in STANDALONE + ['unified']:
            observability = MANIFEST['targets'][name]['observability']
            with self.subTest(target=name):
                self.assertTrue(observability['alerts'])
                self.assertEqual(observability['logs'], 'journald')

    def test_template_files_contain_no_connection_string_with_a_password(self):
        for path in template_files():
            with self.subTest(file=path.name):
                self.assertIsNone(PG_URL_WITH_PASSWORD_RE.search(path.read_text(encoding='utf-8')))


class UnifiedTemplates(unittest.TestCase):
    def test_unified_uses_central_unit_and_env_and_shared_role_template(self):
        target = MANIFEST['targets']['unified']
        self.assertEqual(target['service_unit'], 'deploy/central.service')
        self.assertEqual(target['env_template'], 'deploy/env.example')
        self.assertEqual(target['identity_authority'], 'central')
        self.assertEqual(target['database']['physical'], 'one shared PostgreSQL database')

    def test_unified_secrets_are_placeholders_in_one_of_its_env_templates(self):
        target = MANIFEST['targets']['unified']
        pairs = {}
        for path in (ROOT / target['env_template'], ROOT / target['shared_env_template']):
            pairs.update(dict(env_pairs(path)))
        for secret in target['secrets']:
            with self.subTest(secret=secret):
                self.assertEqual(pairs.get(secret), 'REPLACE_ME')

    def test_shared_role_template_names_every_product_login(self):
        pairs = dict(env_pairs(ROOT / MANIFEST['targets']['unified']['shared_env_template']))
        for name in STANDALONE:
            self.assertIn(f'TITAN_{name.upper()}_DATABASE_URL', pairs)
        self.assertIn('TITAN_UNIFIED_DATABASE_URL', pairs)
        for value in pairs.values():
            self.assertIn(value, SAFE_VALUES)


class ContractVersionTwo(unittest.TestCase):
    def test_version_is_two_and_still_marked_draft(self):
        self.assertEqual(CONTRACT['version'], '0.2.0-draft')
        self.assertIn('draft', CONTRACT['status'])

    def test_transitions_name_both_directions_with_steps_and_rollback(self):
        ids = {t['id']: t for t in CONTRACT['transitions']}
        self.assertEqual(sorted(ids), ['standalone-to-unified', 'unified-to-standalone'])
        for transition in ids.values():
            with self.subTest(transition=transition['id']):
                self.assertGreaterEqual(len(transition['steps']), 3)
                self.assertTrue(transition['rollback'].strip())
                self.assertTrue(transition['status'].strip())

    def test_revocation_rules_cover_membership_entitlement_and_links(self):
        revocation = CONTRACT['revocation']
        for key in ('membership_removed', 'entitlement_removed', 'company_link_revoked', 'user_link_removed'):
            with self.subTest(rule=key):
                self.assertTrue(revocation[key].strip())
        for evidence in revocation['evidence']:
            self.assertTrue((ROOT / evidence).is_file(), evidence)

    def test_feature_negotiation_has_baseline_and_degraded_rule(self):
        negotiation = CONTRACT['feature_negotiation']
        self.assertIn('health', negotiation['baseline_capabilities'])
        self.assertIn('version', negotiation['baseline_capabilities'])
        self.assertIn('absent', negotiation['unknown_capability'])

    def test_tenant_namespace_maps_through_the_canonical_link_table(self):
        namespace = CONTRACT['tenant_namespace']
        self.assertIn('titan.application_company_links', namespace['mapping_table'])
        self.assertIn('never reused', namespace['transition_rule'])

    def test_both_migration_chains_and_their_runners_exist(self):
        migrations = CONTRACT['migrations']
        self.assertTrue(migrations['canonical_chain'].startswith('database/migrations/'))
        self.assertTrue(migrations['legacy_chain'].startswith('migrations/'))
        self.assertTrue((ROOT / 'tools' / 'migrate_shared.py').is_file())
        self.assertTrue((ROOT / 'tools' / 'migrate.py').is_file())
        self.assertTrue(migrations['chains_must_not_share_a_database'])
        self.assertIn('no ORM schema push', migrations['standalone_rule'])

    def test_packaging_lists_every_product_template_and_no_missing_one(self):
        packaging = CONTRACT['packaging']
        self.assertEqual(packaging['per_product_templates_missing'], [])
        self.assertEqual(sorted(packaging['per_product_templates_present']), sorted(['central'] + STANDALONE))
        self.assertTrue((ROOT / packaging['templates_manifest']).is_file())


if __name__ == '__main__':
    unittest.main()
