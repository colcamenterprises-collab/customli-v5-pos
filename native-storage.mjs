// No credentials are stored here. Android backup is disabled for local business data.
const scope=()=>sessionStorage.getItem('customli-device-id')+'@'+sessionStorage.getItem('customli-location-id');
let opening;
function database(){return opening||=new Promise((resolve,reject)=>{const r=indexedDB.open('customli-native-v1',1);r.onupgradeneeded=()=>{r.result.createObjectStore('cache');r.result.createObjectStore('commands',{keyPath:'id'});r.result.createObjectStore('prints',{keyPath:'id'})};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)})}
async function op(store,mode,callback){const db=await database();return new Promise((resolve,reject)=>{const tx=db.transaction(store,mode);let result;try{const req=callback(tx.objectStore(store));req.onsuccess=()=>result=req.result;req.onerror=()=>reject(req.error)}catch(e){reject(e)}tx.oncomplete=()=>resolve(result);tx.onabort=()=>reject(tx.error||Error('Local storage was interrupted'))})}
export const nativeScope=scope;
export const cachePut=(path,value)=>op('cache','readwrite',s=>s.put({value,savedAt:Date.now()},scope()+path));
export const cacheGet=path=>op('cache','readonly',s=>s.get(scope()+path));
export async function prepareCommand(body){if(!body?.idempotencyKey)throw Error('Order identity is required');const {approval,...safeBody}=body;const rows=await pendingCommands();const same=rows.find(x=>x.id===scope()+':'+body.idempotencyKey);if(same&&JSON.stringify(same.body)!==JSON.stringify(safeBody))throw Error('A saved payment is waiting to synchronize. Do not change or enter it again.');// Each payment has its own idempotency key; queue independently and replay oldest first.
return op('commands','readwrite',s=>s.put({id:scope()+':'+body.idempotencyKey,scope:scope(),body:safeBody,requiresApproval:!!approval||same?.requiresApproval||false,state:'pending',createdAt:same?.createdAt||Date.now()}))}
export async function markCommandAttention(key,message){const id=scope()+':'+key,record=await op('commands','readonly',s=>s.get(id));if(record)await op('commands','readwrite',s=>s.put({...record,state:'needs_attention',message:String(message).slice(0,300)}));}
export const pendingCommands=async()=>(await op('commands','readonly',s=>s.getAll())).filter(x=>x.scope===scope()&&x.state!=='resolved').sort((a,b)=>a.createdAt-b.createdAt);
export const acknowledgeCommand=key=>op('commands','readwrite',s=>s.delete(scope()+':'+key));
export const printJobs=async()=>(await op('prints','readonly',s=>s.getAll())).filter(x=>x.scope===scope());
export const savePrintJob=job=>op('prints','readwrite',s=>s.put({...job,scope:scope()}));

export async function resolveCommand(key,resolution){const id=scope()+':'+key,record=await op('commands','readonly',s=>s.get(id));if(record)await op('commands','readwrite',s=>s.put({...record,state:'resolved',resolution,resolvedAt:Date.now()}));}

// Persist server-directed recovery pacing without reintroducing an acknowledged row.
export async function deferCommand(key,retryAfterMs){const id=scope()+':'+key,db=await database(),delay=Number.isFinite(retryAfterMs)?Math.max(1000,retryAfterMs):1000;return new Promise((resolve,reject)=>{const tx=db.transaction('commands','readwrite'),store=tx.objectStore('commands'),get=store.get(id);get.onsuccess=()=>{const row=get.result;if(row&&row.state!=='resolved')store.put({...row,retryAt:Math.max(row.retryAt||0,Date.now()+delay)})};get.onerror=()=>reject(get.error);tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error||Error('Local recovery pacing was interrupted'))})}
