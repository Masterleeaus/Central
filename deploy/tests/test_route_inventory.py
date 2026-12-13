"""Issue #74 (and the proxy part of #152 and #189): the route inventory deploy/proxy/routes.json matches the code,
and both proxy templates publish every public route and deny every private one.

The route literals are read from apps/control-api/src, so a route added to the code without an inventory entry
fails here. Negative cases change the real templates in memory and check that the validator notices.
"""
import json
import re
import sys
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
REPO = DEPLOY.parent
sys.path.insert(0, str(DEPLOY / 'proxy'))
from validate_templates import (APACHE_VHOST, NGINX_LOCATIONS, NGINX_ZONES, PRIVATE_PROBES, PUBLIC_PROBES,  # noqa: E402
                                ROUTES_FILE, check_apache, check_nginx, nginx_locations, nginx_winner)

SRC = REPO / 'apps' / 'control-api' / 'src'
ROUTES = json.loads(ROUTES_FILE.read_text(encoding='utf-8'))
ZONES = NGINX_ZONES.read_text()
LOCS = NGINX_LOCATIONS.read_text()
VHOST = APACHE_VHOST.read_text()
ROUTE_LITERAL = re.compile(r"""['"`](/(?:auth|central|v1|api|billing|internal|metrics|healthz)[A-Za-z0-9/_.\-]*)['"`]""")
TZFD_LOCATION = LOCS[LOCS.index('location ~ ^/api/tzfd/'):]
TZFD_LOCATION = TZFD_LOCATION[:TZFD_LOCATION.index('}') + 1]


def code_route_literals():
    found = set()
    for path in sorted(SRC.glob('*.mjs')):
        found.update(ROUTE_LITERAL.findall(path.read_text(encoding='utf-8')))
    return found


def covered(literal, routes=ROUTES):
    """True when the inventory lists the literal: a public probe, under a private prefix, a prefix of public probes,
    or a named non-route literal."""
    public = [p for r in routes['public'] for p in r['probes']]
    if literal in routes['not_routes'] or literal in public:
        return True
    if any(literal == r['prefix'].rstrip('/') or literal.startswith(r['prefix']) for r in routes['private']):
        return True
    return literal.endswith('/') and any(p.startswith(literal) for p in public)


class InventoryMatchesCode(unittest.TestCase):
    def test_every_route_literal_in_the_code_is_in_the_inventory(self):
        literals = code_route_literals()
        self.assertIn('/api/tzfd/pair', literals)
        self.assertIn('/billing/paypal/webhook', literals)
        self.assertEqual(sorted(l for l in literals if not covered(l)), [])

    def test_an_unlisted_route_is_not_covered(self):
        for literal in ('/v1/new-route', '/central/new-page', '/api/tzfd/other', '/auth/central/new'):
            self.assertFalse(covered(literal), literal)

    def test_each_listed_route_is_still_in_its_source(self):
        for route in ROUTES['public'] + ROUTES['private']:
            with self.subTest(route=route['name']):
                self.assertIn(route['literal'], (REPO / route['source']).read_text(encoding='utf-8'))

    def test_public_and_private_probes_do_not_overlap(self):
        self.assertEqual(set(PUBLIC_PROBES) & set(PRIVATE_PROBES), set())
        for route in ROUTES['public']:
            for probe in route['probes']:
                self.assertFalse(any(probe.startswith(r['prefix']) for r in ROUTES['private']), probe)

    def test_the_issue_74_routes_are_all_public(self):
        for probe in ('/central', '/central/admin', '/central/switch-company', '/auth/central/logout',
                      '/auth/titan/global-logout', '/billing/paypal/webhook', '/api/tzfd/pair',
                      '/api/tzfd/entitlements', '/v1/integrations/academy/decision', '/v1/onboarding'):
            self.assertIn(probe, PUBLIC_PROBES)

    def test_the_issue_74_private_prefixes_are_all_denied(self):
        prefixes = [r['prefix'] for r in ROUTES['private']]
        for prefix in ('/v1/admin/', '/metrics', '/internal/', '/v1/launcher/', '/v1/support/', '/v1/config/'):
            self.assertIn(prefix, prefixes)

    def test_landing_route_matches_the_setup_tool(self):
        plan = (REPO / 'tools' / 'logto-provision' / 'plan.mjs').read_text(encoding='utf-8')
        self.assertIn("CENTRAL_SIGNED_OUT_PATH = '/auth/titan/signed-out'", plan)
        self.assertIn('/auth/titan/signed-out', PUBLIC_PROBES)


class RealTemplates(unittest.TestCase):
    def test_both_templates_pass(self):
        self.assertEqual(check_nginx(ZONES, LOCS), [])
        self.assertEqual(check_apache(VHOST), [])

    def test_every_public_probe_is_answered_by_a_proxy_location(self):
        locs = nginx_locations(LOCS)
        for probe in PUBLIC_PROBES:
            self.assertIn('proxy_pass', nginx_winner(locs, probe)[2], probe)

    def test_front_desk_has_its_own_zone_at_twenty_a_minute_and_a_4k_body(self):
        self.assertEqual(ROUTES['zones']['titan_tzfd'], '20r/m')
        self.assertRegex(ZONES, r'limit_req_zone \$binary_remote_addr zone=titan_tzfd:10m rate=20r/m;')
        self.assertIn('limit_req zone=titan_tzfd ', TZFD_LOCATION)
        self.assertIn('client_max_body_size 4k;', TZFD_LOCATION)
        self.assertIn('LimitRequestBody 4096', VHOST)
        for route in ROUTES['public']:
            if route['probes'][0].startswith('/api/tzfd/'):
                self.assertEqual((route['zone'], route['max_body']), ('titan_tzfd', 4096))


