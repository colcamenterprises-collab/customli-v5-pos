import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {validateStageEvidence} from '../scripts/android-staged-release-contract.mjs';
import {signedUpdateEnvelope} from '../scripts/android-update-manifest.mjs';
import {verifyStagedManifest} from '../android-update-policy.mjs';
const now=Date.parse('2026-12-28T12:00:00Z'),hash=bytes=>createHash('sha256').update(bytes).digest('hex'),bytes=x=>Buffer.from(JSON.stringify(x)),time=offset=>new Date(now+offset).toISOString();
const keys=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),spki=keys.publicKey.export({type:'spki',format:'der'}),fingerprint=hash(spki),cert='a'.repeat(64);
function fixture(environment='test'){
 const packageName=environment==='test'?'io.customli.v5pos.test':'io.customli.v5pos',versionCode=10025,versionName='1.2.13',posCommit='b'.repeat(40),kdsCommit='c'.repeat(40),assetDigest='d'.repeat(64);
 const apkBytes=Buffer.from('synthetic fixture APK bytes only; no real executable');
 const gate={status:'PASS',testedAt:time(-10000),state:{commit:posCommit,source:'e'.repeat(64),builds:{dist:'f'.repeat(64),'test-dist':'1'.repeat(64)}}},releaseGateBytes=bytes(gate);
 const compatible={environment,packageName,versionCode:10024,versionName:'1.2.12',certificateSha256:cert,manifestKeySha256:fingerprint,updateCapable:true,compatibilityEvidenceSha256:'2'.repeat(64)};
 const attestation={schema:'customli-android-apk-attestation-v1',status:'PASS',environment,packageName,versionCode,versionName,minSdkVersion:23,buildType:environment==='test'?'debug':'release',apkSha256:hash(apkBytes),apkSizeBytes:apkBytes.length,certificateSha256:cert,source:{posCommit,kdsCommit,posSourceSha256:gate.state.source,packagedAssetSha256:assetDigest},releaseGateAttestationSha256:hash(releaseGateBytes),workflow:{kind:'protected-'+environment+'-apk',runId:'1001',jobId:'2002',completedAt:time(-5000)},tests:Object.fromEntries(['releaseGate','assetContract','universalShell','shiftCloseHandoff','updatePolicy','apkSignature','apkMetadata','compatibility'].map(k=>[k,'PASS'])),manifestKeySha256:fingerprint,manifestKeyProvenanceId:'fixture-key-record',compatibleFromVersionCodes:[10024],...(environment==='production'?{physicalAcceptanceSha256:'3'.repeat(64)}:{})};
 const apkAttestationBytes=bytes(attestation);
 const authority={schema:'customli-android-publication-authority-v1',environment,protectedSourceVerified:true,approvalStatus:'approved',approvalId:'fixture-approval',approvedAt:time(-1000),expiresAt:time(86400000),...(environment==='production'?{mergedMainVerified:true,physicalAcceptanceSha256:'3'.repeat(64)}:{}),posCommit,kdsCommit,versionCode,versionName,releaseGateAttestationSha256:hash(releaseGateBytes),apkAttestationSha256:hash(apkAttestationBytes),workflowRunId:'1001',workflowJobId:'2002',apkCertificateSha256:cert,otherEnvironmentCertificateSha256:'4'.repeat(64),manifestKey:{environment,publicSpki:spki.toString('base64url'),publicKeySha256:fingerprint,provenanceId:'fixture-key-record',status:'approved'},otherEnvironmentManifestKeySha256:'5'.repeat(64),compatibleClients:[compatible],approvedRollout:{basisPoints:1000,seed:'fixture_wave_1'},manifestGeneration:1,previousEnvelopeSha256:null};
 const inspection={signatureVerified:true,apkSha256:attestation.apkSha256,apkSizeBytes:apkBytes.length,packageName,environment,versionCode,versionName,minSdkVersion:23,buildType:attestation.buildType,certificateSha256:cert,localAssets:true,hasPinnedUpdateKey:true,manifestKeySha256:fingerprint,packagedAssetSha256:assetDigest};
 return {authority,apkBytes,releaseGateBytes,apkAttestationBytes,inspection,now};
}
function patchAttestation(input,patch){const a={...JSON.parse(input.apkAttestationBytes),...patch},apkAttestationBytes=bytes(a);return {...input,apkAttestationBytes,authority:{...input.authority,apkAttestationSha256:hash(apkAttestationBytes)}}}
test('protected exact Test attestation produces immutable unsigned claims accepted by synthetic signer/client, no real APK signing',async()=>{
 const input=fixture(),claims=validateStageEvidence(input);assert.equal(claims.environment,'test');assert.equal(claims.artifactUrl,'https://customli.io/downloads/customli-v5/Customli-V5-Universal-Test-1.2.13.apk');assert.equal(claims.sha256,hash(input.apkBytes));assert.equal(claims.apkAttestationSha256,hash(input.apkAttestationBytes));assert.equal(claims.manifestKeySha256,fingerprint);assert.equal(claims.manifestGeneration,1);
 const runtime={packageName:claims.packageName,environment:'test',versionCode:10024,versionName:'1.2.12',certificateSha256:cert,sdkInt:35};
 const result=await verifyStagedManifest(signedUpdateEnvelope(claims,keys.privateKey),{publicKey:spki.toString('base64url'),runtime,environment:'test',installationId:'fixture-device',now});
 assert.equal(result.release.manifestGeneration,1);
 await assert.rejects(verifyStagedManifest(signedUpdateEnvelope(claims,keys.privateKey),{publicKey:spki.toString('base64url'),runtime,environment:'test',installationId:'fixture-device',minimumManifestGeneration:2,now}),/generation/);
});
test('independent pins, APK facts, provenance, protected checks, compatibility and production isolation fail closed',()=>{
 const input=fixture(),a=input.authority;
 const reject=x=>assert.throws(()=>validateStageEvidence(x),/rejected/);
 reject({...input,apkBytes:Buffer.from('changed')});reject({...input,releaseGateBytes:Buffer.from('{}')});reject({...input,apkAttestationBytes:Buffer.from('{}')});
 for(const patch of [{signatureVerified:false},{versionCode:10024},{packageName:'io.customli.v5pos'},{environment:'production'},{certificateSha256:'6'.repeat(64)},{buildType:'release'},{hasPinnedUpdateKey:false},{localAssets:false},{manifestKeySha256:'6'.repeat(64)},{packagedAssetSha256:'6'.repeat(64)}])reject({...input,inspection:{...input.inspection,...patch}});
 for(const patch of [{approvalStatus:'pending'},{protectedSourceVerified:false},{expiresAt:time(-1)},{posCommit:'7'.repeat(40)},{workflowRunId:'999'},{otherEnvironmentCertificateSha256:cert},{otherEnvironmentManifestKeySha256:fingerprint},{manifestKey:{...a.manifestKey,status:'pending'}},{manifestKey:{...a.manifestKey,provenanceId:'untrusted-record'}},{manifestKey:{...a.manifestKey,environment:'production'}},{manifestKey:{...a.manifestKey,publicKeySha256:'9'.repeat(64)}},{compatibleClients:[{...a.compatibleClients[0],updateCapable:false}]},{compatibleClients:[{...a.compatibleClients[0],manifestKeySha256:'9'.repeat(64)}]},{approvedRollout:{basisPoints:10001,seed:'fixture_wave_1'}},{manifestGeneration:2}])reject({...input,authority:{...a,...patch}});
 reject(patchAttestation(input,{tests:{...JSON.parse(input.apkAttestationBytes).tests,shiftCloseHandoff:'FAIL'}}));
 reject(patchAttestation(input,{compatibleFromVersionCodes:[10023]}));
 reject(patchAttestation(input,{environment:'production'}));
 const prod=fixture('production');assert.equal(validateStageEvidence(prod).environment,'production');
 reject({...prod,authority:{...prod.authority,physicalAcceptanceSha256:null}});reject({...prod,authority:{...prod.authority,mergedMainVerified:false}});
 reject({...prod,inspection:{...prod.inspection,buildType:'debug'}});
});
test('signed prior pin and manifest generation protect rollout waves; immutable same version and rollback rejection',()=>{
 const input=fixture(),first=validateStageEvidence(input),envelope=bytes(signedUpdateEnvelope(first,keys.privateKey));
 const next={...input,previousEnvelopeBytes:envelope,authority:{...input.authority,previousEnvelopeSha256:hash(envelope),manifestGeneration:2,approvedRollout:{seed:first.rollout.seed,basisPoints:0}}};
 const paused=validateStageEvidence(next);assert.equal(paused.versionCode,first.versionCode);assert.equal(paused.manifestGeneration,2);assert.equal(paused.rollout.basisPoints,0);assert.equal(paused.sha256,first.sha256);
 assert.throws(()=>validateStageEvidence({...next,authority:{...next.authority,manifestGeneration:1}}),/generation/);
 assert.throws(()=>validateStageEvidence({...next,authority:{...next.authority,approvedRollout:{seed:'different_wave',basisPoints:10000}}}),/immutable/);
 assert.throws(()=>validateStageEvidence({...next,previousEnvelopeBytes:Buffer.from('{}')}),/pin mismatch/);
 const tampered={...JSON.parse(envelope),signature:'A'.repeat(86)},tamperedBytes=bytes(tampered);
 assert.throws(()=>validateStageEvidence({...next,previousEnvelopeBytes:tamperedBytes,authority:{...next.authority,previousEnvelopeSha256:hash(tamperedBytes)}}),/signature/);
 const future={...first,versionCode:10026,versionName:'1.2.14'},futureEnvelope=bytes(signedUpdateEnvelope(future,keys.privateKey));
 assert.throws(()=>validateStageEvidence({...next,previousEnvelopeBytes:futureEnvelope,authority:{...next.authority,previousEnvelopeSha256:hash(futureEnvelope)}}),/downgrade/);
 const altered={...first,sha256:'9'.repeat(64)},alteredEnvelope=bytes(signedUpdateEnvelope(altered,keys.privateKey));
 assert.throws(()=>validateStageEvidence({...next,previousEnvelopeBytes:alteredEnvelope,authority:{...next.authority,previousEnvelopeSha256:hash(alteredEnvelope)}}),/immutable/);
});
