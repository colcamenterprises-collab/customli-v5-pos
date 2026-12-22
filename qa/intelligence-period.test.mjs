import {buildIntelligenceSnapshot,resolveIntelligencePeriod,listIntelligenceShifts} from '../intelligence-data.mjs';
import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
const mk=()=>{
 const db=new DatabaseSync(':memory:');
 db.exec(`
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT,model TEXT,sales_enabled INTEGER,counts_enabled INTEGER,requisitions_enabled INTEGER);
 CREATE TABLE restaurant_setup(organization_id TEXT,location_id TEXT,profile_json TEXT);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER,closing_cash INTEGER,expected_cash INTEGER,variance INTEGER,tenant_id TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,created_at TEXT,subtotal INTEGER,total INTEGER,discount_total INTEGER,payment_method TEXT,channel_id TEXT,status TEXT,tax INTEGER,partner_reference TEXT,tenant_id TEXT);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,product_id TEXT,name TEXT,price INTEGER,quantity INTEGER,discount_amount INTEGER,tenant_id TEXT);
 CREATE TABLE refunds(id TEXT,order_id TEXT,item_id TEXT,quantity INTEGER,amount INTEGER,payment_method TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE shift_cash_movements(id TEXT,shift_id TEXT,amount INTEGER,place TEXT,description TEXT,direction TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE shift_expense_reviews(movement_id TEXT,category TEXT,classification TEXT);
 CREATE TABLE business_expenses(id TEXT,receipt_date TEXT,amount_minor INTEGER,category TEXT,description TEXT,classification TEXT,tenant_id TEXT);
 CREATE TABLE sales_channels(id TEXT,name TEXT,kind TEXT,active INTEGER,is_default INTEGER,tenant_id TEXT);
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT,complete INTEGER,per_item_cost_minor INTEGER,quantity INTEGER,components_json TEXT,reason TEXT,tenant_id TEXT);
 CREATE TABLE shift_signoffs(shift_id TEXT,labor_cost_minor INTEGER,tenant_id TEXT);
 CREATE TABLE shift_reconciliations(tenant_id TEXT,location_id TEXT,shift_id TEXT,status TEXT,payload_json TEXT);
 CREATE TABLE daily_close_archives(tenant_id TEXT,location_id TEXT,shift_id TEXT);
 CREATE TABLE stock_counts(id TEXT,tenant_id TEXT,location_id TEXT,shift_id TEXT,status TEXT,schedule_id TEXT,submitted_at TEXT);
 CREATE TABLE stock_count_entries(count_id TEXT,item_id TEXT,quantity_base REAL);
 CREATE TABLE food_ingredients(id TEXT,name TEXT,base_unit TEXT,pack_quantity REAL,pack_unit TEXT,each_unit TEXT,each_quantity REAL,active INTEGER,tenant_id TEXT);
 CREATE TABLE stock_variance_snapshots(count_id TEXT,item_id TEXT,calculation_json TEXT);
 CREATE TABLE stock_item_policies(tenant_id TEXT,location_id TEXT,item_id TEXT,requisition_enabled INTEGER,par_base REAL);
 CREATE TABLE stock_purchases(id TEXT,tenant_id TEXT,location_id TEXT,status TEXT);
 CREATE TABLE stock_purchase_lines(purchase_id TEXT,item_id TEXT,purchased_base REAL,received_base REAL,rejected_base REAL);
 CREATE TABLE stock_movements(tenant_id TEXT,location_id TEXT,item_id TEXT,created_at TEXT);
 CREATE TABLE kitchen_outbox(id TEXT,order_id TEXT,status TEXT); INSERT INTO kitchen_outbox VALUES('j','o2','failed');
 CREATE TABLE print_location(id TEXT); INSERT INTO print_location VALUES('local-printer-id');
 CREATE TABLE print_jobs(id TEXT,order_id TEXT,location_id TEXT,status TEXT); INSERT INTO print_jobs VALUES('p1','o2','local-printer-id','failed');
 CREATE TABLE native_auto_jobs(id TEXT,order_id TEXT,location_id TEXT,status TEXT); INSERT INTO native_auto_jobs VALUES('p2','o2','local-printer-id','uncertain');
 INSERT INTO stock_settings VALUES('A','X','Asia/Bangkok','basic',1,1,1);
 INSERT INTO restaurant_setup VALUES('A','X','{"currency":"THB","timezone":"Asia/Bangkok"}');
 INSERT INTO shifts VALUES('s1','2026-12-19T10:00:00.000Z','2026-12-19T20:00:00.000Z',1000,9000,9000,0,'A'),('s2','2026-12-20T10:00:00.000Z','2026-12-20T20:00:00.000Z',1000,12000,13000,-1000,NULL);
 INSERT INTO orders VALUES('o1','s1','2026-12-19T11:00:00.000Z',8000,8000,0,'Cash','store','paid',0,NULL,'A'),('o2','s2','2026-12-20T11:00:00.000Z',12000,12000,1000,'Cash','store','paid',0,NULL,NULL),('o3','s2','2026-12-20T12:00:00.000Z',2000,2000,0,'Partner','partner','refunded',0,'GF-1',NULL);
 INSERT INTO sales_channels VALUES('store','In-store','direct',1,1,'A'),('partner','Grab','partner',1,0,'A');
 INSERT INTO order_items VALUES('i1','o1','p','Burger',8000,1,0,'A'),('i2','o2','p','Burger',12000,1,1000,NULL),('i3','o3','q','Fries',2000,1,0,NULL);
 INSERT INTO refunds VALUES('r','o3','i3',1,2000,'QR','2026-12-20T13:00:00.000Z',NULL);
 INSERT INTO order_item_cost_snapshots VALUES('i1',1,3000,1,'[{"ingredient_id":"bun","stock_unit":"each","line_type":"ingredient","stock_base_per_item":1}]','',NULL), ('i2',1,4000,1,'[{"ingredient_id":"bun","stock_unit":"each","line_type":"ingredient","stock_base_per_item":1}]','',NULL),('i3',1,500,1,'[{"ingredient_id":"fries","stock_unit":"g","line_type":"ingredient","stock_base_per_item":150}]','',NULL);
 INSERT INTO shift_signoffs VALUES('s1',0,'A'),('s2',0,NULL);
 INSERT INTO shift_reconciliations VALUES('A','X','s2','submitted','{"sources":{"payment:Cash":{"count":2,"minor":11000},"channel:partner":{"count":0,"minor":0}}}');
 INSERT INTO stock_counts VALUES('c','A','X','s2','submitted',NULL,'2026-12-20T20:10:00.000Z');
 INSERT INTO food_ingredients VALUES('bun','Buns','each',10,'each','each',1,1,'A');
 INSERT INTO stock_count_entries VALUES('c','bun',3);
 INSERT INTO stock_variance_snapshots VALUES('c','bun','{"status":"outside_tolerance","expected":5,"difference":-2}');
 INSERT INTO stock_item_policies VALUES('A','X','bun',1,20);
 INSERT INTO stock_purchases VALUES('po','A','X','purchased');
 INSERT INTO stock_purchase_lines VALUES('po','bun',5,0,0);
 `);return db;
};
const make=(db,o={})=>({db,user:{role:'Owner',tenantId:'A'},tenantId:'A',locationId:'X',period:'latest-shift',now:new Date('2026-12-21T09:00:00Z'),...o});
const val=(r,id)=>r.metrics.find(m=>m.id===id)?.value;
const db=mk();
const snap=o=>buildIntelligenceSnapshot(make(db,o));
const list=o=>listIntelligenceShifts(make(db,o));
assert.deepEqual(list({limit:1}),{timezone:'Asia/Bangkok',shifts:[{id:'s2',openedAt:'2026-12-20T10:00:00.000Z',closedAt:'2026-12-20T20:00:00.000Z',status:'closed',businessDate:'2026-12-20'}],nextCursor:'s2'});
assert.equal(list({limit:1,before:'s2'}).shifts[0].id,'s1');
assert.equal(list({limit:1,before:'s2'}).nextCursor,null);
assert.throws(()=>list({before:'unknown'}),e=>e.status===404);
assert.throws(()=>list({limit:101}),e=>e.status===400);
assert.throws(()=>list({user:{role:'Manager',tenantId:'A'}}),e=>e.status===403);
assert.throws(()=>list({locationId:'foreign'}),e=>e.status===409);
// Date ranges are business OPENING dates, not the order's after-midnight clock.
db.exec("UPDATE orders SET created_at='2026-12-20T18:00:00.000Z' WHERE id='o2'");
const dec20=snap({period:'yesterday'});
assert.equal(dec20.period.shiftCount,1);assert.equal(dec20.period.closedShiftCount,1);assert.equal(dec20.period.openShiftCount,0);
assert.equal(val(dec20,'revenueMinor'),11000);assert.equal(val(dec20,'orders'),2);assert.equal(val(dec20,'cogsMinor'),4500);
const dec21=snap({period:'today'});
assert.equal(dec21.period.empty,true);assert.equal(dec21.period.shiftCount,0);assert.equal(dec21.period.latestClosedShift.id,'s2');
assert.equal(val(dec21,'revenueMinor'),null);assert.equal(val(dec21,'orders'),null);assert.equal(val(dec21,'cogsMinor'),null);
assert.deepEqual(dec21.missing.map(x=>x.id),['finance:no_shift_in_period']);
assert.match(dec21.missing[0].reason,/opening business date/);
assert.equal(dec21.menu.length,0);assert.equal(dec21.comparisons.length,0);
const oldCustom=snap({period:'custom',fromTime:'2026-12-17T17:00:00.000Z',toTime:'2026-12-18T17:00:00.000Z'});
assert.equal(oldCustom.period.empty,true);assert.equal(oldCustom.period.latestClosedShift.id,'s2');
assert.equal(val(oldCustom,'revenueMinor'),null);
const range=snap({period:'custom',fromTime:'2026-12-18T17:00:00.000Z',toTime:'2026-12-20T17:00:00.000Z'});
assert.equal(range.period.shiftCount,2);assert.equal(val(range,'orders'),3);assert.equal(val(range,'revenueMinor'),19000);assert.equal(val(range,'cogsMinor'),7500);
const exact=snap({shiftId:'s2'});assert.equal(exact.period.businessDate,'2026-12-20');assert.equal(exact.period.fromTime,'2026-12-20T10:00:00.000Z');assert.equal(exact.period.toTime,'2026-12-20T20:00:00.000Z');
assert.equal(exact.period.shiftCount,1);assert.equal(val(exact,'revenueMinor'),11000);
// Latest ANY shift must match Home. Open exact ID is explicitly read-only; worker stays closed.
db.exec("INSERT INTO shifts VALUES('s3','2026-12-21T10:00:00.000Z',NULL,0,NULL,NULL,NULL,'A')");
assert.deepEqual(list({}).shifts.map(s=>s.id),['s3','s2','s1']);assert.equal(snap({}).period.shiftId,'s3');
assert.equal(list({}).shifts[0].status,'open');assert.equal(list({}).shifts[0].closedAt,null);
assert.equal(resolveIntelligencePeriod(make(db,{closedOnly:true})).shiftId,'s2');
assert.equal(snap({closedOnly:true}).period.shiftId,'s2');
const todayOpen=snap({period:'today'});assert.equal(todayOpen.period.shiftCount,1);assert.equal(todayOpen.period.openShiftCount,1);assert.equal(todayOpen.period.closedShiftCount,0);
assert.equal(val(todayOpen,'orders'),0);assert.equal(val(todayOpen,'revenueMinor'),0);assert.ok(todayOpen.missing.some(m=>m.id==='finance:open_shift'));
assert.equal(snap({shiftId:'s3'}).period.status,'open');assert.equal(snap({shiftId:'s3'}).period.toTime,null);
assert.equal(val(snap({shiftId:'s3'}),'cashVarianceMinor'),null);assert.equal(val(snap({shiftId:'s3'}),'incompleteReports'),null);
assert.equal(snap({shiftId:'s3'}).incompleteReports.length,0);assert.equal(snap({shiftId:'s3'}).stock.length,0);
assert.throws(()=>snap({shiftId:'s3',closedOnly:true}),e=>e.status===404);
// Missing cost evidence must not blank verified sales. Known profit stays partial.
db.exec("UPDATE order_item_cost_snapshots SET complete=0 WHERE order_item_id='i2'");
const partlyCosted=snap({shiftId:'s2'});assert.equal(val(partlyCosted,'orders'),2);assert.equal(val(partlyCosted,'revenueMinor'),11000);assert.equal(val(partlyCosted,'cogsMinor'),null);assert.equal(val(partlyCosted,'grossProfitMinor'),null);
assert.ok(partlyCosted.missing.some(m=>m.id==='finance:recipe_cost_incomplete'));
// Foreign tagged records fail closed; never return location markers in list.
db.exec("INSERT INTO shifts VALUES('foreign','2026-12-21T10:00:00.000Z','2026-12-21T20:00:00.000Z',0,0,0,0,'B')");
assert.throws(()=>list({}),e=>e.status===409);assert.throws(()=>snap({}),e=>e.status===409);
db.close();
// Production-test-shaped synthetic fixture: 13 receipts on the only open
// historical shift; preceding closed shift has no receipts. Current date is Dec.
const old=mk();
old.exec("DELETE FROM refunds;DELETE FROM order_items;DELETE FROM order_item_cost_snapshots;DELETE FROM orders;DELETE FROM shifts;DELETE FROM kitchen_outbox;DELETE FROM print_jobs;DELETE FROM native_auto_jobs;DELETE FROM shift_reconciliations;DELETE FROM stock_counts;DELETE FROM shift_signoffs");
old.exec("INSERT INTO shifts VALUES('oct-closed','2026-10-27T06:44:00.000Z','2026-10-27T06:45:00.000Z',0,0,0,0,'A'),('oct-open','2026-10-27T06:46:51.000Z',NULL,0,NULL,NULL,NULL,NULL)");
for(let i=0;i<13;i++){
 // Synthetic amounts, NOT copied production receipts. Use verified sale-time cost snapshots.
 old.prepare("INSERT INTO orders VALUES(?, 'oct-open','2026-10-27T07:00:00.000Z',?, ?,0,'Cash','store','paid',0,NULL,NULL)").run('receipt-'+i,2500,2500);
 old.prepare("INSERT INTO order_items VALUES(?,?,'p','Fixture burger',2500,1,0,NULL)").run('line-'+i,'receipt-'+i);
 old.prepare("INSERT INTO order_item_cost_snapshots VALUES(?,1,1000,1,'[]','',NULL)").run('line-'+i);
}
const oldSnap=o=>buildIntelligenceSnapshot(make(old,{now:new Date('2026-12-22T09:00:00Z'),...o}));
const current=oldSnap({});
assert.equal(current.period.shiftId,'oct-open');assert.equal(current.period.businessDate,'2026-10-27');assert.equal(current.period.status,'open');assert.equal(current.period.toTime,null);
assert.equal(val(current,'orders'),13);assert.equal(val(current,'revenueMinor'),32500);assert.equal(val(current,'cogsMinor'),13000);assert.equal(val(current,'grossProfitMinor'),19500);
assert.equal(val(current,'netProfitMinor'),null);assert.equal(val(current,'cashVarianceMinor'),null);assert.equal(val(current,'incompleteReports'),null);
assert.equal(current.paymentVariances.length,0);assert.equal(current.stock.length,0);assert.equal(current.purchasing.length,0);assert.equal(current.incompleteReports.length,0);
assert.ok(!current.missing.some(m=>m.id.startsWith('sales-form:')||m.id.startsWith('stock-form:')||m.id.startsWith('cash:')));
assert.equal(current.comparisons.length,0);assert.ok(current.missing.some(m=>m.id==='comparison'));
assert.equal(oldSnap({shiftId:'oct-open'}).period.shiftId,'oct-open');assert.equal(val(oldSnap({shiftId:'oct-open'}),'orders'),13);
assert.equal(oldSnap({closedOnly:true}).period.shiftId,'oct-closed');
const dec=oldSnap({period:'custom',fromTime:'2026-12-19T17:00:00.000Z',toTime:'2026-12-21T17:00:00.000Z'});
assert.equal(dec.period.empty,true);assert.equal(dec.period.latestShift.id,'oct-open');assert.equal(dec.period.latestClosedShift.id,'oct-closed');assert.equal(val(dec,'orders'),null);
assert.equal(listIntelligenceShifts(make(old)).shifts[0].id,'oct-open');
assert.equal(listIntelligenceShifts(make(old,{limit:1,before:'oct-open'})).shifts[0].id,'oct-closed');
// The active open shift can be older than a later closed empty shift. Home
// prioritizes open status before opening timestamp; pagination does the same.
old.exec("INSERT INTO shifts VALUES('nov-closed','2026-11-01T08:00:00.000Z','2026-11-01T09:00:00.000Z',0,0,0,0,'A')");
assert.equal(oldSnap({}).period.shiftId,'oct-open');assert.equal(val(oldSnap({}),'orders'),13);
assert.deepEqual(listIntelligenceShifts(make(old)).shifts.map(s=>s.id),['oct-open','nov-closed','oct-closed']);
assert.equal(listIntelligenceShifts(make(old,{limit:1})).nextCursor,'oct-open');
assert.equal(listIntelligenceShifts(make(old,{limit:1,before:'oct-open'})).shifts[0].id,'nov-closed');
assert.equal(listIntelligenceShifts(make(old,{limit:1,before:'nov-closed'})).shifts[0].id,'oct-closed');
assert.equal(oldSnap({closedOnly:true}).period.shiftId,'nov-closed');
// Closing an older open shift now must trigger that actual most recent closure,
// not the most recent opening-date closed shift. Home after close stays normal.
old.exec("UPDATE shifts SET closed_at='2026-12-22T09:00:00.000Z',closing_cash=32500,expected_cash=32500,variance=0 WHERE id='oct-open'");
assert.equal(resolveIntelligencePeriod(make(old,{closedOnly:true})).shiftId,'oct-open');
assert.equal(oldSnap({closedOnly:true}).period.shiftId,'oct-open');
assert.equal(oldSnap({}).period.shiftId,'nov-closed');
assert.equal(oldSnap({shiftId:'oct-open'}).period.status,'closed');
assert.equal(oldSnap({shiftId:'oct-open'}).comparisons.length,0); // only earlier opening date is empty
old.close();
console.log('PASS scope/pagination, midnight dates, exact and latest ANY open/closed, worker closed only, 13 old open receipts/date mismatch, closing evidence deferred, no fabricated prior figures, missing COGS not hiding sales');