class NginxRejections(unittest.TestCase):
    def test_missing_front_desk_location_is_rejected(self):
        errs = check_nginx(ZONES, LOCS.replace(TZFD_LOCATION, ''))
        self.assertIn('nginx locations: public route /api/tzfd/pair is not proxied', errs)
        self.assertIn('nginx locations: public route /api/tzfd/entitlements is not proxied', errs)

    def test_front_desk_in_the_wrong_zone_is_rejected(self):
        errs = check_nginx(ZONES, LOCS.replace('limit_req zone=titan_tzfd burst=10', 'limit_req zone=titan_access burst=10'))
        self.assertTrue(any('/api/tzfd/pair is limited by titan_access' in e for e in errs), errs)

    def test_front_desk_zone_rate_change_is_rejected(self):
        errs = check_nginx(ZONES.replace('zone=titan_tzfd:10m rate=20r/m', 'zone=titan_tzfd:10m rate=20r/s'), LOCS)
        self.assertTrue(any('titan_tzfd rate is 20r/s' in e for e in errs), errs)

    def test_missing_zone_definition_is_rejected(self):
        zones = '\n'.join(l for l in ZONES.splitlines() if 'zone=titan_tzfd' not in l)
        errs = check_nginx(zones, LOCS)
        self.assertTrue(any('zone titan_tzfd from routes.json is not defined' in e for e in errs), errs)

    def test_larger_front_desk_body_is_rejected(self):
        tzfd = TZFD_LOCATION.replace('client_max_body_size 4k;', 'client_max_body_size 1m;')
        errs = check_nginx(ZONES, LOCS.replace(TZFD_LOCATION, tzfd))
        self.assertTrue(any('/api/tzfd/pair needs client_max_body_size' in e for e in errs), errs)

    def test_missing_webhook_body_cap_is_rejected(self):
        errs = check_nginx(ZONES, LOCS.replace('client_max_body_size 64k;', ''))
        self.assertTrue(any('/billing/paypal/webhook needs client_max_body_size' in e for e in errs), errs)

    def test_proxy_location_for_an_unlisted_route_is_rejected(self):
        extra = ('location = /v1/new-route {\n    limit_req zone=titan_access burst=1 nodelay;\n'
                 '    proxy_set_header X-Forwarded-For $remote_addr;\n    proxy_set_header Forwarded "";\n'
                 '    proxy_pass http://127.0.0.1:3102;\n}\n')
        errs = check_nginx(ZONES, LOCS + '\n' + extra)
        self.assertTrue(any('location = /v1/new-route proxies no route listed in routes.json' in e for e in errs), errs)

    def test_missing_support_deny_is_rejected(self):
        errs = check_nginx(ZONES, LOCS.replace('location ^~ /v1/support/ {\n    return 404;\n}\n', ''))
        self.assertTrue(any('no deny block (return 404 / deny all) for /v1/support/grants' in e for e in errs), errs)

    def test_proxying_the_launcher_exchange_is_rejected(self):
        proxy = ('location = /v1/launcher/session {\n    proxy_set_header X-Forwarded-For $remote_addr;\n'
                 '    proxy_set_header Forwarded "";\n    proxy_pass http://127.0.0.1:3102;\n}\n')
        errs = check_nginx(ZONES, LOCS + '\n' + proxy)
        self.assertTrue(any('proxies the private path /v1/launcher/session' in e for e in errs), errs)

    def test_removed_central_page_location_is_rejected(self):
        block = LOCS[LOCS.index('location = /central {'):]
        block = block[:block.index('}') + 1]
        errs = check_nginx(ZONES, LOCS.replace(block, ''))
        self.assertIn('nginx locations: public route /central is not proxied', errs)


class ApacheRejections(unittest.TestCase):
    def test_missing_front_desk_proxy_is_rejected(self):
        text = '\n'.join(l for l in VHOST.splitlines() if not l.startswith('ProxyPassMatch "^/api/tzfd/'))
        errs = check_apache(text)
        self.assertIn('apache: public route /api/tzfd/pair is not proxied', errs)

    def test_missing_front_desk_limit_is_rejected(self):
        text = '\n'.join(l for l in VHOST.splitlines() if not l.startswith('QS_LocRequestLimitMatch "^/api/tzfd/'))
        errs = check_apache(text)
        self.assertIn('apache: no QS_LocRequestLimitMatch covers /api/tzfd/entitlements', errs)

    def test_missing_body_caps_are_rejected(self):
        errs = check_apache(VHOST.replace('LimitRequestBody 4096', 'LimitRequestBody 1048576'))
        self.assertTrue(any('/api/tzfd/pair needs LimitRequestBody' in e for e in errs), errs)

    def test_proxying_the_support_console_is_rejected(self):
        errs = check_apache(VHOST + '\nProxyPassMatch "^/v1/support/(.*)$" "http://127.0.0.1:3102/v1/support/$1"\n')
        self.assertTrue(any('proxies the private path /v1/support/' in e for e in errs), errs)

    def test_missing_config_redirect_is_rejected(self):
        text = '\n'.join(l for l in VHOST.splitlines() if l.strip() != 'RedirectMatch 404 ^/v1/config/')
        errs = check_apache(text)
        self.assertIn('apache: no RedirectMatch 404 denial for /v1/config/evaluate', errs)

    def test_proxying_an_unlisted_route_is_rejected(self):
        errs = check_apache(VHOST + '\nProxyPassMatch "^/v1/new-route$" "http://127.0.0.1:3102/v1/new-route"\n')
        self.assertIn('apache: ProxyPassMatch ^/v1/new-route$ proxies no route listed in routes.json', errs)


if __name__ == '__main__':
    unittest.main()
