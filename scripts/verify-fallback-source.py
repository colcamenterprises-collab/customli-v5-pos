#!/usr/bin/env python3
"""Trusted fallback-only source/provenance check. No standard status, deployment, or release publication."""
import argparse, hashlib, json, os, pathlib, re, subprocess, tarfile, urllib.request
REPO='colcamenterprises-collab/customli-v5-pos'
CANDIDATE='b662aa67d97dfe45d04d8d7ed23ad9811230d861'
FALLBACK='efe7ac6355f71e700003ecefffec9e05dc8af336'
FALLBACK_TREE='097735333ca468f148b8ed2fd77cede5d8f64547'
CANDIDATE_RUN=52513731958
CANDIDATE_WORKFLOW=402497180
RELEASE_FILES={'pos-test-release.tar.gz':'04661da95348b4775a34d08931a8996a1efe195142217ed70a4aa070b736a3e8','pos-release-manifest.json':'f8c39c785276ed7f12bee763362df6e0c2b92a4f21309abdfb2387afac9d256f','pos-release.sha256':'60808d8e62da4d00e9e5c4459267c7331511875f067da91e8f56cfe10abdcd50'}
STANDARD={'scripts/release-gate.py':'8256eafaaed73cfbc2e7ead0d28de7851798824c','.github/workflows/pos-release-gate.yml':'4ca3844b81f5259dc7bab53b473f2fbc1afb8fdf','scripts/publish-release-check.py':'c7ff1af324e330653c5e8092665a272e6bc6f224'}
FALLBACK_PINS={'daily-form-visibility.mjs':'fa8b2b22274ed1864d594b4a35a0a8e6b5544f10','native-purchasing-shortlist.mjs':'abcba036291a9b22f3a37db5c1376fa5f016583f','prospective-cost-revision.mjs':'decfa678cce95ab760e66367ecd50cda64cb2cdb'}
def need(ok,msg):
 if not ok:raise SystemExit('BLOCKED fallback proof: '+msg)
