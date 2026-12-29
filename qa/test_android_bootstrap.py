import unittest
import importlib.util
import json
import os
from pathlib import Path
import tempfile
from datetime import datetime,timezone,timedelta
import zipfile
from io import BytesIO
spec=importlib.util.spec_from_file_location('bootstrap',Path(__file__).resolve().parents[1]/'scripts/test-android-bootstrap.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
OLD=b'old signed Test fixture only'
NEW=b'new signed Test fixture only'
def facts(data,candidate):
    return {'sha256':m.digest(data),'size':len(data),'package':m.TEST_PACKAGE,'certificate':m.TEST_CERT,'version':'1.2.12' if candidate else '1.2.10','code':10024 if candidate else 10022,'testAssets':candidate}
def authority():
    now=datetime.now(timezone.utc)
    return {'environment':'test','approvalStatus':'approved','approvalId':'fixture','approvedAt':(now-timedelta(seconds=1)).isoformat(),'expiresAt':(now+timedelta(minutes=10)).isoformat(),'oldSha256':m.digest(OLD),'candidateSha256':m.digest(NEW),'posCommit':'1'*40,'kdsCommit':'2'*40,'gateEvidenceSha256':'3'*64,'deviceReadiness':{'checkedAt':(now-timedelta(seconds=1)).isoformat(),'scope':'test-only','status':'verified','ownerConfirmed':True,'activeTickets':0,'pendingTransactions':0,'unsyncedActions':0,'evidenceSha256':'4'*64}}
def assets(patch=None):
    html=b'<html><script type="module" src="./assets/main.js"></script></html>'
    config={'appId':m.TEST_PACKAGE,'appName':'TEST Customli','android':{'allowMixedContent':False},'server':{'hostname':'localhost','androidScheme':'https','cleartext':False}}
    link=b' '.join(m.TEST_URLS)+b' https://customli.io/v5-kds-test'
    files={'assets/capacitor.config.json':json.dumps(config).encode(),'assets/customli-environment.txt':b'test\n','assets/public/index.html':html,'assets/public/assets/main.js':link,'assets/public/pos/index.html':html,'assets/public/pos/assets/main.js':link,'assets/public/kds/index.html':html,'assets/public/kds/app.js':link,'res/mipmap-anydpi-v26/ic_launcher_test.xml':b'x','res/mipmap-anydpi-v26/ic_launcher_test_round.xml':b'x','res/drawable/ic_launcher_test_foreground.xml':b'x'}
    if patch:
        for k,v in patch.items():
            if v is None:files.pop(k,None)
            else:files[k]=v
    f=BytesIO()
    with zipfile.ZipFile(f,'w') as z:
        for k,v in files.items():z.writestr(k,v)
    return f.getvalue()
class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.base=Path(self.tmp.name)
        (self.base/m.TEST_NAME).write_bytes(OLD)
        self.production=self.base/'Customli-V5-Universal-Latest.apk';self.production.write_bytes(b'production unchanged')
        self.pointer=self.base/'latest-release.json';self.pointer.write_bytes(b'unchanged pointer')
    def tearDown(self):
        self.assertEqual(self.production.read_bytes(),b'production unchanged')
        self.assertEqual(self.pointer.read_bytes(),b'unchanged pointer')
        self.tmp.cleanup()
    def tx(self,a=None,inspection=facts,postcheck=None):
        return m._transaction(self.base,NEW,a or authority(),inspection,m.digest(OLD),postcheck)
    def test_positive_atomic_readback_and_backup(self):
        report=self.tx()
        self.assertTrue(report['readbackVerified']);self.assertEqual((self.base/m.TEST_NAME).read_bytes(),NEW)
        backup=self.base/report['rollbackBackup'];self.assertEqual(backup.read_bytes(),OLD)
        self.assertEqual(backup.stat().st_mode & 0o777,0o600)
    def test_postcheck_failure_restores_old_exact_bytes(self):
        def fail():raise RuntimeError('fixture readback failure')
        with self.assertRaises(RuntimeError):self.tx(postcheck=fail)
        self.assertEqual((self.base/m.TEST_NAME).read_bytes(),OLD)
    def test_invalid_prior_hash_never_replaces(self):
        (self.base/m.TEST_NAME).write_bytes(b'unknown current APK')
        with self.assertRaisesRegex(ValueError,'old APK SHA changed'):self.tx()
        self.assertEqual((self.base/m.TEST_NAME).read_bytes(),b'unknown current APK')
    def test_reject_production_or_other_signer_and_downgrade(self):
        for patch in [{'package':'io.customli.v5pos'},{'certificate':m.PROD_CERT},{'certificate':'f'*64},{'code':10022},{'version':'1.2.9'},{'testAssets':False}]:
            def changed(d,c):return {**facts(d,c),**(patch if c else {})}
            with self.subTest(patch=patch),self.assertRaises(ValueError):self.tx(inspection=changed)
            self.assertEqual((self.base/m.TEST_NAME).read_bytes(),OLD)
    def test_unverified_readiness_or_wrong_approval_reject(self):
        for changes in [{'scope':'production'},{'status':'unverified'},{'activeTickets':1},{'pendingTransactions':1},{'unsyncedActions':1},{'ownerConfirmed':False},{'evidenceSha256':'bad'}]:
            a=authority();a['deviceReadiness'].update(changes)
            with self.subTest(changes=changes),self.assertRaisesRegex(ValueError,'device readiness'):self.tx(a)
        a=authority();a['candidateSha256']='0'*64
        with self.assertRaisesRegex(ValueError,'approval does not pin'):self.tx(a)
        self.assertEqual((self.base/m.TEST_NAME).read_bytes(),OLD)
    def test_stale_owner_approval_or_device_readiness_reject(self):
        a=authority();a['expiresAt']=(datetime.now(timezone.utc)-timedelta(seconds=1)).isoformat()
        with self.assertRaisesRegex(ValueError,'expired'):self.tx(a)
        a=authority();a['deviceReadiness']['checkedAt']=(datetime.now(timezone.utc)-timedelta(minutes=20)).isoformat()
        with self.assertRaisesRegex(ValueError,'readiness evidence stale'):self.tx(a)
        self.assertEqual((self.base/m.TEST_NAME).read_bytes(),OLD)
    def test_destination_symlink_reject(self):
        p=self.base/m.TEST_NAME;p.unlink();p.symlink_to(self.production)
        with self.assertRaises(OSError):self.tx()
        self.assertTrue(p.is_symlink())
    def test_backup_symlink_reject(self):
        (self.base/('.customli-test-apk-rollback-'+m.digest(OLD))).symlink_to(self.production)
        with self.assertRaises(OSError):self.tx()
        self.assertEqual((self.base/m.TEST_NAME).read_bytes(),OLD)
    def test_packaged_assets_realm_and_launcher(self):
        m.verify_packaged_assets(assets())
        for p in [{'assets/customli-environment.txt':b'production'},{'assets/public/assets/main.js':b'https://customli.io/v5-test/api'},{'assets/public/pos/assets/main.js':b' '.join(m.TEST_URLS)+b' https://customli.io/v5-kds-test https://customli.io/v5/api'},{'assets/public/kds/app.js':b'production only'},{'res/mipmap-anydpi-v26/ic_launcher_test_round.xml':None},{'assets/public/index.html':b'<script src="https://customli.io/app.js"></script>'},{'../outside':b'x'}]:
            with self.subTest(p=p),self.assertRaises(ValueError):m.verify_packaged_assets(assets(p))
    def test_candidate_symlink_and_public_download_reject(self):
        p=self.base/'candidate';p.symlink_to(self.production)
        with self.assertRaises(ValueError):m.read_candidate(p)
        with self.assertRaises(ValueError):m.read_candidate(m.TEST_DIR/m.TEST_NAME)
if __name__=='__main__':unittest.main()
