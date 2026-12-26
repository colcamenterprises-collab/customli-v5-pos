import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {migrateFraudAudit,appendFraudAudit,readFraudAudit,verifyFraudAudit,fraudAuditRoute} from '../fraud-audit.mjs';
const env={PLATFORM_TENANT_ID:'t',PLATFORM_LOCATION_ID:'l'};
const env2={PLATFORM_TENANT_ID:'t',PLATFORM_LOCATION_ID:'l2'};
const foreign={PLATFORM_TENANT_ID:'other',PLATFORM_LOCATION_ID:'o'};
const staff={id:'staff',username:'Cashier',role:'Cashier',tenantId:'t',printLocationVerified:true,device:{id:'device-real-1',mode:'POS',tenantId:'t',locationId:'l'}};
const owner={id:'owner',username:'Owner',role:'Owner',tenantId:'t',printLocationVerified:true,device:null};
const otherOwner={...owner,id:'otherOwner',tenantId:'other'};
const sample=(requestId,overrides={})=>({type:'ticket.cleared',requestId,shiftId:'shift-1',referenceId:'ticket-id',deviceTimestamp:'2026-12-26T22:00:00+07:00',clientDeviceId:'browser-ref',original:{items:[{price:123,quantity:2}],total:246},revised:{items:[],total:0},outcome:'recorded',...overrides});
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,opened_at TEXT); INSERT INTO shifts VALUES('shift-1','t','l','2026-12-25T10:00:00.000Z'),('shift-2','t','l2','2026-12-25T10:00:00.000Z'),('other-shift','other','o','2026-12-25T10:00:00.000Z'),('null-shift',NULL,NULL,'2026-12-25T10:00:00.000Z');");migrateFraudAudit(db);return db;
}
const status=n=>e=>e.status===n;
test('immutable durable event, actor/device derived, canonical replay and correct verified timestamps',()=>{
 const db=fixture();try{
  const first=appendFraudAudit(db,staff,sample('id-1'),env);
  const second=appendFraudAudit(db,staff,sample('id-1',{original:{total:246,items:[{quantity:2,price:123}]}}),env);
  assert.deepEqual(second,{...first,duplicate:true});assert.equal(first.sequence,1);
  const row=readFraudAudit(db,owner,{},env).rows[0];
  assert.equal(row.actorId,'staff');assert.equal(row.deviceId,'device-real-1');assert.equal(row.deviceKind,'registered_device');
  assert.equal(row.deviceTimestamp,'2026-12-26T15:00:00.000Z');assert.equal(row.shiftAttribution,'assigned_scope');
  assert.deepEqual(row.original,{total:246,items:[{price:123,quantity:2}]});assert.equal(row.hash,first.hash);
  assert.throws(()=>appendFraudAudit(db,staff,sample('id-1',{original:{total:247}}),env),status(409));
  assert.equal(readFraudAudit(db,owner,{},env).rows.length,1);assert.equal(verifyFraudAudit(db,owner,env).valid,true);
 }finally{db.close();}
});
test('application mutation and DB update/delete/upsert/REPLACE denied even recursive triggers off',()=>{
 const db=fixture();try{
  appendFraudAudit(db,staff,sample('id-1'),env);
  db.exec('PRAGMA recursive_triggers=OFF;');
  for(const sql of [
   'UPDATE fraud_audit_events SET reason=\'fake\'',
   'DELETE FROM fraud_audit_events',
   'INSERT OR REPLACE INTO fraud_audit_events SELECT * FROM fraud_audit_events',
   'REPLACE INTO fraud_audit_events SELECT * FROM fraud_audit_events',
   "INSERT INTO fraud_audit_events SELECT * FROM fraud_audit_events ON CONFLICT DO NOTHING",
  ].slice(0,4))assert.throws(()=>db.exec(sql),/Fraud audit/);
  const row=db.prepare('SELECT * FROM fraud_audit_events').get();const cols=Object.keys(row);
  const insert=(op,patch)=>db.prepare(op+' INTO fraud_audit_events('+cols.join(',')+') VALUES('+cols.map(()=>'?').join(',')+')').run(...cols.map(k=>Object.hasOwn(patch,k)?patch[k]:row[k]));
  assert.throws(()=>insert('INSERT OR REPLACE',{id:'new-id',request_id:'new-req'}),/sequence/);
  assert.throws(()=>insert('INSERT',{id:'new-id',request_id:'new-req',sequence:3}),/sequence/);
  assert.throws(()=>insert('INSERT',{id:'new-id',request_id:'new-req',sequence:2}),/chain/);
  assert.throws(()=>insert('INSERT OR REPLACE',{id:'new-id',sequence:2,previous_hash:row.event_hash}),/already exists/);
  assert.throws(()=>db.prepare('INSERT INTO fraud_audit_events('+cols.join(',')+') VALUES('+cols.map(()=>'?').join(',')+') ON CONFLICT(id) DO UPDATE SET reason=excluded.reason').run(...cols.map(k=>row[k])),/Fraud audit/);
  const calls=[];for(const m of ['POST','PUT','PATCH','DELETE'])assert.throws(()=>fraudAuditRoute({db,p:'/anti-theft/audit',method:m,user:owner,url:new URL('https://fixture.test/anti-theft/audit'),res:{},send:(...x)=>calls.push(x),env}),status(405));
  assert.equal(calls.length,0);assert.equal(verifyFraudAudit(db,owner,env).events,1);
 }finally{db.close();}
});
test('foreign tenant/outlet/staff cannot read scoped audit or construct event from foreign shift',()=>{
 const db=fixture();try{
  appendFraudAudit(db,staff,sample('id-1'),env);
  appendFraudAudit(db,{...owner,id:'owner-l2'},sample('id-1',{shiftId:'shift-2'}),env2);
  appendFraudAudit(db,otherOwner,sample('id-1',{shiftId:'other-shift'}),foreign);
  assert.equal(readFraudAudit(db,owner,{},env).rows.length,1);
  assert.equal(readFraudAudit(db,owner,{},env2).rows.length,1);
  assert.equal(readFraudAudit(db,otherOwner,{},foreign).rows.length,1);
  assert.equal(readFraudAudit(db,owner,{id:readFraudAudit(db,otherOwner,{},foreign).rows[0].id},env).rows.length,0);
  assert.throws(()=>readFraudAudit(db,staff,{},env),status(403));
  assert.throws(()=>readFraudAudit(db,otherOwner,{},env),status(403));
  assert.throws(()=>appendFraudAudit(db,staff,sample('wrong-shift',{shiftId:'shift-2'}),env),status(409));
  assert.throws(()=>appendFraudAudit(db,staff,sample('other-shift',{shiftId:'other-shift'}),env),status(409));
  assert.throws(()=>appendFraudAudit(db,staff,sample('unknown-shift',{shiftId:'missing'}),env),status(409));
  assert.throws(()=>appendFraudAudit(db,staff,sample('mixed-legacy',{shiftId:'null-shift'}),env),status(409));
  assert.throws(()=>appendFraudAudit(db,{...staff,device:{...staff.device,locationId:'l2'}},sample('other-loc'),env),status(403));
  assert.throws(()=>appendFraudAudit(db,{...staff,device:{...staff.device,mode:'KDS'}},sample('kds'),env),status(403));
  assert.throws(()=>appendFraudAudit(db,{...staff,device:null,printLocationVerified:false},sample('fake browser'),env),status(403));
 }finally{db.close();}
});
test('legacy shift is explicitly unassigned, browser refs distinct, missing shift can be unknown',()=>{
 const db=new DatabaseSync(':memory:');try{
 db.exec("CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,opened_at TEXT); INSERT INTO shifts VALUES('legacy',NULL,'2026-12-25T10:00:00.000Z');");migrateFraudAudit(db);migrateFraudAudit(db);
 appendFraudAudit(db,{...staff,device:null},sample('browser',{shiftId:'legacy'}),env);
 appendFraudAudit(db,{...staff,device:{...staff.device,id:'account:staff:installation000000'}},sample('install',{shiftId:null}),env);
 appendFraudAudit(db,owner,sample('none',{shiftId:null,clientDeviceId:null}),env);
 const rows=readFraudAudit(db,owner,{},env).rows;
 assert.equal(rows[2].shiftAttribution,'legacy_unassigned');assert.equal(rows[2].deviceKind,'unverified_client_reference');
 assert.equal(rows[1].deviceKind,'account_installation_reference');assert.equal(rows[0].deviceKind,'no_device_reference');
 assert.equal(rows[1].shiftAttribution,'none');assert.equal(rows[0].deviceId,null);assert.equal(verifyFraudAudit(db,owner,env).events,3);
 }finally{db.close();}
});
test('shared business transaction rollback and repeat operation produce exactly one audit event',()=>{
 const db=fixture();try{
 db.exec('CREATE TABLE business(id TEXT PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO business VALUES(\'x\');');
 appendFraudAudit(db,staff,sample('atomic'),env);db.exec('ROLLBACK');
 assert.equal(db.prepare('SELECT count(*) n FROM business').get().n,0);
 assert.equal(verifyFraudAudit(db,owner,env).events,0);
 db.exec('BEGIN IMMEDIATE; INSERT INTO business VALUES(\'x\');');const event=appendFraudAudit(db,staff,sample('atomic'),env);db.exec('COMMIT');
 assert.equal(event.sequence,1);assert.equal(appendFraudAudit(db,staff,sample('atomic'),env).duplicate,true);
 assert.equal(db.prepare('SELECT count(*) n FROM business').get().n,1);assert.equal(verifyFraudAudit(db,owner,env).events,1);
 }finally{db.close();}
});
test('legacy attribution and event stream detects gaps, altered values and tail missing checkpoint',()=>{
 const db=fixture();try{
 const a=appendFraudAudit(db,staff,sample('a'),env),b=appendFraudAudit(db,staff,sample('b'),env),c=appendFraudAudit(db,staff,sample('c'),env);
 assert.equal(verifyFraudAudit(db,owner,env,{checkpoint:c}).checkpointVerified,true);
 const triggers=db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('fraud_audit_no_update','fraud_audit_no_delete')").all().map(r=>r.sql);
 db.exec('DROP TRIGGER fraud_audit_no_update; DROP TRIGGER fraud_audit_no_delete;');
 assert.equal(verifyFraudAudit(db,owner,env).protectionValid,false);
 assert.throws(()=>appendFraudAudit(db,staff,sample('blocked'),env),status(409));
 assert.throws(()=>migrateFraudAudit(db),status(409));
 db.prepare('UPDATE fraud_audit_events SET reason=? WHERE id=?').run('tampered',b.id);
 const broken=verifyFraudAudit(db,owner,env);assert.equal(broken.valid,false);assert.equal(broken.firstFailure.sequence,2);
 db.prepare('UPDATE fraud_audit_events SET reason=NULL WHERE id=?').run(b.id);
 assert.equal(verifyFraudAudit(db,owner,env).valid,false,'missing protections cannot be treated as valid even without row changes');
 db.prepare('DELETE FROM fraud_audit_events WHERE id=?').run(c.id);
 // Test-only simulated privileged restoration of original SQL, illustrating
 // why an independently retained checkpoint is still needed after tail loss.
 for(const sql of triggers)db.exec(sql);
 assert.equal(verifyFraudAudit(db,owner,env).valid,true);
 assert.equal(verifyFraudAudit(db,owner,env,{checkpoint:c}).valid,false);
 db.exec('DROP TRIGGER fraud_audit_no_delete');db.prepare('DELETE FROM fraud_audit_events WHERE id=?').run(a.id);
 assert.equal(verifyFraudAudit(db,owner,env).firstFailure.sequence,2);
 }finally{db.close();}
});
test('read pagination, exact type/reference/owner/status filters and shift opening reporting date',()=>{
 const db=fixture();try{
 appendFraudAudit(db,staff,sample('one'),env);
 const event2=appendFraudAudit(db,owner,sample('two',{type:'exception.reviewed',referenceId:'exception-id',original:{status:'new'},revised:{status:'explained'},reason:'Verified'}),env);
 appendFraudAudit(db,owner,sample('three',{type:'exception.reviewed',referenceId:'other-exception-id',shiftId:null}),env);
 const one=readFraudAudit(db,owner,{limit:1},env);
 assert.equal(one.rows.length,1);assert.equal(one.nextBeforeSequence,3);
 const two=readFraudAudit(db,owner,{beforeSequence:one.nextBeforeSequence,limit:1},env);assert.equal(two.rows[0].id,event2.id);
 assert.equal(readFraudAudit(db,owner,{type:'exception.reviewed',referenceId:'exception-id'},env).rows.length,1);
 assert.equal(readFraudAudit(db,owner,{staffId:'staff'},env).rows.length,1);
 assert.equal(readFraudAudit(db,owner,{deviceId:'device-real-1'},env).rows.length,1);
 assert.equal(readFraudAudit(db,owner,{basis:'shift_opened',from:'2026-12-25T00:00:00Z',to:'2026-12-25T23:59:59Z'},env).rows.length,2);
 assert.equal(readFraudAudit(db,owner,{from:'2026-12-25T00:00:00Z',to:'2026-12-25T23:59:59Z'},env).rows.length,0);
 assert.throws(()=>readFraudAudit(db,owner,{tenantId:'other'},env),status(400));
 assert.throws(()=>readFraudAudit(db,owner,{limit:201},env),status(400));
 assert.throws(()=>readFraudAudit(db,owner,{from:'invalid'},env),status(400));
 }finally{db.close();}
});
test('reject raw secret evidence, unknown identity fields and conflicting replay device',()=>{
 const db=fixture();try{
 assert.throws(()=>appendFraudAudit(db,staff,sample('s',{original:{password:'do-not-store'}}),env),status(400));
 assert.throws(()=>appendFraudAudit(db,staff,sample('s',{actorId:'pretender'}),env),status(400));
 assert.throws(()=>appendFraudAudit(db,staff,sample('s',{deviceTimestamp:'invalid'}),env),status(400));
 appendFraudAudit(db,staff,sample('s'),env);
 assert.throws(()=>appendFraudAudit(db,{...staff,device:{...staff.device,id:'device-other'}},sample('s'),env),status(409));
 assert.equal(verifyFraudAudit(db,owner,env).events,1);
 }finally{db.close();}
});

test('replaced trigger, dropped table or altered schema is explicitly invalid; append/read/migrate fail closed',()=>{
 const db=fixture();try{
  appendFraudAudit(db,staff,sample('one'),env);
  db.exec("DROP TRIGGER fraud_audit_no_update; CREATE TRIGGER fraud_audit_no_update BEFORE UPDATE ON fraud_audit_events BEGIN SELECT 1; END;");
  const check=verifyFraudAudit(db,owner,env);assert.equal(check.protectionValid,false);assert.equal(check.valid,false);assert(check.firstFailure.objects.includes('fraud_audit_no_update'));
  assert.throws(()=>appendFraudAudit(db,staff,sample('two'),env),status(409));
  assert.throws(()=>readFraudAudit(db,owner,{},env),status(409));assert.throws(()=>migrateFraudAudit(db),status(409));
  db.exec('DROP TABLE fraud_audit_events');
  const missing=verifyFraudAudit(db,owner,env);assert.equal(missing.valid,false);assert.equal(missing.events,null);assert.equal(missing.firstFailure.reason,'audit_schema_missing_or_changed');
 }finally{db.close();}
});
