import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = ROOT / 'deploy' / 'DEPLOYMENT_CONTRACT.json'
REGISTRY_TS = ROOT / 'packages' / 'control-plane' / 'src' / 'product-registry.ts'

contract = json.loads(CONTRACT.read_text(encoding='utf-8'))
PRODUCTS = contract['products']
MODES = contract['modes']


class ProductSet(unittest.TestCase):
    def test_five_products_are_declared(self):
        self.assertEqual(sorted(PRODUCTS), ['central', 'lms', 'scheduled', 'sorted', 'supercharged'])

    def test_product_ids_match_the_registry_source(self):
        source = REGISTRY_TS.read_text(encoding='utf-8')
        match = re.search(r"export const PRODUCT_IDS = \[([^\]]+)\] as const;", source)
        self.assertIsNotNone(match)
        registry_ids = sorted(re.findall(r"'([a-z]+)'", match.group(1)))
        contract_ids = sorted(p['product_id'] for name, p in PRODUCTS.items() if name != 'central')
        self.assertEqual(registry_ids, contract_ids)

    def test_legacy_ids_are_the_only_ones_mapped(self):
        self.assertEqual(PRODUCTS['sorted']['legacy_id'], 'field')
        self.assertEqual(PRODUCTS['supercharged']['legacy_id'], 'desk')
        self.assertEqual(PRODUCTS['lms']['legacy_id'], 'academy')
        self.assertIsNone(PRODUCTS['scheduled']['legacy_id'])


class Modes(unittest.TestCase):
    def test_both_modes_are_defined(self):
        self.assertEqual(sorted(MODES), ['standalone', 'unified'])

    def test_unified_mode_uses_one_database_and_central_authority(self):
        unified = MODES['unified']
        self.assertEqual(unified['physical_databases'], 1)
        self.assertEqual(unified['identity_authority'], 'central')
        self.assertEqual(unified['migration_authority'], 'central')

    def test_standalone_mode_never_shares_a_database(self):
        standalone = MODES['standalone']
        self.assertEqual(standalone['physical_databases_per_product'], 1)
        self.assertFalse(standalone['shared_with_siblings'])

    def test_no_mode_requires_a_sibling_product(self):
        for name, mode in MODES.items():
            self.assertEqual(mode['required_sibling_dependencies'], [], name)
        self.assertEqual(contract['startup_dependencies']['required'], [])

    def test_no_mode_allows_product_orm_schema_pushes(self):
        for name, mode in MODES.items():
            self.assertFalse(mode['product_orm_schema_pushes_allowed'], name)


class Adapters(unittest.TestCase):
    def test_every_adapter_is_optional_and_has_degraded_behaviour(self):
        self.assertTrue(contract['optional_adapters'])
        for adapter in contract['optional_adapters']:
            self.assertIs(adapter['optional'], True, adapter['name'])
            self.assertTrue(adapter['degraded_behaviour'].strip(), adapter['name'])


class MigrationsAndPackaging(unittest.TestCase):
    def test_central_chain_is_checksum_locked_in_the_migration_tool(self):
        self.assertTrue(contract['migrations']['applied_files_checksum_locked'])
        tool = (ROOT / 'tools' / 'migrate.py').read_text(encoding='utf-8')
        self.assertIn('changed on disk; checksum mismatch', tool)

    def test_scheduled_activity_source_is_allowed_by_its_migration(self):
        text = (ROOT / 'migrations' / '0030_activity_events_scheduled_source.sql').read_text(encoding='utf-8')
        self.assertIn("'scheduled'", text)
        self.assertEqual(contract['migrations']['scheduled_activity_source_allowed_since'], '0030')

    def test_env_templates_hold_no_real_credentials(self):
        text = (ROOT / 'deploy' / 'env.example').read_text(encoding='utf-8')
        self.assertNotRegex(text, r'postgres(ql)?://[^\s:@]+:[^\s@]+@')
        self.assertNotRegex(CONTRACT.read_text(encoding='utf-8'), r'postgres(ql)?://[^\s"]*:[^\s"@]+@')


class OpenBlockers(unittest.TestCase):
    def test_blockers_name_an_owner_and_are_not_empty(self):
        blockers = contract['open_blockers']
        self.assertTrue(blockers)
        for blocker in blockers:
            self.assertTrue(blocker['owner'].strip(), blocker['id'])
            self.assertTrue(blocker['summary'].strip(), blocker['id'])

    def test_contract_is_marked_draft(self):
        self.assertIn('draft', contract['status'])


if __name__ == '__main__':
    unittest.main()
