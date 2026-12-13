#!/usr/bin/env python3
"""Checks the recorded Logto upstream pin (issue #24). Read-only, stdlib only.

Offline (default): checks deploy/logto-upstream.pin.json against docs/UPSTREAM.md.
Remote (--remote):  also asks the upstream repository, with `git ls-remote`, which commit the
                    release tag points to, and compares it with the pinned SHA.

Usage:
  python3 tools/verify_logto_pin.py [--remote] [--upstream-url URL]

Exit 0 only when every check passes.
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PIN_PATH = ROOT / 'deploy' / 'logto-upstream.pin.json'
DOC_PATH = ROOT / 'docs' / 'UPSTREAM.md'
DEFAULT_UPSTREAM = 'https://github.com/logto-io/logto.git'


def check_pin(pin: dict, doc: str) -> list:
    """Return a list of problems. An empty list means the pin is exact and matches the doc."""
    errors = []
    tag = pin.get('release_tag')
    sha = pin.get('commit_sha')
    core = pin.get('core_version')
    if not isinstance(tag, str) or not re.fullmatch(r'v\d+\.\d+\.\d+', tag):
        errors.append('release_tag_not_exact')
    if not isinstance(sha, str) or not re.fullmatch(r'[0-9a-f]{40}', sha):
        errors.append('commit_sha_not_full')
    if isinstance(tag, str) and core != tag[1:]:
        errors.append('core_version_does_not_match_tag')
    if isinstance(tag, str) and f'| Release tag | `{tag}` |' not in doc:
        errors.append('doc_missing_release_tag')
    if isinstance(sha, str) and f'| Commit SHA (full) | `{sha}` |' not in doc:
        errors.append('doc_missing_commit_sha')
    return errors


def parse_ls_remote(output: str, tag: str) -> str | None:
    """Return the commit SHA a tag resolves to. Annotated tags use the peeled '^{}' line."""
    direct = None
    peeled = None
    for line in output.splitlines():
        parts = line.split('\t')
        if len(parts) != 2:
            continue
        sha, ref = parts
        if ref == f'refs/tags/{tag}^{{}}':
            peeled = sha
        elif ref == f'refs/tags/{tag}':
            direct = sha
    return peeled or direct


def check_remote(pin: dict, ls_remote_output: str) -> list:
    """Compare the upstream tag's commit with the pinned SHA. ls_remote_output is the git output."""
    resolved = parse_ls_remote(ls_remote_output, pin.get('release_tag', ''))
    if resolved is None:
        return ['remote_tag_not_found']
    if resolved != pin.get('commit_sha'):
        return ['remote_tag_commit_differs']
    return []


def run_ls_remote(url: str, tag: str) -> str:
    result = subprocess.run(
        ['git', 'ls-remote', '--tags', url, f'refs/tags/{tag}*'],
        capture_output=True, text=True, timeout=120, check=False,
    )
    if result.returncode != 0:
        raise RuntimeError('git_ls_remote_failed')
    return result.stdout


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[1])
    parser.add_argument('--remote', action='store_true', help='also check the tag against upstream')
    parser.add_argument('--upstream-url', default=DEFAULT_UPSTREAM)
    args = parser.parse_args(argv)

    pin = json.loads(PIN_PATH.read_text())
    doc = DOC_PATH.read_text()
    errors = check_pin(pin, doc)
    if args.remote and not errors:
        try:
            errors += check_remote(pin, run_ls_remote(args.upstream_url, pin['release_tag']))
        except (RuntimeError, OSError, subprocess.SubprocessError) as exc:
            errors.append(str(exc) or 'remote_check_failed')
    result = {'valid': not errors, 'release_tag': pin.get('release_tag'),
              'commit_sha': pin.get('commit_sha'), 'remote_checked': args.remote, 'errors': errors}
    print(json.dumps(result, indent=2))
    return 0 if not errors else 1


if __name__ == '__main__':
    sys.exit(main())
