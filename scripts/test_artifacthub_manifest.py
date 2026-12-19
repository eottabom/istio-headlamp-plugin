"""Tests for artifacthub-manifest.py.

    python3 -m unittest discover -s scripts -p 'test_*.py'

The README tests run against the repository's README, so an edit there that
the script can no longer pin fails CI instead of the next release.
"""
import glob
import importlib.util
import json
import os
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location(
    'artifacthub_manifest', os.path.join(HERE, 'artifacthub-manifest.py')
)
am = importlib.util.module_from_spec(spec)
spec.loader.exec_module(am)

ROOT = os.path.join(HERE, '..')


def read(path):
    with open(path) as f:
        return f.read()


README = read(os.path.join(ROOT, 'README.md'))

# The asset name the release workflow computes from package.json.
_name = json.loads(read(os.path.join(ROOT, 'package.json')))['name']
V = '1.2.3'
TARBALL = f"{_name.replace('@', '').replace('/', '-')}-{V}.tar.gz"

MANIFEST = """version: 0.1.9
name: istio-headlamp-plugin
links:
  - name: source
    url: https://github.com/eottabom/istio-headlamp-plugin
readme: |
  old page

  still old
install: |
  ### Old install

  ARCHIVE="istio-headlamp-plugin-${VERSION}.tar.gz"
annotations:
  headlamp/plugin/archive-url: "https://example.invalid/a.tar.gz"
  headlamp/plugin/archive-checksum: "SHA256:abc"
  # Registry APIs this plugin uses set the floor.
  # A second comment line.
  headlamp/plugin/version-compat: ">=0.23"
  headlamp/plugin/distro-compat: in-cluster,web,docker-desktop,desktop
"""


class InstallFromReadme(unittest.TestCase):
    def setUp(self):
        self.install = am.build_install(README, V, TARBALL)

    def test_pins_the_release(self):
        self.assertIn(f'VERSION={V}\n', self.install)
        self.assertIn(
            f'[`{TARBALL}`]({am.REPO}/releases/download/v{V}/{TARBALL})', self.install
        )
        self.assertIn(f'/releases/tag/v{V})', self.install)
        self.assertIn(f'image: ghcr.io/eottabom/istio-headlamp-plugin:{V}\n', self.install)

    def test_downloads_the_asset_the_release_uploads(self):
        (archive,) = re.findall(r'^ARCHIVE="([^"]+)"$', self.install, flags=re.M)
        self.assertEqual(archive.replace('${VERSION}', V), TARBALL)
        with self.assertRaises(am.ReadmeChanged):
            am.build_install(README, V, f'renamed-{V}.tar.gz')

    def test_leaves_nothing_pointing_at_the_newest_release(self):
        self.assertNotIn('releases/latest', self.install)
        self.assertNotIn('<version>', self.install)
        self.assertNotIn('istio-headlamp-plugin:latest', self.install)

    def test_keeps_every_desktop_directory(self):
        self.assertIn('$HOME/Library/Application Support/Headlamp/plugins', self.install)
        self.assertIn('$HOME/.config/Headlamp/plugins', self.install)
        self.assertIn('%APPDATA%\\Headlamp\\Config\\plugins', self.install)

    def test_links_are_absolute(self):
        for target in re.findall(r'\]\(([^)]+)\)', self.install):
            self.assertRegex(target, r'^https://', target)

    def test_a_readme_without_a_pinnable_piece_fails(self):
        for piece in ('<version>', 'releases/latest', 'VERSION="$(', ':latest'):
            with self.subTest(piece=piece):
                broken = README.replace(piece, 'gone')
                with self.assertRaises(am.ReadmeChanged):
                    am.build_install(broken, V, TARBALL)

    def test_version_lookup_stops_at_its_own_lines(self):
        readme = '\n'.join([
            '## Install',
            '',
            'Get `pkg-<version>.tar.gz` from the',
            '[latest GitHub release](https://github.com/o/r/releases/latest).',
            '',
            '```sh',
            'VERSION="$(curl -fsSL https://api.example/latest)" # newest',
            'ARCHIVE="pkg-${VERSION}.tar.gz"',
            'PLUGINS="$(dirname "$HOME/x")"',
            '```',
            '',
            f'image: {am.IMAGE}:latest',
            '',
            '## Next',
            '',
        ])
        # A lookup with a trailing comment is not pinned, and nothing below it
        # is swallowed looking for a closing `)"`.
        with self.assertRaises(am.ReadmeChanged):
            am.build_install(readme, V, f'pkg-{V}.tar.gz')
        fixed = readme.replace(' # newest', '').replace(
            'api.example/latest)"', 'api.example/latest \\\n  | head -1)"'
        )
        out = am.build_install(fixed, V, f'pkg-{V}.tar.gz')
        self.assertIn(f'VERSION={V}\nARCHIVE=', out)
        self.assertIn('PLUGINS="$(dirname "$HOME/x")"', out)