def git(root,*args):return subprocess.check_output(['git','-C',str(root),*args],text=True).strip()
def digest(path):
 with open(path,'rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def blob(path):
 b=path.read_bytes();return hashlib.sha1(('blob '+str(len(b))+'\0').encode()+b).hexdigest()
def source(root,commit):
 need(git(root,'rev-parse','HEAD')==commit,'exact checkout commit differs')
 need(not git(root,'status','--porcelain','--untracked-files=all'),'checkout not clean')
 for path,pin in STANDARD.items():need(blob(root/path)==pin,'normal gate changed: '+path)
 return git(root,'rev-parse','HEAD^{tree}')
def api(path):
 token=os.environ.get('GH_TOKEN');need(bool(token),'GitHub read token missing')
 req=urllib.request.Request('https://api.github.com/repos/'+REPO+path,headers={'Authorization':'Bearer '+token,'Accept':'application/vnd.github+json','User-Agent':'customli-fallback-proof'})
 with urllib.request.urlopen(req,timeout=30) as response:return json.load(response)
def main():
 p=argparse.ArgumentParser();p.add_argument('--candidate',required=True,type=pathlib.Path);p.add_argument('--fallback',required=True,type=pathlib.Path);p.add_argument('--contract',required=True,type=pathlib.Path);p.add_argument('--output',required=True,type=pathlib.Path);p.add_argument('--assets-dir',required=True,type=pathlib.Path);a=p.parse_args()
 candidate_tree=source(a.candidate,CANDIDATE);need(source(a.fallback,FALLBACK)==FALLBACK_TREE,'fallback tree changed')
 need(git(a.fallback,'rev-parse','HEAD^')==CANDIDATE and git(a.fallback,'show','-s','--format=%P','HEAD')==CANDIDATE,'fallback sole direct parent differs')
 for file,pin in FALLBACK_PINS.items():need(blob(a.fallback/file)==pin,'fallback runtime blob differs: '+file)
 contract=git(a.contract,'rev-parse','HEAD');need(re.fullmatch('[a-f0-9]{40}',contract),'trusted contract source identity')
 need(os.environ.get('GITHUB_REF')=='refs/heads/main' and os.environ.get('GITHUB_SHA')==contract and os.environ.get('GITHUB_REPOSITORY')==REPO and os.environ.get('GITHUB_EVENT_NAME')=='workflow_dispatch','trusted protected-main manual workflow identity required')
 need(not git(a.contract,'status','--porcelain','--untracked-files=all'),'trusted contract checkout not clean')
 run=api('/actions/runs/'+str(CANDIDATE_RUN))
 need(run.get('id')==CANDIDATE_RUN and run.get('workflow_id')==CANDIDATE_WORKFLOW and run.get('event')=='push' and run.get('head_branch')=='main' and run.get('head_sha')==CANDIDATE and run.get('status')=='completed' and run.get('conclusion')=='success' and run.get('head_repository',{}).get('full_name')==REPO and run.get('path') in ('.github/workflows/pos-release-gate.yml','.github/workflows/pos-release-gate.yml@refs/heads/main'),'original protected candidate run differs')
 jobs=api('/actions/runs/'+str(CANDIDATE_RUN)+'/attempts/'+str(run['run_attempt'])+'/jobs?per_page=100')
 need(jobs.get('total_count')==1 and len(jobs.get('jobs',[]))==1,'exact original candidate job inventory differs')
 job=jobs['jobs'][0];need(job.get('name')=='POS release gate' and job.get('status')=='completed' and job.get('conclusion')=='success','actual original candidate protected job did not succeed')
 steps=job.get('steps',[]);need(isinstance(steps,list) and len(steps)>0 and all(x.get('status')=='completed' and x.get('conclusion')=='success' for x in steps),'original candidate required job steps not all successful')
 names={x.get('name') for x in steps};need({'Run npm run release:gate','Assemble runtime artifact from the exact tested commit','Run python3 scripts/publish-release-check.py'}<=names,'original candidate protected test/assembly/status steps absent')
 tag='v5-pos-'+CANDIDATE;release=api('/releases/tags/'+tag)
 need(release.get('tag_name')==tag and not release.get('draft') and not release.get('prerelease'),'candidate protected release identity differs')
 assets={x['name']:x for x in release.get('assets',[])};need(len(assets)==len(release.get('assets',[])) and set(assets)==set(RELEASE_FILES),'candidate artifact inventory differs')
 a.assets_dir.mkdir(parents=True,exist_ok=False)
 for name,pin in RELEASE_FILES.items():
  url='https://github.com/'+REPO+'/releases/download/'+tag+'/'+name
  need(assets[name].get('browser_download_url')==url,'unexpected exact candidate asset URL')
  dest=a.assets_dir/name
  with urllib.request.urlopen(urllib.request.Request(url,headers={'User-Agent':'customli-fallback-proof'}),timeout=120) as response, dest.open('xb') as out:
   need(response.geturl().startswith('https://'),'non-HTTPS artifact redirect')
   size=0
   while chunk:=response.read(1024*1024):
    size+=len(chunk);need(size<=512*1024*1024,'candidate artifact exceeds bound');out.write(chunk)
  need(digest(dest)==pin,'candidate asset digest differs: '+name)
 subprocess.run(['sha256sum','-c','pos-release.sha256'],cwd=a.assets_dir,check=True)
 with tarfile.open(a.assets_dir/'pos-test-release.tar.gz','r:gz') as archive:
  markers=[m for m in archive.getmembers() if m.name=='CUSTOMLI_V5_SOURCE_COMMIT'];need(len(markers)==1 and markers[0].isfile() and markers[0].size<=128,'exact candidate artifact source marker absent')
  need(archive.extractfile(markers[0]).read().decode('ascii').strip()==CANDIDATE,'candidate archive source marker differs')
 manifest=json.loads((a.assets_dir/'pos-release-manifest.json').read_text())
 need(manifest.get('repository')==REPO and manifest.get('source_commit')==CANDIDATE and manifest.get('workflow')=='POS release gate' and manifest.get('workflow_run_id')==CANDIDATE_RUN,'candidate manifest provenance differs')
 proof={'schema':'customli-pos-fallback-candidate-proof-v1','candidateCommit':CANDIDATE,'candidateTree':candidate_tree,'candidateWorkflowId':CANDIDATE_WORKFLOW,'candidateRunId':CANDIDATE_RUN,'candidateRunAttempt':run.get('run_attempt'),'candidateJobId':job.get('id'),'candidateJobName':job.get('name'),'candidateJobSteps':[{'name':x.get('name'),'conclusion':x.get('conclusion')} for x in steps],'candidateReleaseTag':tag,'candidateAssets':RELEASE_FILES,'fallbackCommit':FALLBACK,'fallbackTree':FALLBACK_TREE,'contractCommit':contract,'contractWorkflowSha256':digest(a.contract/'.github/workflows/pos-compatibility-fallback-gate.yml'),'standardGatePins':STANDARD,'fallbackRuntimePins':FALLBACK_PINS}
 need(type(proof['candidateRunAttempt']) is int and proof['candidateRunAttempt']>0,'candidate run attempt missing')
 with a.output.open('x') as out:json.dump(proof,out,sort_keys=True,separators=(',',':'));out.write('\n')
 print('Exact protected candidate source and artifact proof verified; no fallback admission granted.')
if __name__=='__main__':main()
