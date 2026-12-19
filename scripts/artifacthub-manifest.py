#!/usr/bin/env python3
"""Fill an artifacthub-pkg.yml from the repository README.

Three fields come from the README, so the catalogue cannot drift from it:

  - `readme`, the package page: the README without its Install section and
    the sections addressed to contributors.
  - `install`, shown behind Artifact Hub's INSTALL button: the README's
    Install section, pinned to the release being published.
  - `headlamp/plugin/version-compat`: the Headlamp floor named in the README's
    Compatibility section.

Relative links are made absolute on the way in, at the release's tag: they
resolve on GitHub but not on Artifact Hub, and a version's page should show
what that version shipped.

    python3 scripts/artifacthub-manifest.py README.md --version 0.1.10 \\
      --tarball eottabom-istio-headlamp-plugin-0.1.10.tar.gz
    python3 scripts/artifacthub-manifest.py README.md --version 0.1.10 \\
      --tarball eottabom-istio-headlamp-plugin-0.1.10.tar.gz \\
      --manifest artifacthub/0.1.10/artifacthub-pkg.yml

--tarball is the release asset's file name; the install notes must download
exactly that. Without --manifest it prints the three values instead of
writing them.
"""
import re
import sys

REPO = 'https://github.com/eottabom/istio-headlamp-plugin'
RAW = 'https://raw.githubusercontent.com/eottabom/istio-headlamp-plugin/'
IMAGE = 'ghcr.io/eottabom/istio-headlamp-plugin'

# Sections that address someone working on the repository rather than someone
# deciding whether to install the plugin.
CONTRIBUTOR_SECTIONS = ('Contributing',)


class ReadmeChanged(Exception):
    """The README no longer has a piece this script rewrites.

    Failing is the point: publishing anyway would put the newest-release
    instructions on a pinned version's page, or no instructions at all.
    """


class ManifestChanged(Exception):
    """The manifest no longer has a line this script rewrites."""


def section(readme: str, heading: str) -> str:
    m = re.search(rf'^## {heading}\b[^\n]*\n(.*?)(?=^## |\Z)', readme, flags=re.M | re.S)
    if not m:
        raise ReadmeChanged(f'README has no "## {heading}" section')
    return m.group(1)


def absolute_links(text: str, version: str) -> str:
    def target(path: str) -> str:
        path = path[2:] if path.startswith('./') else path
        # Images are served raw; anything else opens on GitHub.
        if path.startswith('docs/'):
            return f'{RAW}v{version}/{path}'
        return f'{REPO}/blob/v{version}/{path}'

    relative = r'(?!https?:|mailto:|#|/)([^)\s"]+)'
    text = re.sub(rf'\]\({relative}\)', lambda m: f']({target(m.group(1))})', text)
    # The raw HTML <img> and <a> the README uses to size one screenshot.
    return re.sub(
        rf'(<(?:img|a)[^>]*\s(?:src|href)="){relative}(")',
        lambda m: f'{m.group(1)}{target(m.group(2))}{m.group(3)}',
        text,
    )


def tidy(text: str) -> str:
    return re.sub(r'\n{3,}', '\n\n', text).strip() + '\n'


def build_readme(readme: str, version: str) -> str:
    # An Artifact Hub badge on an Artifact Hub page is circular, and CI status
    # is not what a reader of the package page is after.
    readme = re.sub(r'^\[!\[.*?\)\]\(.*?\)\s*$\n?', '', readme, flags=re.M)

    # Artifact Hub shows `install` behind its own button; keeping the section
    # here too would put the same instructions on the page twice.
    readme = re.sub(r'^## Install\b.*?(?=^## )', '', readme, flags=re.M | re.S)
    for heading in CONTRIBUTOR_SECTIONS:
        readme = re.sub(rf'^## {heading}\b.*?(?=^## |\Z)', '', readme, flags=re.M | re.S)

    return tidy(absolute_links(readme, version))


def pin(text: str, pattern: str, repl, what: str, flags: int = 0) -> str:
    text, n = re.subn(pattern, repl, text, flags=flags)
    if n == 0:
        raise ReadmeChanged(f'Install section: cannot find {what}')
    return text


