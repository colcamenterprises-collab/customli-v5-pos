#!/usr/bin/env python3
"""Restricted, test-only POS publisher. Install root-owned; invoke with no arguments."""
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import pwd
import grp
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener, urlopen

INCOMING = Path('/opt/customli-v5-ci/incoming/pos-test-release')
INCOMING_ROOT = Path('/opt/customli-v5-ci/incoming')
RELEASES = Path('/opt/apps/releases')
BACKUPS = Path('/opt/backups/customli-v5-pos-test')
DATA = Path('/var/lib/customli-v5-test')
DB = DATA / 'pos.sqlite'
SERVICE = 'customli-v5-test.service'
RUNTIME_ROOT = Path('/opt/apps/customli-v5-test-runtime')
RUNTIME_LINK = RUNTIME_ROOT / 'current'
STATIC_LINK = Path('/opt/apps/customli-v5-test/dist')
DROPIN = Path('/etc/systemd/system/customli-v5-test.service.d/70-customli-v5-managed-release.conf')
LOCK = Path('/run/lock/customli-v5-pos-test-publish.lock')
REPOSITORY = 'colcamenterprises-collab/customli-v5-pos'
RUNNER = 'customli-v5-deploy'
APP_USER = 'customli-v5-pos-test'
PORT = 4396
HEALTH = 'http://127.0.0.1:4396/v5-test/api/health'
MAX_ARCHIVE = 700 * 1024 * 1024
MAX_UNPACKED = 2 * 1024 * 1024 * 1024
MAX_MEMBERS = 120_000
SHA = re.compile(r'^[0-9a-f]{40}$')
EXPECTED_WORKFLOW_ID = 402497180
API_ROOT = 'https://api.github.com/repos/colcamenterprises-collab/customli-v5-pos'
ARTIFACT_NAME_PREFIX = 'pos-test-release-'


def run(*args, cwd=None):
    subprocess.run(args, check=True, cwd=cwd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def strict_json(raw):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate JSON key')
            result[key] = value
        return result
    return json.loads(raw.decode('utf-8'), object_pairs_hook=unique)


def copy_staged_file(source, destination, owner_uid, limit):
    before = source.lstat()
    require(stat.S_ISREG(before.st_mode) and before.st_uid == owner_uid and before.st_size <= limit, f'Unsafe staged file: {source.name}')
    descriptor = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    try:
        opened = os.fstat(descriptor)
        require(stat.S_ISREG(opened.st_mode) and opened.st_uid == owner_uid and opened.st_ino == before.st_ino and opened.st_dev == before.st_dev, f'Staged file changed while opening: {source.name}')
        digest = hashlib.sha256()
        total = 0
        with os.fdopen(descriptor, 'rb', closefd=False) as input_file, destination.open('xb') as output_file:
            for chunk in iter(lambda: input_file.read(1024 * 1024), b''):
                total += len(chunk)
                require(total <= limit, f'Staged file exceeds limit: {source.name}')
                digest.update(chunk)
                output_file.write(chunk)
        require(total == opened.st_size, f'Staged file changed while copying: {source.name}')
        destination.chmod(0o600)
        return digest.hexdigest(), total
    finally:
        os.close(descriptor)


def read_manifest(owner_uid, private_stage):
    require(INCOMING_ROOT.is_dir() and not INCOMING_ROOT.is_symlink(), 'Incoming root is not a real directory.')
    require(INCOMING.is_dir() and not INCOMING.is_symlink(), 'Test release staging directory is missing or unsafe.')
    require(INCOMING.resolve() == INCOMING_ROOT / 'pos-test-release', 'Unexpected incoming path.')
    manifest_path = INCOMING / 'manifest.json'
    manifest_copy = private_stage / 'manifest.json'
    _, manifest_size = copy_staged_file(manifest_path, manifest_copy, owner_uid, 16 * 1024)
    require(manifest_size > 0, 'Release manifest is empty.')
    data = strict_json(manifest_copy.read_bytes())
    require(data.get('repository') == REPOSITORY, 'Release repository does not match.')
    require(data.get('environment') == 'test' and data.get('ref') == 'refs/heads/main', 'Only a main-branch test release is permitted.')
    require(SHA.fullmatch(str(data.get('commit', ''))) is not None, 'Invalid release commit identifier.')
    require(str(data.get('run_id', '')).isdigit() and str(data.get('run_attempt', '')).isdigit(), 'Invalid workflow provenance fields.')
    return data


class SafeArtifactRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        parsed = urlparse(new_url)
        hostname = parsed.hostname or ''
        allowed = hostname == 'api.github.com' or hostname.endswith(('.blob.core.windows.net', '.actions.githubusercontent.com'))
        require(parsed.scheme == 'https' and allowed, 'GitHub artifact redirect host is not permitted.')
        # Never forward the repository token to GitHub's temporary artifact host.
        return Request(new_url, headers={'User-Agent': 'customli-v5-pos-deployer', 'Accept': 'application/octet-stream'})


def github_request(url, token, limit):
    require(url.startswith(API_ROOT + '/'), 'GitHub API request path is outside the authorised repository.')
    request = Request(url, headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'customli-v5-pos-deployer'})
    with build_opener(SafeArtifactRedirect()).open(request, timeout=30) as response:
        payload = response.read(limit + 1)
    require(len(payload) <= limit, 'GitHub response exceeded its permitted size.')
    return payload


