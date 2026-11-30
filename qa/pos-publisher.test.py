#!/usr/bin/env python3
"""Security regression checks for the fixed-path POS test publisher."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('pos_publisher', ROOT / 'scripts/customli-v5-publish-pos-test.py')
publisher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publisher)


def expect_rejected(call):
    try:
        call()
    except (RuntimeError, ValueError, OSError, tarfile.TarError):
        return
    raise AssertionError('unsafe publisher input was accepted')


def add_file(archive, name, payload):
    info = tarfile.TarInfo(name)
    info.size = len(payload)
    archive.addfile(info, io.BytesIO(payload))


with tempfile.TemporaryDirectory(prefix='customli-pos-publisher-test-') as temp:
    root = Path(temp)
    good = root / 'good.tar.gz'
    with tarfile.open(good, 'w:gz') as archive:
        for name in ('node_modules', 'test-dist'):
            info = tarfile.TarInfo(name)
            info.type = tarfile.DIRTYPE
            archive.addfile(info)
        add_file(archive, 'server.mjs', b'console.log("ok")\n')
        add_file(archive, 'package.json', b'{}\n')
        add_file(archive, 'test-dist/index.html', b'<script src="/v5-test/app.js"></script>')
    extracted = root / 'extract'
    extracted.mkdir()
    publisher.safe_extract(good, extracted)
    assert (extracted / 'server.mjs').is_file()
    assert '/v5-test/' in (extracted / 'test-dist/index.html').read_text()

    traversal = root / 'traversal.tar.gz'
    with tarfile.open(traversal, 'w:gz') as archive:
        add_file(archive, '../escape', b'x')
    expect_rejected(lambda: publisher.safe_extract(traversal, root / 'bad-traversal'))

    link_archive = root / 'link.tar.gz'
    with tarfile.open(link_archive, 'w:gz') as archive:
        info = tarfile.TarInfo('node_modules/link')
        info.type = tarfile.SYMTYPE
        info.linkname = '/etc/passwd'
        archive.addfile(info)
    expect_rejected(lambda: publisher.safe_extract(link_archive, root / 'bad-link'))

    staged = root / 'incoming'
    release = staged / 'pos-test-release'
    release.mkdir(parents=True)
    blob = release / 'payload.tar.gz'
    blob.write_bytes(b'verified artifact bytes')
    manifest = {
        'repository': publisher.REPOSITORY,
        'environment': 'test',
        'ref': 'refs/heads/main',
        'commit': 'a' * 40,
        'run_id': '12345',
        'run_attempt': '1',
        'artifact_sha256': hashlib.sha256(blob.read_bytes()).hexdigest(),
    }
    (release / 'manifest.json').write_text(json.dumps(manifest))
    original_root, original_incoming = publisher.INCOMING_ROOT, publisher.INCOMING
    publisher.INCOMING_ROOT, publisher.INCOMING = staged, release
    private = root / 'private'
    private.mkdir()
    accepted, copied = publisher.read_manifest(os.getuid(), private)
    assert accepted['commit'] == 'a' * 40 and copied.read_bytes() == blob.read_bytes()

    manifest['artifact_sha256'] = '0' * 64
    (release / 'manifest.json').write_text(json.dumps(manifest))
    expect_rejected(lambda: publisher.read_manifest(os.getuid(), root / 'bad-private'))
    publisher.INCOMING_ROOT, publisher.INCOMING = original_root, original_incoming

print('PASS: publisher accepts a valid release and rejects traversal, links and hash mismatches')
