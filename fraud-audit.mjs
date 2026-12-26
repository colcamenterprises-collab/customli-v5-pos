import {createHash,randomUUID} from 'node:crypto';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const ZERO='0'.repeat(64);
const sha=s=>createHash('sha256').update(s).digest('hex');
const opaque=(v,label,max=240)=>{
 if(typeof v!=='string'||v.length<1||v.length>max||v.trim()!==v||/[\x00-\x1f\x7f]/.test(v))
  fail(400,'Invalid '+label);
 return v;
};
const optional=(v,label,max)=>v==null?null:opaque(v,label,max);
const typeOf=v=>{
 if(typeof v!=='string'||v.length>100||!/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(v))fail(400,'Invalid audit event type');
 return v;
};
const timestamp=(v,label)=>{
 if(v==null)return null;
 if(typeof v!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(v)||!Number.isFinite(Date.parse(v)))fail(400,'Invalid '+label);
 return new Date(v).toISOString();
};
const secretKey=/^(password(?:hash)?|pin(?:hash)?|salt|token(?:hash)?|secret|authorization|cookie|access[_-]?token|refresh[_-]?token|api[_-]?key|private[_-]?key|password_hash|pin_hash|session[_-]?token|image[_-]?data|receipt[_-]?image|slip[_-]?image)$/i;
function canonicalValue(value,depth=0){
 if(depth>32)fail(400,'Audit evidence too deeply nested');
 if(value===null||typeof value==='boolean'||typeof value==='string')return value;
 if(typeof value==='number'&&Number.isFinite(value))return Object.is(value,-0)?0:value;
 if(Array.isArray(value))return value.map(v=>canonicalValue(v,depth+1));
 if(value&&typeof value==='object'&&(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null)){
  const entries=[];
  for(const key of Object.keys(value).sort()){
   if(secretKey.test(key)||key==='__proto__'||key==='constructor'||key==='prototype')fail(400,'Do not store credentials or raw image evidence in audit values');
   entries.push([key,canonicalValue(value[key],depth+1)]);
  }
  return Object.fromEntries(entries);
 }
 fail(400,'Audit evidence must use JSON values');
}
function evidence(value){
 const result=canonicalValue(value??null);
 const encoded=JSON.stringify(result);
 if(Buffer.byteLength(encoded,'utf8')>1500000)fail(413,'Audit evidence too large');
 return encoded;
}
function eventPayload(e){
 if(!e||typeof e!=='object'||Array.isArray(e))fail(400,'Invalid audit event');
 const allowed=new Set(['type','requestId','shiftId','referenceId','deviceTimestamp','clientDeviceId','original','revised','reason','authorizedBy','outcome']);
 if(Object.keys(e).some(k=>!allowed.has(k)))fail(400,'Unknown audit event field');
 const outcome=e.outcome??'recorded';
 if(!['recorded','denied','failed','pending','accepted','rejected','unknown','completed'].includes(outcome))fail(400,'Invalid audit outcome');
 return {
  type:typeOf(e.type),requestId:opaque(e.requestId,'audit request reference',200),
  shiftId:optional(e.shiftId,'shift reference',200),referenceId:optional(e.referenceId,'event reference',240),
  deviceTimestamp:timestamp(e.deviceTimestamp,'device timestamp'),clientDeviceId:optional(e.clientDeviceId,'client device reference',240),
  original:evidence(e.original),revised:evidence(e.revised),reason:optional(e.reason,'reason',2000),authorizedBy:optional(e.authorizedBy,'authorizing user',200),outcome,
 };
}
export function fraudAuditScope(user,env=process.env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 if(typeof tenantId!=='string'||!tenantId||typeof locationId!=='string'||!locationId||!user||user.tenantId!==tenantId||!['Owner','Manager','Cashier','Staff'].includes(user.role))fail(403,'Audit scope is unavailable');
 if(user.device){
  if(user.device.mode!=='POS'||user.device.tenantId!==tenantId||user.device.locationId!==locationId||typeof user.device.id!=='string'||!user.device.id)fail(403,'Verified POS location is required');
 }else if(user.printLocationVerified!==true)fail(403,'Verified location is required');
 opaque(user.id,'authenticated actor',200);
 return {tenantId,locationId};
}
const savepoint=(db,work)=>{
 const name='fraud_'+randomUUID().replaceAll('-','');
 db.exec('SAVEPOINT '+name);
 try{const result=work();db.exec('RELEASE '+name);return result;}
 catch(error){try{db.exec('ROLLBACK TO '+name);db.exec('RELEASE '+name);}catch(rollback){throw new AggregateError([error,rollback],'Audit rollback failed');}throw error;}
};
const SCHEMA_SQL=`
 CREATE TABLE IF NOT EXISTS fraud_audit_events(
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK(sequence>0), request_id TEXT NOT NULL, event_type TEXT NOT NULL,
  actor_id TEXT NOT NULL, actor_name TEXT NOT NULL, actor_role TEXT NOT NULL,
  device_id TEXT, device_kind TEXT NOT NULL CHECK(device_kind IN ('registered_device','account_installation_reference','unverified_client_reference','no_device_reference')),
  client_device_id TEXT, shift_id TEXT, shift_attribution TEXT NOT NULL CHECK(shift_attribution IN ('assigned_scope','legacy_unassigned','none')),
  reference_id TEXT, server_timestamp TEXT NOT NULL, device_timestamp TEXT,
  original_json TEXT NOT NULL CHECK(json_valid(original_json)), revised_json TEXT NOT NULL CHECK(json_valid(revised_json)),
  reason TEXT, authorized_by TEXT, outcome TEXT NOT NULL, previous_hash TEXT NOT NULL CHECK(length(previous_hash)=64), event_hash TEXT NOT NULL CHECK(length(event_hash)=64),
  UNIQUE(tenant_id,location_id,sequence), UNIQUE(tenant_id,location_id,actor_id,request_id)
 ) WITHOUT ROWID, STRICT;
 CREATE INDEX IF NOT EXISTS fraud_audit_scope_time ON fraud_audit_events(tenant_id,location_id,server_timestamp,sequence);
 CREATE INDEX IF NOT EXISTS fraud_audit_scope_shift ON fraud_audit_events(tenant_id,location_id,shift_id,sequence);
 CREATE INDEX IF NOT EXISTS fraud_audit_scope_reference ON fraud_audit_events(tenant_id,location_id,event_type,reference_id,sequence);
 CREATE TRIGGER IF NOT EXISTS fraud_audit_no_update BEFORE UPDATE ON fraud_audit_events
 BEGIN SELECT RAISE(ABORT,'Fraud audit is append only'); END;
 CREATE TRIGGER IF NOT EXISTS fraud_audit_no_delete BEFORE DELETE ON fraud_audit_events
 BEGIN SELECT RAISE(ABORT,'Fraud audit is append only'); END;
 CREATE TRIGGER IF NOT EXISTS fraud_audit_insert_guard BEFORE INSERT ON fraud_audit_events
 BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM fraud_audit_events WHERE id=NEW.id) OR EXISTS(
    SELECT 1 FROM fraud_audit_events WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND request_id=NEW.request_id
  ) THEN RAISE(ABORT,'Fraud audit event already exists') END;
  SELECT CASE WHEN NEW.sequence<>COALESCE((SELECT sequence FROM fraud_audit_events WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id ORDER BY sequence DESC LIMIT 1),0)+1
    THEN RAISE(ABORT,'Fraud audit sequence gap or replacement') END;
  SELECT CASE WHEN NEW.previous_hash<>COALESCE((SELECT event_hash FROM fraud_audit_events WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id ORDER BY sequence DESC LIMIT 1),'0000000000000000000000000000000000000000000000000000000000000000')
    THEN RAISE(ABORT,'Fraud audit chain mismatch') END;
 END;`;