def retrieve_attested_release(manifest, private_stage, token):
    require(20 <= len(token) <= 512 and '\n' not in token and '\r' not in token, 'GitHub read token is malformed.')
    run_url = f"{API_ROOT}/actions/runs/{manifest['run_id']}"
    run_data = json.loads(github_request(run_url, token, 1024 * 1024))
    require(run_data.get('repository', {}).get('full_name') == REPOSITORY, 'Release run belongs to a different repository.')
    require(run_data.get('workflow_id') == EXPECTED_WORKFLOW_ID, 'Release was not produced by the approved POS release workflow.')
    require(run_data.get('event') == 'push' and run_data.get('head_branch') == 'main' and run_data.get('conclusion') == 'success', 'Source release workflow has not passed on main.')
    require(run_data.get('head_sha') == manifest['commit'] and run_data.get('run_attempt') == int(manifest['run_attempt']), 'Manifest does not match the successful source workflow run.')
    require((run_data.get('head_repository') or {}).get('full_name') == REPOSITORY, 'Forked release provenance is not accepted.')
    ref = json.loads(github_request(f'{API_ROOT}/git/ref/heads/main', token, 64 * 1024))
    require(ref.get('object', {}).get('sha') == manifest['commit'], 'A newer POS commit is on main; refusing a stale release.')
    listing = json.loads(github_request(f'{run_url}/artifacts?per_page=100', token, 2 * 1024 * 1024))
    expected_artifact_name = ARTIFACT_NAME_PREFIX + str(manifest['run_attempt'])
    matches = [item for item in listing.get('artifacts', []) if item.get('name') == expected_artifact_name and item.get('expired') is False]
    require(len(matches) == 1, 'The successful source run does not have exactly one unexpired POS runtime artifact.')
    artifact = matches[0]
    trusted_digest = str(artifact.get('digest', ''))
    require(re.fullmatch(r'sha256:[0-9a-f]{64}', trusted_digest) is not None, 'GitHub did not provide a trusted SHA-256 artifact digest.')
    zipped = github_request(f"{API_ROOT}/actions/artifacts/{artifact['id']}/zip", token, MAX_ARCHIVE)
    require('sha256:' + hashlib.sha256(zipped).hexdigest() == trusted_digest, 'Downloaded release artifact failed the GitHub digest check.')
    zip_path = private_stage / 'github-artifact.zip'
    zip_path.write_bytes(zipped)
    payload = private_stage / 'payload.tar.gz'
    with zipfile.ZipFile(zip_path) as archive:
        members = archive.infolist()
        require(len(members) == 1 and members[0].filename == 'pos-test-release.tar.gz', 'GitHub release artifact contains unexpected files.')
        info = members[0]
        mode = info.external_attr >> 16
        require(not stat.S_ISLNK(mode) and info.file_size <= MAX_ARCHIVE, 'GitHub release artifact payload is unsafe or too large.')
        with archive.open(info) as source, payload.open('xb') as target:
            shutil.copyfileobj(source, target, 1024 * 1024)
    payload.chmod(0o600)
    proof = {'workflow_id': run_data['workflow_id'], 'source_run_id': run_data['id'], 'commit': run_data['head_sha'], 'artifact_id': artifact['id'], 'artifact_digest': trusted_digest}
    return payload, proof


