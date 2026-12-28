// Read-only diagnostic of an explicitly supplied existing APK. Does not create
// attestation, sign, install or authorize distribution. Use only an authorized APK.
import {readFileSync} from 'node:fs';
import {generateKeyPairSync} from 'node:crypto';
import {inspectAndroidArtifact,validateInspectedAndroidStage} from '../scripts/android-apk-inspector.mjs';
import assert from 'node:assert/strict';
const file=process.argv[2];if(!file)throw Error('Specify an authorized existing APK');
const apkBytes=readFileSync(file),publicSpki=generateKeyPairSync('ec',{namedCurve:'prime256v1'}).publicKey.export({type:'spki',format:'der'}).toString('base64url');
const facts=inspectAndroidArtifact(apkBytes,publicSpki); // synthetic key, never an actual signing secret
assert.equal(facts.signatureVerified,true);assert.equal(facts.packageName,'io.customli.v5pos.test');assert.equal(facts.environment,'test');assert.equal(facts.hasPinnedUpdateKey,false);
assert.throws(()=>validateInspectedAndroidStage({authority:{manifestKey:{publicSpki}},apkBytes}),/protected authority/);
console.log(JSON.stringify({packageName:facts.packageName,versionName:facts.versionName,versionCode:facts.versionCode,minSdkVersion:facts.minSdkVersion,buildType:facts.buildType,apkSha256:facts.apkSha256,apkSizeBytes:facts.apkSizeBytes,certificateSha256:facts.certificateSha256,packagedAssetSha256:facts.packagedAssetSha256,localAssets:facts.localAssets,updateKeyVerified:false,stagingAuthorized:false}));
