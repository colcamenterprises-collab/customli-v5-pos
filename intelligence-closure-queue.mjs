// Scoped durable discovery/lease queue for committed POS shift closures.
// No financial, order, stock, staff or external notification writes.
import {randomUUID} from 'node:crypto';
const MINUTE=60000,MAX_ATTEMPTS=3,LEASE_MS=5*MINUTE,MAX_DISCOVER=40;
const MAX_PAYLOAD_BYTES=1048576,MAX_COVERAGE_ROWS=128,MAX_COVERAGE_BYTES=8*MAX_PAYLOAD_BYTES;
const idOk=x=>typeof x==='string'&&/^[A-Za-z0-9._-]{1,128}$/.test(x);
const scopeOk=s=>typeof s?.tenantId==='string'&&!!s.tenantId&&typeof s?.locationId==='string'&&!!s.locationId;
const fail=(message)=>{throw new Error(message)};
function canonicalUtc(value){
 if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))return null;
 const n=Date.parse(value);if(!Number.isFinite(n))return null;
 const expected=value.includes('.')?value.replace(/\.(\d{1,3})Z$/,(_,v)=>'.'+v.padEnd(3,'0')+'Z'):value.replace(/Z$/,'.000Z');
 return new Date(n).toISOString()===expected?expected:null;
}
const businessDate=opened=>new Date(Date.parse(opened)+7*60*MINUTE).toISOString().slice(0,10);
const integerTime=n=>Number.isSafeInteger(n)&&n>=0&&n<=8.64e15;
export function configuredClosureQueue(scope,env=process.env,now=Date.now()){
 const requested=env.V5_INTELLIGENCE_CLOSURE_QUEUE_SCOPE,raw=env.V5_INTELLIGENCE_CLOSURE_QUEUE_FROM;
 if(requested===undefined&&raw===undefined)return {state:'unconfigured'};
 if(!scopeOk(scope)||requested!==scope.tenantId+'/'+scope.locationId||env.PLATFORM_TENANT_ID!==scope.tenantId||env.PLATFORM_LOCATION_ID!==scope.locationId)return {state:'unavailable'};
 const from=canonicalUtc(raw);if(!from||!integerTime(now)||Date.parse(from)>now)return {state:'unavailable'};
 return {state:'enabled',from};
}
export function migrateIntelligenceClosureQueue(db){
 db.exec(`CREATE TABLE IF NOT EXISTS intelligence_closure_activation(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,from_time TEXT NOT NULL,recorded_at INTEGER NOT NULL,PRIMARY KEY(tenant_id,location_id)) WITHOUT ROWID, STRICT;
 CREATE TABLE IF NOT EXISTS intelligence_closure_scan(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,checked_at INTEGER NOT NULL,coverage TEXT NOT NULL CHECK(coverage IN ('available','partial')),batch_full INTEGER NOT NULL CHECK(batch_full IN (0,1)),PRIMARY KEY(tenant_id,location_id)) WITHOUT ROWID, STRICT;
 CREATE TABLE IF NOT EXISTS intelligence_closure_queue(
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL,
 opened_at TEXT,closed_at TEXT,business_date TEXT,discovered_at INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','running','ready','unavailable')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),next_attempt_at INTEGER NOT NULL,
 claim_id TEXT,lease_until INTEGER,generated_at INTEGER,
 coverage TEXT NOT NULL CHECK(coverage IN ('pending','available','partial','missing','unavailable')),
 reason_code TEXT,
 PRIMARY KEY(tenant_id,location_id,shift_id),
 CHECK((state='running' AND claim_id IS NOT NULL AND lease_until IS NOT NULL) OR (state<>'running' AND claim_id IS NULL AND lease_until IS NULL)),
 CHECK(state<>'ready' OR (generated_at IS NOT NULL AND coverage IN ('available','partial','missing')))
 ) WITHOUT ROWID, STRICT;
 CREATE INDEX IF NOT EXISTS intelligence_closure_ready ON intelligence_closure_queue(tenant_id,location_id,state,next_attempt_at,closed_at,shift_id);
 CREATE INDEX IF NOT EXISTS intelligence_closure_recent ON intelligence_closure_queue(tenant_id,location_id,state,closed_at DESC,shift_id);
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_activation_no_update BEFORE UPDATE ON intelligence_closure_activation BEGIN SELECT RAISE(ABORT,'Closure activation boundary is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_activation_no_delete BEFORE DELETE ON intelligence_closure_activation BEGIN SELECT RAISE(ABORT,'Closure activation boundary is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_ready_no_update BEFORE UPDATE ON intelligence_closure_queue WHEN OLD.state='ready' BEGIN SELECT RAISE(ABORT,'Initial closure briefing state is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_queue_no_delete BEFORE DELETE ON intelligence_closure_queue BEGIN SELECT RAISE(ABORT,'Closure queue retention requires reviewed migration'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_activation_no_replace BEFORE INSERT ON intelligence_closure_activation WHEN EXISTS (SELECT 1 FROM intelligence_closure_activation WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id) BEGIN SELECT RAISE(ABORT,'Closure activation boundary is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_queue_no_replace BEFORE INSERT ON intelligence_closure_queue WHEN EXISTS (SELECT 1 FROM intelligence_closure_queue WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND shift_id=NEW.shift_id) BEGIN SELECT RAISE(ABORT,'Closure queue retention requires reviewed migration'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_identity_no_update BEFORE UPDATE OF tenant_id,location_id,shift_id,opened_at,closed_at,business_date,discovered_at ON intelligence_closure_queue WHEN OLD.tenant_id IS NOT NEW.tenant_id OR OLD.location_id IS NOT NEW.location_id OR OLD.shift_id IS NOT NEW.shift_id OR OLD.opened_at IS NOT NEW.opened_at OR OLD.closed_at IS NOT NEW.closed_at OR OLD.business_date IS NOT NEW.business_date OR OLD.discovered_at IS NOT NEW.discovered_at BEGIN SELECT RAISE(ABORT,'Closure queue identity is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_scan_no_delete BEFORE DELETE ON intelligence_closure_scan BEGIN SELECT RAISE(ABORT,'Closure scan retention requires reviewed migration'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_scan_identity_no_update BEFORE UPDATE OF tenant_id,location_id ON intelligence_closure_scan WHEN OLD.tenant_id IS NOT NEW.tenant_id OR OLD.location_id IS NOT NEW.location_id BEGIN SELECT RAISE(ABORT,'Closure scan identity is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_briefing_no_update BEFORE UPDATE ON intelligence_shift_briefings WHEN EXISTS (SELECT 1 FROM intelligence_closure_queue WHERE tenant_id=OLD.tenant_id AND location_id=OLD.location_id AND shift_id=OLD.shift_id AND state='ready') BEGIN SELECT RAISE(ABORT,'Initial closure briefing is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_briefing_no_delete BEFORE DELETE ON intelligence_shift_briefings WHEN EXISTS (SELECT 1 FROM intelligence_closure_queue WHERE tenant_id=OLD.tenant_id AND location_id=OLD.location_id AND shift_id=OLD.shift_id AND state='ready') BEGIN SELECT RAISE(ABORT,'Initial closure briefing is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS intelligence_closure_briefing_no_replace BEFORE INSERT ON intelligence_shift_briefings WHEN EXISTS (SELECT 1 FROM intelligence_closure_queue WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND shift_id=NEW.shift_id AND state='ready') BEGIN SELECT RAISE(ABORT,'Initial closure briefing is immutable'); END;
 `);
}
function scopedParams(scope){if(!scopeOk(scope))fail('Verified scope required.');return [scope.tenantId,scope.locationId]}
function assertProof(db,scope,prove){
 if(typeof prove!=='function')fail('Dedicated scope proof is unavailable.');
 const proof=prove({db,...scope});if(proof!==true)fail('Dedicated scope proof failed.');
}
function exactShift(db,scope,id){
 const cols=db.prepare('PRAGMA table_info(shifts)').all().map(r=>r.name);
 if(!cols.includes('id')||!cols.includes('opened_at')||!cols.includes('closed_at'))fail('Shift source unavailable.');
 const predicates=['id=?'],args=[id];
 for(const [col,value] of [['tenant_id',scope.tenantId],['location_id',scope.locationId]])if(cols.includes(col)){predicates.push('('+col+'=? OR '+col+' IS NULL)');args.push(value);}
 return db.prepare('SELECT id,opened_at,closed_at FROM shifts WHERE '+predicates.join(' AND ')).get(...args);
}
function validateClosure(row,from,now){
 const open=canonicalUtc(row?.opened_at),close=canonicalUtc(row?.closed_at);
 if(!idOk(row?.id)||!open||!close||Date.parse(close)<Date.parse(open)||Date.parse(close)<Date.parse(from)||Date.parse(close)>now)return null;
 return {id:row.id,openedAt:open,closedAt:close,businessDate:businessDate(open)};
}
function briefPayload(raw,closure){
 if(typeof raw!=='string'||Buffer.byteLength(raw)>MAX_PAYLOAD_BYTES||!idOk(closure?.id))return null;
 const opened=canonicalUtc(closure.openedAt),closed=canonicalUtc(closure.closedAt);
 if(!opened||!closed||opened!==closure.openedAt||closed!==closure.closedAt||Date.parse(closed)<Date.parse(opened)||businessDate(opened)!==closure.businessDate)return null;
 try{const p=JSON.parse(raw),period=p?.period;if(period?.shiftId!==closure.id||period.status!=='closed'||canonicalUtc(period.fromTime)!==closure.openedAt||canonicalUtc(period.toTime)!==closure.closedAt||period.businessDate!==closure.businessDate||!['available','partial','missing'].includes(p.status)||p.mode!=='deterministic'||!Array.isArray(p.metrics)||!Array.isArray(p.alerts)||!Array.isArray(p.recommendations)||!Array.isArray(p.missing)||!Array.isArray(p.sources))return null;return p;}catch{return null;}
}
const generatedForClosure=(value,closure)=>integerTime(value)&&value>=Date.parse(closure.closedAt);
function activation(db,keys,from,now,create=false){const existing=db.prepare('SELECT from_time FROM intelligence_closure_activation WHERE tenant_id=? AND location_id=?').get(...keys);if(!existing&&create){db.prepare('INSERT INTO intelligence_closure_activation(tenant_id,location_id,from_time,recorded_at) VALUES(?,?,?,?)').run(...keys,from,now);return;}if(existing?.from_time!==from)fail('Closure activation boundary differs from retained configuration.');}
function txn(db,fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){db.exec('ROLLBACK');throw e;}}
export function discoverIntelligenceClosures({db,scope,from,now=Date.now(),prove,limit=MAX_DISCOVER}){
 const keys=scopedParams(scope),start=canonicalUtc(from);
 if(!start||!integerTime(now)||Date.parse(start)>now||!Number.isInteger(limit)||limit<1||limit>MAX_DISCOVER)fail('Invalid closure discovery boundary.');
 const cols=db.prepare('PRAGMA table_info(shifts)').all().map(r=>r.name);
 if(!cols.includes('id')||!cols.includes('opened_at')||!cols.includes('closed_at'))fail('Shift source unavailable.');
 const where=['s.closed_at IS NOT NULL',"typeof(s.id)='text'",'length(s.id) BETWEEN 1 AND 128','julianday(s.closed_at)>=julianday(?)','julianday(s.closed_at)<=julianday(?)'],args=[start,new Date(now).toISOString()];
 for(const [col,value] of [['tenant_id',scope.tenantId],['location_id',scope.locationId]])if(cols.includes(col)){where.push('(s.'+col+'=? OR s.'+col+' IS NULL)');args.push(value);}
 const sql='SELECT s.id,s.opened_at,s.closed_at FROM shifts s WHERE '+where.join(' AND ')+' AND NOT EXISTS(SELECT 1 FROM intelligence_closure_queue q WHERE q.tenant_id=? AND q.location_id=? AND q.shift_id=s.id) ORDER BY julianday(s.closed_at),s.id LIMIT ?';
 return txn(db,()=>{
  assertProof(db,scope,prove);
  activation(db,keys,start,now,true);
  const rows=db.prepare(sql).all(...args,...keys,limit);
  let scheduled=0,reused=0,unavailable=0;
  for(const row of rows){
   const closure=validateClosure(row,start,now);
   const old=closure?db.prepare("SELECT generated_at,payload_json FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='ready'").get(...keys,row.id):null;
   const payload=old?briefPayload(old.payload_json,closure):null,adopted=!!payload&&generatedForClosure(old.generated_at,closure);
   const state=!closure||old&&!adopted?'unavailable':adopted?'ready':'pending';
   db.prepare('INSERT INTO intelligence_closure_queue(tenant_id,location_id,shift_id,opened_at,closed_at,business_date,discovered_at,state,attempts,next_attempt_at,generated_at,coverage,reason_code) VALUES(?,?,?,?,?,?,?,?,0,?,?,?,?)').run(...keys,row.id,closure?.openedAt??null,closure?.closedAt??null,closure?.businessDate??null,now,state,now,adopted?old.generated_at:null,adopted?payload.status:state==='pending'?'pending':'unavailable',!closure?'invalid_closure':old&&!adopted?'prior_briefing_unverified':null);
   if(state==='pending')scheduled++;else if(state==='ready')reused++;else unavailable++;
  }
  // A timestamp that cannot be ordered cannot establish an all-clear; valid
  // closures still proceed. Do not guess a business date for malformed rows.
  const malformed=!!db.prepare("SELECT 1 FROM shifts WHERE closed_at IS NOT NULL AND (julianday(closed_at) IS NULL OR typeof(id)<>'text' OR length(id)<1 OR length(id)>128 OR julianday(closed_at)>julianday(?)) LIMIT 1").get(new Date(now).toISOString());
  const unavailableRetained=!!db.prepare("SELECT 1 FROM intelligence_closure_queue WHERE tenant_id=? AND location_id=? AND state='unavailable' LIMIT 1").get(...keys);
  const coverage=malformed||unavailableRetained?'partial':'available',batchFull=rows.length===limit;
  db.prepare('INSERT INTO intelligence_closure_scan(tenant_id,location_id,checked_at,coverage,batch_full) VALUES(?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET checked_at=excluded.checked_at,coverage=excluded.coverage,batch_full=excluded.batch_full').run(...keys,now,coverage,Number(batchFull));
  return {scheduled,reused,unavailable,coverage,batchFull};
 });
}
export function claimIntelligenceClosure({db,scope,from,now=Date.now(),prove}){
 const keys=scopedParams(scope),start=canonicalUtc(from);if(!start||!integerTime(now)||Date.parse(start)>now)fail('Invalid claim boundary.');
 return txn(db,()=>{
  assertProof(db,scope,prove);
  activation(db,keys,start,now);
  db.prepare("UPDATE intelligence_closure_queue SET state='unavailable',coverage='unavailable',claim_id=NULL,lease_until=NULL,reason_code='retries_exhausted' WHERE tenant_id=? AND location_id=? AND state='running' AND attempts>=? AND lease_until<=?").run(...keys,MAX_ATTEMPTS,now);
  // Keep the oldest eligible closure ahead of later work; a retry backoff
  // never blocks unrelated closures, and stale leases are reclaimed once.
  const row=db.prepare("SELECT * FROM intelligence_closure_queue WHERE tenant_id=? AND location_id=? AND attempts<? AND closed_at>=? AND ((state='pending' AND next_attempt_at<=?) OR (state='running' AND lease_until<=?)) ORDER BY closed_at,shift_id LIMIT 1").get(...keys,MAX_ATTEMPTS,start,now,now);
  if(!row)return null;
  const closure=validateClosure(exactShift(db,scope,row.shift_id),start,now);
  if(!closure||closure.openedAt!==row.opened_at||closure.closedAt!==row.closed_at||closure.businessDate!==row.business_date){
   db.prepare("UPDATE intelligence_closure_queue SET state='unavailable',coverage='unavailable',claim_id=NULL,lease_until=NULL,reason_code='closure_changed' WHERE tenant_id=? AND location_id=? AND shift_id=?").run(...keys,row.shift_id);
   return {status:'unavailable'};
  }
  const prior=db.prepare("SELECT generated_at,payload_json FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='ready'").get(...keys,row.shift_id);
  if(prior){
   const payload=briefPayload(prior.payload_json,closure),ok=!!payload&&generatedForClosure(prior.generated_at,closure);
   db.prepare("UPDATE intelligence_closure_queue SET state=?,coverage=?,generated_at=?,claim_id=NULL,lease_until=NULL,reason_code=? WHERE tenant_id=? AND location_id=? AND shift_id=?").run(ok?'ready':'unavailable',ok?payload.status:'unavailable',ok?prior.generated_at:null,ok?null:'prior_briefing_unverified',...keys,row.shift_id);
   return {status:ok?'reused':'unavailable',shiftId:closure.id};
  }
  const claimId=randomUUID(),attempt=row.attempts+1;
  const changed=db.prepare("UPDATE intelligence_closure_queue SET state='running',attempts=?,claim_id=?,lease_until=?,next_attempt_at=?,reason_code=NULL WHERE tenant_id=? AND location_id=? AND shift_id=? AND attempts=? AND ((state='pending' AND next_attempt_at<=?) OR (state='running' AND lease_until<=?))").run(attempt,claimId,now+LEASE_MS,now,...keys,row.shift_id,row.attempts,now,now);
  return changed.changes===1?{status:'claimed',...closure,claimId,attempt,attemptedAt:now}:null;
 });
}
function claimRow(db,scope,job,now){return db.prepare("SELECT * FROM intelligence_closure_queue WHERE tenant_id=? AND location_id=? AND shift_id=? AND state='running' AND claim_id=? AND lease_until>?").get(...scopedParams(scope),job.id,job.claimId,now)}
export function finishIntelligenceClosure({db,scope,from,job,payload,now=Date.now(),prove}){
 const keys=scopedParams(scope),start=canonicalUtc(from);if(!start||!integerTime(now))fail('Invalid finish boundary.');
 return txn(db,()=>{
  assertProof(db,scope,prove);
  activation(db,keys,start,now);
  const row=claimRow(db,scope,job,now);if(!row)return {status:'lost_claim'};
  const closure=validateClosure(exactShift(db,scope,job.id),start,now);
  if(!closure||closure.openedAt!==row.opened_at||closure.closedAt!==row.closed_at||closure.businessDate!==row.business_date)fail('Closure identity changed.');
  const json=JSON.stringify(payload);if(typeof json!=='string'||Buffer.byteLength(json)>MAX_PAYLOAD_BYTES||!briefPayload(json,closure))fail('Initial briefing scope or coverage invalid.');
  const prior=db.prepare("SELECT generated_at,payload_json FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='ready'").get(...keys,job.id);
  let use=payload,generated=now;
  if(prior){use=briefPayload(prior.payload_json,closure);generated=prior.generated_at;if(!use||!generatedForClosure(generated,closure))fail('Prior briefing is not verifiable.');}
  else db.prepare(`INSERT INTO intelligence_shift_briefings(tenant_id,location_id,shift_id,outcome,attempts,attempted_at,generated_at,payload_json) VALUES(?,?,?,'ready',?,?,?,?)
   ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET outcome='ready',attempts=max(intelligence_shift_briefings.attempts,excluded.attempts),attempted_at=excluded.attempted_at,generated_at=excluded.generated_at,payload_json=excluded.payload_json
   WHERE intelligence_shift_briefings.outcome!='ready'`).run(...keys,job.id,row.attempts,job.attemptedAt,now,json);
  const changed=db.prepare("UPDATE intelligence_closure_queue SET state='ready',coverage=?,generated_at=?,claim_id=NULL,lease_until=NULL,reason_code=NULL WHERE tenant_id=? AND location_id=? AND shift_id=? AND state='running' AND claim_id=?").run(use.status,generated,...keys,job.id,job.claimId);
  if(changed.changes!==1)fail('Closure claim changed.');
  return {status:'ready',shiftId:job.id,coverage:use.status,reused:!!prior};
 });
}
export function failIntelligenceClosure({db,scope,job,now=Date.now()}){
 if(!integerTime(now))fail('Invalid retry boundary.');
 const keys=scopedParams(scope);
 return txn(db,()=>{
  const row=claimRow(db,scope,job,now);if(!row)return {status:'lost_claim'};
  const terminal=row.attempts>=MAX_ATTEMPTS,state=terminal?'unavailable':'pending';
  db.prepare("UPDATE intelligence_closure_queue SET state=?,coverage=?,next_attempt_at=?,claim_id=NULL,lease_until=NULL,reason_code=? WHERE tenant_id=? AND location_id=? AND shift_id=? AND state='running' AND claim_id=?").run(state,terminal?'unavailable':'pending',now+LEASE_MS,terminal?'retries_exhausted':'generation_failed',...keys,job.id,job.claimId);
  return {status:terminal?'unavailable':'retrying',shiftId:job.id};
 });
}
export function readIntelligenceClosureState({db,scope,shiftId}){
 if(!idOk(shiftId))return null;const keys=scopedParams(scope);
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intelligence_closure_queue'").get())return null;
 const row=db.prepare('SELECT state,attempts,coverage,business_date,opened_at,closed_at,generated_at FROM intelligence_closure_queue WHERE tenant_id=? AND location_id=? AND shift_id=?').get(...keys,shiftId);
 if(!row)return null;
 if(row.state==='ready'){const prior=db.prepare("SELECT generated_at,payload_json FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='ready'").get(...keys,shiftId);const p=prior&&briefPayload(prior.payload_json,{id:shiftId,openedAt:row.opened_at,closedAt:row.closed_at,businessDate:row.business_date});if(!p||!generatedForClosure(row.generated_at,{closedAt:row.closed_at})||prior.generated_at!==row.generated_at||p.status!==row.coverage)return {status:'unavailable',coverage:'unavailable',businessDate:row.business_date,generatedAt:null};}
 return {status:row.state==='pending'&&row.attempts>0?'retrying':row.state,coverage:row.coverage,businessDate:row.business_date,generatedAt:row.generated_at!==null?new Date(row.generated_at).toISOString():null};
}

