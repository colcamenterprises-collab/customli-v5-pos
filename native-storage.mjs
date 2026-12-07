// No credentials are stored here. Android backup is disabled for local business data.
const scope=()=>sessionStorage.getItem('customli-device-id')+'@'+sessionStorage.getItem('customli-location-id');
let opening;
function database(){return opening||=new Promise((resolve,reject)=>{const r=indexedDB.open('customli-native-v1',1);r.onupgradeneeded=()=>{r.result.createObjectStore('cache');r.result.createObjectStore('commands',{keyPath:'id'});r.result.createObjectStore('prints',{keyPath:'id'})};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})}
async function op(store,mode,callback){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction(store,mode);let result;try{const req=callback(tx.objectStore(store));req.onsuccess=()=>result=req.result;req.onerror=()=>reject(req.error)}catch(e){reject(e)}tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error||Error('Local storage was interrupted'))})}
export const nativeScope=scope;
export const cachePut=(path,value)=>op('cache','readwrite',s=>s.put({value,savedAt:Date.now()},scope()+path));
export const cacheGet=path=>op('cache','readonly',s=>s.get(scope()+path));
const activeCommand=(row,owner)=>row.scope===owner&&row.kind!=='shift-close'&&row.state!=='resolved';
const closingKey=owner=>owner+':shift-close';
const CLOSE_LOCK_MS=120000;
async function updateCommands(callback){
 const owner=scope();
 if(owner.startsWith('null@')||owner.endsWith('@null'))throw Error('Tablet setup is missing; saved payments could not be checked.');
 const db=await database();
 return new Promise((resolve,reject)=>{
  const tx=db.transaction('commands','readwrite'),store=tx.objectStore('commands'),request=store.getAll();
  let value,issue;
  request.onsuccess=()=>{try{value=callback(store,request.result,owner)}catch(e){issue=e;tx.abort()}};
  tx.oncomplete=()=>resolve(value);
  tx.onabort=()=>reject(issue||tx.error||Error('Saved payments could not be checked.'));
 });
}
export function prepareCommand(body,actorId=null){
 if(!body?.idempotencyKey)throw Error('Order identity is required');
 const {approval,...safeBody}=body;
 return updateCommands((store,rows,owner)=>{
  if(rows.some(row=>row.id===closingKey(owner)&&row.expiresAt>Date.now()))throw Error('This tablet is closing its shift. Wait, then refresh before taking another payment.');
  const id=owner+':'+body.idempotencyKey,same=rows.find(row=>row.id===id);
  if(same&&JSON.stringify(same.body)!==JSON.stringify(safeBody))throw Error('A saved payment is waiting to synchronize. Do not change or enter it again.');
  if(same&&same.state!=='pending')throw Error('Review the saved payment with a manager before trying again. Do not collect it twice.');
  if(same?.requestedBy&&same.requestedBy!==actorId)throw Error('An original cashier must review this saved payment. Do not collect it twice.');
  const record={id,scope:owner,body:safeBody,requestedBy:same?.requestedBy||actorId,requiresApproval:!!approval||same?.requiresApproval||false,state:'pending',createdAt:same?.createdAt||Date.now()};
  store.put(record);return record;
 });
}
export function markCommandAttention(key,message){
 return updateCommands((store,rows,owner)=>{
  const row=rows.find(x=>x.id===owner+':'+key&&activeCommand(x,owner));
  if(row)store.put({...row,state:'needs_attention',message:String(message).slice(0,300)});
 });
}
export const pendingCommands=async()=>{
 const owner=scope();
 return (await op('commands','readonly',s=>s.getAll())).filter(x=>activeCommand(x,owner)).sort((a,b)=>a.createdAt-b.createdAt);
};
export const acknowledgeCommand=key=>op('commands','readwrite',s=>s.delete(scope()+':'+key));
export function beginShiftClose(shiftId){
 if(!shiftId)throw Error('Refresh the current shift before closing.');
 return updateCommands((store,rows,owner)=>{
  const blocked=rows.filter(row=>activeCommand(row,owner)).sort((a,b)=>a.createdAt-b.createdAt);
  if(blocked.length)return {blocked};
  const id=closingKey(owner);
  if(rows.some(row=>row.id===id&&row.expiresAt>Date.now()))throw Error('Closing is already in progress on this tablet.');
  const token=crypto.randomUUID();store.put({id,scope:owner,kind:'shift-close',token,shiftId,expiresAt:Date.now()+CLOSE_LOCK_MS});
  return {token};
 });
}
export function endShiftClose(token){
 return updateCommands((store,rows,owner)=>{
  const id=closingKey(owner);
  if(rows.some(row=>row.id===id&&row.token===token))store.delete(id);
 });
}
export const printJobs=async()=>(await op('prints','readonly',s=>s.getAll())).filter(x=>x.scope===scope());
export const savePrintJob=job=>op('prints','readwrite',s=>s.put({...job,scope:scope()}));

export function resolveCommand(key,resolution){
 return updateCommands((store,rows,owner)=>{
  const row=rows.find(x=>x.id===owner+':'+key&&activeCommand(x,owner));
  if(row)store.put({...row,state:'resolved',resolution,resolvedAt:Date.now()});
 });
}
