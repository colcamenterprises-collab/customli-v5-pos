import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {performance} from 'node:perf_hooks';
import {migrateReporting,handleReporting} from '../reporting.mjs';
import {migrateSalesChannels} from '../sales-channels.mjs';
const benchmark=process.env.REPORT_BENCHMARK==='1',db=new DatabaseSync(':memory:');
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
CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,per_item_cost_minor INTEGER,complete INTEGER,components_json TEXT);
INSERT INTO users VALUES('owner','owner','Owner','fixture','fixture',1);
`);
migrateReporting(db);migrateSalesChannels(db);
const dayCount=benchmark?180:40, ordersPerDay=benchmark?120:20,start=Date.parse('2026-01-01T10:00:00.000Z'),dayMs=86400000;
const order=db.prepare('INSERT INTO orders(id,receipt_number,shift_id,created_at,mode,subtotal,total,discount_total,payment_method,status,channel_id,refund_total) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
const line=db.prepare('INSERT INTO order_items(id,order_id,product_id,name,price,quantity,category,discount_amount) VALUES(?,?,?,?,?,?,?,?)');
const snapshot=db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,1,?)');
const refund=db.prepare('INSERT INTO refunds(id,order_id,item_id,quantity,amount,created_at,approved_by,payment_method) VALUES(?,?,?,?,?,?,?,?)');
const discount=db.prepare('INSERT INTO discounts(id,order_id,amount,reason,created_at,staff_id,approved_by) VALUES(?,?,?,?,?,?,?)');
db.exec('BEGIN');
for(let day=0;day<dayCount;day++){
 const shift='s'+day,at=start+day*dayMs;
 db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash) VALUES(?,?,?,?,?)').run(shift,new Date(at).toISOString(),new Date(at+8*3600000).toISOString(),0,0);
 for(let n=0;n<ordersPerDay;n++){
  const id='o'+day+'-'+n,time=new Date(at+n*60000).toISOString(),method=n%2?'QR':'Cash',disc=n%10===0?500:0,ref=n%20===0?10000-disc:0;
  order.run(id,day*ordersPerDay+n+1,shift,time,'Takeaway',37000,37000,disc,method,'paid','in-store',ref);
  for(let i=0;i<3;i++){
   const item=id+'-'+i,price=[10000,12000,15000][i];
   line.run(item,id,'p'+i,'Product '+i,price,1,'Category '+i,i===0?disc:0);
   snapshot.run(item,[2500,3000,4500][i],JSON.stringify([{ingredient_id:'ing'+i,name:'Ingredient '+i,stock_unit:'each',stock_base_per_item:1,line_type:'ingredient'}]));
  }
  if(ref)refund.run('r'+id,id,id+'-0',1,ref,time,'owner',method);
  if(disc)discount.run('d'+id,id,disc,'QA',time,'owner','owner');
 }
}
db.exec('COMMIT');
const from=benchmark?'2026-05-01':'2026-01-02',to=benchmark?'2026-05-30':'2026-01-31',range='period=custom&from='+from+'&to='+to+'&basis=shift';
function call(type,query=range,role='Owner',permissions){
 let body='',status;const res={writeHead:s=>status=s,end:v=>body=String(v)};
 handleReporting(new URL('http://local/v5-test/api/reports?type='+type+'&'+query),'GET',res,db,{role,permissions});
 assert.equal(status,role==='Cashier'?403:200,body);return JSON.parse(body);
}
const monthlyCount=30*ordersPerDay,refundCount=30*Math.ceil(ordersPerDay/20),discountCount=30*Math.ceil(ordersPerDay/10);
const expectedNet=monthlyCount*37000-refundCount*9500-discountCount*500;
function verify(results){
 const overview=results.overview.data;assert.equal(overview.total_orders,monthlyCount);assert.equal(overview.net_sales,expectedNet);
 const byProduct=Object.fromEntries(results.items.data.map(x=>[x.product_id,x]));
 assert.equal(byProduct.p0.refunded_quantity,refundCount);
 assert.equal(byProduct.p0.net_revenue,monthlyCount*10000-refundCount*9500-discountCount*500);
 assert.equal(byProduct.p0.cogs_minor,(monthlyCount-refundCount)*2500);
 assert.equal(results.ingredients.data.length,3);
 assert(results.ingredients.data.every(x=>x.quantity_used===monthlyCount),'Physical consumption includes refunded sales');
 assert.equal(results.ingredients.usage_coverage.incomplete_lines,0);
 assert.equal(results.ingredients.usage_coverage.refunded_units_included,refundCount);
}
const collect=()=>Object.fromEntries(['overview','items','ingredients'].map(t=>[t,call(t)]));
const sample=()=>{const start=performance.now();call('overview');return performance.now()-start};
const timing=()=>{sample();const times=Array.from({length:10},sample).sort((a,b)=>a-b);return {p50:times[4],p95:times[9],samples:times.length}};
const refundPlan=()=>db.prepare('EXPLAIN QUERY PLAN SELECT SUM(amount) FROM refunds WHERE item_id=?').all('dummy').map(r=>r.detail).join(' ');
const itemPlan=()=>db.prepare('EXPLAIN QUERY PLAN SELECT * FROM order_items WHERE order_id=?').all('dummy').map(r=>r.detail).join(' ');
// Simulate exact legacy schema in this disposable DB; no real DB is touched.
db.exec('DROP INDEX IF EXISTS idx_refunds_item; DROP INDEX IF EXISTS idx_order_items_order');
assert.match(refundPlan(),/SCAN refunds/);
assert.match(itemPlan(),/SCAN order_items/);
const baseline=collect();verify(baseline);
const baselineTiming=benchmark&&!process.env.REPORT_BENCHMARK_OPTIMIZED_ONLY?timing():null;
const migratedAt=performance.now();
migrateReporting(db);
const migrationMs=performance.now()-migratedAt;
const optimized=collect();verify(optimized);
assert.deepEqual(optimized,baseline,'Indexes must not change reported totals, periods or ingredient coverage');
assert.match(refundPlan(),/SEARCH refunds USING INDEX idx_refunds_item/);
assert.match(itemPlan(),/SEARCH order_items USING INDEX idx_order_items_order/);
const manager=call('overview',range,'Manager',new Set(['reporting.sales']));
assert.deepEqual(manager,optimized.overview);
assert.match(call('overview',range,'Cashier').message,/permission/i);
migrateReporting(db);assert.deepEqual(collect(),optimized,'Repeated migration is harmless');
assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
if(benchmark)console.log('report overview (actual handler; milliseconds; 10 warmed samples each)',JSON.stringify({shifts:dayCount,orders:dayCount*ordersPerDay,lines:dayCount*ordersPerDay*3,selectedOrders:monthlyCount,baseline:baselineTiming,optimized:timing(),migrationMs}));
console.log('PASS same period totals, COGS, physical ingredient coverage, reporting grants, index query plans and idempotent migration');
db.close();