export function readIntelligenceClosureCoverage({db,scope}){
 const keys=scopedParams(scope);
 // The read-only savepoint pins counts and payload inspection to one snapshot
 // even if another service commits a closure during the request.
 db.exec('SAVEPOINT intelligence_closure_coverage_read');
 try{
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intelligence_closure_scan'").get())return null;
 const scan=db.prepare('SELECT checked_at,coverage,batch_full FROM intelligence_closure_scan WHERE tenant_id=? AND location_id=?').get(...keys);if(!scan)return null;
 const counts=Object.fromEntries(db.prepare("SELECT state,count(*) AS n FROM intelligence_closure_queue WHERE tenant_id=? AND location_id=? GROUP BY state").all(...keys).map(r=>[r.state,r.n]));
 // A retained ready counter is not proof of a valid immutable payload. Inspect
 // newest closures first, with bounded rows and total payload bytes; uninspected
 // older rows are explicitly unverified, not ready, and force partial coverage.
 const inspectedRows=db.prepare(`SELECT q.shift_id,q.opened_at,q.closed_at,q.business_date,q.generated_at AS queue_generated_at,q.coverage AS queue_coverage,
 b.generated_at AS brief_generated_at,
 CASE WHEN typeof(b.payload_json)='text' THEN length(CAST(b.payload_json AS BLOB)) ELSE NULL END AS payload_bytes,
 CASE WHEN typeof(b.payload_json)='text' AND length(CAST(b.payload_json AS BLOB))<=? THEN b.payload_json ELSE NULL END AS payload_json
 FROM intelligence_closure_queue q LEFT JOIN intelligence_shift_briefings b
 ON b.tenant_id=q.tenant_id AND b.location_id=q.location_id AND b.shift_id=q.shift_id AND b.outcome='ready'
 WHERE q.tenant_id=? AND q.location_id=? AND q.state='ready'
 ORDER BY q.closed_at DESC,q.shift_id LIMIT ?`).iterate(MAX_PAYLOAD_BYTES,...keys,MAX_COVERAGE_ROWS);
 let inspected=0,bytes=0,ready=0,invalid=0,readyWithIncompleteEvidence=0;
 for(const row of inspectedRows){
  const raw=row.payload_json,readBytes=typeof raw==='string'?row.payload_bytes:0;
  if(!Number.isSafeInteger(readBytes)||readBytes<0){inspected++;invalid++;continue;}
  if(bytes+readBytes>MAX_COVERAGE_BYTES)break;
  bytes+=readBytes;inspected++;
  const closure={id:row.shift_id,openedAt:row.opened_at,closedAt:row.closed_at,businessDate:row.business_date};
  const payload=generatedForClosure(row.queue_generated_at,closure)&&row.brief_generated_at===row.queue_generated_at
   ?briefPayload(raw,closure):null;
  if(!payload||payload.status!==row.queue_coverage){invalid++;continue;}
  ready++;if(payload.status!=='available')readyWithIncompleteEvidence++;
 }
 const unverifiedReady=Math.max(0,(counts.ready||0)-inspected);
 const activation=db.prepare('SELECT from_time FROM intelligence_closure_activation WHERE tenant_id=? AND location_id=?').get(...keys);
 return {checkedAt:new Date(scan.checked_at).toISOString(),activationFrom:activation?.from_time??null,
 coverage:scan.coverage==='partial'||(counts.unavailable||0)>0||invalid>0||unverifiedReady>0||readyWithIncompleteEvidence>0?'partial':'available',
 batchFull:scan.batch_full===1,pending:(counts.pending||0)+(counts.running||0),unavailable:(counts.unavailable||0)+invalid,
 ready,unverifiedReady,readyWithIncompleteEvidence,verificationLimited:unverifiedReady>0};
 }finally{db.exec('RELEASE SAVEPOINT intelligence_closure_coverage_read');}
}
