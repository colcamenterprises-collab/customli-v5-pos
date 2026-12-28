// Signed update availability only. Never download/install/replace an active app here.
const packages={production:'io.customli.v5pos',test:'io.customli.v5pos.test'};
const modes=['POS','KDS','CDS'];
const origin='https://customli.io';
const digest=/^[a-f0-9]{64}$/;
const version=/^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const fail=reason=>Object.assign(Error(reason),{code:'UPDATE_REJECTED'});
const exact=(actual,expected)=>Array.isArray(actual)&&actual.length===expected.length&&expected.every(x=>actual.includes(x));
const int=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
const decode=(text,max)=>{
 if(typeof text!=='string'||text.length>max||!/^[A-Za-z0-9_-]+$/.test(text))throw fail('Invalid update encoding');
 const binary=atob(text.replace(/-/g,'+').replace(/_/g,'/'));return Uint8Array.from(binary,c=>c.charCodeAt(0));
};
export const manifestUrl=environment=>{
 if(!Object.hasOwn(packages,environment))throw fail('Invalid update environment');
 return origin+'/downloads/customli-v5/staged-update-'+environment+'.json';
};
export const artifactUrl=(environment,name)=>{
 if(!Object.hasOwn(packages,environment)||!version.test(name))throw fail('Invalid update artifact identity');
 return origin+'/downloads/customli-v5/Customli-V5-Universal-'+(environment==='test'?'Test-':'')+name+'.apk';
};
function runtimeIdentity(runtime,environment){
 if(!Object.hasOwn(packages,environment)||runtime?.packageName!==packages[environment]||runtime.environment!==environment||!int(runtime.versionCode,1,2100000000)||!version.test(runtime.versionName||'')||!digest.test(runtime.certificateSha256||'')||!int(runtime.sdkInt,23,100))throw fail('Installed application identity is unavailable or mismatched');
}
function claims(payload,runtime,environment,now){
 runtimeIdentity(runtime,environment);
 if(!payload||payload.schema!==1||payload.environment!==environment||payload.packageName!==runtime.packageName||payload.certificateSha256!==runtime.certificateSha256)throw fail('Update package, environment or certificate mismatch');
 if(!int(payload.versionCode,runtime.versionCode+1,2100000000)||!version.test(payload.versionName||'')||!payload.versionName.split('.').map(Number).some((n,i,a)=>n>Number(runtime.versionName.split('.')[i])&&a.slice(0,i).every((v,j)=>v===Number(runtime.versionName.split('.')[j]))))throw fail('Update is not a newer version');
 if(!int(payload.minSdkVersion,23,runtime.sdkInt)||!exact(payload.modes,modes))throw fail('Update is not compatible with this Android device or application modes');
 if(!Array.isArray(payload.compatibleFromVersionCodes)||payload.compatibleFromVersionCodes.length>100||!payload.compatibleFromVersionCodes.every(v=>int(v,1,payload.versionCode-1))||!payload.compatibleFromVersionCodes.includes(runtime.versionCode))throw fail('Update compatibility has not been verified for this installed version');
 if(!/^[a-f0-9]{40}$/.test(payload.sourceCommit||'')||!digest.test(payload.releaseAttestationSha256||'')||!digest.test(payload.apkAttestationSha256||'')||!digest.test(payload.manifestKeySha256||'')||!int(payload.manifestGeneration,1,Number.MAX_SAFE_INTEGER))throw fail('Update release evidence is missing');
 if(!digest.test(payload.sha256||'')||!int(payload.sizeBytes,1,512*1024*1024)||payload.artifactUrl!==artifactUrl(environment,payload.versionName))throw fail('Update artifact identity is invalid');
 const published=Date.parse(payload.publishedAt),expires=Date.parse(payload.expiresAt);
 if(!Number.isFinite(published)||!Number.isFinite(expires)||published>now+60_000||expires<=now||expires<=published||expires-published>30*86400_000)throw fail('Update authorization is expired or invalid');
 if(!int(payload.rollout?.basisPoints,0,10000)||typeof payload.rollout?.seed!=='string'||!/^[A-Za-z0-9_-]{8,80}$/.test(payload.rollout.seed))throw fail('Update rollout is invalid');
 return payload;
}
export async function verifyStagedManifest(envelope,{publicKey,runtime,environment,installationId,minimumManifestGeneration=1,now=Date.now(),subtle=globalThis.crypto?.subtle}={}){
 if(!subtle||!publicKey||!installationId||typeof installationId!=='string'||installationId.length>100)throw fail('Signed update checking is not configured');
 if(!envelope||envelope.algorithm!=='ES256')throw fail('Unsupported update signature');
 const bytes=decode(envelope.payload,16384),signature=decode(envelope.signature,128);
 if(signature.length!==64)throw fail('Invalid update signature');
 let valid=false;
 try{const key=await subtle.importKey('spki',decode(publicKey,1024),{name:'ECDSA',namedCurve:'P-256'},false,['verify']);valid=await subtle.verify({name:'ECDSA',hash:'SHA-256'},key,signature,bytes);}catch{throw fail('Update signature could not be verified')}
 if(!valid)throw fail('Update signature could not be verified');
 let payload;try{payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))}catch{throw fail('Invalid signed update payload')}
 claims(payload,runtime,environment,now);
 const keyDigest=Array.from(new Uint8Array(await subtle.digest('SHA-256',decode(publicKey,1024))),x=>x.toString(16).padStart(2,'0')).join('');
 if(payload.manifestKeySha256!==keyDigest||!int(minimumManifestGeneration,1,Number.MAX_SAFE_INTEGER)||payload.manifestGeneration<minimumManifestGeneration)throw fail('Update signing key or manifest generation mismatch');
 const hash=new DataView(await subtle.digest('SHA-256',new TextEncoder().encode(environment+'\n'+payload.rollout.seed+'\n'+installationId)));
 const bucket=hash.getUint32(0)%10000;
 return {eligible:bucket<payload.rollout.basisPoints,release:Object.freeze(payload)};
}
// Installation remains impossible without a fresh, explicit per-device proof. The
// shell currently does not possess this proof, so all operating devices stay held.
export function updateDisposition(release,state,now=Date.now()){
 if(!release)return {status:'unavailable',holds:['no_verified_release']};
 const holds=[];
 if(!Number.isFinite(Date.parse(release.expiresAt))||Date.parse(release.expiresAt)<=now)holds.push('release_expired');
 if(!state||!Number.isFinite(state.observedAt)||state.observedAt>now||now-state.observedAt>5000)holds.push('state_unverified');
 if(!state||!['POS','KDS','CDS'].includes(state.mode))holds.push('mode_unverified');
 if(state?.operating!==false)holds.push('mode_in_service');
 for(const field of ['activeCart','paymentPending','offlineQueuePending','recoveryPending','kdsActiveTickets','kdsPendingActions','cdsActiveOrder','printPending','drawerPending'])if(state?.[field]!==false)holds.push(field);
 if(state?.networkHealthy!==true)holds.push('network_unverified');
 if(state?.ownerApprovedLocalWindow!==true||state?.coverageConfirmed!==true)holds.push('device_handoff_unverified');
 return {status:holds.length?'hold':'ready_for_owner_confirmation',holds};
}
