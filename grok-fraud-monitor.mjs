// Deterministic adapter for an already-authorized tenant monitoring routine.
// No network client, credential, timer, provider enrollment or external send is installed by this module.
// Imports and outbox persistence are isolated from sales; actual activation requires verified external adapter.
import {createHash,randomUUID} from 'node:crypto';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const levels=new Set(['info','warning','high','critical']);
const severity={info:0,warning:1,high:2,critical:3};
const categories=new Set(['financial','pos','cash_drawer','kitchen','stock']);
const kinds=new Set(['opening','midshift','scheduled_final','actual_close','weekly','immediate']);
const scopeOf=s=>{
 if(!s||typeof s.tenantId!=='string'||!s.tenantId||typeof s.locationId!=='string'||!s.locationId)fail(403,'Verified monitor scope required.');
 return s;
};
const timing=s=>{try{const n=new Date(s);if(!Number.isFinite(n.getTime()))throw 0;return n.toISOString();}catch{fail(400,'Invalid monitor timestamp.')}};
const idOf=(s,label)=>{if(typeof s!=='string'||!s||s.length>300||/[\x00-\x1f\x7f]/.test(s))fail(400,'Invalid '+label+'.');return s;};
const zonedDate=(instant,zone)=>{const f=new Intl.DateTimeFormat('en-GB',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',weekday:'short',hourCycle:'h23'});
 const p=Object.fromEntries(f.formatToParts(new Date(instant)).map(r=>[r.type,r.value]));return {date:p.year+'-'+p.month+'-'+p.day,time:p.hour+':'+p.minute,weekday:p.weekday};
};
export function migrateGrokFraudMonitor(db){
 db.exec(`CREATE TABLE IF NOT EXISTS fraud_monitor_jobs(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,job_key TEXT NOT NULL,kind TEXT NOT NULL,
  due_at TEXT NOT NULL,shift_id TEXT,created_at TEXT NOT NULL,completed_at TEXT,
  PRIMARY KEY(tenant_id,location_id,job_key)
 ) WITHOUT ROWID, STRICT;
 CREATE TABLE IF NOT EXISTS fraud_monitor_outbox(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,report_key TEXT NOT NULL,event_key TEXT NOT NULL,
  exception_id TEXT NOT NULL,payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),created_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','dispatching','delivered','uncertain','failed')),
  attempt_id TEXT,last_attempt_at TEXT,delivery_ref TEXT,
  PRIMARY KEY(tenant_id,location_id,report_key),UNIQUE(tenant_id,location_id,event_key)
 ) WITHOUT ROWID, STRICT;`);
}
function putJob(db,scope,{kind,key,dueAt,shiftId=null,now}){
 scopeOf(scope);if(!kinds.has(kind))fail(400,'Invalid monitor job.');
 const jobKey=hash([kind,key]);
 const x=db.prepare('INSERT OR IGNORE INTO fraud_monitor_jobs(tenant_id,location_id,job_key,kind,due_at,shift_id,created_at,completed_at) VALUES(?,?,?,?,?,?,?,NULL)').run(scope.tenantId,scope.locationId,jobKey,kind,timing(dueAt),shiftId,timing(now));
 return {jobKey,created:x.changes===1};
}
// Job registration accepts only schedule supplied by owner-verified configuration.
// The caller provides the actual invocation timestamp; do not catch up arbitrarily or create duplicate routines.
export function registerScheduledFraudJob(db,scope,{kind,at,schedule,now=at}){
 if(!['opening','midshift','scheduled_final','weekly'].includes(kind)||!schedule?.timezone)fail(400,'Verified routine schedule required.');
 const t=zonedDate(timing(at),schedule.timezone),expected=kind==='weekly'?schedule.weekly?.time:schedule.daily?.[kind];
 if(!/^\d{2}:\d{2}$/.test(expected||'')||t.time!==expected||(kind==='weekly'&&!schedule.weekly?.weekdays?.includes(t.weekday)))fail(409,'Invocation does not match the configured routine schedule.');
 return putJob(db,scope,{kind,key:t.date+'|'+t.time,dueAt:at,now});
}
// Actual closure hook must be called ONLY by the trusted committed close worker; verifies exact assigned tenant/location.
// Legacy unassigned closure is not implicitly accepted; root may use a separately proven trusted native close binding.
export function registerClosedShiftFraudJob(db,scope,{shiftId,now=new Date().toISOString(),verifiedLegacy=false}){
 scopeOf(scope);idOf(shiftId,'shift reference');
 const cols=db.prepare('PRAGMA table_info(shifts)').all().map(x=>x.name);
 if(!cols.includes('tenant_id')||!cols.includes('closed_at'))fail(503,'Shift closure source unavailable.');
 const hasLoc=cols.includes('location_id');
 const row=db.prepare('SELECT tenant_id,closed_at'+(hasLoc?',location_id':'')+' FROM shifts WHERE id=?').get(shiftId);
 const tenantOk=row&&(row.tenant_id===scope.tenantId||verifiedLegacy&&row.tenant_id===null);
 const locationOk=row&&(!hasLoc||row.location_id===scope.locationId||verifiedLegacy&&row.location_id===null);
 if(!tenantOk||!locationOk||!row.closed_at||timing(row.closed_at)>timing(now))fail(409,'Shift is not verified closed in this scope.');
 if(verifiedLegacy&&(row.tenant_id===null||hasLoc&&row.location_id===null)){
  const other=db.prepare('SELECT 1 FROM shifts WHERE (tenant_id IS NOT NULL AND tenant_id<>?)'+(hasLoc?' OR (location_id IS NOT NULL AND location_id<>?)':'')+' LIMIT 1').get(scope.tenantId,...(hasLoc?[scope.locationId]:[]));
  if(other)fail(409,'Legacy shift scope is ambiguous.');
 }
 return putJob(db,scope,{kind:'actual_close',key:shiftId,dueAt:row.closed_at,shiftId,now});
}
export function findPendingFraudJobs(db,scope,limit=50){
 scopeOf(scope);if(!Number.isInteger(limit)||limit<1||limit>200)fail(400,'Invalid job limit.');
 return db.prepare('SELECT job_key AS jobKey,kind,due_at AS dueAt,shift_id AS shiftId FROM fraud_monitor_jobs WHERE tenant_id=? AND location_id=? AND completed_at IS NULL ORDER BY due_at,job_key LIMIT ?').all(scope.tenantId,scope.locationId,limit);
}
function safeReport(row,{timeZone,includeStaffReferences}){
 if(!row||!levels.has(row.severity)||!categories.has(row.category))fail(400,'Invalid exception report.');
 const potential=row.financialExposureMinor??null;
 if(potential!==null&&(!Number.isSafeInteger(potential)||potential<0||!(/^[A-Z]{3}$/).test(row.currency||'')))fail(400,'Invalid exposure value.');
 const occurredAt=timing(row.timestamp);
 // Do not send customer names, raw cash/QR/bank records, arbitrary URLs, raw evidence details or provider free-text.
 // Only safe computed facts and stable reference ids. Sending staff refs requires separately authorized recipient scope.
 return {exceptionId:idOf(row.id,'exception reference'),category:row.category,type:idOf(row.type,'event type'),severity:row.severity,occurredAt,localDate:zonedDate(occurredAt,timeZone).date,localTime:zonedDate(occurredAt,timeZone).time,description:row.type.replace(/[._:-]+/g,' '),
  shiftId:row.shiftId?idOf(row.shiftId,'shift reference'):null,staffId:includeStaffReferences&&row.staffId?idOf(row.staffId,'staff reference'):null,
  deviceId:row.deviceId?idOf(row.deviceId,'device reference'):null,evidence:{kind:idOf(row.evidence?.kind,'source kind'),id:idOf(row.evidence?.id,'source reference')},
  potentialFinancialExposureMinor:potential,currency:potential===null?null:row.currency,reviewStatus:row.status,statement:'Recorded exception; not proof of theft.',recommendedOwnerAction:'Review the referenced exception evidence in the owner Dashboard. Preserve the original records.'};
}
const severityFloorFor=(kind)=>kind==='immediate'?severity.high:severity.info;
function requireRecipient(r,scope){
 if(r?.verified!==true||r.tenantId!==scope.tenantId||r.locationId!==scope.locationId||r.allowedPurpose!=='owner_fraud_monitor')fail(403,'Verified monitoring recipient configuration required.');
 idOf(r.id,'recipient');
}

export function stageFraudMonitorReports(db,scope,{jobKey,exceptions,sources,configuredRecipient,timeZone,includeStaffReferences=false,now=new Date().toISOString()}){
 scopeOf(scope);
 // Explicit verified external recipient routing is not supplied by application accounts or by a schedule/job ID.
 requireRecipient(configuredRecipient,scope);
 idOf(jobKey,'job');if(!Array.isArray(exceptions)||exceptions.length>5000||!Array.isArray(sources)||!sources.length||sources.some(s=>!['available','partial','unavailable'].includes(s?.status)))fail(400,'Invalid monitor input.');
 const job=db.prepare('SELECT kind,completed_at FROM fraud_monitor_jobs WHERE tenant_id=? AND location_id=? AND job_key=?').get(scope.tenantId,scope.locationId,jobKey);
 if(!job)fail(404,'Monitor job not found.');if(job.completed_at)return {staged:0,duplicate:true,coverage:sources.some(s=>s.status!=='available')?'incomplete':'available'};
 const floor=severityFloorFor(job.kind);
 const incomplete=sources.some(s=>s.status!=='available');
 // Incomplete coverage is returned; an empty list must never create an all-clear.
 let staged=0;
 db.exec('SAVEPOINT grok_stage_reports');try{
  for(const row of exceptions){
   if(!['new','under_review'].includes(row?.status)||severity[row?.severity]<floor)continue;
   const payload=safeReport(row,{timeZone,includeStaffReferences:includeStaffReferences===true&&configuredRecipient.staffReferenceAllowed===true});
   const eventKey=hash([row.id,row.severity]);
   // Dedup across run type (mid-shift/final/immediate). Higher severity creates a new notification; repeated same case does not.
   const reportKey=hash([configuredRecipient.id,eventKey]);
   const record={recipientReference:configuredRecipient.id,...payload,coverage:incomplete?'incomplete':'available'};
   const ins=db.prepare("INSERT OR IGNORE INTO fraud_monitor_outbox(tenant_id,location_id,report_key,event_key,exception_id,payload_json,created_at,state,attempt_id,last_attempt_at,delivery_ref) VALUES(?,?,?,?,?,?,?,'pending',NULL,NULL,NULL)").run(scope.tenantId,scope.locationId,reportKey,eventKey,row.id,JSON.stringify(record),timing(now));staged+=ins.changes;
  }
  if(!incomplete)db.prepare('UPDATE fraud_monitor_jobs SET completed_at=? WHERE tenant_id=? AND location_id=? AND job_key=? AND completed_at IS NULL').run(timing(now),scope.tenantId,scope.locationId,jobKey);
  db.exec('RELEASE grok_stage_reports');
 }catch(e){db.exec('ROLLBACK TO grok_stage_reports');db.exec('RELEASE grok_stage_reports');throw e;}
 return {staged,duplicate:false,coverage:incomplete?'incomplete':'available',complete:!incomplete};
}
// Significant security events may register immediate work without an external send; stable event ID prevents duplicate jobs.
export function registerImmediateFraudJob(db,scope,{exceptionId,severity:level,eventAt,now=new Date().toISOString()}){
 if(!['high','critical'].includes(level))return {created:false};
 return putJob(db,scope,{kind:'immediate',key:idOf(exceptionId,'exception')+'|'+level,dueAt:eventAt,now});
}
// A verified external runner may claim a record exactly once. Uncertain dispatch is intentionally held for reconciliation.
export function claimFraudMonitorReport(db,scope,{reportKey,configuredRecipient,now=new Date().toISOString()}){
 scopeOf(scope);requireRecipient(configuredRecipient,scope);idOf(reportKey,'report');const attemptId=randomUUID();
 const hit=db.prepare("UPDATE fraud_monitor_outbox SET state='dispatching',attempt_id=?,last_attempt_at=? WHERE tenant_id=? AND location_id=? AND report_key=? AND state='pending' AND json_extract(payload_json,'$.recipientReference')=? AND (json_extract(payload_json,'$.staffId') IS NULL OR ?=1) RETURNING payload_json").get(attemptId,timing(now),scope.tenantId,scope.locationId,reportKey,configuredRecipient.id,configuredRecipient.staffReferenceAllowed===true?1:0);
 return hit?{attemptId,payload:JSON.parse(hit.payload_json)}:null;
}
export function listPendingFraudReports(db,scope,limit=50){
 scopeOf(scope);if(!Number.isInteger(limit)||limit<1||limit>200)fail(400,'Invalid report limit.');
 return db.prepare("SELECT report_key AS reportKey,created_at AS createdAt FROM fraud_monitor_outbox WHERE tenant_id=? AND location_id=? AND state='pending' ORDER BY created_at,report_key LIMIT ?").all(scope.tenantId,scope.locationId,limit);
}
export function markFraudMonitorDispatch(db,scope,{reportKey,attemptId,outcome,verifiedDeliveryReference=null}){
 scopeOf(scope);if(!['delivered','uncertain','failed'].includes(outcome))fail(400,'Invalid dispatch outcome.');
 if(outcome==='delivered')idOf(verifiedDeliveryReference,'verified delivery reference');
 const x=db.prepare("UPDATE fraud_monitor_outbox SET state=?,delivery_ref=? WHERE tenant_id=? AND location_id=? AND report_key=? AND attempt_id=? AND state='dispatching'").run(outcome,verifiedDeliveryReference,scope.tenantId,scope.locationId,idOf(reportKey,'report'),idOf(attemptId,'attempt'));
 if(x.changes!==1)fail(409,'Dispatch claim is not current.');
 return {state:outcome};
}

// Crash/restart discovery for a pre-authorized current monitoring activation. This does not run a timer.
// Include only exact scoped shifts closed after the verified activation time and up to the current time.
export function recoverClosedFraudJobs(db,scope,{activatedAt,now=new Date().toISOString(),limit=200}){
 scopeOf(scope);const from=timing(activatedAt),to=timing(now);if(from>to||!Number.isInteger(limit)||limit<1||limit>1000)fail(400,'Invalid closure recovery boundary.');
 const columns=db.prepare('PRAGMA table_info(shifts)').all().map(c=>c.name);
 if(!columns.includes('tenant_id')||!columns.includes('closed_at'))fail(503,'Shift closure source unavailable.');
 const loc=columns.includes('location_id'),rows=db.prepare('SELECT id FROM shifts WHERE tenant_id=?'+(loc?' AND location_id=?':'')+' AND closed_at>=? AND closed_at<=? ORDER BY closed_at,id LIMIT ?').all(scope.tenantId,...(loc?[scope.locationId]:[]),from,to,limit+1);
 if(rows.length>limit)fail(409,'Narrow the activation recovery window; no jobs were staged.');
 return rows.map(x=>registerClosedShiftFraudJob(db,scope,{shiftId:x.id,now}));
}
// Weekly analysis counts separate shift evidence, not financial losses; one ticket/order may create several exceptions.
export function summarizeFraudWeek(scope,{exceptions,sources,configuredRecipient,includeStaffReferences=false}){
 scopeOf(scope);requireRecipient(configuredRecipient,scope);
 if(!Array.isArray(exceptions)||exceptions.length>5000||!Array.isArray(sources)||!sources.length||sources.some(s=>!['available','partial','unavailable'].includes(s?.status)))fail(400,'Invalid weekly report input.');
 const counts=new Map(),patterns=new Map(),seen=new Set();
 for(const row of exceptions){
  if(!row||!levels.has(row.severity)||!categories.has(row.category))fail(400,'Invalid exception report.');
  const id=idOf(row.id,'exception'),type=idOf(row.type,'type');if(seen.has(id))continue;seen.add(id);
  counts.set(type,(counts.get(type)||0)+1);
  if(includeStaffReferences&&configuredRecipient.staffReferenceAllowed===true&&row.staffId&&row.shiftId){
   const staffId=idOf(row.staffId,'staff reference'),key=JSON.stringify([staffId,type]);
   const p=patterns.get(key)||{staffId,type,shifts:new Set(),eventIds:[]};p.shifts.add(idOf(row.shiftId,'shift reference'));p.eventIds.push(id);patterns.set(key,p);
  }
 }
 const recurring=[...patterns.values()].filter(p=>p.shifts.size>=2).map(p=>({staffId:p.staffId,type:p.type,separateShifts:p.shifts.size,exceptionIds:p.eventIds.sort()}));
 return {coverage:sources.some(s=>s.status!=='available')?'incomplete':'available',exceptionCounts:[...counts.entries()].map(([type,count])=>({type,count})).sort((a,b)=>b.count-a.count||a.type.localeCompare(b.type)),recurring,statement:'Recorded exceptions and recurring review patterns; not proof of theft. Financial exposures are not added across potentially overlapping events.'};
}
