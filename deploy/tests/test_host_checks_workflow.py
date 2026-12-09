import unittest
from pathlib import Path

WORKFLOW = Path(__file__).resolve().parents[2] / '.github' / 'workflows' / 'host-checks.yml'
TEXT = WORKFLOW.read_text()


class HostChecksWorkflow(unittest.TestCase):
    def test_runs_daily_and_on_demand(self):
        self.assertIn("cron: '17 6 * * *'", TEXT)
        self.assertIn('workflow_dispatch:', TEXT)

    def test_runs_template_check_and_live_check(self):
        self.assertIn('python3 -I deploy/proxy/validate_templates.py', TEXT)
        self.assertIn('python3 -I deploy/proxy/live_check.py', TEXT)

    def test_live_check_reads_repository_variables_only(self):
        self.assertIn('CENTRAL_PUBLIC_HOST: ${{ vars.CENTRAL_PUBLIC_HOST }}', TEXT)
        self.assertIn('CENTRAL_NODE_PORT: ${{ vars.CENTRAL_NODE_PORT }}', TEXT)
        self.assertIn('CENTRAL_PUBLIC_IP: ${{ vars.CENTRAL_PUBLIC_IP }}', TEXT)

    def test_uploads_output_as_artifact(self):
        self.assertIn('actions/upload-artifact@v4', TEXT)
        self.assertIn('if: always()', TEXT)

    def test_opens_or_comments_one_issue_on_failure(self):
        self.assertIn("steps.templates.outcome == 'failure' || steps.live.outcome == 'failure'", TEXT)
        self.assertIn('gh issue comment "$existing"', TEXT)
        self.assertIn('gh issue create --repo "$REPO"', TEXT)

    def test_job_fails_when_a_check_failed(self):
        self.assertIn('run: exit 1', TEXT)

    def test_no_secret_is_referenced(self):
        self.assertNotIn('secrets.', TEXT)


if __name__ == '__main__':
    unittest.main()
