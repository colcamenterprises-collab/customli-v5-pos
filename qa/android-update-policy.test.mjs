import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {artifactUrl,manifestUrl,verifyStagedManifest,updateDisposition} from '../android-update-policy.mjs';
import {signedUpdateEnvelope} from '../scripts/android-update-manifest.mjs';

const now=Date.parse('2026-12-28T12:00:00Z'),cert='a'.repeat(64),{privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'}),pinned=publicKey.export({format:'der',type:'spki'}).toString('base64url');
const runtime={packageName:'io.customli.v5pos',environment:'production',versionCode:10022,versionName:'1.2.10',certificateSha256:cert,sdkInt:35};
const release={schema:1,manifestGeneration:1,manifestKeySha256:createHash('sha256').update(Buffer.from(pinned,'base64url')).digest('hex'),apkAttestationSha256:'e'.repeat(64),sourceCommit:'c'.repeat(40),releaseAttestationSha256:'d'.repeat(64),environment:'production',packageName:runtime.packageName,certificateSha256:cert,versionCode:10024,versionName:'1.2.12',minSdkVersion:23,modes:['POS','KDS','CDS'],compatibleFromVersionCodes:[10022,10023],artifactUrl:artifactUrl('production','1.2.12'),sha256:'b'.repeat(64),sizeBytes:4500000,publishedAt:new Date(now-60000).toISOString(),expiresAt:new Date(now+86400000).toISOString(),rollout:{seed:'wave_seed_1',basisPoints:10000}};
const context={publicKey:pinned,runtime,environment:'production',installationId:'fixture-device-installation',now};
const check=(claims=release,overrides={})=>verifyStagedManifest(signedUpdateEnvelope(claims,privateKey),{...context,...overrides});
test('signed production release available only to exact installed package, certificate, compatibility and cohort',async()=>{
 const verified=await check();assert.equal(verified.eligible,true);assert.deepEqual(verified.release,release);
 assert.equal((await check({...release,rollout:{...release.rollout,basisPoints:0}})).eligible,false);
 const partial={...release,rollout:{...release.rollout,basisPoints:5000}};
 const decisions=await Promise.all(Array.from({length:30},(_,i)=>check(partial,{installationId:'fixture-device-'+i})));
 assert(decisions.some(x=>x.eligible)&&decisions.some(x=>!x.eligible));
 assert.equal((await check(partial,{installationId:'fixture-device-3'})).eligible,decisions[3].eligible);
 assert.equal(manifestUrl('production'),'https://customli.io/downloads/customli-v5/staged-update-production.json');
 assert.equal(manifestUrl('test'),'https://customli.io/downloads/customli-v5/staged-update-test.json');
});
test('tampered signature, payload, wrong key, wrong scope, rollback, expired and mutable artifact reject',async()=>{
 const envelope=signedUpdateEnvelope(release,privateKey);
 const tampered={...envelope,payload:Buffer.from(JSON.stringify({...release,sizeBytes:1})).toString('base64url')};
 await assert.rejects(verifyStagedManifest(tampered,context),/signature/);
 const other=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey.export({format:'der',type:'spki'}).toString('base64url');
 await assert.rejects(verifyStagedManifest(envelope,{...context,publicKey:other}),/signature/);
 await assert.rejects(verifyStagedManifest(envelope,{...context,publicKey:''}),/not configured/);
 await assert.rejects(verifyStagedManifest(envelope,{...context,installationId:''}),/not configured/);
 for(const patch of [{environment:'test'},{packageName:'io.customli.v5pos.test'},{certificateSha256:'c'.repeat(64)},{versionCode:10022},{versionName:'1.1.99'},{compatibleFromVersionCodes:[10023]},{minSdkVersion:36},{modes:['POS','KDS']},{artifactUrl:'https://customli.io/downloads/customli-v5/Customli-V5-Universal-Latest.apk'},{artifactUrl:'https://evil.invalid/Customli-V5-Universal-1.2.12.apk'},{sourceCommit:'x'},{releaseAttestationSha256:'x'},{apkAttestationSha256:'x'},{manifestKeySha256:'f'.repeat(64)},{manifestGeneration:0},{sha256:'x'},{sizeBytes:0},{publishedAt:new Date(now+120000).toISOString()},{expiresAt:new Date(now-1).toISOString()},{rollout:{seed:'wave_seed_1',basisPoints:10001}}])await assert.rejects(check({...release,...patch}),/Update|update/);
 const testRuntime={...runtime,packageName:'io.customli.v5pos.test',environment:'test',certificateSha256:'d'.repeat(64)};
 await assert.rejects(check(release,{runtime:testRuntime,environment:'test'}),/mismatch/);
 const testRelease={...release,environment:'test',packageName:testRuntime.packageName,certificateSha256:testRuntime.certificateSha256,artifactUrl:artifactUrl('test','1.2.12')};
 assert.equal((await check(testRelease,{runtime:testRuntime,environment:'test'})).eligible,true);
 await assert.rejects(check(testRelease),/mismatch/);
});
test('device readiness fails closed for every individual service, queue and stale-state blocker',()=>{
 const fields=['activeCart','paymentPending','offlineQueuePending','recoveryPending','kdsActiveTickets','kdsPendingActions','cdsActiveOrder','printPending','drawerPending'];
 const state={observedAt:now,mode:'POS',operating:false,networkHealthy:true,ownerApprovedLocalWindow:true,coverageConfirmed:true,...Object.fromEntries(fields.map(x=>[x,false]))};
 assert.equal(updateDisposition(release,state,now).status,'ready_for_owner_confirmation');
 for(const field of fields){
  assert(updateDisposition(release,{...state,[field]:true},now).holds.includes(field));
  assert(updateDisposition(release,{...state,[field]:undefined},now).holds.includes(field));
 }
 for(const mode of ['POS','KDS','CDS'])assert(updateDisposition(release,{...state,mode,operating:true},now).holds.includes('mode_in_service'));
 for(const field of ['networkHealthy','ownerApprovedLocalWindow','coverageConfirmed'])assert.equal(updateDisposition(release,{...state,[field]:false},now).status,'hold');
 assert.equal(updateDisposition(release,{...state,observedAt:now-5001},now).status,'hold');
 assert.equal(updateDisposition(release,{...state,observedAt:now+1},now).status,'hold');
 assert.equal(updateDisposition(release,{mode:'POS',operating:false},now).status,'hold');
 assert.equal(updateDisposition(release,state,Date.parse(release.expiresAt)).status,'hold');
 assert.equal(updateDisposition(null,state,now).status,'unavailable');
});
