import re
import unittest
from pathlib import Path

WORKFLOWS = Path(__file__).resolve().parents[2] / '.github' / 'workflows'

# A YAML key whose name mentions PASSWORD (POSTGRES_PASSWORD, PGPASSWORD, ...), with its value.
KEY_VALUE = re.compile(r'^\s*(?:-\s+)?([A-Za-z_][A-Za-z0-9_]*PASSWORD[A-Za-z0-9_]*)\s*:\s*(.*?)\s*$', re.IGNORECASE)
# Password part of a URL's user:password@host section.
# Group 1 is the password. An Actions expression or a shell variable is allowed; anything else is a literal.
URL_PASSWORD = re.compile(r'://[^:/@\s]+:((?:\$\{\{.*?\}\})|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|[^@\s]+)@')


def literal_password_findings(text):
    findings = []
    for number, line in enumerate(text.splitlines(), start=1):
        match = KEY_VALUE.match(line)
        if match:
            value = match.group(2).strip('\'"')
            if value and not value.startswith('${{'):
                findings.append((number, 'key ' + match.group(1)))
        for url in URL_PASSWORD.finditer(line):
            if not url.group(1).startswith('$'):
                findings.append((number, 'connection URL password'))
    return findings


class WorkflowLiteralPasswords(unittest.TestCase):
    def test_detector_flags_literal_values(self):
        sample = (
            "    env:\n"
            "      POSTGRES_PASSWORD: example-literal\n"
            "      URL: postgresql://postgres:example-literal@localhost:5432/db\n"
        )
        self.assertEqual(
            [number for number, _ in literal_password_findings(sample)],
            [2, 3],
        )

    def test_detector_accepts_expressions_and_variable_references(self):
        sample = (
            "      POSTGRES_PASSWORD: ${{ secrets.TEST_DATABASE_PASSWORD }}\n"
            "      URL: postgresql://postgres:${{ format('ci-{0}', github.run_id) }}@localhost:5432/db\n"
            "      URL2: postgresql://postgres:${CI_DB_PASSWORD}@localhost:5432/db\n"
            "      PGPASSWORD: ${{ env.CI_DB_PASSWORD }}\n"
            "          psql -v ci_db_password=\"$CI_DB_PASSWORD\"\n"
        )
        self.assertEqual(literal_password_findings(sample), [])

    def test_workflows_contain_no_literal_passwords(self):
        files = sorted(WORKFLOWS.glob('*.yml')) + sorted(WORKFLOWS.glob('*.yaml'))
        self.assertTrue(files, 'no workflow files found')
        problems = []
        for path in files:
            for number, kind in literal_password_findings(path.read_text()):
                problems.append(f'{path.name}:{number} {kind}')
        self.assertEqual(
            problems,
            [],
            'Replace literal passwords in workflows with a secret reference or a per-run value',
        )


if __name__ == '__main__':
    unittest.main()
