// Generates only synthetic fixture claims and public key. The private test key
// never leaves process memory. No real package metadata or signing keys are read.
import {generateKeyPairSync,createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {signedUpdateEnvelope} from '../scripts/android-update-manifest.mjs';
import {artifactUrl} from '../android-update-policy.mjs';
const out=process.argv[2];if(!out)throw Error('Specify an isolated fixture directory');
const {privateKey,publicKey}=generateKeyPairSync('ec',{namedCurve:'prime256v1'});
const runtime={packageName:'io.customli.v5pos.test',environment:'test',versionCode:10024,versionName:'1.2.12',certificateSha256:'a'.repeat(64),sdkInt:35};
const now=Date.now(),claims={schema:1,manifestGeneration:1,manifestKeySha256:createHash('sha256').update(publicKey.export({format:'der',type:'spki'})).digest('hex'),apkAttestationSha256:'e'.repeat(64),sourceCommit:'c'.repeat(40),releaseAttestationSha256:'d'.repeat(64),environment:'test',packageName:runtime.packageName,certificateSha256:runtime.certificateSha256,versionCode:10025,versionName:'1.2.13',minSdkVersion:23,modes:['POS','KDS','CDS'],compatibleFromVersionCodes:[10024],sha256:'b'.repeat(64),sizeBytes:4500000,artifactUrl:artifactUrl('test','1.2.13'),publishedAt:new Date(now-60000).toISOString(),expiresAt:new Date(now+86400000).toISOString(),rollout:{seed:'test_wave_1',basisPoints:10000}};
writeFileSync(out+'/fixture-public.txt',publicKey.export({format:'der',type:'spki'}).toString('base64url'),{flag:'wx'});
writeFileSync(out+'/fixture-manifest.json',JSON.stringify({runtime,envelope:signedUpdateEnvelope(claims,privateKey)}),{flag:'wx'});
