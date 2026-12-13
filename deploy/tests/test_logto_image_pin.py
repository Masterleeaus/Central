import json
import re
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1]
IMAGE_PIN = DEPLOY / 'logto-image.pin.json'
UPSTREAM_PIN = DEPLOY / 'logto-upstream.pin.json'
PIN_FILES = {IMAGE_PIN.name, UPSTREAM_PIN.name}

PIN = json.loads(IMAGE_PIN.read_text(encoding='utf-8'))
UPSTREAM = json.loads(UPSTREAM_PIN.read_text(encoding='utf-8'))

DIGEST_RE = re.compile(r'^sha256:[0-9a-f]{64}$')
PLACEHOLDER_PREFIX = 'OWNER:'

# Any mention of the Logto image repository, with an optional tag and digest.
LOGTO_REF_RE = re.compile(
    r'(?<![\w.-])(?:(?:ghcr\.io|docker\.io)/)?(?:logto-io|logto)/logto(?![\w.-])(?:[:@][^\s"\'<>,;]*)?'
)
# Any image or FROM line that names a logto image, including other registries.
LOGTO_IMAGE_LINE_RE = re.compile(
    r'(?im)(?:^\s*image\s*[:=]|(?-i:\bFROM))\s*["\']?(\S*logto\S*)'
)


def is_placeholder(digest):
    return digest.startswith(PLACEHOLDER_PREFIX)


def is_real_digest(digest):
    return bool(DIGEST_RE.match(digest))


def check_reference(ref, pin):
    """Return a list of problems with one Logto image reference. Empty means it is pinned."""
    errors = []
    name = re.split(r'[:@]', ref, maxsplit=1)[0]
    if name != pin['image_repository']:
        errors.append(f'{ref}: not the pinned Logto image repository')
    rest = ref[len(name):]
    digest = None
    if '@' in rest:
        rest, digest = rest.split('@', 1)
    tag = rest[1:] if rest.startswith(':') else ''
    if not tag:
        errors.append(f'{ref}: no tag, so the image is unpinned')
    elif tag == 'latest':
        errors.append(f'{ref}: uses :latest')
    elif tag != pin['tag']:
        errors.append(f'{ref}: tag {tag} is not the pinned tag {pin["tag"]}')
    if is_real_digest(pin['digest']):
        if digest != pin['digest']:
            errors.append(f'{ref}: digest missing or not the pinned digest')
    elif digest is not None and not DIGEST_RE.match(digest):
        errors.append(f'{ref}: malformed digest')
    return errors


def find_references(text):
    refs = set(m.group(0) for m in LOGTO_REF_RE.finditer(text))
    refs.update(m.group(1) for m in LOGTO_IMAGE_LINE_RE.finditer(text))
    return refs


def scan_templates():
    found = {}
    for path in sorted(DEPLOY.rglob('*')):
        if not path.is_file():
            continue
        rel = path.relative_to(DEPLOY)
        if rel.parts[0] == 'tests' or path.name in PIN_FILES:
            continue
        try:
            text = path.read_text(encoding='utf-8')
        except UnicodeDecodeError:
            continue
        refs = find_references(text)
        if refs:
            found[str(rel)] = refs
    return found


class PinFile(unittest.TestCase):
    def test_repository_and_tag_are_recorded(self):
        self.assertEqual(PIN['image_repository'], 'ghcr.io/logto-io/logto')
        self.assertEqual(PIN['tag'], '1.45.0')

    def test_tag_matches_the_upstream_release_pin(self):
        self.assertEqual(PIN['upstream_release_tag'], 'v' + PIN['tag'])
        self.assertEqual(UPSTREAM['release_tag'], PIN['upstream_release_tag'])
        self.assertEqual(UPSTREAM['core_version'], PIN['tag'])

    def test_digest_is_owner_placeholder_or_a_valid_sha256(self):
        digest = PIN['digest']
        self.assertTrue(is_placeholder(digest) or is_real_digest(digest), digest)

    def test_no_latest_tag_is_recorded(self):
        self.assertNotEqual(PIN['tag'], 'latest')


class DeployTemplates(unittest.TestCase):
    def test_no_deploy_template_uses_an_unpinned_or_latest_logto_image(self):
        problems = []
        for rel, refs in scan_templates().items():
            for ref in sorted(refs):
                problems.extend(f'{rel}: {e}' for e in check_reference(ref, PIN))
        self.assertEqual(problems, [])


class ReferenceRules(unittest.TestCase):
    FAKE_DIGEST = 'sha256:' + 'a' * 64
    OTHER_DIGEST = 'sha256:' + 'b' * 64

    def setUp(self):
        self.placeholder_pin = dict(PIN)
        self.pinned_pin = dict(PIN, digest=self.FAKE_DIGEST)

    def test_pinned_tag_is_accepted_while_digest_is_placeholder(self):
        self.assertEqual(check_reference('ghcr.io/logto-io/logto:1.45.0', self.placeholder_pin), [])

    def test_pinned_tag_with_matching_digest_is_accepted(self):
        ref = f'ghcr.io/logto-io/logto:1.45.0@{self.FAKE_DIGEST}'
        self.assertEqual(check_reference(ref, self.pinned_pin), [])

    def test_latest_is_rejected(self):
        self.assertTrue(check_reference('ghcr.io/logto-io/logto:latest', self.placeholder_pin))

    def test_untagged_reference_is_rejected(self):
        self.assertTrue(check_reference('ghcr.io/logto-io/logto', self.placeholder_pin))

    def test_other_tag_is_rejected(self):
        self.assertTrue(check_reference('ghcr.io/logto-io/logto:1.44.0', self.placeholder_pin))

    def test_other_repository_is_rejected(self):
        self.assertTrue(check_reference('docker.io/logto/logto:1.45.0', self.placeholder_pin))

    def test_digest_only_reference_is_rejected(self):
        self.assertTrue(check_reference(f'ghcr.io/logto-io/logto@{self.FAKE_DIGEST}', self.placeholder_pin))

    def test_wrong_digest_is_rejected_once_pinned(self):
        ref = f'ghcr.io/logto-io/logto:1.45.0@{self.OTHER_DIGEST}'
        self.assertTrue(check_reference(ref, self.pinned_pin))

    def test_missing_digest_is_rejected_once_pinned(self):
        self.assertTrue(check_reference('ghcr.io/logto-io/logto:1.45.0', self.pinned_pin))

    def test_scanner_finds_image_lines_and_repository_mentions(self):
        sample = (
            'services:\n'
            '  logto:\n'
            '    image: ghcr.io/logto-io/logto:latest\n'
            'FROM mirror.example/logto/core:1.45.0\n'
            'docker run ghcr.io/logto-io/logto:1.45.0\n'
        )
        refs = find_references(sample)
        self.assertIn('ghcr.io/logto-io/logto:latest', refs)
        self.assertIn('mirror.example/logto/core:1.45.0', refs)
        self.assertIn('ghcr.io/logto-io/logto:1.45.0', refs)

    def test_scanner_ignores_unrelated_logto_names(self):
        self.assertEqual(find_references('LOGTO_OIDC_ISSUER=https://auth.example\nlogto-io/logto-cloud'), set())


if __name__ == '__main__':
    unittest.main()