def safe_extract(archive_path, destination):
    with tarfile.open(archive_path, 'r:gz') as archive:
        members = archive.getmembers()
        require(0 < len(members) <= MAX_MEMBERS, 'Release archive member count is invalid.')
        total = 0
        names = set()
        for member in members:
            raw = member.name
            parts = raw.split('/')
            path = PurePosixPath(raw)
            require(not path.is_absolute() and '..' not in parts and '' not in parts and '.' not in parts, 'Unsafe archive path rejected.')
            require(raw not in names, 'Duplicate archive entry rejected.')
            names.add(raw)
            require(member.isdir() or member.isreg(), 'Links and special archive entries are prohibited.')
            total += member.size if member.isreg() else 0
            require(total <= MAX_UNPACKED, 'Release archive expands beyond the permitted size.')
        for member in members:
            target = destination.joinpath(*PurePosixPath(member.name).parts)
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True, mode=0o755)
                continue
            target.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            source = archive.extractfile(member)
            require(source is not None, 'Archive file could not be read.')
            with source, target.open('xb') as output:
                shutil.copyfileobj(source, output, 1024 * 1024)
            target.chmod(0o644)
    for path in [destination, *destination.rglob('*')]:
        require(not path.is_symlink(), 'Unexpected symbolic link in extracted release.')
        if path.is_dir():
            path.chmod(0o755)
    require((destination / 'server.mjs').is_file() and (destination / 'package.json').is_file(), 'Release is missing required POS runtime files.')
    require((destination / 'node_modules').is_dir(), 'Release is missing installed runtime dependencies.')
    require((destination / 'test-dist' / 'index.html').is_file(), 'Release is missing its test POS web build.')
    require((destination / 'CUSTOMLI_V5_SOURCE_COMMIT').is_file(), 'Release is missing its source commit attestation.')
    require(SHA.fullmatch((destination / 'CUSTOMLI_V5_SOURCE_COMMIT').read_text(encoding='ascii').strip()) is not None, 'Release source commit attestation is malformed.')
    html = (destination / 'test-dist' / 'index.html').read_text(encoding='utf-8')
    require('/v5-test/' in html, 'Test POS web build has the wrong application base path.')


def service_state():
    def show(key):
        return subprocess.check_output(['systemctl', 'show', SERVICE, '--property=' + key, '--value'], text=True).strip()
    status = subprocess.check_output(['systemctl', 'is-active', SERVICE], text=True, stderr=subprocess.DEVNULL).strip()
    workdir = Path(show('WorkingDirectory'))
    raw_exec = show('ExecStart')
    require(status == 'active', 'POS test service is not active; deployment did not start.')
    require((workdir == RUNTIME_LINK or str(workdir).startswith('/opt/apps/releases/v5-pos-runtime-test-')) and workdir.is_dir(), 'POS test service is not using the expected versioned runtime directory.')
    require('server.mjs' in raw_exec and 'node' in raw_exec.lower(), 'POS test service start command is not the expected Node server.')
    if DROPIN.exists():
        require(DROPIN.is_file() and not DROPIN.is_symlink(), 'Unexpected POS test release override; refusing to replace it.')
        contents = DROPIN.read_text(encoding='utf-8')
        require(contents.startswith('# Managed by customli-v5-publish-pos-test\n'), 'POS test release override is not managed by this publisher.')
        require(f'User={APP_USER}\nGroup={APP_USER}\nWorkingDirectory={RUNTIME_LINK}\n' in contents, 'Managed POS test service identity or runtime path was changed.')
        require(re.search(r'^ExecStart=/[^\n]+/node ' + re.escape(str(RUNTIME_LINK)) + r'/server\.mjs$', contents, re.M), 'Managed POS test service command was changed.')
    return workdir


