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
import tarfile
import tempfile
import time
from datetime import datetime, timezone
from urllib.request import urlopen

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
    manifest_path, archive_path = INCOMING / 'manifest.json', INCOMING / 'payload.tar.gz'
    manifest_copy = private_stage / 'manifest.json'
    archive_copy = private_stage / 'payload.tar.gz'
    _, manifest_size = copy_staged_file(manifest_path, manifest_copy, owner_uid, 16 * 1024)
    require(manifest_size > 0, 'Release manifest is empty.')
    archive_digest, archive_size = copy_staged_file(archive_path, archive_copy, owner_uid, MAX_ARCHIVE)
    require(archive_size > 0, 'Release archive is empty.')
    data = strict_json(manifest_copy.read_bytes())
    require(data.get('repository') == REPOSITORY, 'Release repository does not match.')
    require(data.get('environment') == 'test' and data.get('ref') == 'refs/heads/main', 'Only a main-branch test release is permitted.')
    require(SHA.fullmatch(str(data.get('commit', ''))) is not None, 'Invalid release commit identifier.')
    require(str(data.get('run_id', '')).isdigit() and str(data.get('run_attempt', '')).isdigit(), 'Invalid workflow provenance fields.')
    require(re.fullmatch(r'[0-9a-f]{64}', str(data.get('artifact_sha256', ''))) and archive_digest == data['artifact_sha256'], 'Release archive integrity check failed.')
    return data, archive_copy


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