def build_install(readme: str, version: str, tarball: str) -> str:
    """The README's Install section, for one release.

    The README points at the newest release; a version's catalogue page must
    install that version, whichever one is newest when someone reads it.
    """
    text = section(readme, 'Install')
    asset = f'{REPO}/releases/download/v{version}/{tarball}'
    # The archive the README names becomes a direct download link.
    text = pin(
        text,
        r'`([^`\s]*)<version>([^`\s]*\.tar\.gz)`',
        lambda m: f'[`{m.group(1)}{version}{m.group(2)}`]({asset})',
        'the archive name with a <version> placeholder',
    )
    text = pin(
        text,
        r'\[latest GitHub release\]\((https://github\.com/[^)\s]+)/releases/latest\)',
        lambda m: f'[GitHub release v{version}]({m.group(1)}/releases/tag/v{version})',
        'the link to the latest GitHub release',
    )
    # The lookup of the newest tag, with its backslash-continued lines.
    text = pin(
        text,
        r'^VERSION="\$\((?:[^\n]*\\\n)*[^\n]*\)"$',
        f'VERSION={version}',
        'the VERSION= lookup in the desktop snippet',
        flags=re.M,
    )
    text = pin(
        text,
        rf'({re.escape(IMAGE)}):latest(?: # or a pinned version)?',
        rf'\g<1>:{version}',
        f'the {IMAGE}:latest image',
    )
    # The name the README spells out must be the asset this release uploads,
    # or the notes download a file that does not exist.
    archives = re.findall(r'^ARCHIVE="([^"]+)"$', text, flags=re.M)
    if not archives:
        raise ReadmeChanged('Install section: cannot find ARCHIVE= in the desktop snippet')
    for name in archives + re.findall(r'`([^`\s]+\.tar\.gz)`', text):
        name = name.replace('${VERSION}', version)
        if name != tarball:
            raise ReadmeChanged(f'Install section names {name}, but the release uploads {tarball}')
    return tidy(absolute_links(text, version))


def headlamp_floor(readme: str) -> str:
    m = re.search(r'Headlamp v(\d+\.\d+(?:\.\d+)?) or later', section(readme, 'Compatibility'))
    if not m:
        raise ReadmeChanged('Compatibility section: cannot find "Headlamp v<x.y> or later"')
    return m.group(1)


def block(key: str, text: str) -> str:
    return f'{key}: |\n' + '\n'.join(
        ('  ' + line) if line.strip() else '' for line in text.rstrip('\n').split('\n')
    ) + '\n'


def put_block(manifest: str, key: str, text: str, before: str) -> str:
    new = block(key, text)
    if re.search(rf'^{key}:(?! \|$)', manifest, flags=re.M):
        # Another style (`|-`, `>`, a plain value) would be left in place and
        # a second key added beside it.
        raise ManifestChanged(f'{key} is not a `{key}: |` block')
    if re.search(rf'^{key}: \|', manifest, flags=re.M):
        return re.sub(
            rf'^{key}: \|\n(?:(?:  .*)?\n)*', lambda _: new, manifest, count=1, flags=re.M
        )
    anchor = re.search(rf'^{before}:', manifest, flags=re.M)
    at = anchor.start() if anchor else len(manifest)
    return manifest[:at] + new + manifest[at:]


def put_version_compat(manifest: str, floor: str) -> str:
    # The comment lines right above the key go with it: they said why the
    # floor was what it was.
    line = (
        "  # The README's Compatibility section sets this floor.\n"
        f'  headlamp/plugin/version-compat: ">={floor}"'
    )
    manifest, n = re.subn(
        r'^(?:  #.*\n)*  headlamp/plugin/version-compat: .*$',
        lambda _: line,
        manifest,
        count=1,
        flags=re.M,
    )
    if n == 0:
        raise ManifestChanged('manifest has no headlamp/plugin/version-compat annotation')
    return manifest


def update(manifest: str, readme: str, version: str, tarball: str) -> str:
    """Insert or replace the generated fields, leaving the rest alone.

    A text edit rather than a YAML round-trip on purpose: the manifest is
    hand-written and commented, and re-serialising it would drop the comments
    explaining why version, archive-url and archive-checksum have to agree.
    """
    # `readme` above `install`, so the page content reads before the notes.
    manifest = put_block(
        manifest, 'install', build_install(readme, version, tarball), 'annotations'
    )
    manifest = put_block(manifest, 'readme', build_readme(readme, version), 'install')
    return put_version_compat(manifest, headlamp_floor(readme))


def main(argv: list[str]) -> int:
    args = list(argv)
    opts = {}
    for name in ('--manifest', '--version', '--tarball'):
        if name in args:
            i = args.index(name)
            if i + 1 >= len(args):
                print(__doc__.strip(), file=sys.stderr)
                return 2
            opts[name] = args[i + 1]
            del args[i : i + 2]
    if len(args) != 1 or '--version' not in opts or '--tarball' not in opts:
        print(__doc__.strip(), file=sys.stderr)
        return 2

    readme = open(args[0]).read()
    version, tarball = opts['--version'], opts['--tarball']
    try:
        if '--manifest' in opts:
            path = opts['--manifest']
            # Built in full before the file is opened for writing, so a README
            # this script no longer understands leaves the manifest as it was.
            text = update(open(path).read(), readme, version, tarball)
            open(path, 'w').write(text)
            print(f'{path}: readme, install and version-compat from {args[0]}')
        else:
            sys.stdout.write(block('readme', build_readme(readme, version)))
            sys.stdout.write(block('install', build_install(readme, version, tarball)))
            sys.stdout.write(f'version-compat: ">={headlamp_floor(readme)}"\n')
    except ReadmeChanged as e:
        print(f'{args[0]}: {e}. Update scripts/artifacthub-manifest.py with it.', file=sys.stderr)
        return 1
    except ManifestChanged as e:
        print(f'{opts["--manifest"]}: {e}.', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