def verify_running_test_configuration():
    pid = subprocess.check_output(['systemctl', 'show', SERVICE, '--property=MainPID', '--value'], text=True).strip()
    require(pid.isdigit() and int(pid) > 1, 'POS test service has no valid main process.')
    raw = Path(f'/proc/{pid}/environ').read_bytes().split(b'\0')
    environment = {}
    for entry in raw:
        if b'=' in entry:
            key, value = entry.split(b'=', 1)
            environment[key.decode('utf-8', 'ignore')] = value.decode('utf-8', 'ignore')
    require(environment.get('V5_DATA_DIR') == str(DATA), 'POS test service is not configured with its isolated data directory.')
    require(environment.get('V5_API_PREFIX') == '/v5-test/api', 'POS test service is not configured with the test API prefix.')
    require(environment.get('PORT') == str(PORT), 'POS test service is not configured on the test API port.')
    kds_database = environment.get('V5_PRINT_KDS_DB')
    if kds_database:
        resolved = Path(kds_database).resolve(strict=True)
        test_kds_root = Path('/var/lib/customli-v5-kds-test').resolve(strict=True)
        require(os.path.commonpath([str(test_kds_root), str(resolved)]) == str(test_kds_root), 'POS test printing is not connected to isolated KDS test data.')


def financial_rows(database=DB):
    require(database.is_file() and not database.is_symlink(), 'POS test database is missing or unsafe.')
    with sqlite3.connect('file:' + str(database) + '?mode=ro', uri=True, timeout=10) as connection:
        names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        result = {
            'orders': {row[0]: row for row in connection.execute('SELECT id,receipt_number,created_at,subtotal,tax,total,refund_total,status,payment_method FROM orders ORDER BY id')},
            'lines': {row[0]: row for row in connection.execute('SELECT id,order_id,product_id,name,price,quantity FROM order_items ORDER BY id')},
        }
        if 'order_item_cost_snapshots' in names:
            result['cost_snapshots'] = {row[0]: row for row in connection.execute('SELECT order_item_id,per_item_cost_minor,total_cost_minor,quantity,complete,reason,components_json,recorded_at FROM order_item_cost_snapshots ORDER BY order_item_id')}
        else:
            result['cost_snapshots'] = {}
        return result


def database_shape(database):
    with sqlite3.connect('file:' + str(database) + '?mode=ro', uri=True, timeout=10) as connection:
        tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
        counts = {}
        columns = {}
        for name in tables:
            identifier = '"' + name.replace('"', '""') + '"'
            counts[name] = connection.execute('SELECT count(*) FROM ' + identifier).fetchone()[0]
            columns[name] = [row[1] for row in connection.execute('PRAGMA table_info(' + identifier + ')')]
        return {'counts': counts, 'columns': columns}


def verify_non_destructive_migration(before, after):
    require(set(before['counts']).issubset(after['counts']), 'Migration removed an existing database table.')
    for table, old_count in before['counts'].items():
        require(after['counts'][table] >= old_count, f'Migration removed rows from {table}.')
        require(set(before['columns'][table]).issubset(after['columns'].get(table, [])), f'Migration removed a column from {table}.')


def financial_counts(rows):
    return {name: len(values) for name, values in rows.items()}


def verify_historical_financial_rows(before, after):
    for table, previous_rows in before.items():
        current_rows = after.get(table, {})
        for row_id, previous in previous_rows.items():
            require(current_rows.get(row_id) == previous, f'Existing historical {table} record changed during deployment.')


def backup_database(destination):
    with sqlite3.connect('file:' + str(DB) + '?mode=ro', uri=True, timeout=10) as source, sqlite3.connect(destination) as target:
        source.backup(target)
        require(target.execute('PRAGMA integrity_check').fetchone()[0] == 'ok', 'Database backup integrity check failed.')


def db_integrity(database=DB):
    with sqlite3.connect('file:' + str(database) + '?mode=ro', uri=True, timeout=10) as connection:
        require(connection.execute('PRAGMA integrity_check').fetchone()[0] == 'ok', 'POS test database integrity check failed.')
        require(not connection.execute('PRAGMA foreign_key_check').fetchall(), 'POS test database foreign-key check failed.')


