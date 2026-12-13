import copy
import json
import sys
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DEPLOY))
from preflight import assess, check_hostnames, validate_hostname  # noqa: E402

EXAMPLE = json.loads((DEPLOY / 'staging.example.json').read_text())
HOSTNAME_PREFIXES = ('invalid_provisioned_hostnames', 'duplicate_provisioned_hostname',
                     'placeholder_hostname', 'hostname_parent_shares_cookies', 'unprovisioned_host')


class HostnameFormat(unittest.TestCase):
    def test_product_hostnames_are_accepted(self):
        for h in ('desk.titanzero.io', 'titanzero.pro', 'app.scheduledat.work'):
            self.assertTrue(validate_hostname(h), h)

    def test_ip_addresses_are_rejected(self):
        self.assertFalse(validate_hostname('203.0.113.10'))

    def test_uppercase_port_and_wildcard_are_rejected(self):
        for h in ('Desk.titanzero.io', 'desk.titanzero.io:443', '*.titanzero.io', 'desk_x.titanzero.io', ''):
            self.assertFalse(validate_hostname(h), h)


class HostnameSet(unittest.TestCase):
    def test_example_configuration_has_no_hostname_issue(self):
        self.assertEqual(check_hostnames(EXAMPLE['provisioned_hostnames']), [])

    def test_duplicate_hostname_is_rejected(self):
        hosts = ['desk.titanzero.io', 'desk.titanzero.io']
        self.assertIn('duplicate_provisioned_hostname', check_hostnames(hosts))

    def test_placeholder_names_are_rejected(self):
        issues = check_hostnames(['desk.example.com', 'field.test', 'academy.invalid', 'x.localhost'])
        for name in ('desk.example.com', 'field.test', 'academy.invalid', 'x.localhost'):
            self.assertIn('placeholder_hostname:' + name, issues)

    def test_parent_domain_in_list_is_rejected(self):
        issues = check_hostnames(['titanzero.io', 'desk.titanzero.io'])
        self.assertIn('hostname_parent_shares_cookies:titanzero.io', issues)

    def test_sibling_hostnames_are_allowed(self):
        self.assertEqual(check_hostnames(['desk.titanzero.io', 'field.titanzero.io']), [])


class AssessUsesHostnameSet(unittest.TestCase):
    def test_placeholder_host_fails_the_gate(self):
        config = copy.deepcopy(EXAMPLE)
        desk_host = config['app_origins']['desk'].split('://', 1)[1]
        config['provisioned_hostnames'] = [h if h != desk_host else 'desk.example.com'
                                           for h in config['provisioned_hostnames']]
        config['app_origins']['desk'] = 'https://desk.example.com'
        result = assess(config)
        self.assertFalse(result['ready'])
        self.assertIn('placeholder_hostname:desk.example.com', result['issues'])

    def test_parent_entry_fails_the_gate(self):
        config = copy.deepcopy(EXAMPLE)
        config['provisioned_hostnames'] = config['provisioned_hostnames'] + ['titanzero.io']
        result = assess(config)
        self.assertIn('hostname_parent_shares_cookies:titanzero.io', result['issues'])

    def test_example_config_reports_only_the_unprovisioned_scheduled_host(self):
        # app.scheduledat.work has an app origin but no DNS record yet (owner-only, issue #106).
        # It stays out of provisioned_hostnames until the record exists, so the gate reports it.
        issues = assess(copy.deepcopy(EXAMPLE))['issues']
        self.assertEqual([i for i in issues if i.startswith(HOSTNAME_PREFIXES)],
                         ['unprovisioned_host:app_origins.scheduled'])


if __name__ == '__main__':
    unittest.main()
