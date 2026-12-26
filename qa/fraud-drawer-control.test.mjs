import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {migrateFraudAudit,verifyFraudAudit} from '../fraud-audit.mjs';
import {migrateDrawerControl,issueDrawerCommand,drawerAuthorizationFor,drawerRoute,drawerSensorRoute,drawerExceptions,registerNativePrintPermit} from '../drawer-control.mjs';
const id=()=>randomUUID(),iso=n=>new Date(n??Date.now()).toISOString();
const token='a'.repeat(64),digest=x=>createHash('sha256').update(x).digest('hex');
const dev={id:'registered-pos-1',mode:'POS',tenantId:'t1',locationId:'loc1'};
const staff={id:'staff1',username:'Cashier',role:'Cashier',tenantId:'t1',device:dev,permissions:new Set(['applications.pos','pos.order.create','pos.cash.manage'])};
const owner={id:'owner1',username:'Owner',role:'Owner',tenantId:'t1',printLocationVerified:true};
const addr='AA:BB:CC:DD:EE:FF';
function fixture(sensor=false){
 const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,opened_at TEXT,closed_at TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,tenant_id TEXT,shift_id TEXT,payment_method TEXT,status TEXT,total INTEGER,discount_total INTEGER,received INTEGER);
 CREATE TABLE device_order_links(order_id TEXT,device_id TEXT);
 CREATE TABLE payment_corrections(order_id TEXT);
 CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT,direction TEXT,amount INTEGER,description TEXT,place TEXT,recorded_by TEXT);
 CREATE TABLE fraud_money_movement_intents(tenant_id TEXT,location_id TEXT,movement_id TEXT,shift_id TEXT,actor_id TEXT,device_id TEXT,approved_by TEXT);
 `);
 const shift=id();db.prepare('INSERT INTO shifts VALUES(?,?,?,NULL)').run(shift,'t1',iso(Date.now()-7200000));migrateFraudAudit(db);migrateDrawerControl(db);
 const env={PLATFORM_TENANT_ID:'t1',PLATFORM_LOCATION_ID:'loc1',V5_DRAWER_CONTROL_ENABLED:'1',V5_DRAWER_PRINTER_BINDINGS_JSON:JSON.stringify([{tenantId:'t1',locationId:'loc1',deviceId:dev.id,address:addr}]),...(sensor?{V5_DRAWER_SENSOR_BINDINGS_JSON:JSON.stringify([{tenantId:'t1',locationId:'loc1',sensorId:'s1',deviceId:dev.id,tokenHash:digest(token),monitorFrom:iso(Date.now()-3600000),maxOpenSeconds:30}])}:{})};
 function sale(method='Cash',amount=10000,device=dev.id,scope='t1'){
  const ref=id();db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(ref,scope,shift,method,'paid',amount,0,amount);db.prepare('INSERT INTO device_order_links VALUES(?,?)').run(ref,device);return ref;
 }
 function movement(direction='out',amount=2000,intent=true){
  const ref=id();db.prepare('INSERT INTO shift_cash_movements VALUES(?,?,?,?,?,?,?)').run(ref,shift,direction,amount,'Supplier','supplier1',staff.id);
  if(intent)db.prepare('INSERT INTO fraud_money_movement_intents VALUES(?,?,?,?,?,?,?)').run('t1','loc1',ref,shift,staff.id,dev.id,owner.id);
  return ref;
 }
 const issue=(ref,type='cash.sale',u=staff)=>issueDrawerCommand(db,u,{type,referenceId:ref,shiftId:shift},env);
 const route=(p,b,u=staff,method='POST')=>drawerRoute({db,p:'/fraud/drawer/'+p,method,b,url:new URL('https://example.test/'),user:u,res:null,send:(_,status,data)=>({status,data}),env});
 const claim=(commandId,u=staff,address=addr)=>route('claim',{commandId,printerAddress:address},u).data;
 const observe=(events,auth=token)=>drawerSensorRoute({db,p:'/fraud/drawer/sensor-events',method:'POST',b:{sensorId:'s1',events},req:{headers:{authorization:'Bearer '+auth}},res:null,send:(_,status,data)=>({status,data}),env});
 return {db,shift,env,sale,movement,issue,route,claim,observe};
}
test('cash only, exact trusted actor/device, no duplicate, records actual command independently of movement',()=>{
 const f=fixture(),ref=f.sale(),a=f.issue(ref);assert(a.commandId);assert.deepEqual(f.issue(ref),a);
 assert.throws(()=>f.issue(f.sale('QR')),/Saved cash sale/);
 assert.throws(()=>f.issue(f.sale('Partner')),/Saved cash sale/);
 assert.throws(()=>f.issue(f.sale('Online')),/Saved cash sale/);
 assert.equal(f.issue(f.sale('Cash',0)),null);
 assert.equal(f.issue(f.sale(), 'cash.sale',{...staff,device:{...dev,id:'account:spoof'}}),null);
 assert.equal(f.issue(f.sale(), 'cash.sale',{...staff,permissions:new Set(['applications.pos'])}),null);
 assert.throws(()=>f.issue(f.sale('Cash',10000,'another-device')),/Saved cash sale/);
 assert.throws(()=>f.issue(f.sale('Cash',10000,dev.id,'foreign')),/Saved cash sale/);
 assert.throws(()=>f.claim(a.commandId,{...staff,device:{...dev,id:'other'}}),/unavailable/);
 assert.throws(()=>f.claim(a.commandId,staff,'AA:BB:CC:DD:EE:00'),/verified connected printer/);
 const c=f.claim(a.commandId);assert.equal(c.permitted,true);
 assert.throws(()=>f.claim(a.commandId),/consumed/);
 assert.equal(drawerAuthorizationFor(f.db,staff,'cash.sale',ref,f.env),null);
 assert.deepEqual(f.route('report',{commandId:a.commandId,claimId:c.claimId,outcome:'bytes_sent'}).data,{recorded:true,physicalMovement:'unknown'});
 assert.deepEqual(f.route('report',{commandId:a.commandId,claimId:c.claimId,outcome:'bytes_sent'}).data,{recorded:true,physicalMovement:'unknown'});
 assert.throws(()=>f.route('report',{commandId:a.commandId,claimId:c.claimId,outcome:'uncertain'}),/conflicts/);
 const events=f.db.prepare('SELECT event_type FROM fraud_audit_events').all().map(x=>x.event_type);assert(events.includes('drawer.authorized'));assert(events.includes('drawer.command'));assert(events.includes('drawer.command.reported'));assert(events.includes('drawer.command.denied'));
 assert.equal(verifyFraudAudit(f.db,owner,f.env).valid,true);
 assert.equal(drawerExceptions(f.db,owner,{},f.env).sources[0].status,'partial');
});
test('feature off, correction after authorization, close before claim and historic receipt cannot open',()=>{
 const f=fixture(),old=f.sale();f.env.V5_DRAWER_CONTROL_ENABLED='0';assert.equal(f.issue(old),null);
 f.env.V5_DRAWER_CONTROL_ENABLED='1';assert.throws(()=>f.claim(id()),/unavailable/);
 const ref=f.sale(),a=f.issue(ref);f.db.prepare('INSERT INTO payment_corrections VALUES(?)').run(ref);
 assert.throws(()=>f.claim(a.commandId),/changed/);
 const a2=f.issue(f.sale());f.db.prepare('UPDATE shifts SET closed_at=? WHERE id=?').run(iso(),f.shift);assert.throws(()=>f.claim(a2.commandId),/expired/);
});
test('authorized immediate Money In/Out only, exact intent and positive value, no historical closing batch pulse',()=>{
 const f=fixture();
 for(const d of ['in','out']){const r=f.movement(d),a=f.issue(r,'money.'+d);assert(f.claim(a.commandId).permitted)}
 assert.throws(()=>f.issue(f.movement('out',2000,false),'money.out'),/Authorized immediate/);
 assert.throws(()=>f.issue(f.movement('out',0),'money.out'),/Authorized immediate/);
 assert.throws(()=>f.issue(f.movement('in'),'money.out'),/Authorized immediate/);
 assert.equal(f.issue(f.movement('out'),'money.out',{...staff,permissions:new Set(['applications.pos','pos.order.create'])}),null);
 assert.throws(()=>f.issue(f.sale(),'cash.refund'),/not authorized/);
});
test('uncommitted sale rollback rolls back drawer authorization and audit; append-only records reject replacement',()=>{
 const f=fixture();f.db.exec('BEGIN');const a=f.issue(f.sale());assert(a.commandId);f.db.exec('ROLLBACK');
 assert.equal(f.db.prepare('SELECT count(*) n FROM fraud_drawer_authorizations').get().n,0);
 assert.equal(f.db.prepare('SELECT count(*) n FROM fraud_audit_events').get().n,0);
 const b=f.issue(f.sale()),c=f.claim(b.commandId);
 assert.throws(()=>f.db.prepare('UPDATE fraud_drawer_authorizations SET amount_minor=1').run(),/append-only/);
 assert.throws(()=>f.db.prepare('DELETE FROM fraud_drawer_claims').run(),/append-only/);
 assert.throws(()=>f.db.prepare('INSERT OR REPLACE INTO fraud_drawer_claims VALUES(?,?,?)').run(b.commandId,c.claimId,iso()),/append-only/);
});
test('one-time print permit restricted to exact authenticated actor, device and server byte digest, never a drawer command',()=>{
 const f=fixture(),bytes=Buffer.from([27,64,3]),p=registerNativePrintPermit(f.db,staff,bytes,f.env);
 assert.throws(()=>f.route('print-permit',{permitId:p,digest:digest('wrong')}),/unavailable/);
 assert.throws(()=>f.route('print-permit',{permitId:p,digest:digest(bytes)},{...staff,id:'different'}),/unavailable/);
 assert.throws(()=>f.route('print-permit',{permitId:p,digest:digest(bytes)},{...staff,device:{...dev,id:'different'}}),/unavailable/);
 assert.equal(f.route('print-permit',{permitId:p,digest:digest(bytes)}).data.permitted,true);
 assert.throws(()=>f.route('print-permit',{permitId:p,digest:digest(bytes)}),/unavailable/);
 assert.equal(f.db.prepare('SELECT count(*) n FROM fraud_drawer_claims').get().n,0);
});
test('physical ingestion authenticates independent sensor, immutable event sequence and exact replay, no manufactured staff',()=>{
 const f=fixture(true),e={kind:'heartbeat',state:'closed',sequence:1,observedAt:iso()};
 assert.throws(()=>f.observe([e],'b'.repeat(64)),/authorization/);
 assert.deepEqual(f.observe([e]).data.accepted,[1]);assert.deepEqual(f.observe([e]).data.accepted,[1]);
 assert.throws(()=>f.observe([{...e,state:'open'}]),/conflicts/);
 assert.throws(()=>f.observe([{...e,sequence:2,kind:'open',state:'closed'}]),/Invalid/);
 assert.throws(()=>f.db.prepare('DELETE FROM fraud_drawer_sensor_events').run(),/append-only/);
 assert.throws(()=>drawerExceptions(f.db,staff,{},f.env),/owner/);
 assert.equal(f.db.prepare('SELECT count(*) n FROM fraud_audit_events').get().n,0);
});
test('authenticated independent opening matches one command; command alone insufficient; extra/unmatched and communication gap flagged',()=>{
 const f=fixture(true);const c=f.claim(f.issue(f.sale()).commandId);const t=Date.now()-500;
 const event=(sequence,kind,state,delta)=>({sequence,kind,state,observedAt:iso(t+delta)});
 f.observe([event(1,'heartbeat','closed',-100),event(2,'open','open',0),event(3,'closed','closed',1),event(4,'open','open',2),event(5,'closed','closed',3),event(7,'heartbeat','closed',4)]);
 const types=drawerExceptions(f.db,owner,{to:iso(t+1000)},f.env).exceptions.map(x=>x.type);
 assert(types.includes('drawer-multiple-openings'));assert(types.includes('drawer-sensor-sequence-gap'));assert(!types.includes('drawer-missing-physical-open'));
});
test('covered independent absence; long-open and disconnected; historical observations retained',()=>{
 const f=fixture(true),now=Date.now(),t=now-120000,ref=f.sale(),command=id();
 f.db.prepare('INSERT INTO fraud_drawer_authorizations VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(command,'t1','loc1',f.shift,staff.id,dev.id,ref,'cash.sale',10000,iso(t-1000),iso(t+44000),null);f.db.prepare('INSERT INTO fraud_drawer_claims VALUES(?,?,?)').run(command,id(),iso(t));
 const add=f.db.prepare('INSERT INTO fraud_drawer_sensor_events VALUES(?,?,?,?,?,?,?,?,?,?)'),events=[[-5000,'heartbeat','closed'],[20000,'heartbeat','closed'],[30000,'open','open'],[65000,'closed','closed'],[66000,'disconnected','unknown']];
 for(let i=0;i<events.length;i++){const [delta,kind,state]=events[i],time=iso(t+delta);add.run('t1','loc1','s1',dev.id,i+1,kind,state,time,time,'x');}
 const rows=drawerExceptions(f.db,owner,{},f.env).exceptions;
 assert(rows.some(x=>x.type==='drawer-missing-physical-open'));assert(rows.some(x=>x.type==='drawer-opening-without-command'));assert(rows.some(x=>x.type==='drawer-open-too-long'));assert(rows.some(x=>x.type==='drawer-sensor-communication'));
});