def link_target(path):
    if path.is_symlink():
        return path.resolve(strict=True)
    require(not path.exists(), f'Expected a managed symlink at {path}; existing path left untouched.')
    return None


def switch_link(path, target):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.next-' + str(os.getpid()))
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(target, target_is_directory=True)
    os.replace(temporary, path)


def health():
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            with urlopen(HEALTH, timeout=2) as response:
                if response.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.5)
    raise RuntimeError('POS test API health check did not pass.')


def data_ownership():
    result = {}
    for path in [DATA, *DATA.rglob('*')]:
        info = path.lstat()
        require(not stat.S_ISLNK(info.st_mode), 'Test data contains a symlink; ownership change refused.')
        result[str(path.relative_to(DATA)) or '.'] = [info.st_uid, info.st_gid, stat.S_IMODE(info.st_mode)]
        require(len(result) <= 100_000, 'Test data path count exceeds limit.')
    return result


def restore_ownership(records):
    for rel, metadata in sorted(records.items(), key=lambda pair: pair[0].count('/'), reverse=True):
        path = DATA if rel == '.' else DATA / rel
        if path.exists() and not path.is_symlink():
            os.chown(path, metadata[0], metadata[1], follow_symlinks=False)
            os.chmod(path, metadata[2], follow_symlinks=False)


def set_stage_permissions(root, group_id, public_read=False):
    for path in [root, *root.rglob('*')]:
        require(not path.is_symlink(), 'Unexpected symlink in release stage.')
        os.chown(path, 0, group_id, follow_symlinks=False)
        if path.is_dir():
            path.chmod(0o755 if public_read else 0o750)
        else:
            path.chmod(0o644 if public_read else 0o640)


