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
    def test_seven_products_are_declared(self):
        # synced and solo were added on 2026-12-13 with the owner's plans (issue #35).
        self.assertEqual(sorted(PRODUCTS), ['central', 'lms', 'scheduled', 'solo', 'sorted', 'supercharged', 'synced'])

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
        self.assertIsNone(PRODUCTS['synced']['legacy_id'])
        self.assertIsNone(PRODUCTS['solo']['legacy_id'])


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


PROBE_TS = ROOT / 'packages' / 'control-plane' / 'src' / 'product-probe.ts'
CONTRACT_DOC = ROOT / 'deploy' / 'DEPLOYMENT_CONTRACT.md'
NEGOTIATION = contract['feature_negotiation']


def ts_string_list(source, pattern):
    match = re.search(pattern, source, re.S)
    assert match, pattern
    return re.findall(r"'([a-z_:-]+)'", match.group(1))


def registry_capabilities(source):
    blocks = re.findall(r"id: '([a-z]+)',.*?capabilities: \[([^\]]+)\]", source, re.S)
    return {pid: re.findall(r"'([a-z_:-]+)'", caps) for pid, caps in blocks}


class FeatureNegotiation(unittest.TestCase):
    """Issue #179: the feature-negotiation section matches the registry and probe code."""

    def setUp(self):
        self.registry = REGISTRY_TS.read_text(encoding='utf-8')
        self.probe = PROBE_TS.read_text(encoding='utf-8')

    def test_baseline_matches_required_capabilities_in_code(self):
        required = ts_string_list(self.registry, r'export const REQUIRED_CAPABILITIES = \[([^\]]+)\]')
        self.assertEqual(NEGOTIATION['baseline_capabilities'], required)

    def test_declared_capabilities_match_the_registry_for_every_product(self):
        self.assertEqual(NEGOTIATION['declared_capabilities'], registry_capabilities(self.registry))
        self.assertEqual(sorted(NEGOTIATION['declared_capabilities']),
                         sorted(p['product_id'] for n, p in PRODUCTS.items() if n != 'central'))

    def test_every_product_declares_the_baseline(self):
        for product, caps in NEGOTIATION['declared_capabilities'].items():
            with self.subTest(product=product):
                for cap in NEGOTIATION['baseline_capabilities']:
                    self.assertIn(cap, caps)

    def test_a_capability_no_product_declares_is_not_listed(self):
        declared = {c for caps in NEGOTIATION['declared_capabilities'].values() for c in caps}
        self.assertNotIn('bookings:write', declared)
        self.assertNotIn('jobs:write', declared)

    def test_probe_paths_match_the_probe_code(self):
        for name, path in NEGOTIATION['probe_paths'].items():
            with self.subTest(probe=name):
                self.assertIn(f"{name}: '{path}'", self.probe)

    def test_findings_and_failure_reasons_match_the_code(self):
        findings = ts_string_list(self.registry, r'export type ContractFindingCode =(.*?);')
        self.assertEqual(NEGOTIATION['inspection_findings'], findings)
        reasons = ts_string_list(self.probe, r'export type ProbeReason =(.*?);')
        self.assertEqual(NEGOTIATION['probe_failure_reasons'], reasons)

    def test_version_check_is_described_as_exact_match_today(self):
        self.assertIn('configured.contractVersion !== product.contractVersion', self.registry)
        self.assertIn('Exact match today', NEGOTIATION['current_version_check'])
        self.assertIn('TO DECIDE', NEGOTIATION['open'])

    def test_incompatible_probe_never_blocks_startup_or_access(self):
        self.assertIn('contract_incompatible', NEGOTIATION['on_incompatible'])
        self.assertIn('no product fails to start', NEGOTIATION['on_incompatible'])
        self.assertIn('never read by\n * access checks', self.probe)

    def test_both_modes_have_a_negotiation_rule(self):
        self.assertEqual(sorted(NEGOTIATION['by_mode']), sorted(MODES))
        self.assertIn('not_configured', NEGOTIATION['by_mode']['standalone'])
        self.assertIn('absent', NEGOTIATION['by_mode']['standalone'])


