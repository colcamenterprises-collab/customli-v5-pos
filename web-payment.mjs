// Explicit checkout commitments only; never persist credentials or ordinary cart drafts.
// The browser installation ID is a local storage boundary, not server authentication.
export function webPaymentScope(api,user,verifiedLocation,browserId){
 const device=user?.device,location=device?.locationId||verifiedLocation;
 const id=value=>typeof value==='string'&&value.length>0&&value.length<=300;
 if(!id(api)||!id(user?.id)||!id(user?.tenantId)||!id(location)||!id(browserId)||device&&(device.mode!=='POS'||device.tenantId!==user.tenantId||!id(device.id)||!id(device.locationId))||!device&&user.printLocationVerified!==true)return null;
 return JSON.stringify([api,user.tenantId,user.id,location,device?.id||null,browserId]);
}
let opening;
function database(){return opening||=new Promise((resolve,reject)=>{const r=indexedDB.open('customli-web-payment-v1',1);r.onupgradeneeded=()=>r.result.createObjectStore('payments',{keyPath:'scope'});r.onsuccess=()=>resolve(r.result);r.onerror=()=>{opening=null;reject(r.error)};r.onblocked=()=>{opening=null;reject(Error('Saved payment storage is unavailable'));}})}
async function access(scope,mutate){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction('payments',mutate?'readwrite':'readonly'),store=tx.objectStore('payments'),get=store.get(scope);let result;get.onsuccess=()=>{try{const old=get.result||null;result=mutate?mutate(old):old;if(mutate){if(result===null)store.delete(scope);else store.put(result)}}catch(e){reject(e);tx.abort()}};get.onerror=()=>reject(get.error);tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error||Error('Saved payment storage was interrupted'));})}
export async function readWebPayment(scope){const row=await access(scope);if(row){const body=JSON.parse(row.serialized);if(row.scope!==scope||typeof body.idempotencyKey!=='string'||!body.idempotencyKey||typeof body.expectedShiftId!=='string'||!body.expectedShiftId||!Number.isSafeInteger(body.expectedTotalMinor)||body.expectedTotalMinor<0||!Array.isArray(body.items)||!body.items.length||Object.hasOwn(body,'approval'))throw Error('Saved payment storage needs owner review.');}return row;}
export function prepareWebPayment(scope,body){
 if(!scope||typeof body?.idempotencyKey!=='string'||!body.idempotencyKey||typeof body.expectedShiftId!=='string'||!body.expectedShiftId)throw Error('Verified payment identity is required');
 const {approval,...safeBody}=body;const serialized=JSON.stringify(safeBody);
 return access(scope,old=>{
  if(old){if(old.serialized!==serialized)throw Error('A saved payment is waiting. Do not enter or collect it again.');return old;}
  return {scope,serialized,requiresApproval:Boolean(approval),createdAt:Date.now(),retryAt:0};
 });
}
export function deferWebPayment(scope,key,retryAfterMs){return access(scope,old=>old&&JSON.parse(old.serialized).idempotencyKey===key?{...old,retryAt:Math.max(old.retryAt||0,Date.now()+Math.max(1000,Number.isFinite(retryAfterMs)?retryAfterMs:0))}:old)}
export function acknowledgeWebPayment(scope,key){return access(scope,old=>old&&JSON.parse(old.serialized).idempotencyKey===key?null:old)}
