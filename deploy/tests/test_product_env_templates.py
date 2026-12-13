import json
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTRACT = json.loads((ROOT / 'deploy' / 'DEPLOYMENT_CONTRACT.json').read_text(encoding='utf-8'))
TEMPLATES = CONTRACT['packaging']['per_product_template_files']
REQUIRED_KEYS = [
    'TITAN_PRODUCT_ID',
    'TITAN_DEPLOYMENT_MODE',
    'TITAN_PRODUCT_DATABASE_URL',
    'TITAN_OIDC_ISSUER',
    'TITAN_OIDC_JWKS_URI',
    'TITAN_OIDC_AUDIENCE',
]


def _assignments(text):
    result = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        key, _, value = line.partition('=')
        result[key.strip()] = value.strip()
    return result


class ProductEnvTemplates(unittest.TestCase):
    def test_every_product_has_a_template_and_central_is_the_existing_one(self):
        self.assertEqual(sorted(TEMPLATES), sorted(CONTRACT['products']))
        self.assertEqual(TEMPLATES['central'], 'deploy/env.example')
        for name, rel in TEMPLATES.items():
            self.assertTrue((ROOT / rel).is_file(), rel)

    def test_product_templates_carry_the_contract_keys_and_product_id(self):
        for name, rel in TEMPLATES.items():
            if name == 'central':
                continue
            values = _assignments((ROOT / rel).read_text(encoding='utf-8'))
            for key in REQUIRED_KEYS:
                self.assertIn(key, values, f'{rel} lacks {key}')
            self.assertEqual(values['TITAN_PRODUCT_ID'], CONTRACT['products'][name]['product_id'], rel)

    def test_templates_hold_placeholders_only(self):
        for name, rel in TEMPLATES.items():
            if name == 'central':
                continue
            text = (ROOT / rel).read_text(encoding='utf-8')
            values = _assignments(text)
            for key in ('TITAN_PRODUCT_DATABASE_URL', 'TITAN_OIDC_ISSUER', 'TITAN_OIDC_JWKS_URI',
                        'TITAN_OIDC_AUDIENCE', 'TITAN_DEPLOYMENT_MODE'):
                self.assertEqual(values[key], 'REPLACE_ME', f'{rel} {key}')
            self.assertNotRegex(text, r'postgres(ql)?://[^\s:@]+:[^\s@]+@', rel)
            self.assertNotRegex(text, r'(?i)(secret|password|token)\s*=\s*\S+', rel)

    def test_optional_adapters_are_blank_by_default(self):
        for name, rel in TEMPLATES.items():
            if name == 'central':
                continue
            values = _assignments((ROOT / rel).read_text(encoding='utf-8'))
            self.assertEqual(values.get('TITAN_CENTRAL_PROBE_URL', ''), '', rel)
            self.assertEqual(values.get('TITAN_CENTRAL_EVENTS_URL', ''), '', rel)

    def test_no_template_requires_a_sibling_product(self):
        self.assertEqual(CONTRACT['startup_dependencies']['required'], [])


if __name__ == '__main__':
    unittest.main()
