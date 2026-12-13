import json
import re
import unittest
from pathlib import Path
from urllib.parse import urlsplit

DEPLOY = Path(__file__).resolve().parents[1]
PLAN = json.loads((DEPLOY / 'logto-applications.json').read_text())
STAGING = json.loads((DEPLOY / 'staging.example.json').read_text())

# product id -> legacy application id, as in packages/control-plane/src/product-registry.ts
EXPECTED = {'sorted': 'field', 'supercharged': 'desk', 'lms': 'academy', 'scheduled': None, 'synced': None, 'solo': None}
REF = re.compile(r'^TITAN_[A-Z]+_OIDC_CLIENT_(ID|SECRET)$')


class LogtoApplicationPlan(unittest.TestCase):
    def entries(self):
        return {e['product']: e for e in PLAN['applications']}

    def test_one_entry_per_product(self):
        self.assertEqual(sorted(e['product'] for e in PLAN['applications']), sorted(EXPECTED))
        self.assertEqual(len(PLAN['applications']), len(EXPECTED))

    def test_redirect_origin_matches_product_host(self):
        for product, entry in self.entries().items():
            legacy = EXPECTED[product] or product
            origin = STAGING['app_origins'][legacy]
            self.assertEqual(urlsplit(entry['redirect_uri']).scheme + '://' + urlsplit(entry['redirect_uri']).netloc,
                             origin, product)
            self.assertEqual(urlsplit(entry['redirect_uri']).netloc, entry['host'], product)
            self.assertEqual(urlsplit(entry['post_logout_redirect_uri']).netloc, entry['host'], product)
            self.assertEqual(urlsplit(entry['post_logout_redirect_uri']).scheme, 'https', product)

    def test_callback_and_logout_paths_follow_the_route_contract(self):
        for product, entry in self.entries().items():
            legacy = EXPECTED[product] or product
            self.assertEqual(urlsplit(entry['redirect_uri']).path, f'/auth/titan/{legacy}/callback', product)
            self.assertEqual(urlsplit(entry['post_logout_redirect_uri']).path, f'/auth/titan/{legacy}/logout', product)

    def test_no_redirect_uri_is_shared_across_products(self):
        uris = []
        for entry in PLAN['applications']:
            uris.append(entry['redirect_uri'])
            uris.append(entry['post_logout_redirect_uri'])
        self.assertEqual(len(uris), len(set(uris)))

    def test_references_are_names_not_values(self):
        for product, entry in self.entries().items():
            self.assertRegex(entry['client_id_ref'], REF, product)
            self.assertRegex(entry['client_secret_ref'], REF, product)
            self.assertTrue(entry['client_id_ref'].endswith('_CLIENT_ID'), product)
            self.assertTrue(entry['client_secret_ref'].endswith('_CLIENT_SECRET'), product)

    def test_no_secret_value_is_present(self):
        text = (DEPLOY / 'logto-applications.json').read_text()
        self.assertIsNone(re.search(r'"client_secret"\s*:', text))
        self.assertIsNone(re.search(r'"client_id"\s*:', text))


    def test_hosts_match_the_hostname_manifest(self):
        hosts = {p['product']: p['host'] for p in json.loads((DEPLOY / 'hostnames.json').read_text())['products']}
        for product, entry in self.entries().items():
            self.assertEqual(entry['host'], hosts[product], product)

    def test_front_desk_is_not_a_logto_application(self):
        self.assertNotIn('frontdesk', self.entries())
        self.assertNotIn('front_desk', self.entries())


if __name__ == '__main__':
    unittest.main()
