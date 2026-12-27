import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {collectKitchenStockExceptions as collect} from '../fraud-kitchen-stock.mjs';
const S={tenant:'t',location:'l'}, K={tenant:'t',location:'l',operationalTenant:'k'};
const T=(day,time='10:00')=>'2026-12-'+String(day).padStart(2,'0')+'T'+time+':00.000Z';
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,opened_at TEXT,closed_at TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,tenant_id TEXT,shift_id TEXT,created_at TEXT,status TEXT,receipt_number INTEGER);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,tenant_id TEXT,quantity INTEGER);
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,tenant_id TEXT,quantity INTEGER,complete INTEGER,components_json TEXT);
 CREATE TABLE food_ingredients(id TEXT PRIMARY KEY,tenant_id TEXT,name TEXT);
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT,model TEXT,counts_enabled INTEGER);
 CREATE TABLE stock_item_policies(tenant_id TEXT,location_id TEXT,item_id TEXT,tolerance_base REAL);
 CREATE TABLE stock_counts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,shift_id TEXT,status TEXT,schedule_id TEXT,submitted_at TEXT,nightly_snapshot_json TEXT);
 CREATE TABLE stock_count_entries(count_id TEXT,item_id TEXT,quantity_base REAL);
 CREATE TABLE stock_movements(tenant_id TEXT,location_id TEXT,item_id TEXT,kind TEXT,quantity_base REAL,created_at TEXT);
 CREATE TABLE daily_close_archives(tenant_id TEXT,location_id TEXT,shift_id TEXT);
 CREATE TABLE kitchen_outbox(id TEXT PRIMARY KEY,order_id TEXT,revision INTEGER,event_type TEXT,status TEXT,created_at TEXT,delivered_at TEXT);
 CREATE TABLE device_order_links(order_id TEXT,device_id TEXT);
 CREATE TABLE print_jobs(id TEXT,location_id TEXT,order_id TEXT,parent_id TEXT,purpose TEXT,created_at TEXT);
 CREATE TABLE print_events(id TEXT);
 INSERT INTO stock_settings VALUES('t','l','Asia/Bangkok','smart',1);
 INSERT INTO food_ingredients VALUES('meat','t','Beef'),('bun','t','Burger roll'),('drink','t','Drink');
 INSERT INTO stock_item_policies VALUES('t','l','meat',500),('t','l','bun',5),('t','l','drink',3);`);
 const parts=[{line_type:'ingredient',ingredient_id:'meat',stock_unit:'g',stock_base_per_item:90},{line_type:'modifier',ingredient_id:'meat',stock_unit:'g',stock_base_per_item:90},{line_type:'ingredient',ingredient_id:'bun',stock_unit:'each',stock_base_per_item:1},{line_type:'modifier',ingredient_id:'bun',stock_unit:'each',stock_base_per_item:-1},{line_type:'ingredient',ingredient_id:'drink',stock_unit:'each',stock_base_per_item:1}];
 const units=[{id:'meat',name:'Beef',base_unit:'g'},{id:'bun',name:'Burger roll',base_unit:'each'},{id:'drink',name:'Drink',base_unit:'each'}];
 for(let i=1;i<=3;i++){
  db.prepare('INSERT INTO shifts VALUES(?,?,?,?)').run('s'+i,'t',T(i,'10:00'),T(i+1,'01:00'));
  db.prepare('INSERT INTO stock_counts VALUES(?,?,?,?,?,?,?,?)').run('count'+i,'t','l','s'+i,'submitted',null,T(i+1,'02:00'),JSON.stringify(units));
  const n=i===1?10000:i===2?8700:7300;
  db.prepare('INSERT INTO stock_count_entries VALUES(?,?,?)').run('count'+i,'meat',n);
  db.prepare('INSERT INTO stock_count_entries VALUES(?,?,?)').run('count'+i,'bun',90);
  db.prepare('INSERT INTO stock_count_entries VALUES(?,?,?)').run('count'+i,'drink',20-2*(i-1));
  if(i>1){
   db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?)').run('o'+i,'t','s'+i,T(i+1,'00:30'),'paid',i);
   db.prepare('INSERT INTO order_items VALUES(?,?,?,?)').run('line'+i,'o'+i,'t',2);
   db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,?,?,?)').run('line'+i,'t',2,1,JSON.stringify(parts));
   db.prepare('INSERT INTO kitchen_outbox VALUES(?,?,?,?,?,?,?)').run('out'+i,'o'+i,1,'order.created','delivered',T(i+1,'00:30'),T(i+1,'00:31'));
  }
 }
 db.prepare('INSERT INTO stock_movements VALUES(?,?,?,?,?,?)').run('t','l','meat','receipt',500,T(2,'18:00'));
 db.prepare('INSERT INTO stock_movements VALUES(?,?,?,?,?,?)').run('t','l','meat','waste',100,T(2,'19:00'));
 db.prepare('INSERT INTO stock_movements VALUES(?,?,?,?,?,?)').run('t','l','meat','addition',60,T(2,'19:02'));
 db.prepare('INSERT INTO stock_movements VALUES(?,?,?,?,?,?)').run('t','l','meat','reduction',100,T(2,'19:03'));
 const kds=new DatabaseSync(':memory:');kds.exec(`CREATE TABLE orders(id TEXT,tenant_id TEXT,source_order_id TEXT,receipt_id TEXT,placed_at TEXT,received_at TEXT,accepted_at TEXT,ready_at TEXT,cleared_at TEXT,status TEXT,source_revision INTEGER);
 CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT,tenant_id TEXT,order_id TEXT,event_type TEXT,actor_id TEXT,device_id TEXT,occurred_at TEXT);
 CREATE TABLE ingest_revisions(tenant_id TEXT,source_order_id TEXT,revision INTEGER,order_id TEXT);`);
 const addK=(id,alias,orderId,receipt,placed,received,status='READY',rev=1)=>{kds.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,alias,orderId,receipt,placed,received,null,null,null,status,rev);kds.prepare('INSERT INTO ingest_revisions VALUES(?,?,?,?)').run(alias,orderId,rev,id);};
 const evt=(id,alias,orderId,type,when)=>kds.prepare('INSERT INTO events(id,tenant_id,order_id,event_type,actor_id,device_id,occurred_at) VALUES(?,?,?,?,?,?,?)').run(id,alias,orderId,type,'not-assumed-staff','kds-device',when);
 addK('kgood','k','o2','2',T(3,'00:30'),T(3,'00:31'));evt('ep','k','kgood','PREPARATION_STARTED',T(3,'00:32'));
 addK('korphan','k','unknown','999',T(2,'15:00'),T(2,'15:01'));evt('eorphan','k','korphan','STATION_COMPLETE',T(2,'15:10'));
 addK('kforeign','other','foreign','111',T(2,'15:00'),T(2,'15:01'));evt('eother','other','kforeign','STATION_COMPLETE',T(2,'15:10'));
 db.prepare('INSERT INTO print_jobs VALUES(?,?,?,?,?,?)').run('reprinted','l','o2','original','kitchen',T(3,'00:40'));
 return {db,kds,addK,evt};
}
const args=f=>({db:f.db,kds:f.kds,kdsScope:K,scope:S,from:T(2,'00:00'),to:T(4,'00:00'),asOf:T(5),dedicatedScopeVerified:true});
const by=(r,type)=>r.exceptions.filter(e=>e.type===type);
test('actual stock reviewer: immutable recipe modifiers, zero bun consumption, receipts, waste and adjustments; thresholds and repeated shortages',()=>{
 const f=fixture(),r=collect(args(f)),variance=by(r,'ingredient_variance'),trend=by(r,'repeated_stock_shortage');
 assert.equal(variance.length,2);assert.equal(trend.length,1);
 let first=variance.find(x=>x.shiftId==='s2');assert.equal(first.evidence.details.used,360);
 assert.equal(first.evidence.details.expected,10000+500+60-100-360-100);
 assert.equal(first.evidence.details.difference,-1300);
 assert.equal(first.evidence.details.unit,'g');assert.equal(first.evidence.details.tolerance,500);
 assert.equal(first.timestamp,T(3,'02:00'));assert.equal(first.operationalDate,'2026-12-02');
 assert.equal(first.staffId,null);assert.equal(r.sources.find(s=>s.id==='stock').status,'available');
 assert.equal(trend[0].evidence.details.observations.length,2);
 assert.equal(collect(args(f)).exceptions.find(x=>x.type==='repeated_stock_shortage').id,trend[0].id);
});
test('KDS prepared orphan, missing delivered record and actual reissued job; no foreign leakage',()=>{
 const f=fixture(),r=collect(args(f));assert.equal(by(r,'prepared_without_pos_sale').length,1);
 assert.equal(by(r,'prepared_without_pos_sale')[0].evidence.id,'korphan');
 assert.equal(by(r,'prepared_without_pos_sale')[0].deviceId,'kds-device');
 assert.equal(by(r,'delivered_kitchen_record_missing').length,1);
 assert.equal(by(r,'delivered_kitchen_record_missing')[0].evidence.id,'o3');
 assert.equal(by(r,'kitchen_ticket_reissued').length,1);
 assert(!JSON.stringify(r).includes('kforeign'));assert.equal(r.sources.find(s=>s.id==='kitchen').status,'partial');
});
test('linked overnight order included via shift start; receipt mismatch/cancelled preparation/duplicate correctly flagged',()=>{
 const f=fixture();f.addK('duplicate','k','o2','wrong',T(3,'00:30'),T(3,'00:35'),'CANCELLED',2);
 f.evt('dupeprep','k','duplicate','COMPONENT_COMPLETED',T(3,'00:20'));
 const r=collect({...args(f),to:T(3,'00:00')});
 assert.equal(by(r,'duplicate_kitchen_order').length,1);
 assert.equal(by(r,'prepared_then_cancelled').length,1);
 assert.equal(by(r,'kitchen_prepared_before_sale').length,1);
 assert.equal(by(r,'kitchen_receipt_mismatch').length,1);
 assert.equal(by(r,'prepared_then_cancelled')[0].operationalDate,'2026-12-02');
});
test('missing/uncosted snapshot does not fabricate variance',()=>{const f=fixture();f.db.exec("UPDATE order_item_cost_snapshots SET complete=0 WHERE order_item_id='line2'");const r=collect(args(f));assert.equal(by(r,'ingredient_variance').length,1);assert.equal(by(r,'repeated_stock_shortage').length,0);assert.equal(r.sources.find(s=>s.id==='stock').status,'partial');});
test('ambiguous nightly counts, scheduled-only ignored',()=>{const f=fixture();f.db.exec("UPDATE stock_counts SET schedule_id='schedule' WHERE id='count2'");const r=collect(args(f));assert.equal(by(r,'ingredient_variance').length,0);assert.equal(r.sources.find(s=>s.id==='stock').status,'partial');});
test('unverified dedicated scope and foreign tenant/location and NULL rows fail closed',()=>{const f=fixture();assert.equal(collect({...args(f),dedicatedScopeVerified:false}).exceptions.length,0);f.db.exec("UPDATE orders SET tenant_id=NULL WHERE id='o2'");assert.equal(collect(args(f)).exceptions.length,0);assert(by(collect({...args(f),legacyScopeVerified:true}),'ingredient_variance').length>0);f.db.exec("UPDATE orders SET tenant_id='foreign' WHERE id='o2'");assert.equal(collect({...args(f),legacyScopeVerified:true}).exceptions.length,0);const g=fixture();g.db.exec("UPDATE stock_movements SET location_id='other'");assert.equal(collect(args(g)).exceptions.length,0);});
test('KDS source mismatch or unknown yields partial without reading its tenant records',()=>{const f=fixture(),r=collect({...args(f),kdsScope:{...K,location:'other'}});assert.equal(by(r,'prepared_without_pos_sale').length,0);assert.equal(r.sources.find(s=>s.id==='kitchen').status,'partial');});
test('owner aggregator requires bounded canonical range',()=>{const f=fixture();assert.throws(()=>collect({...args(f),from:'2026-12-02'}),{status:400});assert.throws(()=>collect({...args(f),scope:{tenant:'',location:'l'}}),{status:403});});
test('pending and failed outbox distinct; no fake physical preparation',()=>{const f=fixture();f.db.exec("UPDATE kitchen_outbox SET status='failed' WHERE id='out2'; UPDATE kitchen_outbox SET status='pending' WHERE id='out3'");const r=collect(args(f));assert.equal(by(r,'kitchen_delivery_failed').length,1);assert.equal(by(r,'kitchen_delivery_pending').length,1);assert.equal(by(r,'delivered_kitchen_record_missing').length,0);});
