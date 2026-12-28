import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {manageDailyClose,migrateDailyCloseArchives,installDailyCloseOwnerAuditGuards,requireDailyCloseOwnerAuditGuards} from '../daily-close-owner.mjs';

function fixture({guards=true}={}){
 const db=new DatabaseSync(':memory:'); db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE shifts(id TEXT PRIMARY KEY,closed_at TEXT);
 INSERT INTO shifts VALUES('s','2026-12-26T18:00:00Z'),('other','2026-12-26T18:00:00Z');
 CREATE TABLE shift_reconciliations(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,shift_id TEXT,status TEXT,payload_json TEXT,updated_at TEXT);
 CREATE TABLE shift_reconciliation_audit(id TEXT PRIMARY KEY,action TEXT,previous_json TEXT,next_json TEXT);
 CREATE TABLE stock_counts(id TEXT PRIMARY KEY,shift_id TEXT,tenant_id TEXT,location_id TEXT,status TEXT,schedule_id TEXT,nightly_snapshot_json TEXT);
 CREATE TABLE stock_count_entries(count_id TEXT,item_id TEXT,quantity_base REAL,PRIMARY KEY(count_id,item_id));
 CREATE TABLE stock_variance_snapshots(count_id TEXT,item_id TEXT,calculation_json TEXT,PRIMARY KEY(count_id,item_id));
 INSERT INTO stock_counts VALUES('c','s','t','l','submitted',NULL,'[{"id":"roll","factor":12,"unit":"pack"}]'),('foreign','s','x','l','submitted',NULL,'[{"id":"roll","factor":1}]');
 INSERT INTO stock_count_entries VALUES('c','roll',24),('foreign','roll',1);
 INSERT INTO stock_variance_snapshots VALUES('c','roll','{"expected":36,"closing":24,"difference":-12,"toleranceBase":5,"status":"outside_tolerance"}');
 `);migrateDailyCloseArchives(db);if(guards)installDailyCloseOwnerAuditGuards(db);
 const payload={sources:{cash:{minor:100,count:1,label:'Cash'}},cashMinor:100,bankMinor:90};
 const revision='2026-12-26T18:01:00Z';
 db.prepare("INSERT INTO shift_reconciliations VALUES('r','t','l','s','submitted',?,?)").run(JSON.stringify(payload),revision);
 const scope={tenant:'t',location:'l'},owner={id:'o',role:'Owner',tenantId:'t'};
 const shift=()=>db.prepare("SELECT * FROM shifts WHERE id='s'").get(),record=()=>db.prepare("SELECT * FROM shift_reconciliations WHERE id='r'").get();
 const audit=(action,prior,next)=>db.prepare('INSERT INTO shift_reconciliation_audit VALUES(?,?,?,?)').run(String(db.prepare('SELECT COUNT(*) AS n FROM shift_reconciliation_audit').get().n+1),action,JSON.stringify(prior),JSON.stringify(next));
 const call=(patch={},user=owner,method='PATCH',snapshot=record(),auditFn=audit)=>manageDailyClose(db,scope,user,shift(),snapshot,method,{expectedUpdatedAt:snapshot.updated_at,reason:'Reviewed receipt',...patch},auditFn);
 return {db,payload,owner,record,call};
}
const status=n=>e=>e.status===n;
test('owner correction uses saved pack factor and preserves original complete audit evidence',()=>{
 const f=fixture();f.call({bankMinor:80,stock:[{countId:'c',itemId:'roll',quantity:3}]});
 const saved=JSON.parse(f.record().payload_json);assert.equal(saved.bankMinor,80);assert.equal(saved.cashMinor,100);
 assert.equal(f.db.prepare("SELECT quantity_base FROM stock_count_entries WHERE count_id='c'").get().quantity_base,36);
 const a=f.db.prepare('SELECT * FROM shift_reconciliation_audit').get(),prior=JSON.parse(a.previous_json),next=JSON.parse(a.next_json);
 assert.deepEqual(prior.sales,f.payload);assert.equal(prior.stock[0].quantityBase,24);assert.equal(prior.stock[0].varianceSnapshot.difference,-12);assert.equal(next.stock[0].varianceSnapshot.difference,0);assert.equal(next.stock[0].unitSnapshot.factor,12);
 for(const sql of ["UPDATE shift_reconciliation_audit SET next_json='bad'","DELETE FROM shift_reconciliation_audit","INSERT OR REPLACE INTO shift_reconciliation_audit VALUES('1','other','{}','{}')"])assert.throws(()=>f.db.exec(sql),/immutable/);
});
test('stale route snapshot cannot overwrite correction or archive',()=>{
 const f=fixture(),old=f.record();f.call({bankMinor:80});
 assert.throws(()=>f.call({bankMinor:70},f.owner,'PATCH',old),status(409));assert.equal(JSON.parse(f.record().payload_json).bankMinor,80);
 const fresh=f.record();f.call({},f.owner,'DELETE');assert.throws(()=>f.call({bankMinor:70},f.owner,'PATCH',fresh),status(409));
 assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM shift_reconciliations').get().n,1);assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM stock_count_entries').get().n,2);
});
test('staff and foreign tenant/location denied',()=>{
 const f=fixture();for(const user of [{...f.owner,role:'Manager'},{...f.owner,role:'Cashier'},{...f.owner,tenantId:'x'},{...f.owner,device:{locationId:'x'}},{...f.owner,permissions:new Set()}])assert.throws(()=>f.call({bankMinor:80},user),status(403));
 assert.throws(()=>f.call({stock:[{countId:'foreign',itemId:'roll',quantity:4}]}),status(404));assert.deepEqual(JSON.parse(f.record().payload_json),f.payload);
});
test('missing unit factor, unknown fields and no-op rejected with no partial edits',()=>{
 const f=fixture();f.db.exec("UPDATE stock_counts SET nightly_snapshot_json='[]' WHERE id='c'");
 assert.throws(()=>f.call({bankMinor:80,stock:[{countId:'c',itemId:'roll',quantity:2}]}),status(409));
 assert.throws(()=>f.call({cashMinor:0}),status(400));assert.throws(()=>f.call({bankMinor:90}),status(400));
 assert.deepEqual(JSON.parse(f.record().payload_json),f.payload);assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM shift_reconciliation_audit').get().n,0);
});
test('audit failure and later invalid row roll back all projection changes',()=>{
 const f=fixture(),snap=f.record();
 assert.throws(()=>f.call({bankMinor:80,stock:[{countId:'c',itemId:'roll',quantity:3}]},f.owner,'PATCH',snap,()=>{throw Error('audit fail')}),/audit fail/);
 assert.deepEqual(f.record(),snap);assert.equal(f.db.prepare("SELECT quantity_base FROM stock_count_entries WHERE count_id='c'").get().quantity_base,24);
 assert.throws(()=>f.call({stock:[{countId:'c',itemId:'roll',quantity:3},{countId:'foreign',itemId:'roll',quantity:4}]}),status(404));
 assert.equal(f.db.prepare("SELECT quantity_base FROM stock_count_entries WHERE count_id='c'").get().quantity_base,24);
});

const guardRows=db=>db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'daily_close_owner_audit_%' ORDER BY name").all();
test('request cannot install schema: missing guards fail closed; explicit migration preserves existing audit',()=>{
 const f=fixture({guards:false}),prior=f.record();
 f.db.exec("INSERT INTO shift_reconciliation_audit VALUES('old','owner_corrected','{\"before\":1}','{\"after\":2}')");
 const evidence=f.db.prepare('SELECT * FROM shift_reconciliation_audit').all();
 assert.throws(()=>f.call({bankMinor:80}),status(503));
 assert.throws(()=>f.call({},f.owner,'DELETE'),status(503));
 assert.deepEqual(guardRows(f.db),[]);assert.deepEqual(f.record(),prior);assert.deepEqual(f.db.prepare('SELECT * FROM shift_reconciliation_audit').all(),evidence);
 assert.deepEqual(installDailyCloseOwnerAuditGuards(f.db),{status:'ready',installed:true});
 assert.equal(guardRows(f.db).length,3);assert.deepEqual(installDailyCloseOwnerAuditGuards(f.db),{status:'ready',installed:false});
 assert.deepEqual(f.db.prepare('SELECT * FROM shift_reconciliation_audit').all(),evidence);
 assert.throws(()=>f.db.exec("DELETE FROM shift_reconciliation_audit WHERE id='old'"),/immutable/);
 f.call({bankMinor:80});assert.equal(JSON.parse(f.record().payload_json).bankMinor,80);
});
test('partial or altered guards fail closed, installer never silently replaces schema',()=>{
 for(const altered of [false,true]){
  const f=fixture();f.db.exec('DROP TRIGGER daily_close_owner_audit_no_delete');
  if(altered)f.db.exec("CREATE TRIGGER daily_close_owner_audit_no_delete BEFORE DELETE ON shift_reconciliation_audit BEGIN SELECT 1; END");
  const state=guardRows(f.db), prior=f.record();
  assert.throws(()=>requireDailyCloseOwnerAuditGuards(f.db),status(503));
  assert.throws(()=>f.call({bankMinor:80}),status(503));
  assert.throws(()=>installDailyCloseOwnerAuditGuards(f.db),/invalid or incomplete/);
  assert.deepEqual(guardRows(f.db),state);assert.deepEqual(f.record(),prior);
 }
});
test('guard installation requires dedicated transaction and leaves ordinary legacy audit append compatible',()=>{
 const f=fixture({guards:false});f.db.exec('BEGIN IMMEDIATE');
 assert.throws(()=>installDailyCloseOwnerAuditGuards(f.db),/dedicated transaction/);assert(f.db.isTransaction);f.db.exec('ROLLBACK');
 installDailyCloseOwnerAuditGuards(f.db);
 f.db.exec("INSERT INTO shift_reconciliation_audit VALUES('legacy','draft_saved','{}','{}'),('legacy2','submitted','{}','{}')");
 assert.equal(f.db.prepare('SELECT count(*) n FROM shift_reconciliation_audit').get().n,2);
});