class ModeTransitions(unittest.TestCase):
    """Issue #179: both transition directions and the rules that hold for each."""

    def test_each_transition_moves_between_two_different_modes(self):
        pairs = sorted((t['from'], t['to']) for t in contract['transitions'])
        self.assertEqual(pairs, [('standalone', 'unified'), ('unified', 'standalone')])
        for t in contract['transitions']:
            with self.subTest(transition=t['id']):
                self.assertEqual(t['id'], f"{t['from']}-to-{t['to']}")
                self.assertIn(t['from'], MODES)
                self.assertIn(t['to'], MODES)

    def test_invariants_keep_company_id_and_never_copy_identities(self):
        text = ' '.join(contract['transition_rules']['invariants'])
        self.assertIn('company_id is the same before and after', text)
        self.assertIn('titan.identities rows are never copied', text)
        self.assertIn('never edited', text)
        self.assertIn('One product moves at a time', text)

    def test_unified_to_standalone_does_not_copy_identities(self):
        steps = {t['id']: ' '.join(t['steps']) for t in contract['transitions']}
        self.assertIn('do not copy titan.identities rows', steps['unified-to-standalone'])

    def test_preconditions_and_verification_are_listed(self):
        rules = contract['transition_rules']
        self.assertGreaterEqual(len(rules['preconditions']), 3)
        self.assertGreaterEqual(len(rules['verification']), 3)
        self.assertTrue(any('backup' in p for p in rules['preconditions']))
        self.assertTrue(any('checksum' in v for v in rules['verification']))

    def test_nothing_claims_a_transition_has_run(self):
        rules = contract['transition_rules']
        self.assertEqual(rules['rollback_window'], 'TO DECIDE (owner)')
        self.assertIn('no transition has been run', rules['status'])
        for t in contract['transitions']:
            self.assertIn('not implemented', t['status'])


class ContractDoc(unittest.TestCase):
    def setUp(self):
        self.doc = CONTRACT_DOC.read_text(encoding='utf-8')

    def test_doc_names_the_version_and_both_sections(self):
        self.assertIn(contract['version'], self.doc)
        self.assertIn('## Feature negotiation (`feature_negotiation`)', self.doc)
        self.assertIn('## Mode transitions (`transitions`, `transition_rules`)', self.doc)

    def test_doc_lists_every_capability_and_transition(self):
        for caps in NEGOTIATION['declared_capabilities'].values():
            for cap in caps:
                with self.subTest(capability=cap):
                    self.assertIn(f'`{cap}`', self.doc)
        for t in contract['transitions']:
            self.assertIn(f"`{t['id']}`", self.doc)
        for path in NEGOTIATION['probe_paths'].values():
            self.assertIn(path, self.doc)


class OpenBlockers(unittest.TestCase):
    def test_blockers_name_an_owner_and_are_not_empty(self):
        blockers = contract['open_blockers']
        self.assertTrue(blockers)
        for blocker in blockers:
            self.assertTrue(blocker['owner'].strip(), blocker['id'])
            self.assertTrue(blocker['summary'].strip(), blocker['id'])

    def test_adr_003_blocker_is_resolved_by_adr_010(self):
        self.assertNotIn('adr-003-superseded', [b['id'] for b in contract['open_blockers']])
        resolved = {b['id']: b for b in contract['resolved_blockers']}
        self.assertIn('adr-003-superseded', resolved)
        self.assertEqual(resolved['adr-003-superseded']['resolved_on'], '2026-12-13')
        adrs = (ROOT / 'TITAN_ARCHITECTURE_DECISIONS.md').read_text(encoding='utf-8')
        self.assertIn('## ADR-010:', adrs)
        self.assertIn('ADR-003 (**superseded by ADR-010**', adrs)

    def test_no_deploy_doc_still_asks_for_a_separate_titan_central_database(self):
        for rel in ('deploy/env.example', 'deploy/GO_LIVE.md', 'docs/UPSTREAM.md'):
            text = (ROOT / rel).read_text(encoding='utf-8')
            with self.subTest(doc=rel):
                self.assertNotIn('separate titan_central database', text)
                self.assertNotIn('separate from Central\'s own database', text)
                self.assertNotIn('must use separate databases', text)

    def test_resolved_blockers_record_a_date_and_resolution(self):
        for blocker in contract['resolved_blockers']:
            self.assertRegex(blocker['resolved_on'], r'^\d{4}-\d{2}-\d{2}$', blocker['id'])
            self.assertTrue(blocker['resolution'].strip(), blocker['id'])

    def test_contract_is_marked_draft(self):
        self.assertIn('draft', contract['status'])


if __name__ == '__main__':
    unittest.main()
