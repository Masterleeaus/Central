"""Tests for tools/verify_logto_pin.py (issue #24). Offline: no network calls are made."""
import contextlib
import io
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'tools'))
import verify_logto_pin as v  # noqa: E402

PIN = json.loads((ROOT / 'deploy' / 'logto-upstream.pin.json').read_text())
DOC = (ROOT / 'docs' / 'UPSTREAM.md').read_text()
SHA = PIN['commit_sha']
TAG_OBJECT = '73218842ea4bc1552531bc2126a75893e9a25f66'


class CheckPin(unittest.TestCase):
    def test_recorded_pin_matches_doc(self):
        self.assertEqual(v.check_pin(PIN, DOC), [])

    def test_floating_tag_is_rejected(self):
        pin = dict(PIN, release_tag='latest')
        self.assertIn('release_tag_not_exact', v.check_pin(pin, DOC))

    def test_short_sha_is_rejected(self):
        pin = dict(PIN, commit_sha=SHA[:12])
        self.assertIn('commit_sha_not_full', v.check_pin(pin, DOC))

    def test_core_version_must_match_tag(self):
        pin = dict(PIN, core_version='1.44.0')
        self.assertIn('core_version_does_not_match_tag', v.check_pin(pin, DOC))

    def test_doc_without_pinned_sha_is_rejected(self):
        doc = DOC.replace(SHA, '0' * 40)
        self.assertIn('doc_missing_commit_sha', v.check_pin(PIN, doc))

    def test_doc_without_pinned_tag_is_rejected(self):
        doc = DOC.replace(f"| Release tag | `{PIN['release_tag']}` |", '| Release tag | `v9.9.9` |')
        self.assertIn('doc_missing_release_tag', v.check_pin(PIN, doc))


class ParseLsRemote(unittest.TestCase):
    def test_annotated_tag_uses_peeled_commit(self):
        out = f'{TAG_OBJECT}\trefs/tags/v1.45.0\n{SHA}\trefs/tags/v1.45.0^{{}}\n'
        self.assertEqual(v.parse_ls_remote(out, 'v1.45.0'), SHA)

    def test_lightweight_tag_uses_direct_sha(self):
        out = f'{SHA}\trefs/tags/v1.45.0\n'
        self.assertEqual(v.parse_ls_remote(out, 'v1.45.0'), SHA)

    def test_other_tags_are_ignored(self):
        out = f'{"a" * 40}\trefs/tags/v1.45.0-rc.1\n'
        self.assertIsNone(v.parse_ls_remote(out, 'v1.45.0'))

    def test_empty_output_is_none(self):
        self.assertIsNone(v.parse_ls_remote('', 'v1.45.0'))


class CheckRemote(unittest.TestCase):
    def test_matching_upstream_passes(self):
        out = f'{TAG_OBJECT}\trefs/tags/v1.45.0\n{SHA}\trefs/tags/v1.45.0^{{}}\n'
        self.assertEqual(v.check_remote(PIN, out), [])

    def test_moved_upstream_tag_is_rejected(self):
        out = f'{"b" * 40}\trefs/tags/v1.45.0^{{}}\n'
        self.assertEqual(v.check_remote(PIN, out), ['remote_tag_commit_differs'])

    def test_missing_upstream_tag_is_rejected(self):
        self.assertEqual(v.check_remote(PIN, ''), ['remote_tag_not_found'])


class Main(unittest.TestCase):
    def test_offline_check_passes_on_repository(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(v.main([]), 0)


if __name__ == '__main__':
    unittest.main()
