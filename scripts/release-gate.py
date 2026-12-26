#!/usr/bin/env python3
"""Test the exact source and both built POS artifacts; fail closed before deployment."""
import argparse,datetime,fcntl,hashlib,json,pathlib,subprocess,os,sys,tempfile
ROOT=pathlib.Path(__file__).resolve().parents[1];os.chdir(ROOT)
def run(*args,env=None):subprocess.run(args,check=True,env=env)
def git(*args):return subprocess.check_output(['git',*args],text=True).strip()
def digest_files(files,base):
 h=hashlib.sha256()
 for f in sorted(files):
  h.update(str(f).encode()+b'\0');h.update((base/f).read_bytes());h.update(b'\0')
 return h.hexdigest()
def state():
 files=[pathlib.Path(p) for p in git('ls-files').splitlines() if (ROOT/p).is_file()]
 return {'commit':git('rev-parse','HEAD'),'source':digest_files(files,ROOT),'builds':{name:digest_files([p.relative_to(ROOT/name) for p in (ROOT/name).rglob('*') if p.is_file()],ROOT/name) for name in ['dist','test-dist']}}
p=argparse.ArgumentParser();p.add_argument('--verify',action='store_true');a=p.parse_args();result=ROOT/'qa/release-results/attestation.json';result.parent.mkdir(parents=True,exist_ok=True)
with open(pathlib.Path(git('rev-parse','--git-path','v5-release-gate.lock')),'w') as lock:
 fcntl.flock(lock,fcntl.LOCK_EX)
 if a.verify:
  if git('status','--porcelain'):sys.exit('BLOCKED: release checkout is not clean; commit and rerun the gate.')
  if not result.exists():sys.exit('BLOCKED: no passing release attestation. Run npm run release:gate.')
  recorded=json.loads(result.read_text())
  if recorded.get('status')!='PASS' or recorded.get('state')!=state():sys.exit('BLOCKED: source or built assets changed after testing. Rerun npm run release:gate.')
  print('PASS: exact commit, source and both built artifacts verified');sys.exit(0)
 result.unlink(missing_ok=True)
 started=state()
 run('node','--check','server.mjs')
 run('python3','-m','py_compile','scripts/customli-v5-publish-pos-test.py','qa/pos-publisher.test.py')
 run('python3','qa/pos-publisher.test.py')
 run('node','qa/css-contract.mjs')
 run('npm','run','build');run('node','node_modules/vite/bin/vite.js','build','--base=/v5-test/','--outDir','test-dist',env={**os.environ,'VITE_API_BASE':'/v5-test/api'})
 tested=state()
 if any(started[k]!=tested[k] for k in ['commit','source']):sys.exit('BLOCKED: source changed during build.')
 for test in ['qa/intelligence-api.test.mjs','qa/intelligence-data.test.mjs','qa/intelligence-insights.test.mjs','qa/intelligence-acceptance.http.mjs','qa/universal-api.test.mjs','qa/recipe-financial.e2e.mjs','qa/native-print-queue.test.mjs','qa/platform-auth.test.mjs','qa/native-bluetooth.test.mjs','qa/menu-costs.test.mjs','qa/recipe-costing.test.mjs','qa/stock-control.test.mjs','qa/shift-stock-review.test.mjs','qa/historical-daily-close.test.mjs','qa/historical-expenses-rebase.test.mjs','qa/shift-reconciliation.test.mjs','qa/shift-tasks.test.mjs','qa/shift-food.test.mjs','qa/onboarding.test.mjs','qa/onboarding.http.test.mjs','qa/expenses.test.mjs','qa/expenses.http.test.mjs','qa/phase1.integration.mjs','qa/modifier-migration.test.mjs','qa/print-studio.test.mjs','qa/print-contracts.test.mjs','qa/native-auto.test.mjs','qa/native-receipt-encoding.test.mjs','qa/receipt-layout-regression.test.mjs','qa/sales-channels.test.mjs'] :run('node',test)
 run('node','qa/membership.http.test.mjs')
 run('node','qa/partners.test.mjs')
 run('node','qa/partner-intake.test.mjs')
 run('node','qa/partner-intake-browser.test.mjs')
 run('node','qa/partner-intake-payment.http.test.mjs')
 run('node','qa/partner-delivery-charge-domain.test.mjs')
 run('node','qa/partner-positive-fee.http.test.mjs')
 run('node','qa/partner-held-checkout.e2e.mjs')
 run('node','qa/partner-held-paired.e2e.mjs')
 run('node','qa/partner-fee-ui.e2e.mjs')
 run('node','qa/partner-positive-fee-paired.e2e.mjs')
 run('node','--test','qa/partner-fee-presentation.test.mjs','qa/partner-fee-cds.test.mjs')
 with tempfile.TemporaryDirectory(prefix='v5-fee-cds-') as cds_dist:
  run('node','node_modules/vite/bin/vite.js','build','--config','vite.android.config.mjs','--outDir',cds_dist,env={**os.environ,'VITE_PLATFORM_ORIGIN':'https://customli.io','VITE_ANDROID_ENV':'test','VITE_API_BASE':'https://customli.io/v5-test/api','VITE_AUTH_API_BASE':'https://customli.io/v5-auth-test/api/auth'})
  pathlib.Path(cds_dist,'index.html').write_bytes(pathlib.Path(cds_dist,'universal.html').read_bytes())
  run('node','qa/partner-fee-native-cds.e2e.mjs',env={**os.environ,'NATIVE_DIST':cds_dist})
 run('node','qa/membership-checkout.e2e.mjs',env={**os.environ,'MEMBER_QA_DIST':'test-dist'})
 run('node','qa/membership-paired.e2e.mjs',env={**os.environ,'MEMBER_QA_DIST':'test-dist'})
 run('node','qa/receipt-variants.test.mjs')
 run('node','qa/readiness.test.mjs')
 run('node','qa/intelligence-period.test.mjs')
 run('node','qa/intelligence-provisioning-scope.test.mjs')
 run('npm','run','test:reporting')
 run('npm','run','test:locale')
 run('node','qa/historical-daily-close.http.mjs')
 run('node','qa/discount-rules.e2e.mjs')
 run('node','qa/native-bluetooth.e2e.mjs')
 run('node','qa/native-storage.e2e.mjs')
 with tempfile.TemporaryDirectory(prefix='v5-offline-close-') as native_dist:
  run('node','node_modules/vite/bin/vite.js','build','--base=./','--outDir',native_dist,env={**os.environ,'VITE_API_BASE':'/v5-test/api','VITE_NATIVE_APP':'1'})
  run('node','qa/offline-shift-close.e2e.mjs',env={**os.environ,'OFFLINE_QA_DIST':native_dist})
 visual_gate_failures=[]
 for dist,base in [('dist','/v5/'),('test-dist','/v5-test/')]:
  try:run('node','qa/ui-release.mjs',env={**os.environ,'UI_DIST':dist,'UI_BASE':base,'ALLOW_VISUAL_BASELINE_UPDATE':''})
  except subprocess.CalledProcessError:visual_gate_failures.append(base)
 if visual_gate_failures:sys.exit('BLOCKED: UI release gate failed for '+', '.join(visual_gate_failures)+'. Review artifacts before changing baselines.')
 if state()!=tested:sys.exit('BLOCKED: source or built artifacts changed while tests were running.')
 result.write_text(json.dumps({'status':'PASS','testedAt':datetime.datetime.now(datetime.timezone.utc).isoformat(),'state':state()},indent=2)+'\n')
 print('PASS: release gate; attestation saved for exact source and build bytes')
