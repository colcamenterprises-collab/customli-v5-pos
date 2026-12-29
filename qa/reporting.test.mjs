import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { handleReporting, migrateReporting } from '../reporting.mjs';
import {migrateSalesChannels} from '../sales-channels.mjs';
import { randomUUID,createHash } from 'node:crypto';
import {migrateFraudAudit,appendFraudAudit} from '../fraud-audit.mjs';

const db=new DatabaseSync(':memory:');
db.exec(`
CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,role TEXT NOT NULL CHECK(role IN ('Cashier','Manager','Owner')),salt TEXT NOT NULL,password_hash TEXT NOT NULL,active INTEGER DEFAULT 1);
CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,category TEXT,price INTEGER);
CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT);
CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER,closing_cash INTEGER,expected_cash INTEGER,variance INTEGER);
CREATE TABLE orders(id TEXT PRIMARY KEY,receipt_number INTEGER,shift_id TEXT,created_at TEXT,mode TEXT,table_name TEXT,subtotal INTEGER,tax INTEGER,total INTEGER,payment_method TEXT,received INTEGER,change_due INTEGER,refund_total INTEGER,status TEXT,idempotency_key TEXT);
CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,product_id TEXT,name TEXT,price INTEGER,quantity INTEGER);
CREATE TABLE refunds(id TEXT PRIMARY KEY,order_id TEXT,item_id TEXT,quantity INTEGER,amount INTEGER,reason TEXT,created_at TEXT,requested_by TEXT,approved_by TEXT);
CREATE TABLE payment_corrections(id TEXT PRIMARY KEY,order_id TEXT,previous_method TEXT,new_method TEXT,reason TEXT,created_at TEXT,approved_by TEXT);
CREATE TABLE shift_cash_movements(id TEXT PRIMARY KEY,shift_id TEXT,direction TEXT,amount INTEGER,description TEXT,place TEXT,recorded_by TEXT,created_at TEXT);
`);
migrateReporting(db);migrateSalesChannels(db);
const uid=role=>{const id=randomUUID();db.prepare('INSERT INTO users(id,username,role,salt,password_hash) VALUES(?,?,?,?,?)').run(id,role.toLowerCase(),role,'s','h');return id};
const owner=uid('Owner'), manager=uid('Manager'), cashier=uid('Cashier');
const shift=randomUUID();db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash,expected_cash,variance) VALUES(?,?,?,?,?,?,?)').run(shift,'2026-10-26T17:00:00.000Z','2026-10-27T16:00:00.000Z',5000,10000,99999,0);
const o1=randomUUID(),o2=randomUUID(),i1=randomUUID(),i2=randomUUID();
db.prepare('INSERT INTO orders(id,receipt_number,shift_id,created_at,mode,subtotal,tax,total,discount_total,payment_method,received,change_due,refund_total,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(o1,1,shift,'2026-10-27T12:30:00.000Z','Takeaway',10000,0,10000,1000,'Cash',9000,0,4500,'paid');
db.prepare('INSERT INTO orders(id,receipt_number,shift_id,created_at,mode,subtotal,tax,total,discount_total,payment_method,received,change_due,refund_total,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(o2,2,shift,'2026-10-27T12:45:00.000Z','Takeaway',5000,0,5000,0,'QR',5000,0,0,'paid');
db.prepare('INSERT INTO order_items(id,order_id,product_id,name,price,quantity,category,discount_amount) VALUES(?,?,?,?,?,?,?,?)').run(i1,o1,'p1','Product A',5000,2,'Category A',1000);
db.prepare('INSERT INTO order_items(id,order_id,product_id,name,price,quantity,category,discount_amount) VALUES(?,?,?,?,?,?,?,?)').run(i2,o2,'p2','Product B',5000,1,'Category B',0);
db.prepare('INSERT INTO refunds(id,order_id,item_id,quantity,amount,reason,created_at,requested_by,approved_by,payment_method) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),o1,i1,1,4500,'Test return','2026-10-27T13:00:00.000Z','cashier','manager','Cash');
db.prepare('INSERT INTO discounts(id,order_id,amount,reason,created_at,staff_id,approved_by) VALUES(?,?,?,?,?,?,?)').run(randomUUID(),o1,1000,'Courtesy','2026-10-27T12:30:00.000Z',cashier,manager);
db.prepare('INSERT INTO payment_corrections(id,order_id,previous_method,new_method,reason,created_at,approved_by) VALUES(?,?,?,?,?,?,?)').run(randomUUID(),o2,'Cash','QR','Correction','2026-10-27T12:46:00.000Z','manager');
db.prepare('INSERT INTO shift_cash_movements(id,shift_id,direction,amount,description,place,recorded_by,created_at) VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),shift,'in',300,'Cash float','Till',cashier,'2026-10-27T14:00:00.000Z');
db.prepare('INSERT INTO shift_cash_movements(id,shift_id,direction,amount,description,place,recorded_by,created_at) VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),shift,'out',100,'Supplies','Shop',cashier,'2026-10-27T14:01:00.000Z');
function call(role,type='overview',suffix='',range='period=custom&from=2026-10-27&to=2026-10-27',permissions) {let out='';const res={writeHead(status,headers){this.status=status;this.headers=headers},end(value){out=String(value)}};handleReporting(new URL('http://local/v5-test/api/reports'+suffix+'?type='+type+'&'+range), 'GET',res,db,{role,permissions,...(type==='shifts'?{tenantId:process.env.PLATFORM_TENANT_ID,onboardingLocationId:process.env.PLATFORM_LOCATION_ID}:{})});return {status:res.status,headers:res.headers,body:out};}
let r=call('Owner');assert.equal(r.status,200);let d=JSON.parse(r.body).data;assert.deepEqual([d.gross_sales,d.discounts,d.refunds,d.net_sales,d.total_orders,d.average_order_value,d.cash_sales,d.qr_sales],[15000,1000,4500,9500,2,4750,9000,5000]);
r=call('Manager');assert.equal(r.status,403);assert.match(r.body,/permission/);
r=call('Manager','overview','','period=custom&from=2026-10-27&to=2026-10-27',new Set(['reporting.sales']));assert.equal(r.status,200,'Manager with sales grant can view Overview');
r=call('Manager','refunds','','period=custom&from=2026-10-27&to=2026-10-27',new Set(['reporting.sales']));assert.equal(r.status,403,'sales grant does not expose Refunds report');
r=call('Manager','refunds','','period=custom&from=2026-10-27&to=2026-10-27',new Set(['reporting.refunds']));assert.equal(r.status,200,'Manager with refunds grant can view Refunds');
r=call('Owner','items');d=JSON.parse(r.body).data;assert.equal(d[0].gross_quantity,2);assert.equal(d[0].refunded_quantity,1);assert.equal(d[0].net_quantity,1);assert.equal(d[0].discount_allocated,1000);assert.equal(d[0].net_revenue,4500);
r=call('Owner','refunds');assert.equal(JSON.parse(r.body).data[0].payment_method,'Cash');
r=call('Owner','discounts');assert.equal(JSON.parse(r.body).data[0].amount,1000);
const shiftEnv={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};process.env.PLATFORM_TENANT_ID='shift-fixture';process.env.PLATFORM_LOCATION_ID='location-fixture';db.exec("CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT); INSERT INTO stock_settings VALUES('shift-fixture','location-fixture','Asia/Bangkok')");r=call('Owner','shifts');assert.equal(r.status,200);d=JSON.parse(r.body).data[0];assert.equal(d.expected_cash,null);assert.equal(d.variance,null);assert.equal(d.recorded_expected_cash,99999);assert.equal(d.recomputed_expected_cash,9700);assert.equal(d.recomputed_variance,300);assert.equal(d.balance_status,'review_required');assert.equal(d.money_in,300);assert.equal(d.money_out,100);db.exec('DROP TABLE stock_settings');if(shiftEnv.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=shiftEnv.tenant;if(shiftEnv.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=shiftEnv.location;
for(const period of ['today','yesterday','7d','month','lastMonth'])assert.equal(call('Owner','overview','', 'period='+period).status,200);assert.equal(call('Owner','overview','','period=custom&from=2026-10-35&to=2026-10-36').status,400);
r=call('Owner','items','/export');assert.equal(r.status,200);assert.match(r.headers['Content-Type'],/text\/csv/);assert.match(r.body,/Product A/);assert.match(r.body,/45/);
const exact='period=custom&fromTime=2026-10-27T19%3A00&toTime=2026-10-27T22%3A00';
const exactResult=JSON.parse(call('Owner','overview','',exact).body).data;
assert.equal(exactResult.total_orders,2,'Exact-clock range must capture actual transaction times');
const wholeShifts=JSON.parse(call('Owner','overview','',exact+'&basis=shift').body).data;
assert.equal(wholeShifts.total_orders,0,'Whole-shift range includes only shifts opening within selected window');
assert.equal(call('Owner','overview','','period=custom&fromTime=2026-10-27T22%3A00&toTime=2026-10-27T19%3A00').status,400);
console.log('PASS exact time boundaries and shift-opening versus transaction-time filtering');
console.log('reporting calculations, date filters, granular Manager grants, and CSV export: PASS');
const overnight=randomUUID();
db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash) VALUES(?,?,?,?,?)').run(overnight,'2026-12-10T10:00:00.000Z','2026-12-10T20:00:00.000Z',0,0);
const addChannel=db.prepare("INSERT INTO sales_channels(id,name,kind,created_at,updated_at) VALUES(?,?,'partner','2026-12-01','2026-12-01')");
addChannel.run('grab-brand','Grab Food');addChannel.run('other-partner','Other Delivery');
const addSale=(id,receipt,at,subtotal,discount,method,channel)=>{
 db.prepare(`INSERT INTO orders(id,receipt_number,shift_id,created_at,mode,subtotal,total,discount_total,payment_method,status,channel_id)
 VALUES(?,?,?,?,'Takeaway',?,?,?,?,'paid',?)`).run(id,receipt,overnight,at,subtotal,subtotal,discount,method,channel);
};
addSale('grab-order',21,'2026-12-10T10:15:00.000Z',15000,500,'Partner','grab-brand');
addSale('other-order',22,'2026-12-10T12:59:59.000Z',2000,0,'Partner','other-partner');
addSale('qr-order',23,'2026-12-10T17:10:00.000Z',8000,0,'QR','in-store');
addSale('cash-order',24,'2026-12-10T19:59:59.000Z',4000,0,'Cash','in-store');
db.prepare('INSERT INTO order_items(id,order_id,name,price,quantity) VALUES(?,?,?,?,?)').run('grab-item','grab-order','Test',4000,1);
db.prepare('INSERT INTO refunds(id,order_id,item_id,quantity,amount,created_at,approved_by,payment_method) VALUES(?,?,?,?,?,?,?,?)').run('grab-refund','grab-order','grab-item',1,4000,'2026-12-10T18:15:00.000Z','manager','Partner');
const range='period=custom&fromTime=2026-12-10T17%3A00&toTime=2026-12-11T03%3A00';
const read=range=>JSON.parse(call('Owner','overview','',range).body).data;
const report=read(range);
assert.equal(report.activity.granularity,'hour');
assert.deepEqual(report.activity.buckets.map(b=>b.value),[14500,0,2000,0,0,0,0,8000,-4000,4000]);
assert.deepEqual(report.tenders,{grab:{net:10500},cash:{net:4000},qr:{net:8000}});
assert.equal(report.activity.buckets.reduce((a,b)=>a+b.value,0),report.net_sales);
const shiftReport=read('period=custom&from=2026-12-10&to=2026-12-10&basis=shift');
assert.deepEqual(shiftReport.activity,report.activity,'opening date includes hours after midnight, with no hours outside closed shift');
const byId=read('shiftId='+overnight);assert.deepEqual(byId.activity,report.activity);
assert.deepEqual(read('period=latest-shift').activity,report.activity,'After close use the most recent shift');
const now=Date.now;
try{
 db.prepare('UPDATE shifts SET closed_at=NULL WHERE id=?').run(overnight);
 Date.now=()=>Date.parse('2026-12-10T20:00:00.000Z');
 assert.deepEqual(read('period=latest-shift').activity,report.activity,'After midnight the open shift still starts on yesterday’s date');
}finally{
 Date.now=now;db.prepare('UPDATE shifts SET closed_at=? WHERE id=?').run('2026-12-10T20:00:00.000Z',overnight);
}

const refundOnly=read('period=custom&fromTime=2026-12-11T01%3A00&toTime=2026-12-11T02%3A00');
assert.equal(refundOnly.tenders.grab.net,-4000,'Grab refund keeps its channel even when original sale precedes selected hours');
assert.equal(read('period=custom&from=2026-12-08&to=2026-12-11').activity.granularity,'day');
const limited=JSON.parse(call('Manager','overview','',range,new Set(['reporting.sales'])).body).data;
assert.deepEqual(limited.activity,report.activity);
assert.deepEqual(limited.tenders,report.tenders);
if(process.env.OVERVIEW_FIXTURE) {
 const {writeFileSync}=await import('node:fs');
 writeFileSync(process.env.OVERVIEW_FIXTURE,JSON.stringify(read(range.replace('03%3A00','03%3A01'))));
}
console.log('PASS overnight hourly net, Grab refunds, separate partner, daily fallback, and aggregate-only permissions');

assert.deepEqual(JSON.parse(call('Owner','modifiers').body).data,{available:false,choices:[]});
db.exec("CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,group_id TEXT,group_name TEXT,option_name TEXT,price_minor INT,quantity INT)");
const addMod=db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?,?,?,?)');
addMod.run(i1,'bacon','extras','Extras','Bacon',6000,2);
addMod.run(i1,'no-bun','removals','Removals','No Bun',0,1);
addMod.run(i2,'coke','drink','Set drink','Coke',0,1);
const queryMods='shiftId='+shift;
const choices=JSON.parse(call('Manager','modifiers','',queryMods,new Set(['reporting.items'])).body).data.choices;
assert.deepEqual(choices.map(c=>[c.option_name,c.kind,c.gross_quantity,c.refunded_quantity,c.net_quantity,c.listed_value_minor]),[['Bacon','Option',4,2,2,12000],['No Bun','Removal',2,1,1,0],['Coke','Option',1,0,1,0]]);
assert.equal(call('Manager','modifiers','',queryMods,new Set(['reporting.sales'])).status,403);
assert.equal(call('Manager','modifiers','/export',queryMods,new Set(['reporting.items'])).status,403);
assert.match(call('Owner','modifiers','/export',queryMods).body,/No Bun/);
assert.deepEqual(JSON.parse(call('Owner','modifiers','','shiftId=not-this-shift').body).data.choices,[]);
assert.equal(JSON.parse(call('Owner','overview','',queryMods).body).data.net_sales,9500);
console.log('PASS modifier snapshots, paid/zero/removals, partial returns, permission, exact shift and unchanged net sales');

// Exact selection of a later overnight shift must never include the earlier shift.
addMod.run('grab-item','no-cheese','removals','No Choices','X No Cheese',0,1);
addMod.run('grab-item','coke-zero','drink','Set drink','Coke No Sugar',0,1);
const laterQuery='shiftId='+overnight;
const laterChoices=JSON.parse(call('Owner','modifiers','',laterQuery).body).data.choices;
assert.deepEqual(laterChoices.map(c=>[c.option_name,c.kind,c.gross_quantity,c.refunded_quantity,c.net_quantity,c.listed_value_minor]),[['X No Cheese','Removal',1,1,0,0],['Coke No Sugar','Option',1,1,0,0]]);
assert.ok(!call('Owner','modifiers','/export',queryMods).body.includes('X No Cheese'));
assert.match(call('Manager','modifiers','/export',laterQuery,new Set(['reporting.items','reporting.export'])).body,/X No Cheese/);


// Stock usage is distinct from net sales, COGS and a physical return.
db.exec("CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY, per_item_cost_minor INTEGER, complete INTEGER, components_json TEXT)");
const snap=db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,?,?)');
const part=(ingredient_id,name,quantity,line_type='ingredient',stock_unit='each')=>({ingredient_id,name,stock_unit,line_type,stock_base_per_item:quantity});
snap.run(i1,1500,1,JSON.stringify([part('bun','Rolls',1),part('cheese','Cheese',1),part('cheese','Cheese',-1,'modifier'),part('bacon','Bacon',10,'modifier','g')]));
snap.run(i2,700,1,JSON.stringify([part(null,'Unlinked lettuce',20,'ingredient','g')]));
const usage=JSON.parse(call('Owner','ingredients','','shiftId='+shift).body);
assert.deepEqual(usage.usage_coverage,{sale_lines:2,incomplete_lines:1,unlinked_lines:1,quantity_incomplete_lines:0,snapshot_incomplete_lines:0,refunded_units_included:1,basis:'sale_time_recipe_estimate'});
assert.deepEqual(usage.data.map(x=>[x.name,x.quantity_used,x.items_count]),[['Bacon',20,2],['Cheese',0,2],['Rolls',2,2],['Unlinked lettuce',20,1]]);
const finance=JSON.parse(call('Owner','items','','shiftId='+shift).body).data.find(x=>x.product_id==='p1');
assert.deepEqual([finance.net_quantity,finance.known_cogs_minor],[1,1500],'financial refunds retain original reporting behaviour');
assert.match(call('Owner','ingredients','/export','shiftId='+shift).body,/"Rolls","2","each","2"/);
assert.equal(JSON.parse(call('Owner','ingredients','','shiftId='+overnight).body).usage_coverage.incomplete_lines,1,'separate shift cost coverage');
console.log('PASS sold recipe usage retains refunded units, applies modifiers and reports stock-link coverage separately');

const usageShift='usage-shift';
db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash) VALUES(?,?,?,?,?)').run(usageShift,'2026-11-05T10:00:00.000Z','2026-11-06T03:00:00.000Z',0,0);
let seq=1000;
function usageSale(id,qty,components,complete=1){
 const order='usage-'+id;db.prepare('INSERT INTO orders(id,receipt_number,shift_id,created_at,mode,subtotal,total,discount_total,payment_method,status,channel_id,refund_total) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(order,seq++,usageShift,'2026-11-05T20:00:00.000Z','Takeaway',qty*100,qty*100,0,'Cash','paid','in-store',0);
 db.prepare('INSERT INTO order_items(id,order_id,product_id,name,price,quantity,category,discount_amount) VALUES(?,?,?,?,?,?,?,?)').run(id,order,'p-'+id,id,100,qty,'Meal',0);
 snap.run(id,10,complete,JSON.stringify(components));
}
usageSale('linked-fries',5,[part('canonical-fries','Test Fries 8mm',120,'ingredient','g')]);
usageSale('manual-fries',2,[part(null,'Test Fries 8mm',120,'ingredient','g')]);
usageSale('loaded-fries',3,[part(null,'Test Fries',80,'ingredient','g')]);
usageSale('sweet-fries',3,[part(null,'Test Wedges',70,'ingredient','g')]);
usageSale('ambiguous-linked',2,[part('one','Ambiguous',10,'ingredient','g'),part('two','Ambiguous',20,'ingredient','g'),part(null,'Ambiguous',30,'ingredient','g')]);
usageSale('same-line',3,[part('single-id','Same line',15,'ingredient','g'),part(null,'Same line',5,'modifier','g')]);
usageSale('unknown',1,[part(null,'Bad unit',240,'ingredient','kg'),part(null,'Unknown amount',null,'ingredient','g')],0);
usageSale('cannot-cross-cancel',1,[part('keep-this','Separate subtraction',100,'ingredient','g'),part(null,'Separate subtraction',-20,'modifier','g')]);
const beforeSnapshots=db.prepare('SELECT * FROM order_item_cost_snapshots ORDER BY order_item_id').all();
const result=JSON.parse(call('Owner','ingredients','','shiftId='+usageShift).body), friesExact=result.data.find(x=>x.name==='Test Fries 8mm');
assert.equal(friesExact.quantity_used,840);assert.equal(friesExact.linked_quantity_used,600);assert.equal(friesExact.unlinked_quantity_used,240);assert.equal(friesExact.ingredient_id,null);assert.equal(friesExact.identity_status,'mixed');assert.equal(friesExact.items_count,7);
assert.deepEqual(friesExact.source_rows.map(x=>[x.ingredient_id,x.quantity_used]).sort(),[['canonical-fries',600],[null,240]].sort());
assert.equal(result.data.find(x=>x.name==='Test Fries').quantity_used,240);assert.equal(result.data.find(x=>x.name==='Test Wedges').quantity_used,210);
const ambiguous=result.data.filter(x=>x.name==='Ambiguous');assert.equal(ambiguous.length,3);assert.deepEqual(new Set(ambiguous.map(x=>x.ingredient_id)),new Set(['one','two',null]));assert.equal(ambiguous.filter(x=>x.identity_status==='linked_distinct').length,2);
const same=result.data.find(x=>x.name==='Same line');assert.equal(same.items_count,3);assert.equal(same.quantity_used,60);
assert.equal(result.data.find(x=>x.name==='Separate subtraction').quantity_used,100);assert(!result.data.some(x=>['Bad unit','Unknown amount'].includes(x.name)));
assert.deepEqual(result.usage_coverage,{sale_lines:8,incomplete_lines:7,unlinked_lines:6,quantity_incomplete_lines:2,snapshot_incomplete_lines:1,refunded_units_included:0,basis:'sale_time_recipe_estimate'});
const exported=call('Owner','ingredients','/export','shiftId='+usageShift);assert.equal(exported.status,200);assert.match(exported.body,/source_rows_json/);assert.match(exported.body,/canonical-fries/);assert.match(exported.body,/"Test Fries 8mm","840","g","7","mixed","600","240"/);
assert.deepEqual(db.prepare('SELECT * FROM order_item_cost_snapshots ORDER BY order_item_id').all(),beforeSnapshots);
assert.equal(call('Cashier','ingredients','','shiftId='+usageShift).status,403);
if(process.env.V5_INGREDIENT_REPORT_FIXTURE_OUT)writeFileSync(process.env.V5_INGREDIENT_REPORT_FIXTURE_OUT,JSON.stringify(result));
console.log('PASS synthetic ingredient estimates; linked/unlinked source preservation, ambiguous IDs separate, same-line items deduplicated, invalid amounts and cross-ID deductions not fabricated, CSV and immutable snapshots');


const projectionEnv={PLATFORM_TENANT_ID:'report-fixture-tenant',PLATFORM_LOCATION_ID:'report-fixture-location',V5_STOCK_LINK_REVIEW_SCOPE:JSON.stringify({tenantId:'report-fixture-tenant',locationId:'report-fixture-location',allowLegacy:true})};
const previousEnv=Object.fromEntries(Object.keys(projectionEnv).map(k=>[k,process.env[k]]));
try{
 Object.assign(process.env,projectionEnv);
 db.exec("CREATE TABLE food_recipes(id TEXT,tenant_id TEXT);CREATE TABLE manual_recipe_cost_lines(id TEXT,tenant_id TEXT);CREATE TABLE food_ingredients(id TEXT,tenant_id TEXT);CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT);CREATE TABLE food_manual_recipe_stock_links(manual_line_id TEXT,ingredient_id TEXT,stock_unit TEXT);INSERT INTO stock_settings VALUES('report-fixture-tenant','report-fixture-location')");
 for(const table of ['shifts','orders','order_items','order_item_cost_snapshots'])db.exec('ALTER TABLE '+table+' ADD COLUMN tenant_id TEXT');
 migrateFraudAudit(db);
 const lineId='manual-fries',raw=db.prepare('SELECT components_json FROM order_item_cost_snapshots WHERE order_item_id=?').get(lineId).components_json,component=JSON.parse(raw)[0];
 const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
 const event=appendFraudAudit(db,{id:owner,username:'owner',role:'Owner',tenantId:'report-fixture-tenant',printLocationVerified:true},{type:'stock_link.history_reviewed',requestId:'synthetic-stock-review',referenceId:lineId,original:{originalIngredientId:null},revised:{lineId,componentIndex:0,snapshotDigest:hash([lineId,raw]),componentDigest:hash(component),targetId:'canonical-fries',targetName:'Test Fries 8mm',stockUnit:'g'},reason:'Synthetic reviewed source identity',authorizedBy:owner},projectionEnv);
 const projected=JSON.parse(call('Owner','ingredients','','shiftId='+usageShift).body),linked=projected.data.find(x=>x.name==='Test Fries 8mm');
 assert.equal(linked.ingredient_id,'canonical-fries');assert.equal(linked.identity_status,'reviewed');assert.equal(linked.quantity_used,840);
 assert.equal(linked.linked_quantity_used,840);assert.equal(linked.reviewed_quantity_used,240);assert.equal(linked.unlinked_quantity_used,0);
 const reviewedSource=linked.source_rows.find(x=>x.review_event_count);assert.equal(reviewedSource.original_ingredient_id,null);assert.equal(reviewedSource.quantity_used,240);assert.deepEqual(reviewedSource.review_event_ids,[event.id]);
 assert.equal(projected.usage_coverage.reviewed_lines,1);assert.equal(projected.usage_coverage.unlinked_lines,5);
 assert.equal(db.prepare('SELECT components_json FROM order_item_cost_snapshots WHERE order_item_id=?').get(lineId).components_json,raw);
 assert.match(call('Owner','ingredients','/export','shiftId='+usageShift).body,/reviewed_quantity_used/);
 if(process.env.V5_INGREDIENT_REPORT_REVIEWED_FIXTURE_OUT)writeFileSync(process.env.V5_INGREDIENT_REPORT_REVIEWED_FIXTURE_OUT,JSON.stringify(projected));
 console.log('PASS audited exact historical projection appears in report with raw evidence and reviewed quantity, no snapshot mutation');
} finally {for(const [key,value] of Object.entries(previousEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;}

db.close();
