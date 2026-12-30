#!/usr/bin/env python3
"""Future protected isolated stock expansion QA entrypoint. No deploy, tag, or privileged VPS operation.
Requires exact source trees prepared by the reviewed protected workflow and the two immutable existing artifact proofs.
Normal POS release gate is unchanged. Root is required ONLY inside an already-approved isolated test container/runner.
"""
import hashlib,json,os,pathlib,subprocess,tempfile
REPO='colcamenterprises-collab/customli-v5-pos'
OLD='fcdd06d32dda4a024f506099240503794f526f1c'
FALLBACK='efe7ac6355f71e700003ecefffec9e05dc8af336'
FALLBACK_CONTRACT='7b60f795b4a1b4db14155f35564a1de78a2b0fe6'
PINS=[
 dict(run=52170377871,job=161323883967,artifact=18000161848,head=OLD,workflow=402497180,name='POS release gate',artifact_name='pos-test-release-1',digest='84aba9c5c166334b1713027cb2ec7685b3dd3d2ad8c3c595d6fc6d9a5ad19665',size=32149080,steps=['Run npm run release:gate','Assemble runtime artifact from the exact tested commit','Run python3 scripts/publish-release-check.py']),
 dict(run=52692123548,job=163071136983,artifact=18216043700,head=FALLBACK_CONTRACT,workflow=None,name='POS compatibility fallback source and artifact gate',artifact_name='pos-compatibility-fallback-52692123548-1',digest='086274d436a8955717cadcf61edf228db1ff587949428a3b34c5fac6d7a049c8',size=36760199,steps=['Check out exact restricted fallback','Run complete separate fallback test schedule','Verify exact tested source and assemble fallback-only runtime artifact','Retain distinct fallback-only source/verification artifact'])
]
def need(ok,msg):
    if not ok: raise SystemExit(msg)
def api(path):
    return json.loads(subprocess.check_output(['gh','api','--header','Accept: application/vnd.github+json',path],text=True))
def source(path,sha):
    need(path.is_dir() and path.resolve()==path,'Canonical isolated checkout required')
    actual=subprocess.check_output(['git','-C',str(path),'rev-parse','HEAD'],text=True).strip()
    need(actual==sha,'Wrong source checkout')
    need(not subprocess.check_output(['git','-C',str(path),'status','--porcelain','--untracked-files=no'],text=True).strip(),'Tracked source modified')
def verify_proof(p,scratch):
    base='repos/'+REPO+'/actions/'
    run=api(base+'runs/'+str(p['run']))
    need(run['status']=='completed' and run['conclusion']=='success' and run['head_sha']==p['head'] and run['head_branch']=='main' and run['run_attempt']==1,'Exact protected run mismatch')
    need(run['event']==('push' if p['head']==OLD else 'workflow_dispatch'),'Unexpected workflow event')
    if p['workflow'] is not None: need(run['workflow_id']==p['workflow'],'Workflow identity mismatch')
    else: need(run['path']=='.github/workflows/pos-compatibility-fallback-gate.yml','Fallback workflow path mismatch')
    job=api(base+'jobs/'+str(p['job']))
    need(job['run_id']==p['run'] and job['name']==p['name'] and job['status']=='completed' and job['conclusion']=='success','Exact protected job mismatch')
    for name in p['steps']:
        need(sum(s['name']==name and s['conclusion']=='success' for s in job['steps'])==1,'Required protected step missing: '+name)
    artifact=api(base+'artifacts/'+str(p['artifact']))
    need(artifact['workflow_run']['id']==p['run'] and artifact['workflow_run']['head_sha']==p['head'] and artifact['name']==p['artifact_name'] and artifact['expired'] is False and artifact['size_in_bytes']==p['size'] and artifact['digest']=='sha256:'+p['digest'],'Exact artifact metadata mismatch or expired')
    file=scratch/(str(p['artifact'])+'.zip')
    with file.open('xb') as out: subprocess.run(['gh','api','--header','Accept: application/vnd.github+json',base+'artifacts/'+str(p['artifact'])+'/zip'],stdout=out,check=True)
    with file.open('rb') as f: digest=hashlib.file_digest(f,'sha256').hexdigest()
    need(file.stat().st_size==p['size'] and digest==p['digest'],'Exact artifact bytes mismatch')
    return {'runId':p['run'],'jobId':p['job'],'artifactId':p['artifact'],'sha256':digest}
def main():
    need(os.environ.get('GITHUB_ACTIONS')=='true' and os.environ.get('GITHUB_REPOSITORY')==REPO and os.environ.get('GITHUB_REF')=='refs/heads/main','Protected main runner only')
    need(os.environ.get('GITHUB_WORKFLOW_REF')==REPO+'/.github/workflows/pos-stock-expansion-proof.yml@refs/heads/main','Exact reviewed QA workflow required')
    need(os.geteuid()==0,'Approved disposable root-isolated fixture needed; do not escalate or skip')
    # No live filesystem paths or production endpoints: exact child checkouts only under RUNNER_TEMP.
    base=pathlib.Path(os.environ['RUNNER_TEMP']).resolve(strict=True)
    contract=base/'stock-expansion-contract';old=base/'stock-expansion-old';fallback=base/'stock-expansion-fallback'
    source(contract,os.environ['GITHUB_SHA']);source(old,OLD);source(fallback,FALLBACK)
    need(old!=fallback and old!=contract and fallback!=contract,'Distinct source trees required')
    need(os.environ.get('GH_TOKEN'),'Existing read-only Actions token required')
    with tempfile.TemporaryDirectory(prefix='stock-proof-',dir=base) as tmp:
        proofs=[verify_proof(p,pathlib.Path(tmp)) for p in PINS]
        # Dependencies must already have been installed from the exact pinned lockfiles via npm ci.
        # Test executes pinned source trees, not arbitrary bytes from the archived artifacts.
        need((old/'node_modules').is_dir() and (fallback/'node_modules').is_dir(),'Exact checkout dependencies missing')
        env={'PATH':os.environ['PATH'],'HOME':tmp,'TMPDIR':tmp,'QA_OLD_RUNTIME':str(old),'QA_NEW_RUNTIME':str(fallback)}
        for name in ['stock-expand-v1.e2e.mjs','stock-expanded-held-fence.e2e.mjs']:
            subprocess.run(['node',str(contract/'qa'/name)],cwd=contract,env=env,check=True)
        print(json.dumps({'status':'PROTECTED_ISOLATED_SOURCE_QA_PASS','proofs':proofs,'rootFixture':True,'actualNativeBootstrap':False,'actualRuntimeAdmission':False,'actualDeployment':False},sort_keys=True))
if __name__=='__main__': main()
