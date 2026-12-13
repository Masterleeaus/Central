"""Issue #74: /metrics, /internal/ and /v1/admin must not be reachable from the public side.

Unlike the string-match tests, this parses the proxy templates and works out which location
would answer each private path, using nginx's selection order (= exact, then longest prefix
with ^~ winning outright, then regex in file order). A private path is reachable if the
winning location proxies it, or if no location denies it.
"""
import re
import sys
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY / 'proxy'))
from validate_templates import (APACHE_VHOST, NGINX_LOCATIONS, nginx_locations, nginx_match,  # noqa: E402
                                apache_directives)

# Paths served by the Central process that must never be public. Includes sub-paths and the bare admin prefix.
PRIVATE_PATHS = ['/v1/admin', '/v1/admin/', '/v1/admin/provision', '/v1/admin/oidc/plans',
                 '/metrics', '/metrics/', '/metrics/x', '/internal/', '/internal/x']

LOCS = NGINX_LOCATIONS.read_text()
VHOST = APACHE_VHOST.read_text()


def nginx_winner(locs, path):
    """Return (modifier, pattern, body) of the location nginx would pick for path, or None."""
    exact = [l for l in locs if l[0] == '=' and path == l[1]]
    if exact:
        return exact[0]
    prefixes = [l for l in locs if l[0] in ('', '^~') and path.startswith(l[1])]
    best = max(prefixes, key=lambda l: len(l[1]), default=None)
    if best and best[0] == '^~':
        return best
    for loc in locs:
        if loc[0] in ('~', '~*') and nginx_match(loc[0], loc[1], path):
            return loc
    return best


def public_nginx_exposures(locs_text):
    """Private paths that nginx would answer with something other than an explicit 404 deny."""
    locs = nginx_locations(locs_text)
    exposed = []
    for path in PRIVATE_PATHS:
        win = nginx_winner(locs, path)
        if win is None or 'proxy_pass' in win[2] or not re.search(r'return\s+404\s*;|deny\s+all\s*;', win[2]):
            exposed.append(path)
    return exposed


def public_apache_exposures(vhost_text):
    """Private paths that Apache would proxy, or that no RedirectMatch 404 denies."""
    directives = apache_directives(vhost_text)
    exposed = []
    for path in PRIVATE_PATHS:
        proxied = any(t[:1] == ['ProxyPass'] and len(t) >= 3 and path.startswith(t[1]) for t in directives)
        proxied = proxied or any(t[:1] == ['ProxyPassMatch'] and len(t) >= 3 and re.search(t[1], path)
                                 for t in directives)
        denied = any(t[:2] == ['RedirectMatch', '404'] and len(t) == 3 and re.search(t[2], path)
                     for t in directives)
        if proxied or not denied:
            exposed.append(path)
    return exposed


class NginxPublicReachability(unittest.TestCase):
    def test_no_private_path_is_reachable_publicly(self):
        self.assertEqual(public_nginx_exposures(LOCS), [])

    def test_removing_bare_admin_deny_is_caught(self):
        text = LOCS.replace('location = /v1/admin {\n    return 404;\n}\n', '')
        self.assertIn('/v1/admin', public_nginx_exposures(text))

    def test_removing_metrics_deny_is_caught(self):
        text = LOCS.replace('location ^~ /metrics {\n    return 404;\n}\n', '')
        self.assertIn('/metrics', public_nginx_exposures(text))
        self.assertIn('/metrics/x', public_nginx_exposures(text))

    def test_removing_internal_deny_is_caught(self):
        text = LOCS.replace('location ^~ /internal/ {\n    return 404;\n}\n', '')
        self.assertIn('/internal/', public_nginx_exposures(text))

    def test_regex_proxy_after_deny_cannot_override_prefix_deny(self):
        # ^~ wins over a later regex location, so the deny must still hold.
        text = LOCS + '\nlocation ~ ^/metrics {\n    proxy_pass http://127.0.0.1:3102;\n}\n'
        self.assertEqual(public_nginx_exposures(text), [])

    def test_exact_proxy_for_private_path_is_caught(self):
        text = LOCS + '\nlocation = /metrics {\n    proxy_pass http://127.0.0.1:3102;\n}\n'
        self.assertIn('/metrics', public_nginx_exposures(text))

    def test_catch_all_proxy_does_not_override_prefix_denies(self):
        text = LOCS + '\nlocation / {\n    proxy_pass http://127.0.0.1:3102;\n}\n'
        self.assertEqual(public_nginx_exposures(text), [])

    def test_catch_all_proxy_is_caught_once_denies_are_removed(self):
        text = LOCS.replace('location = /v1/admin {\n    return 404;\n}\n', '')
        text = text.replace('location ^~ /metrics {\n    return 404;\n}\n', '')
        text = text.replace('location ^~ /internal/ {\n    return 404;\n}\n', '')
        text = text.replace('location ^~ /v1/admin/ {\n    return 404;\n}\n', '')
        text += '\nlocation / {\n    proxy_pass http://127.0.0.1:3102;\n}\n'
        exposed = public_nginx_exposures(text)
        self.assertIn('/v1/admin/provision', exposed)
        self.assertIn('/metrics', exposed)
        self.assertIn('/internal/', exposed)


class ApachePublicReachability(unittest.TestCase):
    def test_no_private_path_is_reachable_publicly(self):
        self.assertEqual(public_apache_exposures(VHOST), [])

    def test_removing_bare_admin_redirect_is_caught(self):
        text = VHOST.replace('RedirectMatch 404 ^/v1/admin/', 'RedirectMatch 404 ^/v1/admin/zzz')
        self.assertIn('/v1/admin/', public_apache_exposures(text))

    def test_proxy_pass_match_on_metrics_is_caught(self):
        text = VHOST + '\nProxyPassMatch "^/metrics" "http://127.0.0.1:3102/metrics"\n'
        self.assertIn('/metrics', public_apache_exposures(text))

    def test_proxy_pass_on_internal_is_caught(self):
        text = VHOST + '\nProxyPass /internal/ "http://127.0.0.1:3102/internal/"\n'
        self.assertIn('/internal/', public_apache_exposures(text))


if __name__ == '__main__':
    unittest.main()
