// Fixed read-only APK inspector; no key loading, signing, publication or installation.
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash,createPublicKey} from 'node:crypto';
import {validateStageEvidence} from './android-staged-release-contract.mjs';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const assert=(ok,message)=>{if(!ok)throw Error('APK inspection rejected: '+message)};
const assetScript=String.raw`
import hashlib,json,re,sys,zipfile
apk,public_key=sys.argv[1:]
with zipfile.ZipFile(apk) as z:
 names=z.namelist()
 if len(names)!=len(set(names)): raise ValueError('duplicate APK archive entries')
 info={i.filename:i for i in z.infolist()}
 files=sorted(n for n in names if not n.endswith('/') and (n.startswith('assets/public/') or n in ('assets/capacitor.config.json','assets/customli-environment.txt','assets/capacitor.plugins.json')))
 if len(files)>10000 or sum(info[n].file_size for n in files)>512*1024*1024 or any(info[n].file_size>32*1024*1024 for n in files): raise ValueError('APK asset bounds exceeded')
 if any(n.startswith('/') or '..' in n.split('/') or '\\' in n for n in files): raise ValueError('invalid asset name')
 h=hashlib.sha256()
 for n in files:
  h.update(n.encode()+b'\0');h.update(z.read(n));h.update(b'\0')
 required=['assets/public/index.html','assets/public/pos/index.html','assets/public/kds/index.html','assets/public/kds/app.js','assets/public/kds/styles.css','assets/capacitor.config.json','assets/customli-environment.txt']
 local=all(n in info for n in required)
 env=None;package=None;contains=False
 if local:
  env=z.read('assets/customli-environment.txt').decode().strip()
  config=json.loads(z.read('assets/capacitor.config.json'))
  package=config.get('appId')
  local=(env in ('test','production') and config.get('server',{}).get('url') is None and config.get('server',{}).get('hostname')=='localhost' and config.get('server',{}).get('cleartext') is False and config.get('android',{}).get('allowMixedContent') is False)
  html=z.read('assets/public/index.html').decode()
  entries=re.findall(r'<script[^>]+src=["\'](?:\./)?(assets/[^"\']+\.js)["\']',html)
  contains=bool(entries) and any(('assets/public/'+e in info) and public_key in z.read('assets/public/'+e).decode() and 'staged-update-' in z.read('assets/public/'+e).decode() for e in entries)
 print(json.dumps({'environment':env,'assetsPackageName':package,'localAssets':local,'hasPinnedUpdateKey':contains,'packagedAssetSha256':h.hexdigest()}))
`;
export function inspectAndroidArtifact(apkBytes,publicSpki,{aapt='/opt/android-sdk/build-tools/35.0.0/aapt',apksigner='/opt/android-sdk/build-tools/35.0.0/apksigner',python='/usr/bin/python3'}={}){
 assert(Buffer.isBuffer(apkBytes)&&apkBytes.length>0&&apkBytes.length<=512*1024*1024,'APK bytes missing or oversized');
 assert(typeof publicSpki==='string'&&/^[A-Za-z0-9_-]{40,1024}$/.test(publicSpki),'public manifest key unavailable');
 const keyBytes=Buffer.from(publicSpki,'base64url'),key=createPublicKey({key:keyBytes,format:'der',type:'spki'});assert(key.asymmetricKeyType==='ec'&&['prime256v1','P-256'].includes(key.asymmetricKeyDetails?.namedCurve),'manifest key is not P-256');
 const dir=mkdtempSync(path.join(tmpdir(),'customli-apk-inspect-'));
 try{
  const apk=path.join(dir,'candidate.apk');writeFileSync(apk,apkBytes,{mode:0o400,flag:'wx'});
  // Verify and inspect an isolated byte-identical snapshot, not a mutable source pathname.
  const signature=execFileSync(apksigner,['verify','--print-certs',apk],{encoding:'utf8',maxBuffer:1024*1024,timeout:60000});
  const signers=Array.from(signature.matchAll(/^Signer #(\d+) certificate SHA-256 digest: ([a-fA-F0-9]{64})$/gm));
  assert(signers.length===1&&signers[0][1]==='1','single signing certificate required');
  const manifest=execFileSync(aapt,['dump','badging',apk],{encoding:'utf8',maxBuffer:4*1024*1024,timeout:60000});
  const packageInfo=manifest.match(/^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m),sdk=manifest.match(/^sdkVersion:'(\d+)'/m);
  assert(packageInfo&&sdk,'package version/SDK metadata missing');
  const assets=JSON.parse(execFileSync(python,['-c',assetScript,apk,publicSpki],{encoding:'utf8',maxBuffer:1024*1024,timeout:60000}));
  return Object.freeze({signatureVerified:true,apkSha256:hash(apkBytes),apkSizeBytes:apkBytes.length,packageName:packageInfo[1],versionCode:Number(packageInfo[2]),versionName:packageInfo[3],minSdkVersion:Number(sdk[1]),buildType:/^application-debuggable$/m.test(manifest)?'debug':'release',certificateSha256:signers[0][2].toLowerCase(),manifestKeySha256:hash(keyBytes),environment:assets.environment,localAssets:assets.localAssets&&assets.assetsPackageName===packageInfo[1],hasPinnedUpdateKey:assets.hasPinnedUpdateKey,packagedAssetSha256:assets.packagedAssetSha256});
 }finally{rmSync(dir,{recursive:true,force:true})}
}

// Normal production integration must use this wrapper, never caller-supplied inspection facts.
export function validateInspectedAndroidStage(input,tools){
 const inspection=inspectAndroidArtifact(input.apkBytes,input.authority?.manifestKey?.publicSpki,tools);
 return validateStageEvidence({...input,inspection});
}
