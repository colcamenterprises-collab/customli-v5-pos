#!/usr/bin/env python3
"""Test APK bootstrap checker and guarded atomic transaction (not a signer or installed publisher).

CLI is read-only. A future protected controller may call publish_approved only after independently
verifying the approval, exact source/gate evidence and physical/device readiness. This module does
NOT establish authority from caller-supplied JSON. It never touches a production APK or pointer.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import zipfile
from pathlib import Path
from html.parser import HTMLParser
from io import BytesIO
import fcntl
from datetime import datetime, timezone, timedelta

TEST_DIR = Path('/opt/downloads/customli-v5')
TEST_NAME = 'Customli-V5-Universal-Test.apk'
TEST_PACKAGE = 'io.customli.v5pos.test'
TEST_CERT = '2d12621a76d05d99e28181b9f34f44f2330de4675d7970a75f166f1c51032047'
PROD_CERT = '9af43528b2f0bb481eec12b1f9e272995fd8f92b7d3678242927f4730721c358'
OLD_SHA = '99caaf211fb37a7a808e1847e7dc342307a5cc4c5ab1a903cdbd82bfd3fc94fa'
SDK = Path('/opt/android-sdk/build-tools/35.0.0')
MAX_APK = 64 * 1024 * 1024
SHA = re.compile(r'^[0-9a-f]{64}$')
COMMIT = re.compile(r'^[0-9a-f]{40}$')
VERSION = re.compile(r'^\d{1,4}\.\d{1,4}\.\d{1,4}$')
TEST_URLS = (b'https://customli.io/v5-test/api', b'https://customli.io/v5-auth-test/api/auth')
LIVE_URLS = (b'https://customli.io/v5/api', b'https://customli.io/v5-auth/api/auth', b'https://customli.io/v5-kds/api')

def need(ok, msg):
    if not ok:
        raise ValueError('Test bootstrap blocked: ' + msg)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def version_tuple(name):
    need(isinstance(name, str) and VERSION.fullmatch(name), 'invalid version')
    return tuple(map(int,name.split('.')))

def safe_read(path, limit=MAX_APK):
    path=Path(path)
    need(path.is_absolute() and path.resolve(strict=True)==path, 'symlink or nonabsolute input')
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        info=os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= limit, 'bounded regular file required')
        with os.fdopen(fd,'rb',closefd=False) as fin:
            data=fin.read(limit+1)
        need(len(data)==info.st_size and len(data)<=limit,'input changed while reading')
        return data
    finally:
        os.close(fd)

def sha_text(v):
    return isinstance(v,str) and SHA.fullmatch(v)

class EntryScripts(HTMLParser):
    def __init__(self):
        super().__init__();self.src=[]
    def handle_starttag(self, tag, attrs):
        a=dict(attrs)
        if tag=='script' and a.get('src'):
            self.src.append(a['src'])

def verify_packaged_assets(data):
    with zipfile.ZipFile(BytesIO(data)) as z:
        entries=z.infolist();names={i.filename for i in entries}
        need(len(entries)==len(names) and len(entries)<=10000 and sum(i.file_size for i in entries)<=256*1024*1024,'APK archive bounds')
        need(all(not i.filename.startswith('/') and '..' not in i.filename.split('/') and '\\' not in i.filename and i.file_size<=32*1024*1024 for i in entries),'unsafe archive entry')
        def read(name):
            need(name in names,'missing '+name);return z.read(name)
        config=json.loads(read('assets/capacitor.config.json'))
        need(read('assets/customli-environment.txt').strip()==b'test' and config.get('appId')==TEST_PACKAGE and config.get('appName')=='TEST Customli','wrong packaged environment/app identity')
        server=config.get('server',{})
        need(server.get('hostname')=='localhost' and server.get('androidScheme')=='https' and server.get('cleartext') is False and not server.get('url') and config.get('android',{}).get('allowMixedContent') is False,'hosted/cleartext realm not allowed')
        def bundle(prefix):
            html=read(prefix+'index.html'); parser=EntryScripts();parser.feed(html.decode('utf-8'))
            need(parser.src and len(parser.src)<=20,'local entry script missing')
            result=[]
            for src in parser.src:
                need(re.fullmatch(r'(?:\./)?assets/[A-Za-z0-9_.-]+\.js',src),'remote or unexpected entry script')
                result.append(read(prefix+src.removeprefix('./')))
            return html+b'\n'+b'\n'.join(result)
        universal=bundle('assets/public/')
        pos=bundle('assets/public/pos/')
        kds=read('assets/public/kds/app.js')+read('assets/public/kds/index.html')
        need(all(u in universal for u in TEST_URLS) and all(u in pos for u in TEST_URLS),'Test POS/auth endpoints missing')
        need(b'https://customli.io/v5-kds-test' in kds and b'https://customli.io/v5-kds-test' in pos,'Test KDS endpoint missing')
        need(not any(u in universal+pos+kds for u in LIVE_URLS),'production endpoint found in executable entries')
        need(all(any(n.endswith('/'+filename) for n in names) for filename in ['ic_launcher_test.xml','ic_launcher_test_round.xml','ic_launcher_test_foreground.xml']),'Test launcher resource files missing')

def inspect_apk(data, candidate):
    # Private immutable snapshot of supplied bytes; no signing key or source runtime access.
    with tempfile.TemporaryDirectory(prefix='customli-test-inspect-') as tmp:
        p=Path(tmp)/'inspect.apk';p.write_bytes(data);p.chmod(0o400)
        def run(tool,*args):
            return subprocess.run([str(SDK/tool),*args,str(p)],check=True,capture_output=True,text=True,timeout=45).stdout
        cert=run('apksigner','verify','--print-certs')
        fingerprints=re.findall(r'^Signer #(\d+) certificate SHA-256 digest: ([a-f0-9]{64})$',cert,re.M|re.I)
        need(len(fingerprints)==1 and fingerprints[0][0]=='1','exactly one verified signer required')
        badging=run('aapt','dump','badging')
        m=re.search(r"^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'",badging,re.M)
        need(m,'package/version missing')
        facts={'sha256':digest(data),'size':len(data),'package':m[1],'code':int(m[2]),'version':m[3],'certificate':fingerprints[0][1].lower()}
        if candidate:
            xml=subprocess.run([str(SDK/'aapt'),'dump','xmltree',str(p),'AndroidManifest.xml'],check=True,capture_output=True,text=True,timeout=45).stdout
            need("application: label='TEST Customli' icon='res/mipmap-anydpi-v26/ic_launcher_test.xml'" in badging and "label='TEST Customli'" in badging,'Test label/icon absent')
            resources=subprocess.run([str(SDK/'aapt'),'dump','resources',str(p)],check=True,capture_output=True,text=True,timeout=45).stdout
            for attribute,name in [('icon','ic_launcher_test'),('roundIcon','ic_launcher_test_round')]:
                rid=re.search(r'android:'+attribute+r'\([^)]*\)=@(0x[0-9a-f]+)',xml)
                need(rid and re.search(r'spec resource '+rid[1]+r' '+re.escape(TEST_PACKAGE)+r':mipmap/'+name+r':',resources),'manifest does not reference Test '+attribute)
            schemes=re.findall(r'android:scheme(?:\([^)]*\))?="([^"]+)"',xml)
            need(schemes==['customli-test'],'wrong or ambiguous deep link scheme')
            verify_packaged_assets(data)
            facts['testAssets']=True
        return facts

def validate_pair(old,new,inspector=inspect_apk,expected_old=OLD_SHA):
    before=inspector(old,False); after=inspector(new,True)
    for f,b in [(before,old),(after,new)]:
        need(f['sha256']==digest(b) and f['size']==len(b),'inspection bytes mismatch')
        need(f['package']==TEST_PACKAGE and f['certificate']==TEST_CERT and f['certificate']!=PROD_CERT,'wrong package or existing Test signing identity')
    need(before['sha256']==expected_old,'old APK SHA changed; fresh review needed')
    need(after.get('testAssets') is True and after['code']>before['code'] and version_tuple(after['version'])>version_tuple(before['version']),'Test candidate assets/version not verified')
    return {'old':before,'candidate':after}

def utc_time(value):
    try:
        timestamp=datetime.fromisoformat(value.replace('Z','+00:00'))
        need(timestamp.tzinfo is not None,'approval timestamp must have a timezone')
        return timestamp.astimezone(timezone.utc)
    except (AttributeError,TypeError,ValueError):
        raise ValueError('Test bootstrap blocked: invalid approval timestamp')

def verify_authority(authority,plan):
    # A trusted caller must independently verify these assertions before calling this function.
    need(authority.get('environment')=='test' and authority.get('approvalStatus')=='approved' and isinstance(authority.get('approvalId'),str) and bool(authority['approvalId'].strip()),'Test bootstrap approval missing')
    now=datetime.now(timezone.utc); approved=utc_time(authority.get('approvedAt')); expiry=utc_time(authority.get('expiresAt'))
    need(approved<=now<expiry and expiry-approved<=timedelta(hours=1),'expired or excessively broad bootstrap approval')
    need(authority.get('oldSha256')==plan['old']['sha256'] and authority.get('candidateSha256')==plan['candidate']['sha256'],'approval does not pin both APKs')
    need(all(isinstance(authority.get(k),str) and COMMIT.fullmatch(authority[k]) for k in ('posCommit','kdsCommit')) and sha_text(authority.get('gateEvidenceSha256')),'exact source/gate proof missing')
    d=authority.get('deviceReadiness',{})
    checked=utc_time(d.get('checkedAt'))
    need(now-timedelta(minutes=15)<=checked<=now,'device readiness evidence stale')
    need(d.get('scope')=='test-only' and d.get('status')=='verified' and d.get('ownerConfirmed') is True and all(type(d.get(k)) is int and d[k]==0 for k in ('activeTickets','pendingTransactions','unsyncedActions')) and sha_text(d.get('evidenceSha256')),'physical/device readiness is unverified; do not install or publish')

def relative_read(dirfd,name):
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW,dir_fd=dirfd)
    try:
        st=os.fstat(fd);need(stat.S_ISREG(st.st_mode) and 0<st.st_size<=MAX_APK,'destination is not bounded regular file')
        with os.fdopen(fd,'rb',closefd=False) as f:data=f.read(MAX_APK+1)
        need(len(data)==st.st_size,'destination changed while reading')
        return data
    finally:os.close(fd)

def put_new(dirfd,name,data,mode):
    fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode,dir_fd=dirfd)
    try:
        with os.fdopen(fd,'wb',closefd=False) as f:
            f.write(data);f.flush();os.fsync(f.fileno())
        os.fchmod(fd,mode)
    finally:os.close(fd)

def _replace_bytes(dirfd,data):
    name='.customli-test-apk-stage-'+os.urandom(12).hex()
    try:
        put_new(dirfd,name,data,0o644)
        # Exactly one fixed Test download name. Never touch production files or pointers.
        os.replace(name,TEST_NAME,src_dir_fd=dirfd,dst_dir_fd=dirfd)
        os.fsync(dirfd)
    finally:
        try:os.unlink(name,dir_fd=dirfd)
        except FileNotFoundError:pass

def _transaction(base,new,authority,inspector,expected_old,postcheck=None):
    # base is injectable for isolated tests only; deployed caller uses the fixed path.
    need(base.is_absolute() and base.resolve(strict=True)==base and base.is_dir(),'unsafe Test destination directory')
    dirfd=os.open(base,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    lockfd=None
    try:
        lockfd=os.open('.customli-test-apk-bootstrap.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600,dir_fd=dirfd)
        need(stat.S_ISREG(os.fstat(lockfd).st_mode),'unsafe lock');fcntl.flock(lockfd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        old=relative_read(dirfd,TEST_NAME);plan=validate_pair(old,new,inspector,expected_old);verify_authority(authority,plan)
        backup='.customli-test-apk-rollback-'+digest(old)
        try:put_new(dirfd,backup,old,0o600)
        except FileExistsError:pass
        need(relative_read(dirfd,backup)==old,'rollback backup mismatch')
        os.fsync(dirfd)
        need(relative_read(dirfd,TEST_NAME)==old,'Test APK changed during preflight')
        try:
            _replace_bytes(dirfd,new)
            need(relative_read(dirfd,TEST_NAME)==new,'post-publication byte readback mismatch')
            validate_pair(old,relative_read(dirfd,TEST_NAME),inspector,expected_old)
            if postcheck:postcheck()
        except Exception:
            # Restore only the fixed Test target; never edit a production pointer.
            _replace_bytes(dirfd,old)
            need(relative_read(dirfd,TEST_NAME)==old,'rollback readback failed; operator intervention required')
            raise
        return {**plan,'rollbackBackup':backup,'readbackVerified':True}
    finally:
        if lockfd is not None:os.close(lockfd)
        os.close(dirfd)

def publish_approved(candidate_path,authority):
    """For reviewed protected controller integration only; no CLI write route or installation."""
    need(TEST_DIR.resolve(strict=True)==TEST_DIR and TEST_DIR.stat().st_uid==0,'unsafe fixed Test release directory')
    return _transaction(TEST_DIR,read_candidate(candidate_path),authority,inspect_apk,OLD_SHA)

def read_candidate(path):
    path=Path(path)
    need(path.is_absolute() and not path.is_relative_to(TEST_DIR.parent),'candidate must be in isolated staging, not public downloads')
    return safe_read(path)

def main():
    parser=argparse.ArgumentParser(description='Read-only Test APK bootstrap preflight; no sign, publish or install.')
    parser.add_argument('candidate',type=Path)
    args=parser.parse_args()
    old=safe_read(TEST_DIR/TEST_NAME);new=read_candidate(args.candidate)
    print(json.dumps(validate_pair(old,new),indent=2))
    print('READ-ONLY PASS. Protected approval, device readiness and separate publisher integration remain required.')
if __name__=='__main__':
    main()