def update_publisher_from_verified_release(release):
    source = release / 'scripts/customli-v5-publish-pos-test.py'
    require(source.is_file() and not source.is_symlink(), 'Authenticated release is missing the test publisher source.')
    destination = Path('/usr/local/sbin/customli-v5-publish-pos-test')
    temporary = destination.with_name(destination.name + '.next-' + str(os.getpid()))
    shutil.copyfile(source, temporary)
    os.chown(temporary, 0, 0)
    os.chmod(temporary, 0o755)
    os.replace(temporary, destination)
    digest = hashlib.sha256()
    with destination.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    require(os.geteuid() == 0, 'Publisher must run as root through its restricted sudo rule.')
    runner_uid = pwd.getpwnam(RUNNER).pw_uid
    app_uid, app_gid = pwd.getpwnam(APP_USER).pw_uid, grp.getgrnam(APP_USER).gr_gid
    require(RELEASES.is_dir() and not RELEASES.is_symlink(), 'Release root is missing or unsafe.')
    token = sys.stdin.readline(513).strip()
    require(token, 'GitHub read token is required on standard input; it is never logged.')
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with LOCK.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        private_stage = Path(tempfile.mkdtemp(prefix='.v5-pos-test-input-', dir=RELEASES))
        os.chmod(private_stage, 0o700)
        stage = None
        runtime_release = None
        backup = None
        old_runtime = old_static = old_dropin = None
        owners = None
        stopped = False
        start_attempted = False
        links_changed = False
        release_created = False
        try:
            manifest = read_manifest(runner_uid, private_stage)
            archive, proof = retrieve_attested_release(manifest, private_stage, token)
            commit = manifest['commit']
            runtime_release = RELEASES / f'v5-pos-runtime-test-{commit}'
            if runtime_release.exists():
                verify_running_test_configuration()
                active = link_target(RUNTIME_LINK)
                require(active == runtime_release.resolve(), 'A release for this commit already exists but is not active; refusing to overwrite it.')
                health()
                print(json.dumps({'status': 'ALREADY_DEPLOYED_TO_TEST', 'commit': commit, 'runtime': str(runtime_release), 'provenance': proof, 'health': 'pass'}))
                return

            old_workdir = service_state()
            verify_running_test_configuration()
            old_runtime = link_target(RUNTIME_LINK)
            old_static = link_target(STATIC_LINK)
            if DROPIN.exists():
                require(DROPIN.is_file() and not DROPIN.is_symlink(), 'Unexpected POS test service override.')
                old_dropin = DROPIN.read_bytes()
                require(old_dropin.startswith(b'# Managed by customli-v5-publish-pos-test\n'), 'POS test service override is not managed by this publisher.')

            stage = Path(tempfile.mkdtemp(prefix='.v5-pos-test-stage-', dir=RELEASES))
            safe_extract(archive, stage)
            embedded_commit = (stage / 'CUSTOMLI_V5_SOURCE_COMMIT').read_text(encoding='ascii').strip()
            require(embedded_commit == commit, 'Artifact source commit does not match the authenticated release run.')
            node = shutil.which('node')
            require(node is not None and Path(node).is_absolute(), 'Node.js executable is not available to the POS test service.')
            set_stage_permissions(stage, app_gid)
            for source in stage.glob('*.mjs'):
                run(node, '--check', str(source))

            stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
            BACKUPS.mkdir(parents=True, exist_ok=True, mode=0o700)
            os.chmod(BACKUPS, 0o700)
            backup = BACKUPS / f'{stamp}-{commit}'
            backup.mkdir(mode=0o700)
            # Rehearse migrations against a consistent SQLite copy as the restricted POS-test identity.
            # Keep SQLite sidecars in an app-writable data directory. The release
            # tree is deliberately root-owned and read-only to the service identity.
            rehearsal_dir = Path(tempfile.mkdtemp(prefix='.migration-rehearsal-', dir=stage))
            os.chown(rehearsal_dir, app_uid, app_gid)
            os.chmod(rehearsal_dir, 0o700)
            dry_db = rehearsal_dir / 'migration.sqlite'
            backup_database(dry_db)
            preflight_financial = financial_rows(dry_db)
            preflight_shape = database_shape(dry_db)
            os.chown(dry_db, app_uid, app_gid)
            os.chmod(dry_db, 0o600)
            migration = "import{DatabaseSync}from'node:sqlite';import{migrateFoodModel}from'./food-model.mjs';import{migratePurchasing}from'./purchasing.mjs';import{migrateRecipeCosting}from'./recipe-costing.mjs';const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA foreign_keys=ON');migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);if(db.prepare('PRAGMA foreign_key_check').all().length)throw Error('Foreign key failure');db.close()"
            run('runuser', '--user', APP_USER, '--', node, '--input-type=module', '-e', migration, str(dry_db), cwd=stage)
            db_integrity(dry_db)
            verify_non_destructive_migration(preflight_shape, database_shape(dry_db))
            verify_historical_financial_rows(preflight_financial, financial_rows(dry_db))
            shutil.rmtree(rehearsal_dir)
            rehearsal_dir = None

            # Quiesce the test writer before taking the rollback snapshot. Never restore an old DB
            # after restarting the service: accepted test sales must survive any later rollback.
            run('systemctl', 'stop', SERVICE)
            stopped = True
            before = financial_rows()
            owners = data_ownership()
            backup_database(backup / 'pos.sqlite')
            shutil.copyfile(archive, backup / 'payload.tar.gz')
            (backup / 'before.json').write_text(json.dumps({
                'commit': commit,
                'source_run_id': proof['source_run_id'],
                'artifact_id': proof['artifact_id'],
                'artifact_digest': proof['artifact_digest'],
                'old_workdir': str(old_workdir),
                'old_runtime': str(old_runtime) if old_runtime else None,
                'old_static': str(old_static) if old_static else None,
                'historical_financial_record_counts': financial_counts(before),
                'data_ownership': owners,
            }, indent=2) + '\n')

            os.rename(stage, runtime_release)
            stage = None
            release_created = True
            set_stage_permissions(runtime_release, app_gid, public_read=True)
            release_record = {
                'repository': REPOSITORY,
                'environment': 'test',
                'commit': commit,
                'run_id': proof['source_run_id'],
                'artifact_id': proof['artifact_id'],
                'artifact_digest': proof['artifact_digest'],
                'deployed_at': datetime.now(timezone.utc).isoformat(),
                'backup': str(backup),
            }
            (runtime_release / 'CUSTOMLI_V5_RELEASE.json').write_text(json.dumps(release_record, indent=2) + '\n')
            (runtime_release / 'CUSTOMLI_V5_RELEASE.json').chmod(0o644)
            os.chown(runtime_release / 'CUSTOMLI_V5_RELEASE.json', 0, app_gid)
            require(runtime_release.resolve() == RELEASES / f'v5-pos-runtime-test-{commit}', 'Release path resolution failed.')

            for path in [DATA, *DATA.rglob('*')]:
                os.chown(path, app_uid, app_gid, follow_symlinks=False)
            links_changed = True
            dropin_content = f'# Managed by customli-v5-publish-pos-test\n[Service]\nUser={APP_USER}\nGroup={APP_USER}\nWorkingDirectory={RUNTIME_LINK}\nExecStart=\nExecStart={node} {RUNTIME_LINK}/server.mjs\n'
            DROPIN.parent.mkdir(parents=True, exist_ok=True)
            temp_dropin = DROPIN.with_name(DROPIN.name + '.new')
            temp_dropin.write_text(dropin_content)
            os.chmod(temp_dropin, 0o644)
            os.replace(temp_dropin, DROPIN)
            switch_link(RUNTIME_LINK, runtime_release)
            switch_link(STATIC_LINK, runtime_release / 'test-dist')
            run('systemctl', 'daemon-reload')
            start_attempted = True
            run('systemctl', 'start', SERVICE)
            stopped = False
            health()
            verify_running_test_configuration()
            after = financial_rows()
            verify_historical_financial_rows(before, after)
            db_integrity()
            release_record['publisher_sha256'] = update_publisher_from_verified_release(runtime_release)
            (runtime_release / 'CUSTOMLI_V5_RELEASE.json').write_text(json.dumps(release_record, indent=2) + '\n')
            (runtime_release / 'CUSTOMLI_V5_RELEASE.json').chmod(0o644)
            os.chown(runtime_release / 'CUSTOMLI_V5_RELEASE.json', 0, app_gid)
            (backup / 'after.json').write_text(json.dumps({
                'health': 'pass',
                'historical_financial_record_counts': financial_counts(before),
                'release': release_record,
            }, indent=2) + '\n')
            print(json.dumps({
                'status': 'DEPLOYED_TO_TEST',
                'commit': commit,
                'runtime': str(runtime_release),
                'static': str(runtime_release / 'test-dist'),
                'backup': str(backup),
                'provenance': proof,
                'health': 'pass',
                'historical_financial_records_unchanged': True,
            }))
        except Exception as error:
            if stopped or start_attempted:
                subprocess.run(['systemctl', 'stop', SERVICE], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if links_changed:
                    if old_runtime:
                        switch_link(RUNTIME_LINK, old_runtime)
                    else:
                        RUNTIME_LINK.unlink(missing_ok=True)
                    if old_static:
                        switch_link(STATIC_LINK, old_static)
                    elif STATIC_LINK.is_symlink():
                        STATIC_LINK.unlink()
                    if old_dropin is None:
                        DROPIN.unlink(missing_ok=True)
                    else:
                        restore_dropin = DROPIN.with_name(DROPIN.name + '.rollback')
                        restore_dropin.write_bytes(old_dropin)
                        os.chmod(restore_dropin, 0o644)
                        os.replace(restore_dropin, DROPIN)
                    run('systemctl', 'daemon-reload')
                if owners:
                    restore_ownership(owners)
                run('systemctl', 'start', SERVICE)
                health()
            if backup and backup.is_dir():
                (backup / 'failure.txt').write_text(type(error).__name__ + ': ' + str(error) + '\n')
            raise
        finally:
            if stage and stage.exists():
                shutil.rmtree(stage)
            if release_created and runtime_release and runtime_release.exists():
                still_active = RUNTIME_LINK.is_symlink() and RUNTIME_LINK.resolve() == runtime_release.resolve()
                if not still_active:
                    shutil.rmtree(runtime_release)
            if private_stage.exists():
                shutil.rmtree(private_stage)
            if 'rehearsal_dir' in locals() and rehearsal_dir and rehearsal_dir.exists():
                shutil.rmtree(rehearsal_dir)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(f'POS test deployment failed safely: {type(exc).__name__}: {exc}')
        raise SystemExit(1)