def db_snapshot():
    require(DB.is_file() and not DB.is_symlink(), 'POS test database is missing or unsafe.')
    with sqlite3.connect('file:' + str(DB) + '?mode=ro', uri=True, timeout=10) as connection:
        names = {row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        result = {
            'orders': connection.execute('SELECT count(*),coalesce(sum(total),0),coalesce(sum(refund_total),0) FROM orders').fetchone(),
            'lines': connection.execute('SELECT count(*),coalesce(sum(price*quantity),0) FROM order_items').fetchone(),
            'shifts': connection.execute('SELECT count(*),coalesce(sum(closed_at IS NULL),0) FROM shifts').fetchone(),
        }
        if 'order_item_cost_snapshots' in names:
            result['cost_snapshots'] = connection.execute('SELECT count(*),coalesce(sum(total_cost_minor),0) FROM order_item_cost_snapshots').fetchone()
        return result


def backup_database(destination):
    with sqlite3.connect('file:' + str(DB) + '?mode=ro', uri=True, timeout=10) as source, sqlite3.connect(destination) as target:
        source.backup(target)
        require(target.execute('PRAGMA integrity_check').fetchone()[0] == 'ok', 'Database backup integrity check failed.')


def db_integrity():
    with sqlite3.connect('file:' + str(DB) + '?mode=ro', uri=True, timeout=10) as connection:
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


def main():
    require(os.geteuid() == 0, 'Publisher must run as root through its restricted sudo rule.')
    runner_uid = pwd.getpwnam(RUNNER).pw_uid
    app_uid, app_gid = pwd.getpwnam(APP_USER).pw_uid, grp.getgrnam(APP_USER).gr_gid
    require(RELEASES.is_dir() and not RELEASES.is_symlink(), 'Release root is missing or unsafe.')
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with LOCK.open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        private_stage = Path(tempfile.mkdtemp(prefix='.v5-pos-test-input-', dir=RELEASES))
        os.chmod(private_stage, 0o700)
        try:
            manifest, archive = read_manifest(runner_uid, private_stage)
        except Exception:
            shutil.rmtree(private_stage)
            raise
        commit = manifest['commit']
        runtime_release = RELEASES / f'v5-pos-runtime-test-{commit}'
        if runtime_release.exists():
            verify_running_test_configuration()
            active = link_target(RUNTIME_LINK)
            require(active == runtime_release.resolve(), 'A release for this commit already exists but is not active; refusing to overwrite it.')
            health()
            print(json.dumps({'status': 'ALREADY_DEPLOYED_TO_TEST', 'commit': commit, 'runtime': str(runtime_release), 'health': 'pass'}))
            shutil.rmtree(private_stage)
            return
        old_workdir = service_state()
        verify_running_test_configuration()
        old_runtime = link_target(RUNTIME_LINK)
        old_static = link_target(STATIC_LINK)
        RELEASES.mkdir(parents=True, exist_ok=True)
        BACKUPS.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(BACKUPS, 0o700)
        stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
        backup = BACKUPS / f'{stamp}-{commit}'
        backup.mkdir(mode=0o700)
        before = db_snapshot()
        owners = data_ownership()
        old_dropin = DROPIN.read_bytes() if DROPIN.exists() else None
        (backup / 'before.json').write_text(json.dumps({'commit': commit, 'old_workdir': str(old_workdir), 'old_runtime': str(old_runtime) if old_runtime else None, 'old_static': str(old_static) if old_static else None, 'financial': before, 'data_ownership': owners, 'had_managed_dropin': old_dropin is not None}, indent=2) + '\n')
        backup_database(backup / 'pos.sqlite')
        stage = Path(tempfile.mkdtemp(prefix='.v5-pos-test-stage-', dir=RELEASES))
        runtime_release = RELEASES / f'v5-pos-runtime-test-{commit}'
        changed = False
        try:
            safe_extract(archive, stage)
            node = shutil.which('node')
            require(node is not None and Path(node).is_absolute(), 'Node.js executable is not available to the POS test service.')
            for source in stage.glob('*.mjs'):
                run(node, '--check', str(source))
            shutil.copyfile(archive, backup / 'payload.tar.gz')
            dry_db = backup / 'migration-dry-run.sqlite'
            shutil.copy2(backup / 'pos.sqlite', dry_db)
            migration = "import{DatabaseSync}from'node:sqlite';import{migrateFoodModel}from'./food-model.mjs';import{migratePurchasing}from'./purchasing.mjs';import{migrateRecipeCosting}from'./recipe-costing.mjs';const db=new DatabaseSync(process.argv[1]);db.exec('PRAGMA foreign_keys=ON');migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);if(db.prepare('PRAGMA foreign_key_check').all().length)throw Error('Foreign key failure');db.close()"
            run(node, '--input-type=module', '-e', migration, str(dry_db), cwd=stage)
            os.rename(stage, runtime_release)
            for path in [runtime_release, *runtime_release.rglob('*')]:
                os.chown(path, 0, app_gid, follow_symlinks=False)
                if path.is_dir():
                    path.chmod(0o755)
                elif path.is_file():
                    path.chmod(0o644)
            release_record = {'repository': REPOSITORY, 'environment': 'test', 'commit': commit, 'run_id': manifest['run_id'], 'run_attempt': manifest['run_attempt'], 'deployed_at': datetime.now(timezone.utc).isoformat(), 'backup': str(backup)}
            (runtime_release / 'CUSTOMLI_V5_RELEASE.json').write_text(json.dumps(release_record, indent=2) + '\n')
            (runtime_release / 'CUSTOMLI_V5_RELEASE.json').chmod(0o644)
            os.chown(runtime_release / 'CUSTOMLI_V5_RELEASE.json', 0, app_gid)
            require(runtime_release.resolve() == RELEASES / f'v5-pos-runtime-test-{commit}', 'Release path resolution failed.')
            run('systemctl', 'stop', SERVICE)
            changed = True
            for path in [DATA, *DATA.rglob('*')]:
                os.chown(path, app_uid, app_gid, follow_symlinks=False)
            dropin_content = f'# Managed by customli-v5-publish-pos-test\n[Service]\nUser={APP_USER}\nGroup={APP_USER}\nWorkingDirectory={RUNTIME_LINK}\nExecStart=\nExecStart={node} {RUNTIME_LINK}/server.mjs\n'
            DROPIN.parent.mkdir(parents=True, exist_ok=True)
            temp_dropin = DROPIN.with_name(DROPIN.name + '.new')
            temp_dropin.write_text(dropin_content)
            os.chmod(temp_dropin, 0o644)
            os.replace(temp_dropin, DROPIN)
            switch_link(RUNTIME_LINK, runtime_release)
            switch_link(STATIC_LINK, runtime_release / 'test-dist')
            run('systemctl', 'daemon-reload')
            run('systemctl', 'start', SERVICE)
            health()
            verify_running_test_configuration()
            after = db_snapshot()
            require(after == before, 'POS financial records changed during deployment.')
            db_integrity()
            (backup / 'after.json').write_text(json.dumps({'financial': after, 'health': 'pass', 'release': release_record}, indent=2) + '\n')
            print(json.dumps({'status': 'DEPLOYED_TO_TEST', 'commit': commit, 'runtime': str(runtime_release), 'static': str(runtime_release / 'test-dist'), 'backup': str(backup), 'health': 'pass', 'financial_records_unchanged': True}))
        except Exception as error:
            if changed:
                subprocess.run(['systemctl', 'stop', SERVICE], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
                with sqlite3.connect(backup / 'pos.sqlite') as source, sqlite3.connect(DB) as target:
                    source.backup(target)
                    require(target.execute('PRAGMA integrity_check').fetchone()[0] == 'ok', 'Database rollback integrity check failed.')
                for suffix in ('-wal', '-shm'):
                    Path(str(DB) + suffix).unlink(missing_ok=True)
                restore_ownership(owners)
                run('systemctl', 'start', SERVICE)
                health()
            if runtime_release.exists() and runtime_release != old_workdir and runtime_release != old_runtime:
                shutil.rmtree(runtime_release)
            (backup / 'failure.txt').write_text(type(error).__name__ + ': ' + str(error) + '\n')
            raise
        finally:
            if stage.exists():
                shutil.rmtree(stage)
            if private_stage.exists():
                shutil.rmtree(private_stage)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(f'POS test deployment failed safely: {type(exc).__name__}: {exc}')
        raise SystemExit(1)
