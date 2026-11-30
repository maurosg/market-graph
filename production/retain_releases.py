#!/usr/bin/env python3
"""Keep the latest successful releases and remove only their own unused image tags."""
import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess

PREFIXES = {
    'market-graph': ('zsolver-market-graph',),
}
RELEASE_NAME = re.compile(r'(?:legacy-)?\d{8}T\d{6}Z-\d+')


def image_tags(directory, app):
    """Return this app's image tags for a directory with a recognized release ID."""
    release_id = directory.name
    if not RELEASE_NAME.fullmatch(release_id):
        raise ValueError('Identificativo release non valido: ' + release_id)
    return [prefix + ':' + release_id for prefix in PREFIXES[app]]


def release_directories(releases):
    """List this app's release directories, newest first."""
    directories = (
        path for path in releases.iterdir()
        if not path.is_symlink() and path.is_dir() and RELEASE_NAME.fullmatch(path.name)
    )
    return sorted(directories, key=lambda path: path.name.removeprefix('legacy-'), reverse=True)


def is_valid_release(directory):
    """Skip pending uploads and check the metadata also used by older releases."""
    if (directory / '.activation-pending').exists() or not (directory / 'compose.prod.yaml').is_file():
        return False
    env_file = directory / 'release.env'
    if not env_file.is_file():
        return False
    ids = [line for line in env_file.read_text().splitlines() if line.startswith('RELEASE_ID=')]
    return ids == ['RELEASE_ID=' + directory.name]


def plan(base, app, keep, containers):
    """Select obsolete valid releases whose artifacts are safe to remove."""
    releases = base / 'releases'
    if releases.is_symlink() or not releases.is_dir():
        raise ValueError('Cartella releases assente o collegamento simbolico')
    current = (base / 'current').resolve(strict=True)
    if current.parent != releases or not current.is_dir():
        raise ValueError('Release attiva esterna alla cartella releases')

    valid = [path for path in release_directories(releases) if is_valid_release(path)]
    if current not in valid:
        raise ValueError('Metadati della release attiva incompleti o non validi')
    recent = [path for path in valid if path != current][:keep - 1]
    protected = {current, *recent}

    used_tags = {container.get('Config', {}).get('Image') for container in containers}
    mounts = [Path(m['Source']).resolve() for container in containers for m in container.get('Mounts', []) if m.get('Source')]
    for directory in valid:
        if any(tag in used_tags for tag in image_tags(directory, app)):
            protected.add(directory)
        if any(mount == directory or directory in mount.parents for mount in mounts):
            protected.add(directory)
    return [directory for directory in valid if directory not in protected]


def inventory():
    """Read all container references before touching this app's release artifacts."""
    ids = subprocess.check_output(['docker', 'container', 'ls', '-aq'], text=True).split()
    if not ids:
        return []
    return json.loads(subprocess.check_output(['docker', 'container', 'inspect', *ids], text=True))


def retain(base, app, keep=3, dry_run=False):
    """Remove obsolete release directories after health checks; backups stay separate."""
    if keep < 2:
        raise ValueError('Conservare almeno la release attiva e quella precedente')
    base = base.resolve(strict=True)
    candidates = plan(base, app, keep, inventory())
    for directory in candidates:
        tags = image_tags(directory, app)
        if dry_run:
            print('Da eliminare: ' + str(directory) + ' | ' + ', '.join(tags))
            continue
        # Recheck container references immediately before deletion; never force removal.
        if directory not in plan(base, app, keep, inventory()):
            continue
        for tag in tags:
            inspect = subprocess.run(['docker', 'image', 'inspect', tag], capture_output=True, text=True)
            if inspect.returncode:
                if 'No such image' in inspect.stderr or 'No such object' in inspect.stderr:
                    continue
                raise RuntimeError('Impossibile verificare il tag ' + tag)
            subprocess.run(['docker', 'image', 'rm', tag], check=True)
        shutil.rmtree(directory)
        print('Release eliminata: ' + directory.name)
    directories = release_directories(base / 'releases')
    remaining = sum(is_valid_release(path) for path in directories)
    print(f'Release valide presenti: {remaining}; obiettivo: {keep}')
    ignored = len(directories) - remaining
    if ignored:
        print(f'Release in preparazione, fallite o incomplete escluse dalla rotazione: {ignored}')
    if remaining > keep and not dry_run:
        print('Release aggiuntive protette perché in uso.')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', type=Path)
    parser.add_argument('--app', choices=PREFIXES, required=True)
    # A launcher retained in an older release may still pass this argument.
    parser.add_argument('--previous', help=argparse.SUPPRESS)
    parser.add_argument('--keep', type=int, default=3)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    retain(args.base, args.app, args.keep, args.dry_run)
