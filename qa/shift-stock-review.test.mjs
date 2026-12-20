import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {exactShiftStockReview} from '../shift-stock-review.mjs';
import {handleStockControl} from '../stock-control.mjs';
const scope={tenant:'a',location:'site'};
const night=(id,base_unit='each')=>({id,base_unit,name:id});
const stamp=(day,hour,minute='00')=>`2026-12-${day}T${hour}:${minute}:00.000Z`;
const bf=stamp('20','03'),start=stamp('20','10'),paid=stamp('20','17'),end=stamp('20','20'),counted=stamp('20','20','15');
const snapshot=(name='roll',unit='each')=>[{ingredient_id:name,stock_unit:unit,line_type:'ingredient',stock_base_per_item:1}];
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE shifts(id TEXT,tenant_id TEXT,opened_at TEXT,closed_at TEXT);
 CREATE TABLE stock_counts(id TEXT,tenant_id TEXT,location_id TEXT,shift_id TEXT,status TEXT,submitted_at TEXT,schedule_id TEXT,nightly_snapshot_json TEXT);
 CREATE TABLE daily_close_archives(tenant_id TEXT,location_id TEXT,shift_id TEXT);
 CREATE TABLE food_ingredients(id TEXT,name TEXT);
 CREATE TABLE stock_count_entries(count_id TEXT,item_id TEXT,quantity_base REAL);
 CREATE TABLE orders(id TEXT,shift_id TEXT,status TEXT,created_at TEXT,tenant_id TEXT);
 CREATE TABLE order_items(id TEXT,order_id TEXT,quantity INT);
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT,quantity INT,complete INT,components_json TEXT);
 CREATE TABLE stock_movements(item_id TEXT,kind TEXT,quantity_base REAL,created_at TEXT,tenant_id TEXT,location_id TEXT);
 CREATE TABLE stock_item_policies(item_id TEXT,tolerance_base REAL,tenant_id TEXT,location_id TEXT);
 CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,model TEXT,counts_enabled INTEGER,requisitions_enabled INTEGER);
 INSERT INTO food_ingredients VALUES ('roll','roll'),('drink','drink'),('other','other');
 INSERT INTO stock_item_policies VALUES ('roll',5,'a','site');
 INSERT INTO stock_settings VALUES ('a','site','basic',1,1);`);
 const shift=db.prepare('INSERT INTO shifts VALUES(?,?,?,?)');shift.run('prior','a',stamp('19','10'),stamp('20','02'));shift.run('current','a',start,end);shift.run('tenant-b','b',stamp('20','09'),stamp('20','19'));
 const addCount=db.prepare("INSERT INTO stock_counts VALUES(?,'a','site',?,'submitted',?,NULL,?)");
 const specs=JSON.stringify([night('roll'),night('drink')]);addCount.run('opening','prior',bf,specs);addCount.run('closing','current',counted,specs);
 db.exec("INSERT INTO stock_count_entries VALUES ('opening','roll',100),('closing','roll',30),('opening','drink',10),('closing','drink',0)");
 db.prepare('INSERT INTO orders VALUES(?,?,?,?,?)').run('order','current','refunded',paid,'a');
 db.exec("INSERT INTO order_items VALUES ('line','order',50)");
 db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,?,?)').run('line',50,1,JSON.stringify(snapshot()));
 return db;
}
const review=db=>exactShiftStockReview(db,scope,'current');
const roll=r=>r.variance.find(x=>x.itemId==='roll');
test('real tenets: 100 opening, 50 sold including financially refunded, 30 counted = 20 short vs recorded inputs',()=>{
 const db=fixture();
 for(const [k,q] of [['receipt',5],['waste',5]])db.prepare('INSERT INTO stock_movements VALUES(?,?,?,?,?,?)').run('roll',k,q,paid,'a','site');
 const r=review(db);assert.equal(r.status,'partial');assert.equal(r.shiftId,'current');
 assert.deepEqual([roll(r).opening,roll(r).used,roll(r).closing,roll(r).expected,roll(r).difference,roll(r).status,roll(r).received,roll(r).wastage],[100,50,30,50,-20,'outside_tolerance',5,5]);
 const soda=r.variance.find(x=>x.itemId==='drink');
 assert.equal(soda.closing,0);assert.equal(soda.difference,null);assert.equal(soda.status,'incomplete');
});
test('opening, same stock ID, proof windows and sale coverage are required',()=>{
 for(const [mutate,message] of [
  ["DELETE FROM stock_counts WHERE id='opening'",/previous shift/],
  ["UPDATE stock_count_entries SET item_id='other' WHERE count_id='opening' AND item_id='roll'",/same verified/],
  ["UPDATE stock_counts SET nightly_snapshot_json=NULL WHERE id='opening'",/verified/],
  ["UPDATE stock_counts SET submitted_at='2026-12-20T19:59:00Z' WHERE id='closing'",/not recorded after/],
  ["UPDATE orders SET shift_id='prior'",/Sales overlap/],
  ["DELETE FROM order_item_cost_snapshots",/complete ingredient/],
  ["INSERT INTO daily_close_archives VALUES ('a','site','prior')",/previous shift/],
 ]){const db=fixture();db.exec(mutate);const r=roll(review(db));assert.match(r.reason,message);assert.equal(r.difference,null);db.close()}
});
test('modifier portions and units remain correct and no live shift can be certified',()=>{
 const db=fixture();
 const subset=[...snapshot(),{ingredient_id:'roll',stock_unit:'each',line_type:'modifier',stock_base_per_item:-1}];
 db.prepare('UPDATE order_item_cost_snapshots SET components_json=?').run(JSON.stringify(subset));
 assert.equal(roll(review(db)).used,0);
 db.prepare('UPDATE order_item_cost_snapshots SET components_json=?').run(JSON.stringify(snapshot('roll','g')));
 assert.match(roll(review(db)).reason,/count unit/);
 db.exec("UPDATE shifts SET closed_at=NULL WHERE id='current'");
 assert.equal(review(db).status,'shift_open');
 assert.equal(exactShiftStockReview(db,scope,'tenant-b'),null);
});
test('exact review endpoint requires stock variance grant and never grants it to counting staff',()=>{
 const prev=[process.env.PLATFORM_TENANT_ID,process.env.PLATFORM_LOCATION_ID];
 process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='site';
 try{
  const db=fixture();
  function get(role,permissions,shiftId='current'){
   let status,data;
   handleStockControl(new URL('http://example.invalid/v5/api/stock-control/variance?review=exact&shiftId='+shiftId),'GET',{writeHead(n){status=n},end(v){data=JSON.parse(v)}},db,{role,permissions,tenantId:'a',device:{locationId:'site'}});
   return {status,data};
  }
  assert.equal(get('Cashier',new Set(['operations.stock.count'])).status,403);
  assert.equal(get('Manager',new Set(['operations.stock.variance']),'tenant-b').status,404);
  assert.equal(get('Manager',new Set(['operations.stock.variance'])).data.variance.find(x=>x.itemId==='roll').difference,-20);
 }finally{for(const [i,k] of ['PLATFORM_TENANT_ID','PLATFORM_LOCATION_ID'].entries()){if(prev[i]===undefined)delete process.env[k];else process.env[k]=prev[i]}}
});
