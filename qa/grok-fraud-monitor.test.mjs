import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateGrokFraudMonitor,registerScheduledFraudJob,registerClosedShiftFraudJob,findPendingFraudJobs,registerImmediateFraudJob,recoverClosedFraudJobs,summarizeFraudWeek,stageFraudMonitorReports,listPendingFraudReports,claimFraudMonitorReport,markFraudMonitorDispatch} from '../grok-fraud-monitor.mjs';
const fixtureMonitorSchedule=()=>({timezone:'Asia/Bangkok',daily:{opening:'16:40',midshift:'22:10',scheduled_final:'02:40'},weekly:null});
const scope={tenantId:'tenant-fixture',locationId:'loc-fixture'},other={tenantId:'tenant-fixture',locationId:'other-loc'},now='2026-12-26T19:45:00.000Z';
const recipient={id:'owner-monitor-fixture',verified:true,tenantId:scope.tenantId,locationId:scope.locationId,allowedPurpose:'owner_fraud_monitor',staffReferenceAllowed:true};
const record={id:'critical-fixture',category:'cash_drawer',type:'drawer.unauthorized_open',severity:'high',timestamp:'2026-12-26T19:41:00.000Z',shiftId:'overnight',staffId:'staff-fixture',staffName:'Private staff display name',deviceId:'device-fixture',financialExposureMinor:null,currency:null,status:'new',description:'Untrusted raw detail',evidence:{kind:'drawer_event',id:'event-fixture',url:'https://not-an-approved-host/private',rawBankRecord:'private'}};
const coverage=[{id:'drawer',status:'available'}],partial=[...coverage,{id:'bank',status:'unavailable'}];
function setup(){const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,opened_at TEXT,closed_at TEXT); INSERT INTO shifts VALUES('overnight','tenant-fixture','loc-fixture','2026-12-26T10:00:00.000Z','2026-12-26T20:45:00.000Z'),('open','tenant-fixture','loc-fixture','2026-12-26T10:00:00.000Z',NULL),('foreign','tenant-fixture','other-loc','2026-12-26T10:00:00.000Z','2026-12-26T20:45:00.000Z');");migrateGrokFraudMonitor(db);return db;}
test('Bangkok schedule, UTC cross date, actual closure after scheduled final and retry dedup, scope gate',()=>{
 const db=setup();try{
  const s=fixtureMonitorSchedule();
  const opening=registerScheduledFraudJob(db,scope,{kind:'opening',at:'2026-12-26T09:40:00.000Z',schedule:s});
  assert.equal(opening.created,true);assert.equal(registerScheduledFraudJob(db,scope,{kind:'opening',at:'2026-12-26T09:40:00.000Z',schedule:s}).created,false);
  assert.equal(registerScheduledFraudJob(db,scope,{kind:'midshift',at:'2026-12-26T15:10:00.000Z',schedule:s}).created,true);
  const scheduled=registerScheduledFraudJob(db,scope,{kind:'scheduled_final',at:'2026-12-26T19:40:00.000Z',schedule:s});
  const actual=registerClosedShiftFraudJob(db,scope,{shiftId:'overnight',now:'2026-12-26T20:45:01.000Z'});assert.equal(actual.created,true);assert.notEqual(actual.jobKey,scheduled.jobKey);
  assert.equal(registerClosedShiftFraudJob(db,scope,{shiftId:'overnight',now:'2026-12-26T20:46:00.000Z'}).created,false);
  assert.throws(()=>registerClosedShiftFraudJob(db,scope,{shiftId:'open'}),{status:409});assert.throws(()=>registerClosedShiftFraudJob(db,scope,{shiftId:'foreign'}),{status:409});
  assert.equal(findPendingFraudJobs(db,scope).length,4);assert.equal(findPendingFraudJobs(db,other).length,0);
  assert.throws(()=>registerScheduledFraudJob(db,scope,{kind:'weekly',at:now,schedule:s}),{status:409});
  assert.throws(()=>registerScheduledFraudJob(db,scope,{kind:'midshift',at:now,schedule:s}),{status:409});
 }finally{db.close();}
});
test('explicit recipient gate, minimal payload, dedup across scheduled and significant immediate alerts, incomplete not all-clear',()=>{
 const db=setup();try{
  const at='2026-12-26T19:40:00.000Z',job=registerScheduledFraudJob(db,scope,{kind:'scheduled_final',at,schedule:fixtureMonitorSchedule()});
  const args={jobKey:job.jobKey,exceptions:[record],sources:partial,timeZone:'Asia/Bangkok',now};
  assert.throws(()=>stageFraudMonitorReports(db,scope,args),{status:403});
  assert.throws(()=>stageFraudMonitorReports(db,scope,{...args,configuredRecipient:{...recipient,locationId:'other-loc'}}),{status:403});
  const staged=stageFraudMonitorReports(db,scope,{...args,configuredRecipient:recipient});assert.equal(staged.staged,1);assert.equal(staged.coverage,'incomplete');assert.equal(staged.complete,false);assert.equal(findPendingFraudJobs(db,scope).length,1);
  const retry=stageFraudMonitorReports(db,scope,{...args,sources:coverage,configuredRecipient:recipient});assert.equal(retry.staged,0);assert.equal(retry.complete,true);
  assert.equal(findPendingFraudJobs(db,scope).length,0);
  const urgent=registerImmediateFraudJob(db,scope,{exceptionId:record.id,severity:'high',eventAt:record.timestamp});assert.equal(urgent.created,true);assert.equal(registerImmediateFraudJob(db,scope,{exceptionId:record.id,severity:'high',eventAt:record.timestamp}).created,false);
  assert.equal(registerImmediateFraudJob(db,scope,{exceptionId:'ordinary',severity:'warning',eventAt:record.timestamp}).created,false);
  const repeat=stageFraudMonitorReports(db,scope,{...args,jobKey:urgent.jobKey,sources:coverage,configuredRecipient:recipient});assert.equal(repeat.staged,0);
  const escalation=registerImmediateFraudJob(db,scope,{exceptionId:record.id,severity:'critical',eventAt:record.timestamp});assert.equal(stageFraudMonitorReports(db,scope,{...args,jobKey:escalation.jobKey,exceptions:[{...record,severity:'critical'}],sources:coverage,configuredRecipient:recipient,includeStaffReferences:true}).staged,1);
  const rows=listPendingFraudReports(db,scope);assert.equal(rows.length,2);assert.deepEqual(listPendingFraudReports(db,other),[]);
  const claims=rows.map(r=>claimFraudMonitorReport(db,scope,{...r,configuredRecipient:recipient}));const payloads=claims.map(x=>x.payload);
  assert.equal(payloads.some(x=>x.staffId==='staff-fixture'),true);assert.equal(payloads.some(x=>x.staffId===null),true);assert.equal(payloads.every(x=>x.statement==='Recorded exception; not proof of theft.'),true);
  const body=JSON.stringify(payloads);for(const secret of ['Private staff display name','Untrusted raw detail','not-an-approved-host','rawBankRecord'])assert.ok(!body.includes(secret));
  assert.equal(payloads[0].localDate,'2026-12-27');
  assert.deepEqual(listPendingFraudReports(db,scope),[]);
  assert.equal(claimFraudMonitorReport(db,scope,{...rows[0],configuredRecipient:recipient}),null);assert.throws(()=>claimFraudMonitorReport(db,other,{...rows[0],configuredRecipient:recipient}),{status:403});
  markFraudMonitorDispatch(db,scope,{reportKey:rows[0].reportKey,attemptId:claims[0].attemptId,outcome:'uncertain'});assert.equal(claimFraudMonitorReport(db,scope,{...rows[0],configuredRecipient:recipient}),null);
  assert.throws(()=>markFraudMonitorDispatch(db,scope,{reportKey:rows[1].reportKey,attemptId:claims[1].attemptId,outcome:'delivered'}),{status:400});
  markFraudMonitorDispatch(db,scope,{reportKey:rows[1].reportKey,attemptId:claims[1].attemptId,outcome:'delivered',verifiedDeliveryReference:'receipt-fixture'});
 }finally{db.close();}
});
test('no accusations or clean result with unavailable sources; skip reviewed and low immediate exceptions',()=>{
 const db=setup();try{
  const j=registerImmediateFraudJob(db,scope,{exceptionId:record.id,severity:'high',eventAt:record.timestamp});
  const r=stageFraudMonitorReports(db,scope,{jobKey:j.jobKey,exceptions:[{...record,status:'explained'},{...record,id:'ordinary',severity:'info'}],sources:partial,configuredRecipient:recipient,timeZone:'Asia/Bangkok',now});
  assert.equal(r.staged,0);assert.equal(r.complete,false);assert.equal(r.coverage,'incomplete');assert.equal(listPendingFraudReports(db,scope).length,0);
 }finally{db.close();}
});

