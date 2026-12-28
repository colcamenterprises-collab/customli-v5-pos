// Pure staging primitive, not a publisher or installer. The protected release
// controller must verify the exact release gate, APK metadata and digest before
// passing claims and a separately provisioned signing key. No key loading here.
import {createPrivateKey,sign} from 'node:crypto';
export function signedUpdateEnvelope(claims,privateKey){
 const key=privateKey?.type==='private'?privateKey:createPrivateKey(privateKey);
 if(key.asymmetricKeyType!=='ec'||!['prime256v1','P-256'].includes(key.asymmetricKeyDetails?.namedCurve))throw Error('Update manifest signing requires a P-256 key');
 const bytes=Buffer.from(JSON.stringify(claims),'utf8');
 if(bytes.length>12000)throw Error('Update manifest exceeds size bound');
 return {algorithm:'ES256',payload:bytes.toString('base64url'),signature:sign('sha256',bytes,{key,dsaEncoding:'ieee-p1363'}).toString('base64url')};
}