class ReadmeFromReadme(unittest.TestCase):
    def test_drops_install_and_badges(self):
        page = am.build_readme(README, V)
        self.assertNotIn('## Install', page)
        self.assertNotIn('## Contributing', page)
        self.assertNotIn('[![', page)

    def test_links_and_images_are_absolute(self):
        page = am.build_readme(README, V)
        for target in re.findall(r'\]\(([^)]+)\)', page):
            self.assertRegex(target, r'^(https://|#)', target)
        for target in re.findall(r'<(?:img|a)[^>]*\s(?:src|href)="([^"]+)"', page):
            self.assertRegex(target, r'^https://', target)

    def test_link_targets(self):
        text = '[a](docs/x.png) [b](./LICENSE) [c](.github/C.md#dev) [d](#here) [e](https://x.io)'
        blob = f'{am.REPO}/blob/v{V}/'
        self.assertEqual(
            am.absolute_links(text, V),
            f'[a]({am.RAW}v{V}/docs/x.png) [b]({blob}LICENSE) [c]({blob}.github/C.md#dev) '
            '[d](#here) [e](https://x.io)',
        )


class HeadlampFloor(unittest.TestCase):
    def test_comes_from_compatibility(self):
        self.assertRegex(am.headlamp_floor(README), r'^\d+\.\d+')

    def test_missing_floor_fails(self):
        with self.assertRaises(am.ReadmeChanged):
            am.headlamp_floor('## Compatibility\n\n- Any Headlamp.\n')


class Update(unittest.TestCase):
    def setUp(self):
        self.out = am.update(MANIFEST, README, V, TARBALL)

    def test_replaces_both_blocks_once(self):
        self.assertEqual(self.out.count('\nreadme: |\n'), 1)
        self.assertEqual(self.out.count('\ninstall: |\n'), 1)
        self.assertNotIn('old page', self.out)
        self.assertNotIn('Old install', self.out)
        self.assertLess(self.out.index('readme: |'), self.out.index('install: |'))
        self.assertLess(self.out.index('install: |'), self.out.index('annotations:'))

    def test_version_compat_and_its_comment(self):
        floor = am.headlamp_floor(README)
        self.assertIn(f'  headlamp/plugin/version-compat: ">={floor}"\n', self.out)
        self.assertNotIn('Registry APIs', self.out)
        self.assertNotIn('A second comment line', self.out)

    def test_leaves_the_rest_alone(self):
        for line in (
            'version: 0.1.9',
            '  headlamp/plugin/archive-url: "https://example.invalid/a.tar.gz"',
            '  headlamp/plugin/archive-checksum: "SHA256:abc"',
            '  headlamp/plugin/distro-compat: in-cluster,web,docker-desktop,desktop',
            '    url: https://github.com/eottabom/istio-headlamp-plugin',
        ):
            self.assertIn(line + '\n', self.out)

    def test_is_stable(self):
        self.assertEqual(am.update(self.out, README, V, TARBALL), self.out)

    def test_adds_missing_blocks(self):
        bare = re.sub(r'^(readme|install): \|\n(?:(?:  .*)?\n)*', '', MANIFEST, flags=re.M)
        out = am.update(bare, README, V, TARBALL)
        self.assertLess(out.index('readme: |'), out.index('install: |'))
        self.assertLess(out.index('install: |'), out.index('annotations:'))

    def test_other_block_styles_fail(self):
        for style in ('install: |-', 'install: >', 'readme: |2'):
            with self.subTest(style=style):
                key = style.split(':')[0]
                changed = MANIFEST.replace(f'{key}: |', style, 1)
                with self.assertRaises(am.ManifestChanged):
                    am.update(changed, README, V, TARBALL)

    def test_missing_version_compat_fails(self):
        changed = re.sub(r'^.*version-compat.*\n', '', MANIFEST, flags=re.M)
        with self.assertRaises(am.ManifestChanged):
            am.update(changed, README, V, TARBALL)

    def test_newest_real_manifest(self):
        # The release starts the next manifest from the newest one.
        newest = max(
            glob.glob(os.path.join(ROOT, 'artifacthub', '*', 'artifacthub-pkg.yml')),
            key=lambda p: [int(x) for x in re.findall(r'\d+', os.path.basename(os.path.dirname(p)))],
        )
        out = am.update(read(newest), README, V, TARBALL)
        self.assertEqual(out.count('\nreadme: |\n'), 1)
        self.assertEqual(out.count('\ninstall: |\n'), 1)
        self.assertEqual(out.count('headlamp/plugin/version-compat:'), 1)
        self.assertIn(f'VERSION={V}', out)
        # The archive name 0.1.9's copied notes downloaded, a 404.
        self.assertNotIn('ARCHIVE="istio-headlamp-plugin-${VERSION}.tar.gz"', out)


if __name__ == '__main__':
    unittest.main()