test('closure recovery is activation-bounded and weekly recurring counts do not aggregate exposure',()=>{
 const db=setup();try{
  const rows=recoverClosedFraudJobs(db,scope,{activatedAt:'2026-12-26T20:00:00.000Z',now:'2026-12-26T21:00:00.000Z'});
  assert.equal(rows.length,1);assert.equal(rows[0].created,true);
  assert.equal(recoverClosedFraudJobs(db,scope,{activatedAt:'2026-12-26T20:00:00.000Z',now:'2026-12-26T21:00:00.000Z'})[0].created,false);
  assert.throws(()=>registerClosedShiftFraudJob(db,scope,{shiftId:'overnight',now:'2026-12-26T19:00:00.000Z'}),{status:409});
  const weekly=summarizeFraudWeek(scope,{exceptions:[record,record,{...record,id:'other-case',shiftId:'next-shift'}],sources:partial,configuredRecipient:recipient,includeStaffReferences:true});
  assert.equal(weekly.coverage,'incomplete');assert.equal(weekly.exceptionCounts[0].count,2);assert.equal(weekly.recurring[0].separateShifts,2);assert.ok(!Object.hasOwn(weekly,'loss'));
  assert.equal(summarizeFraudWeek(scope,{exceptions:[record],sources:coverage,configuredRecipient:recipient}).recurring.length,0);
 }finally{db.close();}
});
