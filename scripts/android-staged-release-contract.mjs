// Pure protected publication contract. This module never signs, publishes or installs.
// The authority object must come from a separately verified, protected controller.
import {createHash,createPublicKey,verify} from 'node:crypto';
import {artifactUrl} from '../android-update-policy.mjs';
const SHA=/^[a-f0-9]{64}$/,COMMIT=/^[a-f0-9]{40}$/,VER=/^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const PKG={production:'io.customli.v5pos',test:'io.customli.v5pos.test'};
const CHECKS=['releaseGate','assetContract','universalShell','shiftCloseHandoff','updatePolicy','apkSignature','apkMetadata','compatibility'];
const bad=message=>{throw Error('Staged Android release rejected: '+message)};
const need=(condition,message)=>{if(!condition)bad(message)};
const hash=buffer=>createHash('sha256').update(buffer).digest('hex');
const integer=(value,min,max)=>Number.isSafeInteger(value)&&value>=min&&value<=max;
const finiteTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const exactList=(a,b)=>Array.isArray(a)&&Array.isArray(b)&&a.length===b.length&&new Set(a).size===a.length&&a.every(x=>b.includes(x));
const versionOrder=(a,b)=>{need(VER.test(a||'')&&VER.test(b||''),'invalid version name');const x=a.split('.').map(Number),y=b.split('.').map(Number);for(let i=0;i<3;i++)if(x[i]!==y[i])return Math.sign(x[i]-y[i]);return 0};
function jsonBytes(bytes,limit,label){
 need(Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=limit,label+' bytes missing or oversized');
 try{return JSON.parse(bytes.toString('utf8'))}catch{bad(label+' is invalid JSON')}
}
function publicKey(key){
 need(key&&typeof key.publicSpki==='string'&&/^[A-Za-z0-9_-]{40,1024}$/.test(key.publicSpki),'manifest public key missing');
 const bytes=Buffer.from(key.publicSpki,'base64url');need(bytes.toString('base64url')===key.publicSpki,'manifest public key encoding');
 let parsed;try{parsed=createPublicKey({key:bytes,format:'der',type:'spki'})}catch{bad('manifest public key invalid')}
 need(parsed.asymmetricKeyType==='ec'&&['prime256v1','P-256'].includes(parsed.asymmetricKeyDetails?.namedCurve),'manifest public key must be P-256');
 need(SHA.test(key.publicKeySha256||'')&&hash(bytes)===key.publicKeySha256,'manifest key fingerprint mismatch');
 need(key.status==='approved'&&typeof key.provenanceId==='string'&&/^[A-Za-z0-9._:-]{6,120}$/.test(key.provenanceId),'manifest key provenance not approved');
 return parsed;
}
function priorClaims(previousEnvelopeBytes,authority,key){
 if(authority.previousEnvelopeSha256===null){need(previousEnvelopeBytes==null,'unexpected previous manifest');return null}
 need(SHA.test(authority.previousEnvelopeSha256||'')&&Buffer.isBuffer(previousEnvelopeBytes)&&hash(previousEnvelopeBytes)===authority.previousEnvelopeSha256,'previous signed manifest pin mismatch');
 const envelope=jsonBytes(previousEnvelopeBytes,32768,'prior manifest');
 need(envelope.algorithm==='ES256'&&typeof envelope.payload==='string'&&/^[A-Za-z0-9_-]+$/.test(envelope.payload)&&typeof envelope.signature==='string'&&/^[A-Za-z0-9_-]+$/.test(envelope.signature),'prior manifest encoding');
 const payload=Buffer.from(envelope.payload,'base64url'),signature=Buffer.from(envelope.signature,'base64url');
 need(signature.length===64&&verify('sha256',payload,{key,dsaEncoding:'ieee-p1363'},signature),'prior manifest signature invalid');
 const existing=jsonBytes(payload,12000,'prior manifest claims');
 need(existing.schema===1&&existing.environment===authority.environment&&existing.packageName===PKG[authority.environment]&&existing.certificateSha256===authority.apkCertificateSha256&&existing.manifestKeySha256===authority.manifestKey.publicKeySha256,'prior manifest scope mismatch');
 need(integer(existing.manifestGeneration,1,Number.MAX_SAFE_INTEGER)&&integer(existing.versionCode,1,2100000000)&&VER.test(existing.versionName||'')&&SHA.test(existing.sha256||''),'prior manifest invalid release identity');
 return existing;
}
export function validateStageEvidence({authority,apkBytes,releaseGateBytes,apkAttestationBytes,inspection,previousEnvelopeBytes=null,now=Date.now()}){
 need(authority&&Object.hasOwn(PKG,authority.environment)&&authority.schema==='customli-android-publication-authority-v1','protected authority/environment missing');
 const env=authority.environment;
 need(authority.protectedSourceVerified===true&&authority.approvalStatus==='approved'&&typeof authority.approvalId==='string'&&/^[A-Za-z0-9._:-]{6,120}$/.test(authority.approvalId),'protected release approval missing');
 need(finiteTime(authority.approvedAt)&&finiteTime(authority.expiresAt)&&Date.parse(authority.approvedAt)<=now&&Date.parse(authority.expiresAt)>now&&Date.parse(authority.expiresAt)-now<=30*86400000,'release approval expired or invalid');
 if(env==='production')need(authority.mergedMainVerified===true&&SHA.test(authority.physicalAcceptanceSha256||''),'production merge and physical acceptance proof required');
 need(COMMIT.test(authority.posCommit||'')&&COMMIT.test(authority.kdsCommit||'')&&SHA.test(authority.releaseGateAttestationSha256||'')&&SHA.test(authority.apkAttestationSha256||''),'exact source/attestation pins required');
 need(SHA.test(authority.apkCertificateSha256||'')&&SHA.test(authority.otherEnvironmentCertificateSha256||'')&&authority.apkCertificateSha256!==authority.otherEnvironmentCertificateSha256,'Test and production certificate scope must remain separate');
 const key=publicKey(authority.manifestKey);
 need(authority.manifestKey.environment===env&&SHA.test(authority.otherEnvironmentManifestKeySha256||'')&&authority.otherEnvironmentManifestKeySha256!==authority.manifestKey.publicKeySha256,'separate environment manifest key provenance required');
 need(Buffer.isBuffer(apkBytes)&&apkBytes.length>0&&apkBytes.length<=512*1024*1024,'APK bytes missing or oversized');
 need(Buffer.isBuffer(releaseGateBytes)&&hash(releaseGateBytes)===authority.releaseGateAttestationSha256,'POS release attestation pin mismatch');
 const gate=jsonBytes(releaseGateBytes,1024*1024,'POS release attestation');
 need(gate.status==='PASS'&&gate.state?.commit===authority.posCommit&&SHA.test(gate.state?.source||'')&&SHA.test(gate.state?.builds?.dist||'')&&SHA.test(gate.state?.builds?.['test-dist']||'')&&finiteTime(gate.testedAt)&&Date.parse(gate.testedAt)<=now,'POS exact-source release gate missing');
 need(Buffer.isBuffer(apkAttestationBytes)&&hash(apkAttestationBytes)===authority.apkAttestationSha256,'Android APK attestation pin mismatch');
 const a=jsonBytes(apkAttestationBytes,1024*1024,'Android APK attestation');
 need(a.schema==='customli-android-apk-attestation-v1'&&a.status==='PASS'&&a.environment===env&&a.packageName===PKG[env],'Android gate package/environment mismatch');
 need(a.source?.posCommit===authority.posCommit&&a.source?.kdsCommit===authority.kdsCommit&&a.source?.posSourceSha256===gate.state.source&&SHA.test(a.source?.packagedAssetSha256||'')&&a.releaseGateAttestationSha256===authority.releaseGateAttestationSha256,'Android source/gate binding mismatch');
 need(a.workflow?.kind==='protected-'+env+'-apk'&&typeof a.workflow?.runId==='string'&&/^\d{1,30}$/.test(a.workflow.runId)&&a.workflow.runId===authority.workflowRunId&&typeof a.workflow?.jobId==='string'&&/^\d{1,30}$/.test(a.workflow.jobId)&&a.workflow.jobId===authority.workflowJobId,'Android workflow execution pin mismatch');
 need(finiteTime(a.workflow.completedAt)&&Date.parse(a.workflow.completedAt)>=Date.parse(gate.testedAt)&&Date.parse(a.workflow.completedAt)<=now&&Date.parse(authority.approvedAt)>=Date.parse(a.workflow.completedAt)&&CHECKS.every(check=>a.tests?.[check]==='PASS'),'Android protected acceptance checks missing');
 if(env==='production')need(a.buildType==='release'&&a.physicalAcceptanceSha256===authority.physicalAcceptanceSha256,'production APK/physical acceptance mismatch');
 else need(['debug','release'].includes(a.buildType),'unsupported Test build type');
 need(integer(a.versionCode,1,2100000000)&&VER.test(a.versionName||'')&&integer(a.minSdkVersion,23,100)&&a.versionCode===authority.versionCode&&a.versionName===authority.versionName,'approved version mismatch');
 need(a.apkSha256===hash(apkBytes)&&a.apkSizeBytes===apkBytes.length&&a.certificateSha256===authority.apkCertificateSha256,'APK byte/certificate mismatch');
 need(a.manifestKeySha256===authority.manifestKey.publicKeySha256&&a.manifestKeyProvenanceId===authority.manifestKey.provenanceId,'APK manifest key provenance mismatch');
 // The inspector result must be produced from these exact bytes by the actual trusted APK inspector.
 need(inspection?.signatureVerified===true&&inspection.apkSha256===a.apkSha256&&inspection.apkSizeBytes===a.apkSizeBytes&&inspection.packageName===a.packageName&&inspection.environment===env&&inspection.versionCode===a.versionCode&&inspection.versionName===a.versionName&&inspection.minSdkVersion===a.minSdkVersion&&inspection.buildType===a.buildType&&inspection.certificateSha256===a.certificateSha256,'independent APK inspection mismatch');
 need(inspection.localAssets===true&&inspection.hasPinnedUpdateKey===true&&inspection.manifestKeySha256===a.manifestKeySha256&&inspection.packagedAssetSha256===a.source.packagedAssetSha256,'APK local assets or exact pinned update key not verified');
 need(Array.isArray(authority.compatibleClients)&&authority.compatibleClients.length>0&&authority.compatibleClients.length<=100,'explicit compatible prior APKs required');
 const priorCodes=authority.compatibleClients.map(c=>{
  need(c?.environment===env&&c.packageName===a.packageName&&c.certificateSha256===a.certificateSha256&&c.manifestKeySha256===a.manifestKeySha256&&c.updateCapable===true&&SHA.test(c.compatibilityEvidenceSha256||'')&&integer(c.versionCode,1,a.versionCode-1)&&versionOrder(a.versionName,c.versionName)>0,'compatible installed APK/key proof missing');
  return c.versionCode;
 });
 need(exactList(priorCodes,a.compatibleFromVersionCodes),'Android tested compatibility does not equal approved set');
 const rollout=authority.approvedRollout;
 need(integer(rollout?.basisPoints,0,10000)&&typeof rollout?.seed==='string'&&/^[A-Za-z0-9_-]{8,80}$/.test(rollout.seed)&&integer(authority.manifestGeneration,1,Number.MAX_SAFE_INTEGER),'approved rollout/generation invalid');
 const previous=priorClaims(previousEnvelopeBytes,authority,key);
 if(previous){
  need(authority.manifestGeneration>previous.manifestGeneration,'manifest generation must advance');
  need(a.versionCode>=previous.versionCode&&versionOrder(a.versionName,previous.versionName)>=0,'Android downgrade forbidden');
  if(a.versionCode===previous.versionCode){
   need(a.versionName===previous.versionName&&a.apkSha256===previous.sha256&&a.apkSizeBytes===previous.sizeBytes&&authority.posCommit===previous.sourceCommit&&authority.releaseGateAttestationSha256===previous.releaseAttestationSha256&&authority.apkAttestationSha256===previous.apkAttestationSha256&&rollout.seed===previous.rollout?.seed&&exactList(priorCodes,previous.compatibleFromVersionCodes),'immutable APK release cannot be replaced');
  }else need(versionOrder(a.versionName,previous.versionName)>0,'version name must advance with versionCode');
 }else need(authority.manifestGeneration===1,'initial manifest generation must be one');
 return Object.freeze({schema:1,environment:env,packageName:a.packageName,versionCode:a.versionCode,versionName:a.versionName,minSdkVersion:a.minSdkVersion,modes:['POS','KDS','CDS'],compatibleFromVersionCodes:priorCodes.sort((x,y)=>x-y),sourceCommit:authority.posCommit,releaseAttestationSha256:authority.releaseGateAttestationSha256,apkAttestationSha256:authority.apkAttestationSha256,manifestKeySha256:authority.manifestKey.publicKeySha256,manifestGeneration:authority.manifestGeneration,certificateSha256:a.certificateSha256,sha256:a.apkSha256,sizeBytes:a.apkSizeBytes,artifactUrl:artifactUrl(env,a.versionName),publishedAt:new Date(now).toISOString(),expiresAt:authority.expiresAt,rollout:{seed:rollout.seed,basisPoints:rollout.basisPoints}});
}
