#!/usr/bin/env python3
"""Security regression checks for the fixed-path POS test publisher."""
import hashlib
import importlib.util
import io
import json
import os
import sqlite3
import zipfile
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
        for name in ('node_modules', 'test-dist', 'dist'):
            info = tarfile.TarInfo(name)
            info.type = tarfile.DIRTYPE
            archive.addfile(info)
        add_file(archive, 'server.mjs', b'console.log("ok")\n')
        add_file(archive, 'package.json', b'{}\n')
        add_file(archive, 'test-dist/index.html', b'<script src="/v5-test/app.js"></script>')
        add_file(archive, 'dist/index.html', b'<script src="/v5/app.js"></script>')
        add_file(archive, 'CUSTOMLI_V5_SOURCE_COMMIT', b'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n')
    extracted = root / 'extract'
    extracted.mkdir()
    publisher.safe_extract(good, extracted)
    assert (extracted / 'server.mjs').is_file()
    assert '/v5-test/' in (extracted / 'test-dist/index.html').read_text()
    assert '/v5/' in (extracted / 'dist/index.html').read_text()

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
    }
    (release / 'manifest.json').write_text(json.dumps(manifest))
    original_root, original_incoming = publisher.INCOMING_ROOT, publisher.INCOMING
    publisher.INCOMING_ROOT, publisher.INCOMING = staged, release
    private = root / 'private'
    private.mkdir()
    accepted = publisher.read_manifest(os.getuid(), private)
    assert accepted['commit'] == 'a' * 40

    payload_zip = root / 'artifact.zip'
    with zipfile.ZipFile(payload_zip, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('pos-test-release.tar.gz', blob.read_bytes())
    zipped = payload_zip.read_bytes()
    trusted_digest = 'sha256:' + hashlib.sha256(zipped).hexdigest()
    run_record = {
        'repository': {'full_name': publisher.REPOSITORY},
        'workflow_id': publisher.EXPECTED_WORKFLOW_ID,
        'event': 'push',
        'conclusion': 'success',
        'head_branch': 'main',
        'head_sha': 'a' * 40,
        'run_attempt': 1,
        'head_repository': {'full_name': publisher.REPOSITORY},
        'id': 12345,
    }
    responses = {
        f"{publisher.API_ROOT}/actions/runs/12345": json.dumps(run_record).encode(),
        f"{publisher.API_ROOT}/git/ref/heads/main": json.dumps({'object': {'sha': 'a' * 40}}).encode(),
        f"{publisher.API_ROOT}/actions/runs/12345/artifacts?per_page=100": json.dumps({'artifacts': [{'name': publisher.ARTIFACT_NAME_PREFIX + '1', 'expired': False, 'digest': trusted_digest, 'id': 77}]}).encode(),
        f"{publisher.API_ROOT}/actions/artifacts/77/zip": zipped,
    }
    original_github_request = publisher.github_request
    publisher.github_request = lambda url, token, limit: responses[url]
    artifact_payload, proof = publisher.retrieve_attested_release(accepted, private, 'ghs_abcdefghijklmnopqrstuvwxyz1234567890')
    assert artifact_payload.read_bytes() == blob.read_bytes()
    assert proof['source_run_id'] == 12345 and proof['artifact_id'] == 77

    redirect = publisher.SafeArtifactRedirect()
    redirect_request = publisher.Request('https://api.github.com/download', headers={'Authorization': 'Bearer do-not-forward'})
    redirected = redirect.redirect_request(redirect_request, None, 302, 'Found', {}, 'https://artifact.blob.core.windows.net/release')
    assert redirected is not None and not any(key.lower() == 'authorization' for key in redirected.headers)
    expect_rejected(lambda: redirect.redirect_request(redirect_request, None, 302, 'Found', {}, 'https://attacker.example/release'))
    publisher.github_request = original_github_request

    database = root / 'migration.sqlite'
    with sqlite3.connect(database) as connection:
        connection.execute('CREATE TABLE sales(id INTEGER PRIMARY KEY, total INTEGER NOT NULL)')
        connection.execute('INSERT INTO sales(total) VALUES(100)')
    before_shape = publisher.database_shape(database)
    with sqlite3.connect(database) as connection:
        connection.execute('ALTER TABLE sales ADD COLUMN note TEXT')
        connection.execute('CREATE TABLE additive_migration(id INTEGER PRIMARY KEY)')
    publisher.verify_non_destructive_migration(before_shape, publisher.database_shape(database))
    expect_rejected(lambda: publisher.verify_non_destructive_migration({'counts': {'sales': 1}, 'columns': {'sales': ['id','total']}}, {'counts': {'sales': 0}, 'columns': {'sales': ['id','total']}}))

    # The runtime release parent is read-only to the app identity. SQLite still
    # needs to create WAL/journal sidecars, so the rehearsal DB belongs in an
    # app-writable child directory that already exists under that parent.
    release_readonly = root / 'release-readonly'
    release_readonly.mkdir()
    rehearsal = release_readonly / '.migration-rehearsal'
    rehearsal.mkdir(mode=0o700)
    release_readonly.chmod(0o550)
    try:
        with sqlite3.connect(rehearsal / 'dry-run.sqlite') as connection:
            connection.execute('PRAGMA journal_mode=WAL')
            connection.execute('CREATE TABLE migration_probe(id INTEGER PRIMARY KEY)')
            connection.execute('INSERT INTO migration_probe DEFAULT VALUES')
        assert (rehearsal / 'dry-run.sqlite').is_file()
    finally:
        release_readonly.chmod(0o750)

    def wrong_main():
        responses[f"{publisher.API_ROOT}/git/ref/heads/main"] = json.dumps({'object': {'sha': 'b' * 40}}).encode()
        publisher.github_request = lambda url, token, limit: responses[url]
        publisher.retrieve_attested_release(accepted, root / 'bad-private', 'ghs_abcdefghijklmnopqrstuvwxyz1234567890')
    expect_rejected(wrong_main)
    publisher.github_request = original_github_request
    publisher.INCOMING_ROOT, publisher.INCOMING = original_root, original_incoming

print('PASS: publisher accepts a valid release and rejects traversal, links and hash mismatches')