const normalizeSchema=sql=>String(sql).trim().replace(/\s+/g,' ').replace(/^CREATE (TABLE|INDEX|TRIGGER) IF NOT EXISTS /,'CREATE $1 ').replace(/;$/,'');
const expectedSchema=Object.fromEntries(SCHEMA_SQL.trim().split(/(?=CREATE (?:TABLE|INDEX|TRIGGER) IF NOT EXISTS )/).filter(Boolean).map(statement=>{
 const name=/^CREATE (?:TABLE|INDEX|TRIGGER) IF NOT EXISTS ([a-z0-9_]+)/.exec(statement)?.[1];
 if(!name)throw Error('Invalid fraud audit schema definition');
 return [name,normalizeSchema(statement)];
}));
function missingProtections(db){
 const names=Object.keys(expectedSchema);
 const actual=Object.fromEntries(db.prepare('SELECT name,sql FROM sqlite_master WHERE name IN ('+names.map(()=>'?').join(',')+')').all(...names).map(row=>[row.name,normalizeSchema(row.sql)]));
 return names.filter(name=>actual[name]!==expectedSchema[name]);
}
function requireProtection(db){
 if(missingProtections(db).length)fail(409,'Audit database protections are missing or changed; supervisor review required');
}
export function migrateFraudAudit(db){
 return savepoint(db,()=>{
  const existing=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fraud_audit_events'").get();
  // Do not silently repair a previously installed audit table with missing or
  // replaced protections. Recovery requires independent evidence and review.
  if(existing)return requireProtection(db);
  db.exec(SCHEMA_SQL);requireProtection(db);
 });
}
function shiftScope(db,scope,id){
 if(id===null)return 'none';
 const cols=db.prepare('PRAGMA table_info(shifts)').all().map(c=>c.name);
 if(!cols.includes('tenant_id'))fail(503,'Shift audit attribution unavailable');
 const location=cols.includes('location_id');
 const row=db.prepare('SELECT tenant_id'+(location?',location_id':'')+' FROM shifts WHERE id=?').get(id);
 if(!row||row.tenant_id!==null&&row.tenant_id!==scope.tenantId||location&&row.location_id!==null&&row.location_id!==scope.locationId)fail(409,'Shift audit scope does not match');
 if(row.tenant_id===null||location&&row.location_id===null){
  const clause='(tenant_id IS NOT NULL AND tenant_id<>?)'+(location?' OR (location_id IS NOT NULL AND location_id<>?)':'');
  if(db.prepare('SELECT 1 FROM shifts WHERE '+clause+' LIMIT 1').get(scope.tenantId,...(location?[scope.locationId]:[])))fail(409,'Legacy shift ownership is ambiguous');
  return 'legacy_unassigned';
 }
 return 'assigned_scope';
}
function actorFields(user,clientDeviceId){
 const deviceId=user.device?.id??null;
 return {
  actor_id:user.id,actor_name:opaque(user.username||user.id,'actor name',300),actor_role:user.role,
  device_id:optional(deviceId,'device reference',300),
  device_kind:deviceId?(deviceId.startsWith('account:')?'account_installation_reference':'registered_device'):clientDeviceId?'unverified_client_reference':'no_device_reference'
 };
}
const hashKeys=['id','tenant_id','location_id','sequence','request_id','event_type','actor_id','actor_name','actor_role','device_id','device_kind','client_device_id','shift_id','shift_attribution','reference_id','server_timestamp','device_timestamp','original_json','revised_json','reason','authorized_by','outcome','previous_hash'];
const hashRow=row=>sha(JSON.stringify(['customli-fraud-audit-v1',...hashKeys.map(k=>row[k])]));
const retryKeys=['request_id','event_type','actor_id','device_id','device_kind','client_device_id','shift_id','reference_id','device_timestamp','original_json','revised_json','reason','authorized_by','outcome'];
export function appendFraudAudit(db,user,event,env=process.env){
 const scope=fraudAuditScope(user,env),e=eventPayload(event),actor=actorFields(user,e.clientDeviceId);
 return savepoint(db,()=>{
  requireProtection(db);
  const values={
   tenant_id:scope.tenantId,location_id:scope.locationId,request_id:e.requestId,event_type:e.type,...actor,
   client_device_id:e.clientDeviceId,shift_id:e.shiftId,reference_id:e.referenceId,device_timestamp:e.deviceTimestamp,
   original_json:e.original,revised_json:e.revised,reason:e.reason,authorized_by:e.authorizedBy,outcome:e.outcome,
  };
  const existing=db.prepare('SELECT * FROM fraud_audit_events WHERE tenant_id=? AND location_id=? AND actor_id=? AND request_id=?').get(scope.tenantId,scope.locationId,actor.actor_id,e.requestId);
  if(existing){
   if(hashRow(existing)!==existing.event_hash)fail(409,'Audit evidence failed integrity check');
   if(retryKeys.some(k=>existing[k]!==values[k]))fail(409,'Audit request reference belongs to a different event');
   return {id:existing.id,sequence:existing.sequence,hash:existing.event_hash,duplicate:true};
  }
  const previous=db.prepare('SELECT * FROM fraud_audit_events WHERE tenant_id=? AND location_id=? ORDER BY sequence DESC LIMIT 1').get(scope.tenantId,scope.locationId);
  if(previous&&hashRow(previous)!==previous.event_hash)fail(409,'Audit chain head failed integrity check');
  const row={id:randomUUID(),...values,sequence:(previous?.sequence??0)+1,shift_attribution:shiftScope(db,scope,e.shiftId),server_timestamp:new Date().toISOString(),previous_hash:previous?.event_hash??ZERO};
  row.event_hash=hashRow(row);
  const keys=[...hashKeys,'event_hash'];
  db.prepare('INSERT INTO fraud_audit_events('+keys.join(',')+') VALUES('+keys.map(()=>'?').join(',')+')').run(...keys.map(k=>row[k]));
  return {id:row.id,sequence:row.sequence,hash:row.event_hash,duplicate:false};
 });
}
function ownerScope(user,env){
 if(user?.role!=='Owner')fail(403,'Fraud audit requires owner access');
 return fraudAuditScope(user,env);
}
const dto=r=>({id:r.id,sequence:r.sequence,tenantId:r.tenant_id,locationId:r.location_id,requestId:r.request_id,type:r.event_type,actorId:r.actor_id,actorName:r.actor_name,actorRole:r.actor_role,deviceId:r.device_id,deviceKind:r.device_kind,clientDeviceId:r.client_device_id,shiftId:r.shift_id,shiftAttribution:r.shift_attribution,referenceId:r.reference_id,serverTimestamp:r.server_timestamp,deviceTimestamp:r.device_timestamp,original:JSON.parse(r.original_json),revised:JSON.parse(r.revised_json),reason:r.reason,authorizedBy:r.authorized_by,outcome:r.outcome,previousHash:r.previous_hash,hash:r.event_hash});
export function readFraudAudit(db,user,filters={},env=process.env){
 const scope=ownerScope(user,env),clauses=['tenant_id=?','location_id=?'],params=[scope.tenantId,scope.locationId];
 requireProtection(db);
 const allowed=new Set(['from','to','shiftId','staffId','deviceId','type','referenceId','beforeSequence','limit','id','basis']);
 if(Object.keys(filters).some(k=>!allowed.has(k)))fail(400,'Unknown audit filter');
 const from=timestamp(filters.from,'start time'),to=timestamp(filters.to,'end time');
 if(from&&to&&from>to)fail(400,'Invalid audit date range');
 const basis=filters.basis??'event';
 if(!['event','shift_opened'].includes(basis))fail(400,'Invalid audit date basis');
 let dateColumn='server_timestamp';
 if(basis==='shift_opened'){
  const cols=db.prepare('PRAGMA table_info(shifts)').all().map(c=>c.name);
  if(!cols.includes('tenant_id')||!cols.includes('opened_at'))fail(503,'Shift opening date attribution unavailable');
  const location=cols.includes('location_id')?' AND s.location_id=fraud_audit_events.location_id':'';
  dateColumn="COALESCE(CASE WHEN shift_attribution='assigned_scope' THEN (SELECT strftime('%Y-%m-%dT%H:%M:%fZ',s.opened_at) FROM shifts s WHERE s.id=fraud_audit_events.shift_id AND s.tenant_id=fraud_audit_events.tenant_id"+location+") END,server_timestamp)";
 }
 if(from){clauses.push(dateColumn+'>=?');params.push(from);}
 if(to){clauses.push(dateColumn+'<=?');params.push(to);}
 for(const [key,column] of Object.entries({shiftId:'shift_id',staffId:'actor_id',deviceId:'device_id',type:'event_type',referenceId:'reference_id',id:'id'})){
  if(filters[key]!=null){clauses.push(column+'=?');params.push(key==='type'?typeOf(filters[key]):opaque(filters[key],key,300));}
 }
 if(filters.beforeSequence!=null){
  const n=Number(filters.beforeSequence);if(!Number.isSafeInteger(n)||n<1)fail(400,'Invalid audit cursor');
  clauses.push('sequence<?');params.push(n);
 }
 const limit=filters.limit==null?100:Number(filters.limit);
 if(!Number.isSafeInteger(limit)||limit<1||limit>200)fail(400,'Invalid audit limit');
 let rows=db.prepare('SELECT * FROM fraud_audit_events WHERE '+clauses.join(' AND ')+' ORDER BY sequence DESC LIMIT ?').all(...params,limit+1);
 const more=rows.length>limit;if(more)rows=rows.slice(0,limit);
 return {rows:rows.map(dto),nextBeforeSequence:more?rows.at(-1).sequence:null};
}
export function verifyFraudAudit(db,user,env=process.env,{checkpoint=null}={}){
 const scope=ownerScope(user,env);
 if(checkpoint!==null&&(!Number.isSafeInteger(checkpoint.sequence)||checkpoint.sequence<1||typeof checkpoint.hash!=='string'||!/^[a-f0-9]{64}$/.test(checkpoint.hash)))fail(400,'Invalid external audit checkpoint');
 const missing=missingProtections(db);
 const protectionValid=missing.length===0;
 if(missing.includes('fraud_audit_events'))return {valid:false,events:null,headSequence:null,headHash:null,firstFailure:{reason:'audit_schema_missing_or_changed',objects:missing},checkpointVerified:null,protectionValid,externalCheckpointRequiredForTailDeletion:true};
 let sequence=0,headHash=ZERO,firstFailure=null,checkpointVerified=checkpoint?false:null,count=0;
 const rows=db.prepare('SELECT * FROM fraud_audit_events WHERE tenant_id=? AND location_id=? ORDER BY sequence').iterate(scope.tenantId,scope.locationId);
 for(const row of rows){
  count++;
  if(firstFailure===null&&(row.sequence!==sequence+1||row.previous_hash!==headHash||hashRow(row)!==row.event_hash))
   firstFailure={id:row.id,sequence:row.sequence,reason:'sequence_or_hash_mismatch'};
  if(checkpoint&&row.sequence===checkpoint.sequence)checkpointVerified=row.event_hash===checkpoint.hash;
  sequence=row.sequence;headHash=row.event_hash;
 }
 if(checkpoint&&checkpointVerified!==true&&firstFailure===null)firstFailure={sequence:checkpoint.sequence,reason:'external_checkpoint_missing_or_mismatch'};
 if(!protectionValid&&firstFailure===null)firstFailure={reason:'audit_protections_missing_or_changed',objects:missing};
 return {valid:firstFailure===null,events:count,headSequence:sequence,headHash,firstFailure,checkpointVerified,protectionValid,externalCheckpointRequiredForTailDeletion:true};
}
export function fraudAuditRoute({db,p,method,user,url,res,send,env=process.env}){
 if(!['/anti-theft/audit','/anti-theft/audit/integrity'].includes(p))return false;
 ownerScope(user,env);
 if(method!=='GET')fail(405,'Fraud audit events are append only');
 const keys=[...url.searchParams.keys()];
 if(new Set(keys).size!==keys.length)fail(400,'Duplicate audit filter');
 if(p==='/anti-theft/audit'){
  send(res,200,readFraudAudit(db,user,Object.fromEntries(url.searchParams),env));return true;
 }
 if(keys.some(k=>!['checkpointSequence','checkpointHash'].includes(k)))fail(400,'Invalid integrity filter');
 if(keys.length!==0&&keys.length!==2)fail(400,'Both checkpoint sequence and hash are required');
 const checkpoint=keys.length?{sequence:Number(url.searchParams.get('checkpointSequence')),hash:url.searchParams.get('checkpointHash')}:null;
 send(res,200,verifyFraudAudit(db,user,env,{checkpoint}));return true;
}
