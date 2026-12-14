"""Inventory check for issue #74: every route the app serves is listed in deploy/proxy/routes.json, and each
private route is still served by the code and denied by both proxy templates.

If the application starts serving a new route, add it to routes.json ("public" or "private") and to the templates.
"""
import json
import re
import sys
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
REPO = DEPLOY.parent
sys.path.insert(0, str(DEPLOY / 'proxy'))
from validate_templates import APACHE_VHOST, NGINX_LOCATIONS, ROUTES_FILE  # noqa: E402

ROUTES = json.loads(ROUTES_FILE.read_text(encoding='utf-8'))
PRIVATE_ROUTES = {r['prefix']: (r['source'], r['literal']) for r in ROUTES['private']}
LOCS = NGINX_LOCATIONS.read_text()
VHOST = APACHE_VHOST.read_text()


class PrivateRouteInventory(unittest.TestCase):
    def test_the_original_three_private_prefixes_are_still_listed(self):
        for prefix in ('/v1/admin/', '/internal/', '/metrics'):
            self.assertIn(prefix, PRIVATE_ROUTES)

    def test_application_still_serves_each_private_route(self):
        for prefix, (source, literal) in PRIVATE_ROUTES.items():
            with self.subTest(prefix=prefix):
                self.assertIn(literal, (REPO / source).read_text())

    def test_nginx_denies_each_private_prefix(self):
        for prefix in PRIVATE_ROUTES:
            with self.subTest(prefix=prefix):
                self.assertRegex(LOCS, r'location \^~ ' + re.escape(prefix) + r' \{\s*return 404;')

    def test_apache_denies_each_private_prefix(self):
        for prefix in PRIVATE_ROUTES:
            with self.subTest(prefix=prefix):
                self.assertIn('RedirectMatch 404 ^' + prefix, VHOST)


if __name__ == '__main__':
    unittest.main()
