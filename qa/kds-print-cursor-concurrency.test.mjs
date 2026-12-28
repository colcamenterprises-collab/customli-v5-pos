import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {publishKitchenPrintEvents} from '../print-kds-events.mjs';
import {location,migratePrint,sampleOrder} from '../print-model.mjs';

// Synthetic fixtures only; two actual SQLite connections, no live DB/network.
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'v5-kds-cursor-'));
 const path=join(dir,'fixture.sqlite');
 const a=new DatabaseSync(path),b=new DatabaseSync(path), kds=new DatabaseSync(':memory:');
 t.after(()=>{a.close();b.close();kds.close();rmSync(dir,{recursive:true,force:true});});
 migratePrint(a);const loc=location(a),order=sampleOrder();
 a.exec('CREATE TABLE print_kds_cursor(location_id TEXT PRIMARY KEY,seq INTEGER NOT NULL)');
 a.prepare('INSERT INTO print_kds_cursor(location_id,seq) VALUES(?,0)').run(loc);
 const template=a.prepare("SELECT id FROM receipt_templates WHERE purpose='packing'").get().id;
 a.prepare('INSERT INTO printer_devices(id,location_id,name,physical_key,profile) VALUES(?,?,?,?,?)').run('fixture-printer',loc,'Fixture printer','fixture-key','{}');
 a.prepare('INSERT INTO printer_routes(id,location_id,printer_id,template_id,trigger,filters) VALUES(?,?,?,?,?,?)').run('fixture-route',loc,'fixture-printer',template,'packing.verified','{}');
 kds.exec(`CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT,tenant_id TEXT,order_id TEXT,event_type TEXT,actor_id TEXT,device_id TEXT,occurred_at TEXT,data TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,source_order_id TEXT);
 CREATE TABLE components(id TEXT PRIMARY KEY,order_id TEXT,source_component_id TEXT,completed_qty INTEGER,quantity INTEGER,packed_qty INTEGER);
 INSERT INTO orders VALUES('kds-order','preview');`);
 const component=order.items[0].id+':main';
 kds.prepare('INSERT INTO components VALUES(?,?,?,?,?,?)').run('component','kds-order',component,1,1,1);
 const add=(seq,type,tenant='tenant-a')=>kds.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)').run(seq,'event-'+seq,tenant,'kds-order',type,'worker','device','2026-01-01T00:00:00.000Z',JSON.stringify({componentId:'component'}));
 const invoke=(db,source=kds,getOrder=id=>id===order.id?order:null)=>publishKitchenPrintEvents({db,kds:source,tenantId:'tenant-a',getOrder,fromBeginning:true});
 const cursor=()=>a.prepare('SELECT seq FROM print_kds_cursor WHERE location_id=?').get(loc).seq;
 const events=()=>a.prepare("SELECT details FROM print_events WHERE action='kds.component_packed' ORDER BY id").all().map(r=>JSON.parse(r.details).sourceEvent);
 const count=table=>a.prepare('SELECT COUNT(*) n FROM '+table).get().n;
 return {a,b,kds,add,invoke,cursor,events,count};
}

test('new worker overtakes old preselected batch without cursor regression or duplicate effects',t=>{
 const f=fixture(t);
 f.add(1,'COMPONENT_PACKED');f.add(2,'READY');
 let intercepted=false, staleLookups=0;
 // Both publisher calls run the real module. Suspend A exactly after its
 // SELECT returns, run B against the same file, then resume A's stale batch.
 const interceptedKds={prepare(sql){const stmt=f.kds.prepare(sql);
  if(!intercepted&&sql.startsWith('SELECT e.*'))return {all(...args){const rows=stmt.all(...args);intercepted=true;
   f.add(3,'COMPONENT_PACKED');assert.equal(f.invoke(f.b),3);return rows;}};
  return stmt;
 }};
 const processed=f.invoke(f.a,interceptedKds,()=>{staleLookups++;return sampleOrder();});
 assert.deepEqual({processed,staleLookups,cursor:f.cursor(),events:f.events(),batches:f.count('print_batches'),jobs:f.count('print_jobs')},{processed:0,staleLookups:0,cursor:3,events:['event-1','event-3'],batches:1,jobs:1});
 assert.equal(f.count('packing_verifications'),1);
 assert.equal(f.invoke(f.b),0);assert.equal(f.cursor(),3);
});

test('normal progression, replay, and tenant-local filtering',t=>{
 const f=fixture(t);f.add(1,'COMPONENT_PACKED');f.add(2,'READY','different-tenant');
 f.add(3,'READY');
 assert.equal(f.invoke(f.a),2);assert.equal(f.cursor(),3);
 assert.deepEqual(f.events(),['event-1']);
 assert.equal(f.count('print_batches'),1);assert.equal(f.count('print_jobs'),1);
 assert.equal(f.invoke(f.b),0);
});

test('failed transaction preserves cursor and rolls back packing/audit, retries once',t=>{
 const f=fixture(t);f.add(1,'COMPONENT_PACKED');
 f.a.exec("CREATE TRIGGER fixture_fail BEFORE INSERT ON print_events BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
 assert.throws(()=>f.invoke(f.a),/fixture failure/);
 assert.equal(f.cursor(),0);assert.equal(f.count('packing_verifications'),0);
 assert.deepEqual(f.events(),[]);
 f.a.exec('DROP TRIGGER fixture_fail');
 assert.equal(f.invoke(f.b),1);assert.equal(f.cursor(),1);
 assert.equal(f.count('packing_verifications'),1);assert.deepEqual(f.events(),['event-1']);
 assert.equal(f.invoke(f.a),0);
});

test('failed cursor compare-and-set rolls back queued print batch and audit',t=>{
 const f=fixture(t);f.add(1,'READY');
 f.a.exec("CREATE TRIGGER fixture_skip BEFORE UPDATE ON print_kds_cursor BEGIN SELECT RAISE(IGNORE); END");
 assert.throws(()=>f.invoke(f.a),/cursor changed/);assert.equal(f.cursor(),0);
 assert.equal(f.count('print_batches'),0);assert.equal(f.count('print_jobs'),0);assert.equal(f.count('print_events'),0);
 f.a.exec('DROP TRIGGER fixture_skip');assert.equal(f.invoke(f.b),1);
 assert.equal(f.cursor(),1);assert.equal(f.count('print_jobs'),1);
});
