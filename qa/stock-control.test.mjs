import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel} from '../food-model.mjs';
import {migrateMenuAdmin,handleMenuAdmin} from '../menu-admin.mjs';
import {migratePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting,handleRecipeCosting} from '../recipe-costing.mjs';
import {migrateStockControl,handleStockControl,stockVariance,readShiftClosingWaste,recordShiftClosingWaste,verifyShiftClosingWasteReplay,shiftCloseWasteEnabled} from '../stock-control.mjs';
import {migrateShiftReconciliation} from '../shift-reconciliation.mjs';
import {toBase,purchasePackBase,variance,suggestPurchase,consumptionFromSnapshots} from '../stock-math.mjs';
import {migrateSaleCosts,snapshotSaleCost} from '../sales-costs.mjs';

function fixture(){const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT NOT NULL,category TEXT NOT NULL,price INTEGER NOT NULL,image TEXT DEFAULT '',active INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT UNIQUE,sort_order INTEGER DEFAULT 0,active INTEGER DEFAULT 1);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT NOT NULL,closed_at TEXT,opening_cash INTEGER NOT NULL);
 CREATE TABLE orders(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,status TEXT NOT NULL);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id));
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,quantity INTEGER NOT NULL,complete INTEGER NOT NULL,reason TEXT NOT NULL,components_json TEXT NOT NULL);
 INSERT INTO shifts VALUES('shift','2026-11-20T00:00:00Z',NULL,0);`);
 migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);migrateStockControl(db);migrateShiftReconciliation(db);
 migrateMenuAdmin(db);db.exec("INSERT INTO categories(id,name) VALUES('burgers-category','Burgers')");
 db.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,each_quantity,each_unit) VALUES('beef','Beef','g',1,'kg',30000,'2026-11-20',1,'each'),('roll','Roll','each',12,'each',12000,'2026-11-20',1,'each')");return db}
function call(db,path,method='GET',body={},user={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'one'}}){let result;const res={writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}};handleStockControl(new URL('https://example.test/v5/api/stock-control'+path),method,res,db,user,body);return result}

test('closing catalogue shows active Purchasing category labels without changing item eligibility',()=>{
 const db=fixture();
 db.exec("INSERT INTO purchasing_categories(id,name,active) VALUES('qa-fresh','QA Fresh Food',1),('qa-retired','QA Retired',0); UPDATE food_ingredients SET category_id='qa-fresh' WHERE id='beef'; UPDATE food_ingredients SET category_id='qa-retired' WHERE id='roll';");
 const staff={id:'staff',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const list=call(db,'/items','GET',{},staff);
 assert.equal(list.status,200);
 assert.deepEqual(Object.fromEntries(list.body.items.map(row=>[row.id,row.category])),{beef:'QA Fresh Food',roll:null});
 db.close();
});
test('item conversions and PAR rounding preserve dimensions',()=>{const beef={base_unit:'g',pack_quantity:1,pack_unit:'kg',each_quantity:1,each_unit:'each'},roll={base_unit:'each',pack_quantity:12,pack_unit:'each',each_quantity:1,each_unit:'each'};
 assert.equal(toBase(beef,0.5,'kg'),500);assert.throws(()=>toBase(beef,4,'ml'));assert.equal(purchasePackBase(beef),1000);assert.equal(purchasePackBase(roll),12);
 assert.deepEqual(suggestPurchase({onHand:42,target:150,packBase:12}),{requiredBase:108,packs:9,quantityBase:108});
 assert.deepEqual(variance({opening:10000,received:5000,consumed:10800,wastage:200,closing:3200,tolerance:500}),{status:'outside_tolerance',expected:4000,difference:-800});
 const cans={base_unit:'each',pack_quantity:24,pack_unit:'each',pack_type:'Carton',each_quantity:1,each_unit:'each'};
 assert.equal(toBase(cans,2,'carton'),48);
 assert.throws(()=>toBase({...cans,pack_type:'Case'},1,'carton'));
 assert.throws(()=>toBase(beef,2,'carton'));
});
test('modifier snapshots add and remove stock consumption without making the sale incomplete',()=>{
 const row={order_item_id:'modifier-line',quantity:2,complete:1,components_json:JSON.stringify([
  {ingredient_id:'pickle',line_type:'ingredient',stock_base_per_item:10},
  {ingredient_id:'pickle',line_type:'modifier',stock_base_per_item:-10},
  {ingredient_id:'cheese',line_type:'modifier',stock_base_per_item:15}
 ])};
 assert.equal(consumptionFromSnapshots([row],'pickle').quantity,0);
 assert.equal(consumptionFromSnapshots([row],'cheese').quantity,30);
 const invalid={...row,components_json:JSON.stringify([{ingredient_id:'pickle',line_type:'ingredient',stock_base_per_item:5},{ingredient_id:'pickle',line_type:'modifier',stock_base_per_item:-6}])};
 assert.equal(consumptionFromSnapshots([invalid],'pickle').quantity,null,'A modifier cannot create negative physical consumption');
 assert.match(consumptionFromSnapshots([invalid],'pickle').missing[0].reason,/reductions exceed/);
});
test('manual requisition quantity and supplier details come from the Purchasing List',()=>{const db=fixture();db.prepare('INSERT INTO purchasing_suppliers(id,name,contact_name,email,phone,website,active) VALUES(?,?,?,?,?,?,?)').run('supplier','Test Supplier','','','','',1);db.prepare("UPDATE food_ingredients SET brand='Test Brand',supplier_id='supplier',supplier_sku='SKU-FRIES-7',supplier_product_name='Seven mil fries',supplier_url='https://supplier.example/fries',pack_quantity=2,pack_unit='kg',pack_cost_minor=12500,currency='THB' WHERE id='beef'").run();const created=call(db,'/requisitions','POST',{shiftId:'shift',idempotencyKey:'purchasing-flow'});assert.equal(created.status,201);const saved=call(db,'/requisitions/'+created.body.id+'/items','PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'}]});assert.equal(saved.status,200);const detail=call(db,'/requisitions/'+created.body.id).body;assert.equal(detail.items[0].requested_base,2000,'one purchase unit must convert to the configured 2 kg');assert.equal(detail.items[0].supplier_sku,'SKU-FRIES-7');assert.equal(detail.items[0].supplier_product_name,'Seven mil fries');assert.equal(detail.items[0].pack_cost_minor,12500);assert.equal(detail.items[0].supplier,'Test Supplier');assert.equal(detail.items[0].supplier_url,'https://supplier.example/fries');});

test('manual requisition retries use a scoped request key without duplicate rows',()=>{const db=fixture(),body={shiftId:'shift',idempotencyKey:'offline-request-1'};
 const first=call(db,'/requisitions','POST',body);assert.equal(first.status,201);
 assert.equal(call(db,'/requisitions','POST',body).body.id,first.body.id);
 assert.equal(call(db,'/requisitions','POST',{...body,shiftId:'other'}).status,404);
 db.exec("INSERT INTO shifts VALUES('other','2026-11-20T01:00:00Z',NULL,0)");
 assert.equal(call(db,'/requisitions','POST',{...body,shiftId:'other'}).status,409);
 assert.equal(call(db,'/requisitions','POST',body,{id:'other',role:'Owner',tenantId:'b',device:{locationId:'one'}}).status,201);
 migrateStockControl(db);assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('stock schedule rows are reusable and scoped by tenant and location',()=>{const db=fixture();
 call(db,'/items/roll','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'each',tolerance:5});
 const created=call(db,'/schedules','POST',{name:'Daily critical',frequency:'daily',itemIds:['roll']});assert.equal(created.status,201);
 assert.deepEqual(call(db,'/schedules/'+created.body.id).body.items.map(row=>row.item_id),['roll']);
 assert.equal(call(db,'/schedules/'+created.body.id,'GET',{}, {id:'other',role:'Owner',tenantId:'b',device:{locationId:'one'}}).status,404);
 const count=call(db,'/counts','POST',{shiftId:'shift',scheduleId:created.body.id}).body.id;
 assert.equal(call(db,'/schedules/'+created.body.id,'PATCH',{name:'Daily critical',frequency:'daily',itemIds:['beef'],active:true}).status,200);
 assert.equal(call(db,'/counts/'+count+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'roll',quantity:0}]}).status,200);
 call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'kg',tolerance:.5});
 assert.equal(call(db,'/counts/'+count+'/entries','PUT',{expectedRevision:1,entries:[{itemId:'beef',quantity:1}]}).status,403);
 assert.equal(call(db,'/counts/'+count+'/submit','POST').status,200);
 assert.deepEqual(JSON.parse(call(db,'/counts/'+count).body.count.schedule_snapshot_json),['roll']);
});
test('count drafts distinguish blank from zero and enforce tenant and location',()=>{const db=fixture();assert.equal(call(db,'/settings','PUT',{model:'smart',countsEnabled:true,requisitionsEnabled:true,receivingRequired:true,timezone:'Asia/Bangkok'}).status,200);
 assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg',par:15,tolerance:.5}).status,200);
 const staff={id:'staff',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const visible=call(db,'/items','GET',{},staff).body.items.find(i=>i.id==='beef');
 assert.equal(visible.par_base,undefined);assert.equal(visible.tolerance_base,undefined);
 const id=call(db,'/counts','POST',{shiftId:'shift'}).body.id;assert.ok(id);
 assert.equal(call(db,'/counts','POST',{shiftId:'shift'}).body.id,id);
 assert.equal(call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:null}]}).status,200);
 assert.equal(call(db,'/counts/'+id+'/submit','POST').status,409);
 assert.equal(call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:1,entries:[{itemId:'beef',quantity:0}]}).status,200);
 assert.equal(call(db,'/counts/'+id+'/submit','POST').status,200);
 assert.equal(call(db,'/counts/'+id).body.count.actor_id,'owner');
 assert.equal(call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:2,entries:[{itemId:'beef',quantity:4}]}).status,409);
 assert.deepEqual(call(db,'/counts','GET',{},staff).body.counts,[]);
 assert.equal(call(db,'/counts/'+id,'GET',{},staff).status,403);
 assert.equal(call(db,'/counts/'+id,'GET',{}, {...staff,permissions:new Set(['operations.stock.history'])}).status,200);
 assert.equal(call(db,'/counts/'+id,'GET',{}, {id:'other',role:'Owner',tenantId:'b',device:{locationId:'one'}}).status,404);
 assert.equal(call(db,'/counts/'+id,'GET',{}, {id:'other',role:'Owner',tenantId:'a',device:{locationId:'two'}}).status,404);
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('shared stock count rejects stale writers until they explicitly reconcile',()=>{
 const db=fixture(),a={id:'cook-a',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])},b={...a,id:'cook-b'};
 call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg'});
 const id=call(db,'/counts','POST',{shiftId:'shift'}).body.id;
 const first=call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:2}]},a);
 assert.equal(first.status,200);assert.equal(first.body.revision,1);
 const stale=call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:9}]},b);
 assert.equal(stale.status,409);assert.equal(call(db,'/counts/'+id).body.entries[0].quantity_base,2000);
 const resolved=call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:1,entries:[{itemId:'beef',quantity:9}]},b);
 assert.equal(resolved.status,200);assert.equal(resolved.body.revision,2);assert.equal(call(db,'/counts/'+id).body.entries[0].quantity_base,9000);
});

test('checklist shift verification rejects cross-tenant and missing scope',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.closing.checklist'])};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  delete process.env.PLATFORM_TENANT_ID;delete process.env.PLATFORM_LOCATION_ID;
  assert.equal(call(db,'/shift/shift','GET',{},staff).status,503);
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  assert.equal(call(db,'/shift/shift','GET',{},staff).body.shift.id,'shift');
  assert.equal(call(db,'/shift/shift','GET',{},staff).body.stages.sales.complete,false);
  call(db,'/settings','PUT',{model:'smart',salesEnabled:true,cleaningEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'});
  db.prepare('INSERT INTO shift_reconciliations VALUES(?,?,?,?,?,?,?,?,?,?)').run('sale','a','one','shift','submitted','cashier','{}','2026-11-20T00:00:00Z','2026-11-20T00:00:00Z','2026-11-20T00:00:00Z');
  assert.equal(call(db,'/shift/shift','GET',{},staff).body.stages.sales.complete,true);
  assert.equal(call(db,'/shift/shift','GET',{}, {...staff,permissions:new Set()}).status,403);
  assert.equal(call(db,'/shift/shift','GET',{}, {...staff,tenantId:'other'}).status,403);
  assert.equal(call(db,'/shift/shift','GET',{}, {...staff,device:{locationId:'two'}}).status,403);
  assert.equal(call(db,'/shift/missing','GET',{},staff).status,404);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation}
});
test('a second authorised staff member completes a shared draft and receives submission credit',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg'});
 const id=call(db,'/counts','POST',{shiftId:'shift'}).body.id;
 assert.equal(call(db,'/counts','GET',{},staff).body.counts[0].id,id);
 assert.equal(call(db,'/counts/'+id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:2}]},staff).status,200);
 assert.equal(call(db,'/counts/'+id+'/submit','POST',{},staff).status,200);
 assert.equal(call(db,'/counts/'+id).body.count.actor_id,'cook');
 assert.equal(call(db,'/counts/'+id).body.entries[0].actor_id,'cook');
});
test('manual receipts cannot bypass purchase receiving; sale snapshots do not restore refunded stock',()=>{const db=fixture();const buyer={id:'buyer',role:'Manager',tenantId:'a',device:{locationId:'one'}};
 assert.equal(call(db,'/movements','POST',{kind:'receipt',itemId:'beef',quantity:5,unit:'kg',idempotencyKey:'invoice:1',shiftId:'shift'},buyer).status,400);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n,0);
 const snapshots=[{order_item_id:'line',quantity:120,complete:1,components_json:JSON.stringify([{ingredient_id:'beef',stock_base_per_item:90}])}];
 assert.equal(consumptionFromSnapshots(snapshots,'beef').quantity,10800);
 assert.equal(consumptionFromSnapshots([{order_item_id:'old',quantity:1,complete:1,components_json:'[{"ingredient_id":"beef"}]'}],'beef').quantity,null);
 assert.equal(stockVariance instanceof Function,true);
});
test('physical counts calculate interval variance and produce pack-rounded requisitions',()=>{
 const db=fixture(),owner={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'one'}};
 assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg',par:15,tolerance:.5}).status,200);
 assert.equal(call(db,'/settings','PUT',{model:'smart',countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
 const first=call(db,'/counts','POST',{shiftId:'shift'}).body.id;
 call(db,'/counts/'+first+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:10}]});call(db,'/counts/'+first+'/submit','POST');
 db.prepare("UPDATE stock_counts SET submitted_at='2026-11-20T01:00:00Z' WHERE id=?").run(first);
 const purchased=call(db,'/purchases','POST',{idempotencyKey:'purchase-one',lines:[{itemId:'beef',quantity:5,unit:'kg',totalPriceMinor:150000}]},owner);
 const line=call(db,'/purchases/'+purchased.body.purchase.id,'GET',{},owner).body.lines[0];
 const received=call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',{lineId:line.id,usableQuantity:5,unit:'kg',idempotencyKey:'delivery-one',shiftId:'shift'},owner);
 assert.equal(received.status,201);
 db.prepare("UPDATE stock_movements SET created_at='2026-11-20T02:00:00Z'").run();
 const wasted=call(db,'/movements','POST',{kind:'waste',itemId:'beef',quantity:.2,unit:'kg',idempotencyKey:'waste-one',reason:'Dropped',shiftId:'shift'},owner);
 assert.equal(wasted.status,201);
 db.prepare("UPDATE stock_movements SET created_at='2026-11-20T03:00:00Z' WHERE kind='waste'").run();
 db.exec("INSERT INTO orders VALUES('order','2026-11-20T03:30:00Z','refunded');INSERT INTO order_items VALUES('line','order');");
 db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,?,?,?)').run('line',120,1,'',JSON.stringify([{ingredient_id:'beef',stock_base_per_item:90}]));
 db.exec("INSERT INTO shifts VALUES('next','2026-11-20T04:00:00Z',NULL,0)");
 const second=call(db,'/counts','POST',{shiftId:'next'}).body.id;
 assert.equal(call(db,'/requisitions','POST',{shiftId:'shift',countId:first}).status,201);
 assert.equal(call(db,'/requisitions','POST',{shiftId:'shift',countId:second}).status,409);
 call(db,'/counts/'+second+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:3.2}]});call(db,'/counts/'+second+'/submit','POST');
 db.prepare("UPDATE stock_counts SET submitted_at='2026-11-20T05:00:00Z' WHERE id=?").run(second);
 const result=stockVariance(db,{tenant:'a',location:'one'},second,'beef');
 assert.equal(result.expected,4000);assert.equal(result.difference,-800);assert.equal(result.status,'outside_tolerance');
 assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg',par:15,tolerance:1}).status,200);
 assert.equal(stockVariance(db,{tenant:'a',location:'one'},second,'beef').toleranceBase,500);
 const exceptions=call(db,'/variance?itemId=beef&status=outside_tolerance').body.variance;
 assert.equal(exceptions.length,1);assert.equal(exceptions[0].difference,-800);
 assert.equal(call(db,'/variance?itemId=beef','GET',{}, {...owner,tenantId:'other'}).body.variance.length,0);
 assert.equal(call(db,'/variance/'+second+'/beef/review','POST',{status:'action_required',reason:'Investigate patty portions'},owner).status,200);
 assert.equal(call(db,'/variance/'+second).body.variance[0].review.reason,'Investigate patty portions');
 assert.equal(call(db,'/purchases','POST',{idempotencyKey:'inbound-two',lines:[{itemId:'beef',quantity:2,unit:'kg',totalPriceMinor:60000}]},owner).status,201);
 const req=call(db,'/requisitions','POST',{shiftId:'next',countId:second});assert.equal(req.status,201);
 const entries=call(db,'/requisitions/'+req.body.id).body.items;
 assert.equal(entries[0].requested_base,10000);
 assert.equal(call(db,'/requisitions/'+req.body.id+'/submit','POST').status,200);
 assert.equal(call(db,'/requisitions/'+req.body.id+'/items','PUT',{items:[]}).status,409);
});
test('partial receiving adds usable stock once and updates current purchase cost',()=>{const db=fixture();const buyer={id:'buyer',role:'Owner',tenantId:'a',device:{locationId:'one'}};
 const purchased=call(db,'/purchases','POST',{idempotencyKey:'purchase-one',lines:[{itemId:'beef',quantity:5,unit:'kg',totalPriceMinor:180000}]},buyer);
 assert.equal(purchased.status,201);
 const duplicate=call(db,'/purchases','POST',{idempotencyKey:'purchase-one',lines:[{itemId:'beef',quantity:5,unit:'kg',totalPriceMinor:180000}]},buyer);assert.equal(duplicate.status,200);
 assert.equal(call(db,'/purchases','POST',{idempotencyKey:'purchase-one',lines:[{itemId:'beef',quantity:9,unit:'kg',totalPriceMinor:180000}]},buyer).status,409);
 const line=call(db,'/purchases/'+purchased.body.purchase.id,'GET',{},buyer).body.lines[0];
 const tenantB={id:'tenant-b',role:'Owner',tenantId:'b',device:{locationId:'one'}},otherLocation={...buyer,device:{locationId:'two'}};
 assert.deepEqual(call(db,'/purchases','GET',{},tenantB).body.purchases,[]);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id,'GET',{},tenantB).status,404);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id,'GET',{},otherLocation).status,404);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',{lineId:'foreign-line',usableQuantity:1,unit:'kg',idempotencyKey:'foreign-receipt'},tenantB).status,404);
 assert.deepEqual(call(db,'/movements','GET',{},tenantB).body.movements,[]);
 const receiver={id:'receiver',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.receive'])};
 const receiverView=call(db,'/purchases/'+purchased.body.purchase.id,'GET',{},receiver);
 assert.equal(receiverView.status,200);assert.equal(Object.hasOwn(receiverView.body.lines[0],'total_price_minor'),false);
 assert.equal(call(db,'/purchases','POST',{idempotencyKey:'unauthorized',lines:[{itemId:'beef',quantity:1,unit:'kg',totalPriceMinor:30000}]},receiver).status,403);
 const part={lineId:line.id,usableQuantity:2,rejectedQuantity:.5,unit:'kg',idempotencyKey:'delivery-one',shiftId:'shift'};
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',part,buyer).status,201);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',part,buyer).status,200);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',{...part,usableQuantity:1},buyer).status,409);
 assert.equal(db.prepare("SELECT SUM(quantity_base) amount FROM stock_movements WHERE kind='receipt'").get().amount,2000);
 assert.equal(db.prepare("SELECT pack_cost_minor FROM food_ingredients WHERE id='beef'").get().pack_cost_minor,36000);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',{...part,idempotencyKey:'delivery-two',usableQuantity:2.5,rejectedQuantity:0},buyer).status,201);
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id,'GET',{},buyer).body.purchase.status,'completed');
 assert.equal(call(db,'/purchases/'+purchased.body.purchase.id+'/receive','POST',{...part,idempotencyKey:'delivery-three'},buyer).status,409);
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('requisition cannot be over-purchased or completed while receipt is outstanding',()=>{const db=fixture();const actor={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'one'}};
 const id=call(db,'/requisitions','POST',{shiftId:'shift'},actor).body.id;
 assert.equal(call(db,'/requisitions/'+id+'/items','PUT',{items:[{itemId:'roll',quantity:12,unit:'each'}]},actor).status,200);
 assert.equal(call(db,'/requisitions/'+id+'/submit','POST',{},actor).status,200);
 const first=call(db,'/purchases','POST',{idempotencyKey:'first',requisitionId:id,lines:[{itemId:'roll',quantity:6,unit:'each',totalPriceMinor:6000}]},actor);
 assert.equal(first.status,201);assert.equal(call(db,'/requisitions/'+id,'GET',{},actor).body.requisition.status,'partially_purchased');
 assert.equal(call(db,'/purchases','POST',{idempotencyKey:'too-many',requisitionId:id,lines:[{itemId:'roll',quantity:7,unit:'each',totalPriceMinor:7000}]},actor).status,409);
 const second=call(db,'/purchases','POST',{idempotencyKey:'second',requisitionId:id,lines:[{itemId:'roll',quantity:6,unit:'each',totalPriceMinor:6000}]},actor);
 assert.equal(second.status,201);assert.equal(call(db,'/requisitions/'+id,'GET',{},actor).body.requisition.status,'purchased');
 const line=call(db,'/purchases/'+first.body.purchase.id,'GET',{},actor).body.lines[0];
 call(db,'/purchases/'+first.body.purchase.id+'/receive','POST',{lineId:line.id,usableQuantity:6,unit:'each',idempotencyKey:'receive-first'},actor);
 assert.equal(call(db,'/requisitions/'+id,'GET',{},actor).body.requisition.status,'partially_received');
});
test('controlled purchasing requires approval and records rejection reason',()=>{const db=fixture(),actor={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'one'}};
 call(db,'/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,approvalRequired:true,receivingRequired:true,timezone:'Asia/Bangkok'},actor);
 const id=call(db,'/requisitions','POST',{shiftId:'shift'},actor).body.id;
 call(db,'/requisitions/'+id+'/items','PUT',{items:[{itemId:'roll',quantity:12,unit:'each'}]},actor);
 call(db,'/requisitions/'+id+'/submit','POST',{},actor);
 const order={idempotencyKey:'approved-order',requisitionId:id,lines:[{itemId:'roll',quantity:6,unit:'each',totalPriceMinor:6000}]};
 assert.equal(call(db,'/purchases','POST',order,actor).status,409);
 assert.equal(call(db,'/requisitions/'+id+'/approve','POST',{},actor).status,200);
 assert.equal(call(db,'/purchases','POST',order,actor).status,201);
 assert.equal(call(db,'/purchases','POST',{...order,idempotencyKey:'second-order'},actor).status,201);
 const second=call(db,'/requisitions','POST',{shiftId:'shift'},actor).body.id;
 call(db,'/requisitions/'+second+'/submit','POST',{},actor);
 assert.equal(call(db,'/requisitions/'+second+'/reject','POST',{},actor).status,400);
 assert.equal(call(db,'/requisitions/'+second+'/reject','POST',{reason:'Supplier unavailable'},actor).status,200);
});

test('disabled stock stages reject writes while preserving historical reads and independent location configuration',()=>{
 const db=fixture(),config={model:'disabled',countsEnabled:false,requisitionsEnabled:false,timezone:'Asia/Bangkok'};
 assert.equal(call(db,'/settings','PUT',config).status,200);
 assert.equal(call(db,'/counts','POST',{shiftId:'shift'}).status,409);
 assert.equal(call(db,'/requisitions','POST',{shiftId:'shift'}).status,409);
 assert.equal(call(db,'/movements','POST',{kind:'waste',itemId:'beef',quantity:1,unit:'g',reason:'Expired',idempotencyKey:'disabled-1'}).status,409);
 assert.equal(call(db,'/counts').status,200);
 assert.equal(call(db,'/requisitions').status,200);
 const other={id:'other',role:'Owner',tenantId:'a',device:{locationId:'two'}};assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'g'},other).status,200);
 assert.equal(call(db,'/counts','POST',{shiftId:'shift'},other).status,201);
});

test('end-to-end recipe sale, count variance, replenishment, partial receipt and next-shift continuity',()=>{
 const productId='00000000-0000-4000-8000-000000000001';
 const db=fixture(),owner={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'one'}};
 db.exec("INSERT INTO shifts VALUES('prior','2026-11-19T00:00:00Z',NULL,0)");
 db.exec(`ALTER TABLE order_items ADD COLUMN product_id TEXT;
  ALTER TABLE order_items ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE order_item_cost_snapshots ADD COLUMN recipe_id TEXT;
  ALTER TABLE order_item_cost_snapshots ADD COLUMN recipe_name TEXT;
  ALTER TABLE order_item_cost_snapshots ADD COLUMN per_item_cost_minor INTEGER;
  ALTER TABLE order_item_cost_snapshots ADD COLUMN total_cost_minor INTEGER;
  ALTER TABLE order_item_cost_snapshots ADD COLUMN recorded_at TEXT;
  CREATE TABLE modifier_options(id TEXT PRIMARY KEY);
  CREATE TABLE order_item_modifiers(order_item_id TEXT,option_id TEXT,option_name TEXT,quantity INTEGER);
  INSERT INTO products(id,name,category,price,active) VALUES('${productId}','Test Burger','Burgers',12000,1);`);
 migrateSaleCosts(db);
 const recipeRes={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};
 handleRecipeCosting(new URL('https://example.test/v5/api/recipe-costing'),'POST',recipeRes,db,owner,{
  name:'Test Burger',status:'Approved',yieldQuantity:1,yieldUnit:'burger',
  lines:[{itemId:'beef',lineType:'ingredient',quantity:90,unitUsed:'g',wastePercent:0}]
 });
 assert.equal(recipeRes.status,201,'Recipe configured with a purchasing-linked ingredient');
 const menuRes={writeHead(status){this.status=status},end(payload){this.data=JSON.parse(payload)}};
 handleMenuAdmin({db,p:'/products/'+productId,method:'PATCH',b:{name:'Test Burger',category:'Burgers',price:120,recipeId:recipeRes.data.recipe.id},user:owner,res:menuRes,seedProductPrices:()=>{}});
 assert.equal(menuRes.status,200,`Approved recipe is linked through menu-item management: ${menuRes.data.message}`);
 call(db,'/settings','PUT',{model:'smart',salesEnabled:true,cleaningEnabled:true,countsEnabled:true,requisitionsEnabled:true,receivingRequired:true,timezone:'Asia/Bangkok'},owner);
 call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg',par:15,tolerance:.5},owner);
 const openingSchedule=call(db,'/schedules','POST',{name:'Acceptance opening',frequency:'shift',itemIds:['beef']},owner).body.id;
 const opening=call(db,'/counts','POST',{shiftId:'prior',scheduleId:openingSchedule},owner).body.id;
 call(db,'/counts/'+opening+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:10}]},owner);
 call(db,'/counts/'+opening+'/submit','POST',{},owner);
 db.prepare("UPDATE stock_counts SET submitted_at='2026-11-20T01:00:00Z' WHERE id=?").run(opening);

 const initialPurchase=call(db,'/purchases','POST',{idempotencyKey:'acceptance-delivery-1',lines:[{itemId:'beef',quantity:5,unit:'kg',totalPriceMinor:150000}]},owner);
 assert.equal(initialPurchase.status,201);
 const initialLine=call(db,'/purchases/'+initialPurchase.body.purchase.id,'GET',{},owner).body.lines[0];
 assert.equal(call(db,'/purchases/'+initialPurchase.body.purchase.id+'/receive','POST',{lineId:initialLine.id,usableQuantity:5,unit:'kg',idempotencyKey:'acceptance-receipt-1',shiftId:'shift'},owner).status,201);
 db.prepare("UPDATE stock_movements SET created_at='2026-11-20T02:00:00Z' WHERE kind='receipt'").run();

 db.prepare('INSERT INTO orders VALUES(?,?,?)').run('acceptance-sale','2026-11-20T03:00:00Z','paid');
 db.prepare('INSERT INTO order_items(id,order_id,product_id,quantity) VALUES(?,?,?,?)').run('acceptance-sale-line','acceptance-sale',productId,2);
 snapshotSaleCost(db,'acceptance-sale-line',productId,2);
 const historical=db.prepare('SELECT quantity,complete,components_json FROM order_item_cost_snapshots WHERE order_item_id=?').get('acceptance-sale-line');
 assert.equal(historical.complete,1,'POS sale has a complete immutable recipe snapshot');
 assert.equal(consumptionFromSnapshots([historical],'beef').quantity,180,'Two sold burgers consume two recipe portions');
 const waste=call(db,'/movements','POST',{kind:'waste',itemId:'beef',quantity:.2,unit:'kg',reason:'Dropped during service',idempotencyKey:'acceptance-waste',shiftId:'shift'},owner);
 assert.equal(waste.status,201);
 db.prepare("UPDATE stock_movements SET created_at='2026-11-20T04:00:00Z' WHERE kind='waste'").run();

 const closingSchedule=call(db,'/schedules','POST',{name:'Acceptance closing',frequency:'shift',itemIds:['beef']},owner).body.id;
 const closing=call(db,'/counts','POST',{shiftId:'shift',scheduleId:closingSchedule},owner).body.id;
 call(db,'/counts/'+closing+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:14.62}]},owner);
 call(db,'/counts/'+closing+'/submit','POST',{},owner);
 db.prepare("UPDATE stock_counts SET submitted_at='2026-11-21T00:00:00Z' WHERE id=?").run(closing);
 const calculated=stockVariance(db,{tenant:'a',location:'one'},closing,'beef');
 assert.equal(calculated.expected,14620);
 assert.equal(calculated.difference,0);
 assert.equal(calculated.status,'within_tolerance');

 const req=call(db,'/requisitions','POST',{shiftId:'shift',countId:closing,idempotencyKey:'acceptance-requisition'},owner);
 assert.equal(req.status,201);
 const suggested=call(db,'/requisitions/'+req.body.id).body.items;
 assert.equal(suggested.length,1);
 assert.equal(suggested[0].requested_base,1000,'PAR recommendation rounds the 380 g shortfall to one 1 kg purchase pack');
 assert.equal(call(db,'/requisitions/'+req.body.id+'/submit','POST',{},owner).status,200);
 const nextPurchase=call(db,'/purchases','POST',{requisitionId:req.body.id,idempotencyKey:'acceptance-purchase-2',lines:[{itemId:'beef',quantity:1,unit:'kg',totalPriceMinor:30000}]},owner);
 assert.equal(nextPurchase.status,201);
 const nextLine=call(db,'/purchases/'+nextPurchase.body.purchase.id,'GET',{},owner).body.lines[0];
 assert.equal(call(db,'/purchases/'+nextPurchase.body.purchase.id+'/receive','POST',{lineId:nextLine.id,usableQuantity:.5,unit:'kg',rejectedQuantity:0,idempotencyKey:'acceptance-partial-receipt',shiftId:'shift'},owner).status,201);
 db.prepare("UPDATE stock_movements SET created_at='2026-11-22T00:00:00Z' WHERE kind='receipt' AND created_at>'2026-11-20T02:00:00Z'").run();
 assert.equal(call(db,'/purchases/'+nextPurchase.body.purchase.id).body.purchase.status,'partially_received');

 db.exec("INSERT INTO shifts VALUES('next','2026-11-20T06:00:00Z',NULL,0)");
 const nextCount=call(db,'/counts','POST',{shiftId:'next'},owner).body.id;
 call(db,'/counts/'+nextCount+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:15.12}]},owner);
 call(db,'/counts/'+nextCount+'/submit','POST',{},owner);
 const nextVariance=stockVariance(db,{tenant:'a',location:'one'},nextCount,'beef');
 assert.equal(nextVariance.opening,14620);
 assert.equal(nextVariance.received,500);
 assert.equal(nextVariance.expected,15120);
 assert.equal(nextVariance.difference,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_audit').get().n>0,true,'Configuration, count and movement changes are auditable');
});

test('staff can resume their selected closed-shift count without broad history access',()=>{
 const db=fixture();
 const staff={id:'counter',role:'Staff',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'g'}).status,200);
 const result=call(db,'/counts','POST',{shiftId:'shift'},staff);assert.equal(result.status,201);
 const id=result.body.id;
 db.prepare('UPDATE shifts SET closed_at=? WHERE id=?').run('2026-11-20T03:00:00Z','shift');
 assert.equal(call(db,'/counts','GET',{},staff).body.counts.length,0);
 assert.equal(call(db,'/counts?shiftId=shift','GET',{},staff).body.counts[0].id,id);
 assert.equal(call(db,'/counts/'+id,'GET',{},staff).status,403);
 assert.equal(call(db,'/counts/'+id+'?shiftId=shift','GET',{},staff).status,200);
 assert.equal(call(db,'/counts/'+id+'?shiftId=other','GET',{},staff).status,403);
 assert.equal(call(db,'/counts/'+id+'?shiftId=shift','GET',{}, {...staff,tenantId:'b'}).status,404);
});

test('closed-shift handoff needs Dashboard and a Daily Sales & Stock grant, not POS or reporting',async()=>{
 const {permitsStaffRequest}=await import('../staff-app-access.mjs');
 const allows=(permissions,mode,method='GET')=>permitsStaffRequest({permissions:new Set(permissions),mode,method,path:'/daily-close/shift/shift'});
 assert.equal(allows(['applications.dashboard','operations.stock.count']),true);
 assert.equal(allows(['applications.dashboard','operations.closing.reconcile']),true);
 assert.equal(allows(['applications.dashboard','reporting.shifts']),false);
 assert.equal(allows(['applications.pos','operations.stock.count']),false);
 assert.equal(allows(['applications.dashboard','applications.pos','operations.stock.count'],'POS'),false);
 assert.equal(allows(['applications.dashboard','operations.stock.count'],undefined,'POST'),false);
});

test('manual close counts configured items, does not seed PAR orders, and keeps purchasing packs exact',()=>{
 const db=fixture();
 const cashier={id:'cashier',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count','operations.stock.requisition'])};
 assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'g'},cashier).status,403);
 assert.equal(call(db,'/items/beef','PUT',{countEnabled:false,countUnit:'g',requisitionEnabled:false,frequency:'weekly',par:12000,tolerance:25,storage:'Freezer'}).status,200);
 assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'g'}).status,200);
 const item=call(db,'/items').body.items.find(row=>row.id==='beef');
 assert.equal(item.count_enabled,1);assert.equal(item.requisition_enabled,0);assert.equal(item.par_base,12000);
 assert.equal(item.tolerance_base,25);assert.equal(item.storage,'Freezer');
 const count=call(db,'/counts','POST',{shiftId:'shift'},cashier).body.count;
 assert.equal(call(db,'/counts/'+count.id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:0}]},cashier).status,200);
 assert.equal(call(db,'/counts/'+count.id+'/submit','POST',{mode:'manual'},cashier).status,200);
 const req=call(db,'/requisitions','POST',{shiftId:'shift',countId:count.id,mode:'manual'},cashier).body.id;
 assert.ok(req);assert.deepEqual(call(db,'/requisitions/'+req,'GET',{},cashier).body.items,[]);
 const orderItems={items:[{itemId:'beef',quantity:1,unit:'purchase'},{itemId:'roll',quantity:2,unit:'purchase'}]};
 assert.equal(call(db,'/requisitions/'+req+'/items','PUT',orderItems,cashier).status,200,'daily requisition visibility is controlled by the purchasing list switch, not the legacy global policy');
 assert.deepEqual(call(db,'/requisitions/'+req,'GET',{},cashier).body.items.map(row=>row.item_id),['beef','roll']);
 assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,countUnit:'g',requisitionEnabled:true,frequency:'weekly',par:12000,tolerance:25,storage:'Freezer'}).status,200);
 assert.equal(call(db,'/requisitions/'+req+'/items','PUT',orderItems,cashier).status,200);
 assert.deepEqual(call(db,'/requisitions/'+req,'GET',{},cashier).body.items.map(row=>[row.item_id,row.requested_base]),[['beef',1000],['roll',24]]);
 assert.equal(call(db,'/requisitions?shiftId=not-a-shift','GET',{},cashier).status,404);
});

test('nightly picker and writes do not expose another tenant catalogue',()=>{
 const db=fixture();
 db.exec("ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT; UPDATE food_ingredients SET tenant_id='b',supplier_sku='other-secret-sku' WHERE id='beef';");
 const original=process.env.PLATFORM_TENANT_ID;process.env.PLATFORM_TENANT_ID='a';
 try{
  const current=call(db,'/items');
  assert.deepEqual(current.body.items.map(item=>item.id),['roll'],'Legacy rows belong to only this dedicated tenant');
  assert.ok(!JSON.stringify(current).includes('other-secret-sku'));
  assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'g'}).status,404);
  const req=call(db,'/requisitions','POST',{shiftId:'shift',mode:'manual',idempotencyKey:'tenant-a-request'}).body.id;
  assert.equal(call(db,'/requisitions/'+req+'/items','PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'}]}).status,404);
  assert.equal(call(db,'/items','GET',{}, {id:'other',role:'Owner',tenantId:'b',device:{locationId:'one'}}).status,403);
 }finally{if(original===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=original}
});

test('nightly count hints are scoped, optional and frozen with an existing count',()=>{
 const db=fixture(), coke={countEnabled:true,countUnit:'each',countPlaceholder:' Cans '};
 const other={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'two'}};
 const cashier={id:'staff',role:'Staff',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const rule='/items/roll/nightly';
 const item=(user)=>call(db,'/items','GET',{},user).body.items.find(row=>row.id==='roll');
 assert.equal(call(db,rule,'PATCH',coke,cashier).status,403);
 assert.equal(call(db,rule,'PATCH',{...coke,countPlaceholder:'x'.repeat(49)}).status,400);
 assert.equal(call(db,rule,'PATCH',coke).status,200);
 assert.equal(item().count_placeholder,'Cans');
 assert.equal(item(other).count_placeholder,null);
 const started=call(db,'/counts','POST',{shiftId:'shift'}).body;
 assert.equal(started.requiredItems.find(row=>row.id==='roll').count_placeholder,'Cans');
 assert.equal(call(db,rule,'PATCH',{...coke,countPlaceholder:'Pieces'}).status,200);
 assert.equal(call(db,rule,'PATCH',{countEnabled:false}).status,200);
 assert.equal(item().count_enabled,0);
 assert.equal(item().requisition_enabled,1);
 assert.equal(call(db,'/counts/'+started.id).body.requiredItems.find(row=>row.id==='roll').count_placeholder,'Cans');
 assert.equal(call(db,rule,'PATCH',{...coke,countPlaceholder:''}).status,200);
 assert.equal(item().count_enabled,1);
 assert.equal(item().count_placeholder,'');
 db.close();
});

test('nightly snapshot requires every original item and displays original bag and can unit after catalogue edits',()=>{
 const db=fixture();
 db.exec("UPDATE food_ingredients SET name='Frozen fries',pack_quantity=2,pack_type='Bag' WHERE id='beef'; INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,each_quantity,each_unit) VALUES('drink','Soda can','ml',24,'each',18000,'now',325,'ml');");
 assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'purchase'}).status,200);
 assert.equal(call(db,'/items/drink/nightly','PATCH',{countEnabled:true,countUnit:'each'}).status,200);
 const started=call(db,'/counts','POST',{shiftId:'shift'}).body;
 assert.deepEqual(Object.fromEntries(started.requiredItems.map(row=>[row.id,row.factor])),{beef:2000,drink:325});
 const path='/counts/'+started.id;
 assert.equal(call(db,path+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:1}]}).status,200);
 assert.equal(call(db,path+'/submit','POST').status,409,'An omitted required item must not pass');
 assert.equal(call(db,path+'/entries','PUT',{expectedRevision:1,entries:[{itemId:'roll',quantity:1}]}).status,400);
 assert.equal(call(db,'/items/drink/nightly','PATCH',{countEnabled:false,countUnit:'ml'}).status,200);
 assert.equal(call(db,'/items/roll/nightly','PATCH',{countEnabled:true,countUnit:'each'}).status,200);
 db.exec("UPDATE food_ingredients SET pack_quantity=3,name='New fries' WHERE id='beef'; UPDATE food_ingredients SET each_quantity=355,active=0 WHERE id='drink';");
 assert.equal(call(db,path+'/entries','PUT',{expectedRevision:1,entries:[{itemId:'drink',quantity:0}]}).status,200);
 assert.equal(call(db,path+'/entries','PUT',{expectedRevision:2,entries:[{itemId:'drink',quantity:2}]}).status,200);
 assert.equal(call(db,path+'/submit','POST').status,200);
 const entries=call(db,path).body.entries;
 assert.deepEqual(entries.map(r=>[r.item_name,r.quantity_base,r.display_quantity,r.display_unit]),[['Frozen fries',2000,1,'Bag (2 kg)'],['Soda can',650,2,'each (325 ml)']]);
 assert.equal(call(db,path+'/entries','PUT',{expectedRevision:4,entries:[{itemId:'drink',quantity:1}]}).status,409);
});

test('a submitted legacy count stays as an unconverted base amount, and older drafts require re-entry',()=>{
 const db=fixture();
 assert.equal(call(db,'/items/beef/nightly','PATCH',{countEnabled:true,countUnit:'g'}).status,200);
 db.exec("INSERT INTO shifts VALUES('next','2026-11-21T00:00:00Z',NULL,0); INSERT INTO stock_counts(id,tenant_id,location_id,shift_id,status,actor_id,created_at,submitted_at) VALUES('old','a','one','shift','submitted','owner','then','then'),('old-draft','a','one','next','draft','owner','then',NULL); INSERT INTO stock_count_entries VALUES('old','beef',2000,'purchase','','then','owner'),('old-draft','beef',1500,'purchase','','then','owner');");
 const sample=call(db,'/counts/old').body.entries[0];
 assert.deepEqual([sample.display_quantity,sample.display_unit,sample.historical_unit],[2000,'base units (legacy)','legacy']);
 assert.equal(call(db,'/counts/old-draft/submit','POST').status,409);
 assert.equal(call(db,'/counts/old-draft/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:null}]}).status,422);
 assert.equal(call(db,'/counts/old-draft').body.entries[0].quantity_base,1500);
 assert.equal(call(db,'/counts/old-draft/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:0}]}).status,200);
 assert.equal(call(db,'/counts/old-draft/submit','POST').status,200);
 assert.equal(call(db,'/counts/old-draft').body.entries[0].display_quantity,0);
});

test('requisition snapshots, supplier copy and linked purchase ignore later catalogue price and conversion edits',()=>{
 const db=fixture();
 db.exec("INSERT INTO purchasing_suppliers(id,name) VALUES('old','Supplier at ordering'),('new','New Supplier'); UPDATE food_ingredients SET supplier_id='old',supplier_sku='SKU-AT-ORDER',pack_quantity=2,pack_type='Bag',pack_cost_minor=12345,currency='THB',supplier_product_name='Fries original' WHERE id='beef';");
 const path='/requisitions/'+call(db,'/requisitions','POST',{shiftId:'shift',mode:'manual'}).body.id;
 const set=quantity=>call(db,path+'/items','PUT',{items:[{itemId:'beef',quantity,unit:'purchase'}]});
 assert.equal(set(1).status,200);
 db.exec("UPDATE purchasing_suppliers SET name='Renamed supplier' WHERE id='old'; UPDATE food_ingredients SET name='Fries renamed',supplier_id='new',supplier_sku='NEW-SKU',pack_quantity=3,pack_cost_minor=99999,currency='USD' WHERE id='beef';");
 assert.equal(set(2).status,200);assert.equal(call(db,path+'/submit','POST').status,200);
 const historical=call(db,path).body.items[0];
 assert.deepEqual([historical.name,historical.requested_packs,historical.requested_base,historical.pack_factor,historical.supplier,historical.supplier_sku,historical.pack_cost_minor,historical.currency],
  ['Beef',2,4000,2000,'Supplier at ordering','SKU-AT-ORDER',12345,'THB']);
 const newPurchase=call(db,'/purchases','POST',{requisitionId:path.split('/').pop(),idempotencyKey:'snapshot-order',lines:[{itemId:'beef',quantity:1,unit:'purchase',totalPriceMinor:12345}]});
 assert.equal(newPurchase.status,201);
 const linked=call(db,'/purchases/'+newPurchase.body.purchase.id).body.lines[0];
 assert.equal(linked.purchased_base,2000);assert.equal(linked.supplier_id,'old');

 const legacy=call(db,'/requisitions','POST',{shiftId:'shift',mode:'manual'}).body.id;
 db.prepare('INSERT INTO stock_requisition_items(requisition_id,item_id,requested_base) VALUES(?,?,?)').run(legacy,'beef',2000);
 assert.equal(call(db,'/requisitions/'+legacy+'/submit','POST').status,200);
 const entry=call(db,'/requisitions/'+legacy).body.items[0];
 assert.equal(entry.historical_pack,'legacy');assert.equal(entry.requested_base,2000);
 assert.equal(entry.requested_packs,null);assert.ok(!Object.hasOwn(entry,'pack_cost_minor'));assert.ok(!Object.hasOwn(entry,'supplier_sku'));
});

test('rejected delivery frees only the rejected quantity and replacement contributes usable stock once',()=>{
 const db=fixture();
 assert.equal(call(db,'/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,approvalRequired:true,timezone:'Asia/Bangkok'}).status,200);
 const requisitionId=call(db,'/requisitions','POST',{shiftId:'shift'}).body.id;
 const request='/requisitions/'+requisitionId;
 assert.equal(call(db,request+'/items','PUT',{items:[{itemId:'roll',quantity:1,unit:'purchase'}]}).status,200);
 assert.equal(call(db,request+'/submit','POST').status,200);
 assert.equal(call(db,request+'/approve','POST').status,200);
 const buy=(qty,tag)=>call(db,'/purchases','POST',{requisitionId,idempotencyKey:tag,lines:[{itemId:'roll',quantity:qty,unit:'each',totalPriceMinor:qty*100}]});
 const receive=(id,usable,rejected,key)=>{
  const line=call(db,'/purchases/'+id).body.lines[0];
  return call(db,'/purchases/'+id+'/receive','POST',{lineId:line.id,usableQuantity:usable,rejectedQuantity:rejected,unit:'each',idempotencyKey:key});
 };
 const first=buy(12,'ordered-12');assert.equal(first.status,201);
 assert.equal(receive(first.body.purchase.id,8,4,'inspection').status,201);
 assert.equal(call(db,request).body.requisition.status,'partially_received');
 assert.equal(call(db,request).body.items[0].remaining_packs,0.333333);
 assert.equal(buy(5,'too-many-replacements').status,409);
 const replacement=buy(4,'replacement');assert.equal(replacement.status,201);
 assert.equal(receive(replacement.body.purchase.id,4,0,'replacement-inspection').status,201);
 assert.equal(receive(replacement.body.purchase.id,4,0,'replacement-inspection').status,200);
 assert.equal(call(db,request).body.requisition.status,'completed');
 assert.equal(db.prepare("SELECT SUM(quantity_base) n FROM stock_movements WHERE kind='receipt'").get().n,12);
});

test('an entirely rejected shipment can be replaced without repeating approval',()=>{
 const db=fixture();
 assert.equal(call(db,'/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,approvalRequired:true,timezone:'Asia/Bangkok'}).status,200);
 const requisitionId=call(db,'/requisitions','POST',{shiftId:'shift'}).body.id, request='/requisitions/'+requisitionId;
 assert.equal(call(db,request+'/items','PUT',{items:[{itemId:'roll',quantity:1,unit:'purchase'}]}).status,200);
 assert.equal(call(db,request+'/submit','POST').status,200);assert.equal(call(db,request+'/approve','POST').status,200);
 const purchase=idempotencyKey=>call(db,'/purchases','POST',{requisitionId,idempotencyKey,lines:[{itemId:'roll',quantity:1,unit:'purchase',totalPriceMinor:12000}]});
 const first=purchase('fully-rejected');assert.equal(first.status,201);const id=first.body.purchase.id,lineId=call(db,'/purchases/'+id).body.lines[0].id;
 assert.equal(call(db,'/purchases/'+id+'/receive','POST',{lineId,usableQuantity:0,rejectedQuantity:12,unit:'each',idempotencyKey:'reject-all'}).status,201);
 assert.equal(call(db,request).body.requisition.status,'approved');
 assert.equal(purchase('fully-replaced').status,201);
});

test('a case of 24 each at 325 ml stays one historical case rather than being re-priced at 355 ml',()=>{
 const db=fixture();db.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,each_quantity,each_unit,pack_type,currency) VALUES('cola','Canned cola','ml',24,'each',14000,'then',325,'ml','Case','THB');");
 const id=call(db,'/requisitions','POST',{shiftId:'shift',mode:'manual'}).body.id,path='/requisitions/'+id;
 assert.equal(call(db,path+'/items','PUT',{items:[{itemId:'cola',quantity:1,unit:'purchase'}]}).status,200);
 assert.equal(call(db,path+'/submit','POST').status,200);
 db.exec("UPDATE food_ingredients SET each_quantity=355,pack_quantity=30,pack_cost_minor=22222 WHERE id='cola'");
 const row=call(db,path).body.items[0];
 assert.deepEqual([row.requested_packs,row.requested_base,row.each_quantity,row.each_unit,row.pack_quantity,row.pack_cost_minor],[1,7800,325,'ml',24,14000]);
});

test('exact close checklist ignores scheduled, early, unrelated, ambiguous and archived evidence',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.closing.checklist'])};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET closed_at='2026-11-21T00:00:00Z',tenant_id='a' WHERE id='shift';");
  assert.equal(call(db,'/settings','PUT',{model:'smart',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  db.prepare('INSERT INTO shift_reconciliations VALUES(?,?,?,?,?,?,?,?,?,?)').run('sale','a','one','shift','submitted','cashier','{}','2026-11-21T00:00:00Z','2026-11-21T00:00:00Z','2026-11-21T00:00:00Z');
  const setup=db.prepare('INSERT INTO stock_counts(id,tenant_id,location_id,shift_id,schedule_id,status,actor_id,created_at,submitted_at) VALUES(?,?,?,?,?,?,?,?,?)');
  const count=(id,schedule,at)=>setup.run(id,'a','one','shift',schedule,'submitted','cook',at,at);
  const addReq=db.prepare('INSERT INTO stock_requisitions(id,tenant_id,location_id,shift_id,count_id,status,actor_id,created_at,submitted_at,request_key) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const req=(id,countId,at)=>addReq.run(id,'a','one','shift',countId,'submitted','cook',at,at,id);
  const stages=()=>{const r=call(db,'/shift/shift','GET',{},staff);assert.equal(r.status,200);return r.body.stages};
  db.prepare('INSERT INTO stock_schedules VALUES(?,?,?,?,?,?,?)').run('schedule','a','one','Daily','daily',1,'2026-11-20T00:00:00Z');
  count('scheduled','schedule','2026-11-21T00:05:00Z');req('standalone',null,'2026-11-21T00:06:00Z');
  assert.equal(stages().sales.complete,true);assert.equal(stages().stock.complete,false);assert.equal(stages().requisition.complete,false);
  count('nightly',null,'2026-11-20T23:59:00Z');assert.equal(stages().stock.complete,false);
  db.prepare("UPDATE stock_counts SET submitted_at=? WHERE id='nightly'").run('2026-11-21T00:07:00Z');
  assert.equal(stages().stock.complete,true);assert.equal(stages().requisition.complete,false);
  req('linked','nightly','2026-11-21T00:06:00Z');assert.equal(stages().requisition.complete,false);
  db.prepare("UPDATE stock_requisitions SET submitted_at=? WHERE id='linked'").run('2026-11-21T00:08:00Z');
  assert.equal(stages().requisition.complete,true);
  // Simulate legacy corruption only in the disposable fixture.
  db.exec('DROP INDEX stock_one_ad_hoc_count_per_shift');count('ambiguous',null,'2026-11-21T00:09:00Z');
  assert.equal(stages().stock.complete,false);assert.equal(stages().requisition.complete,false);
  db.exec("DELETE FROM stock_counts WHERE id='ambiguous'");
  assert.equal(call(db,'/settings','PUT',{model:'smart',salesEnabled:true,countsEnabled:false,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  assert.equal(stages().stock.complete,false);assert.deepEqual(stages().requisition.requisitions.map(r=>r.id),['standalone']);
  db.prepare('INSERT INTO daily_close_archives VALUES(?,?,?,?,?)').run('a','one','shift','owner','2026-11-21T00:10:00Z');
  assert.equal(stages().sales.complete,false);assert.equal(stages().stock.complete,false);assert.equal(stages().requisition.complete,false);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});
test('closing and requisition reject explicit foreign shift and mixed unattributed legacy ownership',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.closing.checklist','operations.stock.requisition'])};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET closed_at='2026-11-21T00:00:00Z' WHERE id='shift'");
  assert.equal(call(db,'/shift/shift','GET',{},staff).status,200);
  db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,tenant_id) VALUES(?,?,?,?,?)').run('foreign','2026-11-20T01:00:00Z','2026-11-21T01:00:00Z',0,'b');
  assert.equal(call(db,'/shift/foreign','GET',{},staff).status,404);
  assert.equal(call(db,'/requisitions','POST',{shiftId:'foreign',idempotencyKey:'foreign'},staff).status,404);
  assert.equal(call(db,'/shift/shift','GET',{},staff).status,404);
  assert.equal(call(db,'/requisitions','POST',{shiftId:'shift',idempotencyKey:'legacy-mixed'},staff).status,404);
  assert.equal(db.prepare('SELECT count(*) n FROM stock_requisitions').get().n,0);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});
test('manual requisition rejects conflicting count/request key and explicit disabled items without mutating history',()=>{
 const db=fixture();
 db.prepare('INSERT INTO stock_counts(id,tenant_id,location_id,shift_id,schedule_id,status,actor_id,created_at,submitted_at) VALUES(?,?,?,?,?,?,?,?,?)').run('nightly','a','one','shift',null,'submitted','cook','2026-11-21T00:00:00Z','2026-11-21T00:01:00Z');
 const linked=call(db,'/requisitions','POST',{shiftId:'shift',countId:'nightly',mode:'manual',idempotencyKey:'linked'});assert.equal(linked.status,201);
 const free=call(db,'/requisitions','POST',{shiftId:'shift',mode:'manual',idempotencyKey:'free'});assert.equal(free.status,201);
 const conflict=call(db,'/requisitions','POST',{shiftId:'shift',countId:'nightly',mode:'manual',idempotencyKey:'free'});assert.equal(conflict.status,409);
 assert.equal(db.prepare("SELECT count(*) n FROM stock_requisitions").get().n,2);
 assert.equal(call(db,'/requisitions','POST',{shiftId:'shift',countId:'nightly',mode:'manual',idempotencyKey:'linked'}).body.id,linked.body.id);
 const path='/requisitions/'+linked.body.id;
 const policyBody={countEnabled:true,requisitionEnabled:false,frequency:'shift',countUnit:'kg'};
 assert.equal(call(db,'/items/beef','PUT',policyBody).status,200);
 const set=n=>call(db,path+'/items','PUT',{items:[{itemId:'beef',quantity:n,unit:'purchase'}]});
 assert.equal(set(1).status,200,'default visible purchasing items remain orderable when the legacy policy flag is off');assert.equal(call(db,path).body.items.length,1);
 assert.equal(call(db,'/items/beef','PUT',{...policyBody,requisitionEnabled:true}).status,200);
 assert.equal(set(2).status,200);assert.equal(call(db,'/items/beef','PUT',policyBody).status,200);
 assert.equal(set(3).status,200,'legacy policy edits do not override the independent purchasing-list visibility switch');assert.equal(set(2).status,200);assert.equal(set(1).status,200);
 assert.equal(call(db,path+'/submit','POST').status,200,'an enabled purchasing-list item can be submitted without a count-policy gate');assert.equal(call(db,path).body.requisition.status,'submitted');
 assert.equal(call(db,path+'/items','PUT',{items:[]}).status,409,'submitted requisition history is locked');assert.equal(call(db,path+'/submit','POST').status,200);db.close();
});

test('receipt uses frozen linked pack, exact scope and durable hash without duplicating inventory or sale COGS',()=>{
 const db=fixture(),buyer={id:'owner',role:'Owner',tenantId:'a',device:{locationId:'one'}};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a' WHERE id='shift'; INSERT INTO shifts(id,opened_at,opening_cash,tenant_id) VALUES('next','2026-11-21T00:00:00Z',0,'a'),('foreign','2026-11-21T00:00:00Z',0,'b'); UPDATE food_ingredients SET pack_quantity=2,pack_cost_minor=12500 WHERE id='beef';");
  db.exec("DROP TABLE order_item_cost_snapshots; INSERT INTO orders VALUES('sale','2026-11-20T01:00:00Z','paid'); INSERT INTO order_items VALUES('line','sale');");migrateSaleCosts(db);
  db.prepare("INSERT INTO order_item_cost_snapshots(order_item_id,recipe_id,recipe_name,per_item_cost_minor,total_cost_minor,quantity,complete,reason,components_json,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run('line','recipe','Recipe',1000,2000,2,1,'','[]','2026-11-20T01:00:00Z');
  const beforeSale=db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='line'").get();
  const requisition=call(db,'/requisitions','POST',{shiftId:'shift',idempotencyKey:'r',mode:'manual'},buyer);assert.equal(requisition.status,201);const path='/requisitions/'+requisition.body.id;
  assert.equal(call(db,path+'/items','PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'},{itemId:'roll',quantity:1,unit:'purchase'}]},buyer).status,200);
  assert.equal(call(db,path+'/submit','POST',{},buyer).status,200);
  db.exec("UPDATE food_ingredients SET pack_quantity=3,pack_cost_minor=99999 WHERE id='beef'");
  const p=call(db,'/purchases','POST',{requisitionId:requisition.body.id,idempotencyKey:'buy',lines:[{itemId:'beef',quantity:1,unit:'purchase',totalPriceMinor:12500},{itemId:'roll',quantity:1,unit:'purchase',totalPriceMinor:12000}]},buyer);assert.equal(p.status,201);const purchase='/purchases/'+p.body.purchase.id;
  const lines=call(db,purchase,'GET',{},buyer).body.lines,beef=lines.find(x=>x.item_id==='beef'),roll=lines.find(x=>x.item_id==='roll');assert.equal(beef.purchased_base,2000);
  const b={lineId:beef.id,usableQuantity:1,unit:'purchase',idempotencyKey:'receipt',shiftId:'next'};
  const r=call(db,purchase+'/receive','POST',b,buyer);assert.equal(r.status,201);assert.equal(r.body.receipt.usable_base,2000);
  assert.equal(call(db,purchase+'/receive','POST',b,buyer).status,200);
  assert.equal(call(db,purchase+'/receive','POST',{...b,shiftId:'shift'},buyer).status,409);
  assert.equal(call(db,purchase+'/receive','POST',{...b,shiftId:'foreign'},buyer).status,404);
  assert.equal(call(db,purchase+'/receive','POST',{...b,usableQuantity:.5},buyer).status,409);
  assert.equal(call(db,purchase+'/receive','POST',{...b,lineId:roll.id},buyer).status,409);
  assert.equal(call(db,purchase+'/receive','POST',{...b,notes:'changed'},buyer).status,409);
  assert.equal(db.prepare("SELECT count(*) n FROM stock_movements WHERE kind='receipt'").get().n,1);
  assert.equal(db.prepare("SELECT SUM(quantity_base) n FROM stock_movements WHERE kind='receipt'").get().n,2000);
  assert.equal(db.prepare("SELECT count(*) n FROM stock_receipts").get().n,1);
  assert.deepEqual(db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='line'").get(),beforeSale);
  const frozen=call(db,path,'GET',{},buyer).body.items.find(x=>x.item_id==='beef');assert.deepEqual([frozen.pack_quantity,frozen.pack_cost_minor,frozen.requested_base],[2,12500,2000]);
  assert.equal(db.prepare("SELECT pack_cost_minor FROM food_ingredients WHERE id='beef'").get().pack_cost_minor,18750);
  // Only the disposable test database emulates a pre-hash legacy receipt.
  db.prepare("UPDATE stock_audit SET next_json=json_remove(next_json,'$.receiptRequestHash','$.shiftId') WHERE entity='receipt' AND entity_id=?").run(r.body.receipt.id);
  assert.equal(call(db,purchase+'/receive','POST',b,buyer).status,200);
  assert.equal(call(db,purchase+'/receive','POST',{...b,shiftId:'shift'},buyer).status,409);
  const rejected={lineId:roll.id,usableQuantity:0,rejectedQuantity:12,unit:'each',idempotencyKey:'rejected'};
  const rr=call(db,purchase+'/receive','POST',rejected,buyer);assert.equal(rr.status,201);assert.equal(call(db,purchase+'/receive','POST',rejected,buyer).status,200);
  assert.equal(call(db,purchase+'/receive','POST',{...rejected,shiftId:'next'},buyer).status,409);
  db.prepare("UPDATE stock_audit SET next_json=json_remove(next_json,'$.receiptRequestHash','$.shiftId') WHERE entity='receipt' AND entity_id=?").run(rr.body.receipt.id);
  assert.equal(call(db,purchase+'/receive','POST',rejected,buyer).status,200);
  assert.equal(call(db,purchase+'/receive','POST',{...rejected,shiftId:'next'},buyer).status,409);
  assert.equal(db.prepare("SELECT count(*) n FROM stock_receipts").get().n,2);
  assert.equal(db.prepare("SELECT count(*) n FROM stock_movements WHERE kind='receipt'").get().n,1);
  assert.deepEqual(db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='line'").get(),beforeSale);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});
test('receiving checks scoped requisition parent before writing stock',()=>{
 const db=fixture();
 const id=call(db,'/requisitions','POST',{shiftId:'shift',idempotencyKey:'req',mode:'manual'}).body.id,path='/requisitions/'+id;
 assert.equal(call(db,path+'/items','PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'}]}).status,200);
 assert.equal(call(db,path+'/submit','POST').status,200);
 const p=call(db,'/purchases','POST',{requisitionId:id,idempotencyKey:'buy',lines:[{itemId:'beef',quantity:1,unit:'purchase',totalPriceMinor:10000}]});assert.equal(p.status,201);const purchase='/purchases/'+p.body.purchase.id,lineId=call(db,purchase).body.lines[0].id;
 db.prepare("UPDATE stock_requisitions SET tenant_id='foreign' WHERE id=?").run(id);
 assert.equal(call(db,purchase+'/receive','POST',{lineId,usableQuantity:1,unit:'purchase',idempotencyKey:'ignored',shiftId:'shift'}).status,409);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,0);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_receipts').get().n,0);db.close();
});

test('closing purchases feature is exact-scope default off and preserves ordinary stock settings',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  assert.deepEqual(call(db,'/closing-purchases/unknown','GET',{},staff).body,{enabled:false});
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0},staff).status,403);
  assert.equal(call(db,'/closing-purchases/unknown','GET',{}, {id:'manager',role:'Manager',tenantId:'a',device:{locationId:'one'}}).status,403);
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,409);
  assert.equal(call(db,'/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  const original=db.prepare("SELECT * FROM stock_settings WHERE tenant_id='a' AND location_id='one'").get();
  assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg'}).status,200);
  if(!db.prepare('PRAGMA table_info(food_ingredients)').all().some(c=>c.name==='tenant_id'))db.exec('ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT');
  db.exec("UPDATE food_ingredients SET tenant_id='foreign'");
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,409);
  db.exec("UPDATE food_ingredients SET tenant_id='a'");
  assert.deepEqual(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).body,{enabled:1,revision:1});
  assert.deepEqual(db.prepare("SELECT * FROM stock_settings WHERE tenant_id='a' AND location_id='one'").get(),original);
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:false,expectedRevision:0}).status,409);
  assert.equal(call(db,'/closing-purchases/unknown','GET',{},staff).status,404);
  assert.equal(call(db,'/closing-purchases/shift','GET',{},staff).status,409);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});
test('closing purchase declaration preserves actual receipts, manual evidence and physical count on stale confirmation',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a',closed_at='2026-11-21T00:00:00Z' WHERE id='shift';");
  assert.equal(call(db,'/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg'}).status,200);
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,200);
  const path='/closing-purchases/shift',get=()=>call(db,path,'GET',{},staff);
  assert.equal(get().body.projectionStatus,'available');assert.deepEqual(get().body.receipts,[]);
  const receive=(key,quantity,rejected,shiftId)=>{const p=call(db,'/purchases','POST',{idempotencyKey:key+'buy',lines:[{itemId:'beef',quantity:quantity+rejected,unit:'kg',totalPriceMinor:12500}]});assert.equal(p.status,201);const pp='/purchases/'+p.body.purchase.id,line=call(db,pp).body.lines[0];const r=call(db,pp+'/receive','POST',{lineId:line.id,usableQuantity:quantity,rejectedQuantity:rejected,unit:'kg',idempotencyKey:key,shiftId});assert.equal(r.status,201);return r.body.receipt};
  const initial=receive('first',2,1,'shift');const unassigned=receive('unknown',1,0,null);
  db.prepare('UPDATE stock_receipts SET received_at=? WHERE id=?').run('2026-11-20T03:00:00Z',unassigned.id);
  const view=get().body;assert.deepEqual(view.receipts,[{receiptId:initial.id,itemId:'beef',name:'Beef',quantityBase:2000,baseUnit:'g',unitBasis:'recorded'}]);assert.equal(view.unassignedCount,1);
  const count=call(db,'/counts','POST',{shiftId:'shift'},staff).body.count,countPath='/counts/'+count.id;
  assert.equal(call(db,countPath+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:2}]},staff).status,200);
  assert.equal(call(db,countPath+'/submit','POST',{mode:'manual'},staff).status,409);
  const movementCount=db.prepare('SELECT count(*) n FROM stock_movements').get().n;
  const declared=call(db,path,'PUT',{expectedRevision:0,fingerprint:view.fingerprint,decision:'additional',entries:[{itemId:'beef',quantity:1,unit:'kg'}]},staff);
  assert.equal(declared.status,200);assert.equal(declared.body.declaration.entries[0].quantityBase,1000);assert.equal(declared.body.declaration.status,'draft');
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,movementCount);
  const late=receive('late',1,0,'shift');assert.equal(call(db,countPath+'/submit','POST',{mode:'manual'},staff).status,409);
  const stale=get().body;assert.notEqual(stale.fingerprint,view.fingerprint);assert.equal(stale.declaration.entries[0].quantityBase,1000);
  assert.equal(call(db,countPath+'?shiftId=shift','GET',{},staff).body.entries[0].quantity_base,2000);
  assert.equal(call(db,path,'PUT',{expectedRevision:1,fingerprint:view.fingerprint,decision:'none',entries:[]},staff).status,409);
  assert.equal(call(db,path,'PUT',{expectedRevision:1,fingerprint:stale.fingerprint,decision:'none',entries:[]},staff).status,200);
  assert.equal(call(db,countPath+'/submit','POST',{mode:'manual'},staff).status,200);
  assert.equal(call(db,countPath+'/submit','POST',{mode:'manual'},staff).status,200);
  const saved=call(db,path+'/history').body.declaration;assert.equal(saved.status,'finalized');assert.equal(saved.countId,count.id);assert.equal(saved.decision,'none');assert.deepEqual(new Set(saved.receipts.map(r=>r.receiptId)),new Set([initial.id,late.id]));assert.equal(saved.unassignedCount,1);
  assert.equal(call(db,path+'/history','GET',{},staff).status,403);
  assert.equal(call(db,path,'PUT',{expectedRevision:2,fingerprint:stale.fingerprint,decision:'none',entries:[]},staff).status,409);
  assert.throws(()=>db.prepare("UPDATE stock_closing_purchase_declarations SET decision='additional' WHERE shift_id='shift'").run(),/immutable/);
  db.exec('PRAGMA recursive_triggers=OFF');
  const finalRow=db.prepare("SELECT * FROM stock_closing_purchase_declarations WHERE shift_id='shift'").get(),finalCols=Object.keys(finalRow),finalVals=Object.values(finalRow);
  const marks=finalCols.map(()=>'?').join(',');
  assert.throws(()=>db.prepare('INSERT OR REPLACE INTO stock_closing_purchase_declarations VALUES('+marks+')').run(...finalCols.map(k=>k==='revision'?999:finalRow[k])),/immutable/);
  assert.throws(()=>db.prepare('INSERT INTO stock_closing_purchase_declarations VALUES('+marks+') ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET revision=excluded.revision').run(...finalVals),/immutable/);
  assert.deepEqual(db.prepare("SELECT * FROM stock_closing_purchase_declarations WHERE shift_id='shift'").get(),finalRow);
  assert.equal(db.prepare('SELECT count(*) n FROM stock_closing_purchase_declarations').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,movementCount+1);
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:false,expectedRevision:1}).status,200);
  assert.deepEqual(call(db,path+'/history').body.declaration,saved);
  assert.deepEqual(get().body,{enabled:false});
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});
test('closing purchases route permits only scoped Dashboard grants',async()=>{
 const {permitsStaffRequest}=await import('../staff-app-access.mjs');
 const permits=(permissions,mode,method,path)=>permitsStaffRequest({permissions:new Set(permissions),mode,method,path});
 const staff=['applications.dashboard','operations.stock.count'];
 assert.equal(permits(staff,undefined,'GET','/stock-control/closing-purchases/shift'),true);
 assert.equal(permits(staff,undefined,'PUT','/stock-control/closing-purchases/shift'),true);
 assert.equal(permits(staff,'POS','GET','/stock-control/closing-purchases/shift'),false);
 assert.equal(permits(['applications.pos','operations.stock.count'],'POS','GET','/stock-control/closing-purchases/shift'),false);
 assert.equal(permits(staff,undefined,'PUT','/stock-control/closing-purchases/settings'),false);
 assert.equal(permits(['applications.dashboard','operations.stock.configure'],undefined,'PUT','/stock-control/closing-purchases/settings'),true);
 assert.equal(permits(staff,undefined,'GET','/stock-control/closing-purchases/shift/history'),false);
 assert.equal(permits(['applications.dashboard','operations.closing.financial'],undefined,'GET','/stock-control/closing-purchases/shift/history'),true);
});

test('closing receipt projection proves frozen unit, refuses legacy unknown or changed dimension and preserves exact replay',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a',closed_at='2026-11-21T00:00:00Z' WHERE id='shift'; UPDATE food_ingredients SET pack_quantity=2,pack_cost_minor=12500 WHERE id='beef';");
  assert.equal(call(db,'/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg'}).status,200);
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,200);
  const req=call(db,'/requisitions','POST',{shiftId:'shift',mode:'manual',idempotencyKey:'r'}).body.id,path='/requisitions/'+req;
  assert.equal(call(db,path+'/items','PUT',{items:[{itemId:'beef',quantity:2,unit:'purchase'}]}).status,200);
  assert.equal(call(db,path+'/submit','POST').status,200);
  const buy=key=>{const p=call(db,'/purchases','POST',{requisitionId:req,idempotencyKey:key,lines:[{itemId:'beef',quantity:1,unit:'purchase',totalPriceMinor:12500}]});assert.equal(p.status,201);const url='/purchases/'+p.body.purchase.id,lineId=call(db,url).body.lines[0].id;return {url:url+'/receive',payload:{lineId,usableQuantity:1,unit:'purchase',shiftId:'shift',idempotencyKey:key+'-receipt'}}};
  const first=buy('first'),second=buy('second');
  db.exec("UPDATE food_ingredients SET pack_quantity=3,name='Current catalogue name' WHERE id='beef'");
  const r=call(db,first.url,'POST',first.payload);assert.equal(r.status,201);
  const get=()=>call(db,'/closing-purchases/shift','GET',{},staff).body;
  const proof=get();assert.equal(proof.projectionStatus,'available');assert.deepEqual(proof.receipts,[{receiptId:r.body.receipt.id,itemId:'beef',name:'Beef',quantityBase:2000,baseUnit:'g',unitBasis:'recorded'}]);
  const audit=db.prepare("SELECT id,next_json FROM stock_audit WHERE entity='receipt' AND entity_id=?").get(r.body.receipt.id);
  db.exec("UPDATE food_ingredients SET base_unit='ml',pack_unit='L',pack_quantity=3 WHERE id='beef'");
  assert.equal(call(db,first.url,'POST',first.payload).status,200);
  assert.equal(call(db,second.url,'POST',second.payload).status,409);
  let changed=get();assert.equal(changed.projectionStatus,'unavailable');assert.equal(changed.fingerprint,null);assert.deepEqual(changed.receipts,[]);assert.equal(changed.needsReview[0].reason,'catalogue_unit_changed');
  assert.equal(db.prepare("SELECT count(*) n FROM stock_receipts").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM stock_movements").get().n,1);
  db.exec("UPDATE food_ingredients SET base_unit='g',pack_unit='kg',pack_quantity=4 WHERE id='beef'");
  assert.equal(get().fingerprint,proof.fingerprint);
  db.prepare("UPDATE stock_audit SET next_json=json_remove(next_json,'$.receiptBaseUnit','$.receiptItemName') WHERE id=?").run(audit.id);
  const legacy=get();assert.equal(legacy.projectionStatus,'unavailable');assert.equal(legacy.fingerprint,null);assert.equal(legacy.needsReview[0].reason,'legacy_unit_unverified');assert.equal(legacy.receipts.length,0);
  assert.equal(call(db,'/closing-purchases/shift','PUT',{expectedRevision:0,fingerprint:null,decision:'none',entries:[]},staff).status,409);
  db.prepare('UPDATE stock_audit SET next_json=? WHERE id=?').run(audit.next_json,audit.id);
  assert.equal(get().fingerprint,proof.fingerprint);
  db.prepare("UPDATE stock_audit SET next_json=json_set(next_json,'$.usable',999) WHERE id=?").run(audit.id);
  assert.equal(get().needsReview[0].reason,'receipt_proof_conflict');
  assert.equal(call(db,first.url,'POST',first.payload).status,409);
  assert.equal(db.prepare("SELECT count(*) n FROM stock_receipts").get().n,1);
  assert.equal(db.prepare("SELECT SUM(quantity_base) n FROM stock_movements").get().n,2000);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});

const wasteEnv={PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one',V5_SHIFT_CLOSE_WASTE_SCOPE:'a/one',V5_FRAUD_FINANCE_SCOPE:'a/one',V5_FRAUD_FINANCE_CURRENCY:'THB'};
const wasteUser={id:'cashier',role:'Cashier',tenantId:'a',device:{id:'device',tenantId:'a',locationId:'one',mode:'POS'},permissions:new Set(['applications.pos','pos.shift.close','operations.stock.waste'])};
function setupWaste(){
 const db=fixture();db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a';");
 assert.equal(call(db,'/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
 return db;
}
function wasteTx(db,fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}}
test('shift-close wastage default off and exact device, permission and active shift scope',()=>{
 const db=setupWaste(),get=(u=wasteUser,id='shift',env=wasteEnv)=>readShiftClosingWaste(db,u,id,env);
 assert.deepEqual(get(wasteUser,'not-found',{}),{enabled:false});
 assert.throws(()=>get(wasteUser,'shift',{...wasteEnv,V5_SHIFT_CLOSE_WASTE_SCOPE:'a/other'}),e=>e.status===503);
 assert.throws(()=>get({...wasteUser,tenantId:'b'}),e=>e.status===403);
 assert.throws(()=>get({...wasteUser,device:{...wasteUser.device,locationId:'other'}}),e=>e.status===403);
 assert.throws(()=>get({...wasteUser,permissions:new Set(['applications.pos','pos.shift.close'])}),e=>e.status===403);
 assert.throws(()=>get({...wasteUser,role:'Manager',permissions:undefined}),e=>e.status===403);
 const view=get();assert.deepEqual(view.items.map(r=>({...r})),[{itemId:'beef',name:'Beef',baseUnit:'g'},{itemId:'roll',name:'Roll',baseUnit:'each'}]);assert.deepEqual(view.recorded,[]);
 assert.equal(Object.hasOwn(view,'expected'),false);assert.equal(JSON.stringify(view).includes('pack_cost'),false);
 db.exec("UPDATE shifts SET tenant_id='b'");assert.throws(()=>get(),e=>e.status===404);
 db.exec("UPDATE shifts SET tenant_id='a',closed_at='2026-11-21T00:00:00Z'");assert.throws(()=>get(),e=>e.status===409);db.close();
});
test('shift-close wastage evidence and stale review, atomic real movements, exact replay, no inferred stock',()=>{
 const db=setupWaste(),get=()=>readShiftClosingWaste(db,wasteUser,'shift',wasteEnv),record=db.prepare("SELECT * FROM shifts WHERE id='shift'").get(),base={requestId:'close-0001',shiftId:'shift'},original=get();
 const existing=call(db,'/movements','POST',{kind:'waste',itemId:'beef',quantity:100,unit:'g',reason:'Prep trim',shiftId:'shift',idempotencyKey:'already-1'});assert.equal(existing.status,201);
 const unassigned=call(db,'/movements','POST',{kind:'waste',itemId:'roll',quantity:1,unit:'each',reason:'Unassigned',idempotencyKey:'not-assigned'});assert.equal(unassigned.status,201);
 const latest=get();assert.equal(latest.recorded.length,1);assert.equal(latest.recorded[0].baseUnit,'g');assert.equal(latest.recorded[0].quantityBase,100);assert.equal(latest.recorded[0].reason,'Prep trim');assert.notEqual(latest.fingerprint,original.fingerprint);
 const submit=(p,fn=()=>{})=>wasteTx(db,()=>{const x=recordShiftClosingWaste(db,wasteUser,record,{...base,closingWaste:p},wasteEnv);fn();return x});
 const none={decision:'none',entries:[],fingerprint:latest.fingerprint};
 assert.throws(()=>submit({...none,fingerprint:original.fingerprint}),e=>e.status===409);
 assert.throws(()=>submit({...none,decision:'additional',entries:[{itemId:'beef',quantity:100,unit:'g',reason:'Prep trim'}]}),e=>e.status===409);
 assert.throws(()=>submit({...none,decision:'additional',entries:[{itemId:'roll',quantity:1.5,unit:'each',reason:'test'}]}),e=>e.status===400);
 assert.throws(()=>submit({...none,decision:'additional',entries:[{itemId:'beef',quantity:10,unit:'ml',reason:'test'}]}),e=>e.status===400);
 assert.throws(()=>submit({...none,decision:'additional',entries:[{itemId:'beef',quantity:10.0000001,unit:'g',reason:'precision'}]}),e=>e.status===400);
 assert.throws(()=>recordShiftClosingWaste(db,wasteUser,record,{...base,closingWaste:none},wasteEnv),/requires the shift-close transaction/);
 const additional={...none,decision:'additional',entries:[{itemId:'beef',quantity:50,unit:'g',reason:'Dropped after prep'},{itemId:'roll',quantity:2,unit:'each',reason:'Burnt'}]};
 assert.throws(()=>submit(additional,()=>{throw Error('cash close failed')}),/cash close failed/);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,2);assert.equal(db.prepare('SELECT count(*) n FROM stock_shift_waste_closures').get().n,0);
 const saved=submit(additional,()=>db.exec("UPDATE shifts SET closed_at='2026-11-21T00:00:00Z' WHERE id='shift'"));
 assert.equal(saved.recorded.length,2);assert.equal(db.prepare("SELECT sum(quantity_base) n FROM stock_movements WHERE shift_id='shift' AND item_id='beef'").get().n,150);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_shift_waste_closures').get().n,1);
 assert.equal(JSON.parse(db.prepare('SELECT previous_entries_json FROM stock_shift_waste_closures').get().previous_entries_json).length,1);
 const closed=db.prepare("SELECT * FROM shifts WHERE id='shift'").get();
 db.exec("INSERT INTO shifts(id,opened_at,opening_cash,tenant_id) VALUES('next','2026-11-22T00:00:00Z',0,'a')");
 assert.doesNotThrow(()=>verifyShiftClosingWasteReplay(db,wasteUser,closed,{...base,closingWaste:additional},wasteEnv));
 assert.doesNotThrow(()=>verifyShiftClosingWasteReplay(db,wasteUser,closed,{...base,closingWaste:additional},{...wasteEnv,V5_SHIFT_CLOSE_WASTE_SCOPE:''}));
 assert.throws(()=>verifyShiftClosingWasteReplay(db,wasteUser,closed,{...base,closingWaste:none},wasteEnv),e=>e.status===409);
 assert.throws(()=>verifyShiftClosingWasteReplay(db,wasteUser,closed,base,wasteEnv),e=>e.status===400);
 assert.equal(db.prepare("SELECT closed_at FROM shifts WHERE id='next'").get().closed_at,null);assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,4);
 assert.throws(()=>db.exec("DELETE FROM stock_shift_waste_closures"),/Immutable/);assert.throws(()=>db.exec("UPDATE stock_shift_waste_closures SET decision='none'"),/Immutable/);
 // SQLite REPLACE can bypass delete triggers while recursive_triggers is off.
 // Both scoped identity and scoped request collisions must be caught by BEFORE INSERT.
 db.exec('PRAGMA recursive_triggers=OFF');
 const before=db.prepare('SELECT * FROM stock_shift_waste_closures').get(),cols=Object.keys(before),vals=Object.values(before),insert='INSERT OR REPLACE INTO stock_shift_waste_closures VALUES('+cols.map(()=>'?').join(',')+')';
 for(const patch of [{payload_hash:'forged'},{request_id:'different-request'},{shift_id:'next'}]){
  const candidate={...before,...patch};
  assert.throws(()=>db.prepare(insert).run(...cols.map(c=>candidate[c])),/Immutable/);
 }
 assert.throws(()=>db.prepare('INSERT INTO stock_shift_waste_closures VALUES('+cols.map(()=>'?').join(',')+') ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET payload_hash=excluded.payload_hash').run(...vals),/Immutable/);
 assert.deepEqual(db.prepare('SELECT * FROM stock_shift_waste_closures').get(),before);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_shift_waste_closures').get().n,1);
 db.close();
});
test('explicit no additional wastage retained without movement and legacy units shown unverified',()=>{
 const db=setupWaste(),get=()=>readShiftClosingWaste(db,wasteUser,'shift',wasteEnv);
 const r=call(db,'/movements','POST',{kind:'waste',itemId:'beef',quantity:100,unit:'g',reason:'Trim',shiftId:'shift',idempotencyKey:'legacy'});assert.equal(r.status,201);
 db.prepare("UPDATE stock_audit SET next_json=json_remove(next_json,'$.baseUnit','$.itemName') WHERE entity='movement' AND entity_id=?").run(r.body.movement.id);
 assert.equal(get().recorded[0].baseUnit,null);assert.equal(get().recorded[0].unitBasis,'unverified');
 const record=db.prepare("SELECT * FROM shifts WHERE id='shift'").get(),b={requestId:'close-none',shiftId:'shift',closingWaste:{decision:'none',entries:[],fingerprint:get().fingerprint}};
 assert.throws(()=>wasteTx(db,()=>recordShiftClosingWaste(db,wasteUser,record,{requestId:'close-none',shiftId:'shift'},wasteEnv)),e=>e.status===400);
 assert.throws(()=>wasteTx(db,()=>recordShiftClosingWaste(db,wasteUser,record,b,{})),e=>e.status===409);
 wasteTx(db,()=>recordShiftClosingWaste(db,wasteUser,record,b,wasteEnv));
 assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,1);assert.equal(db.prepare('SELECT decision FROM stock_shift_waste_closures').get().decision,'none');db.close();
});
test('shift close wastage requests enforce POS and explicit grant',async()=>{
 const {permitsStaffRequest}=await import('../staff-app-access.mjs');
 const permits=(permissions,mode,method,path,body)=>permitsStaffRequest({permissions:new Set(permissions),mode,method,path,body});
 const all=['applications.pos','pos.shift.close','operations.stock.waste'];
 assert.equal(permits(all,'POS','GET','/shift/closing-waste'),true);
 assert.equal(permits(all,'POS','POST','/shift/close',{closingWaste:{decision:'none'}}),true);
 assert.equal(permits(all.slice(0,2),'POS','GET','/shift/closing-waste'),false);
 assert.equal(permits(all.slice(0,2),'POS','POST','/shift/close',{closingWaste:{decision:'none'}}),false);
 assert.equal(permits(all,'KDS','GET','/shift/closing-waste'),false);
 assert.equal(permits(all.slice(0,2),'POS','POST','/shift/close',{}),true);
});

test('manual closing purchase withholds both calculated and cached variance without mutating historical snapshot',()=>{
 const db=fixture(),staff={id:'cook',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])},scope={tenant:'a',location:'one'};
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;
 try{
  process.env.PLATFORM_TENANT_ID='a';process.env.PLATFORM_LOCATION_ID='one';
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a',closed_at='2026-11-21T00:00:00Z' WHERE id='shift';");
  assert.equal(call(db,'/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  assert.equal(call(db,'/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'shift',countUnit:'kg'}).status,200);
  assert.equal(call(db,'/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,200);
  const count=call(db,'/counts','POST',{shiftId:'shift'},staff).body.count,countPath='/counts/'+count.id;
  assert.equal(call(db,countPath+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:2}]},staff).status,200);
  const view=call(db,'/closing-purchases/shift','GET',{},staff).body;
  assert.equal(call(db,'/closing-purchases/shift','PUT',{expectedRevision:0,fingerprint:view.fingerprint,decision:'additional',entries:[{itemId:'beef',quantity:1,unit:'kg'}]},staff).status,200);
  assert.equal(call(db,countPath+'/submit','POST',{mode:'manual'},staff).status,200);
  const check=result=>{assert.equal(result.expected,null);assert.equal(result.difference,null);assert.equal(result.status,'calculation_incomplete');assert.equal(result.closing,2000);assert.equal(result.manualPurchaseEvidence.ledgerPosting,'not_posted');assert.equal(result.manualPurchaseEvidence.entries[0].quantityBase,1000)};
  check(stockVariance(db,scope,count.id,'beef'));
  const prior=JSON.stringify({itemId:'beef',countId:count.id,expected:3000,difference:-1000,status:'outside_tolerance',closing:2000});
  db.prepare('INSERT INTO stock_variance_snapshots VALUES(?,?,?)').run(count.id,'beef',prior);
  check(stockVariance(db,scope,count.id,'beef'));
  assert.equal(db.prepare('SELECT calculation_json FROM stock_variance_snapshots WHERE count_id=? AND item_id=?').get(count.id,'beef').calculation_json,prior);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n,0);
 }finally{if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;db.close()}
});

test('daily form item/category gates independently affect future shifts only and never enable a count item',()=>{
 const db=fixture(),owner={id:'owner',role:'Owner',tenantId:'a',onboardingLocationId:'one',permissions:new Set(['operations.purchasing','operations.stock.configure','operations.stock.count','operations.stock.requisition'])},staff={id:'staff',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count','operations.stock.requisition'])};
 const original={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};let at='2026-11-20T10:00:00Z';
 const env={PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one',V5_DAILY_FORM_VISIBILITY_SCOPE:'a/one'};
 const request=(path,method='GET',body={},user=owner)=>{let result;const res={writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}};handleStockControl(new URL('https://example.test/v5/api/stock-control'+path),method,res,db,user,body,{visibilityEnv:env,visibilityClock:()=>new Date(at)});return result;};
 const change=(kind,id,visible,expectedRevision)=>request('/daily-form-visibility','PUT',{kind,id,visible,expectedRevision});
 try{
  Object.assign(process.env,{PLATFORM_TENANT_ID:env.PLATFORM_TENANT_ID,PLATFORM_LOCATION_ID:env.PLATFORM_LOCATION_ID});
  db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a' WHERE id='shift'; UPDATE food_ingredients SET category_id=(SELECT id FROM purchasing_categories WHERE name='Fresh Food') WHERE id IN ('beef','roll'); INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,category_id) VALUES('sauce','Sauce','g',1,'kg',15000,'2026-11-20',(SELECT id FROM purchasing_categories WHERE name='Shelf Items'));");
  assert.equal(request('/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  for(const [id,unit] of [['beef','kg'],['roll','each']])assert.equal(request('/items/'+id,'PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:unit}).status,200);
  const initial=request('/daily-form-visibility').body;assert.equal(initial.revision,0);assert.ok(initial.items.every(row=>row.itemVisible&&row.effectiveVisible));
  const draft=request('/counts','POST',{shiftId:'shift'},staff).body;assert.deepEqual(draft.requiredItems.map(row=>row.id).sort(),['beef','roll']);
  const off=change('category',db.prepare("SELECT id FROM purchasing_categories WHERE name='Fresh Food'").get().id,false,0);assert.equal(off.status,200);assert.equal(off.body.currentShift.revision,0);assert.equal(off.body.items.find(row=>row.itemId==='roll').itemVisible,true);assert.equal(off.body.items.find(row=>row.itemId==='roll').effectiveVisible,false);assert.equal(off.body.items.find(row=>row.itemId==='roll').currentVisible,true);
  at='2026-11-20T11:00:00Z';const itemOff=change('item','roll',false,1);assert.equal(itemOff.status,200);
  db.exec("UPDATE shifts SET closed_at='2026-11-20T12:00:00Z' WHERE id='shift'; INSERT INTO shifts(id,opened_at,closed_at,opening_cash,tenant_id) VALUES('hidden','2026-11-20T12:01:00Z','2026-11-20T13:00:00Z',0,'a');");
  assert.equal(request('/counts','POST',{shiftId:'hidden'},staff).status,409,'visible but not count-enabled buying item cannot complete an empty count');
  assert.equal(request('/shift/hidden','GET',{}, {...staff,permissions:new Set(['operations.closing.checklist'])}).body.stages.stock.complete,false);
  const schedule=request('/schedules','POST',{name:'Independent stock schedule',frequency:'daily',itemIds:['roll']}).body.id;
  const scheduled=request('/counts','POST',{shiftId:'hidden',scheduleId:schedule},staff).body.id;assert.ok(scheduled);
  assert.equal(request('/counts/'+scheduled+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'roll',quantity:0}]},staff).status,200);
  assert.equal(request('/counts/'+scheduled+'/submit','POST',{},staff).status,200,'separate scheduled stock count is outside Daily Sales & Stock visibility');
  assert.equal(request('/shift/hidden','GET',{}, {...staff,permissions:new Set(['operations.closing.checklist'])}).body.stages.stock.complete,false);
  const oldItems=request('/items?shiftId=shift','GET',{},staff).body;assert.equal(oldItems.dailyFormVisibility.revision,0);assert.ok(oldItems.items.every(row=>row.daily_form_visible));
  assert.equal(request('/counts/'+draft.id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:1},{itemId:'roll',quantity:0}]},staff).status,200);
  assert.equal(request('/counts/'+draft.id+'/submit','POST',{},staff).status,200,'old frozen required rows still required and complete');
  at='2026-11-20T14:00:00Z';const on=change('category',db.prepare("SELECT id FROM purchasing_categories WHERE name='Fresh Food'").get().id,true,2);assert.equal(on.status,200);assert.equal(on.body.items.find(row=>row.itemId==='roll').itemVisible,false);assert.equal(on.body.items.find(row=>row.itemId==='roll').effectiveVisible,false);assert.equal(on.body.items.find(row=>row.itemId==='beef').effectiveVisible,true);
  db.exec("INSERT INTO shifts(id,opened_at,closed_at,opening_cash,tenant_id) VALUES('next','2026-11-20T15:00:00Z','2026-11-20T16:00:00Z',0,'a');");
  const visible=request('/items?shiftId=next','GET',{},staff).body;assert.equal(visible.dailyFormVisibility.revision,3);assert.equal(visible.items.find(row=>row.id==='roll').daily_form_visible,false);assert.equal(visible.items.find(row=>row.id==='sauce').daily_form_visible,true);
  const count=request('/counts','POST',{shiftId:'next'},staff).body;assert.deepEqual(count.requiredItems.map(row=>row.id),['beef']);
  const req=request('/requisitions','POST',{shiftId:'next',mode:'manual'},staff).body.id;
  assert.equal(request('/requisitions/'+req+'/items','PUT',{items:[{itemId:'roll',quantity:1,unit:'purchase'}]},staff).status,409);
  assert.equal(request('/requisitions/'+req+'/items','PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'}]},staff).status,200);
  at='2026-11-20T17:00:00Z';assert.equal(change('category',db.prepare("SELECT id FROM purchasing_categories WHERE name='Fresh Food'").get().id,false,3).status,200);
  assert.equal(request('/requisitions/'+req+'/submit','POST',{},staff).status,200,'the selected shift policy cannot change after draft');
  assert.deepEqual(request('/counts/'+count.id+'?shiftId=next','GET',{},staff).body.requiredItems.map(row=>row.id),['beef']);
  assert.equal(db.prepare('SELECT active FROM food_ingredients WHERE id=?').get('beef').active,1);
  assert.equal(db.prepare('SELECT count_enabled FROM stock_item_policies WHERE item_id=?').get('roll').count_enabled,1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_item_policies WHERE item_id=?').get('sauce').n,0,'visibility never creates count policy');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_count_entries e JOIN stock_counts c ON c.id=e.count_id WHERE e.item_id=? AND c.shift_id=?').get('roll','shift').n,1,'historical blind count retained');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM daily_form_visibility_revisions').get().n,4);
  assert.throws(()=>db.exec('UPDATE daily_form_visibility_revisions SET actor_id=\'wrong\''),/immutable/);assert.throws(()=>db.exec('DELETE FROM daily_form_visibility_revisions'),/immutable/);assert.throws(()=>db.exec('INSERT OR REPLACE INTO daily_form_visibility_revisions SELECT * FROM daily_form_visibility_revisions'),/immutable/);
 }finally{if(original.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=original.tenant;if(original.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=original.location;db.close()}
});
test('daily-form visibility category membership is explicitly reviewed, exact tenant owner scope and stale revision fail closed',()=>{
 const db=fixture(),owner={id:'owner',role:'Owner',tenantId:'a',onboardingLocationId:'one',permissions:new Set(['operations.purchasing','operations.stock.configure'])};
 const env={PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one',V5_DAILY_FORM_VISIBILITY_SCOPE:'a/one'},original={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};let at='2026-11-20T10:00:00Z';
 const request=(method='GET',body={},user=owner)=>{let result;const res={writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}};handleStockControl(new URL('https://example.test/v5/api/stock-control/daily-form-visibility'),method,res,db,user,body,{visibilityEnv:env,visibilityClock:()=>new Date(at)});return result;};
 try{
  Object.assign(process.env,{PLATFORM_TENANT_ID:env.PLATFORM_TENANT_ID,PLATFORM_LOCATION_ID:env.PLATFORM_LOCATION_ID});db.exec("INSERT INTO purchasing_categories(id,name,active) VALUES('first','First',1),('second','Second',1); UPDATE food_ingredients SET category_id='first' WHERE id='beef';");
  assert.equal(call(db,'/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'},owner).status,200);
  assert.equal(request('PUT',{expectedRevision:0,kind:'category',id:'first',visible:false}).status,200);
  assert.equal(request('PUT',{expectedRevision:0,kind:'item',id:'beef',visible:false}).status,409);
  assert.equal(request('GET',{}, {...owner,role:'Manager'}).status,403);
  assert.equal(request('GET',{}, {...owner,tenantId:'foreign'}).status,403);
  db.prepare("UPDATE food_ingredients SET category_id='second' WHERE id='beef'").run();
  const drift=request().body;assert.equal(drift.membershipChanged,true);assert.equal(drift.items.find(row=>row.itemId==='beef').effectiveVisible,false);assert.equal(drift.items.find(row=>row.itemId==='beef').pendingEffectiveVisible,true);
  at='2026-11-20T11:00:00Z';const refreshed=request('PUT',{expectedRevision:1,kind:'refresh'});assert.equal(refreshed.status,200);assert.equal(refreshed.body.membershipChanged,false);assert.equal(refreshed.body.items.find(row=>row.itemId==='beef').effectiveVisible,true);
  assert.equal(request('PUT',{expectedRevision:2,kind:'category',id:'missing',visible:false}).status,404);
 }finally{if(original.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=original.tenant;if(original.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=original.location;db.close()}
});
test('hidden daily form rows refuse additional manual purchase but preserve exact recorded receipts and previous declaration',()=>{
 const db=fixture(),owner={id:'owner',role:'Owner',tenantId:'a',onboardingLocationId:'one'},staff={id:'staff',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const env={PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one',V5_DAILY_FORM_VISIBILITY_SCOPE:'a/one'},original={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};let at='2026-11-20T10:00:00Z';
 const request=(path,method='GET',body={},user=owner)=>{let result;const res={writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}};handleStockControl(new URL('https://example.test/v5/api/stock-control'+path),method,res,db,user,body,{visibilityEnv:env,visibilityClock:()=>new Date(at)});return result;};
 try{
  Object.assign(process.env,{PLATFORM_TENANT_ID:env.PLATFORM_TENANT_ID,PLATFORM_LOCATION_ID:env.PLATFORM_LOCATION_ID});db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a',closed_at='2026-11-20T09:00:00Z' WHERE id='shift';");
  assert.equal(request('/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  assert.equal(request('/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'kg'}).status,200);
  assert.equal(request('/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,200);
  const before=request('/closing-purchases/shift','GET',{},staff).body;
  const declared=request('/closing-purchases/shift','PUT',{expectedRevision:0,fingerprint:before.fingerprint,decision:'additional',entries:[{itemId:'beef',quantity:1,unit:'kg'}]},staff);assert.equal(declared.status,200);
  assert.equal(request('/daily-form-visibility','PUT',{expectedRevision:0,kind:'item',id:'beef',visible:false}).status,200);
  const old=request('/closing-purchases/shift','GET',{},staff).body.declaration;assert.equal(old.entries[0].quantityBase,1000);
  db.exec("INSERT INTO shifts(id,opened_at,closed_at,opening_cash,tenant_id) VALUES('next','2026-11-20T11:00:00Z','2026-11-20T12:00:00Z',0,'a');");
  const p=request('/purchases','POST',{idempotencyKey:'qa-buy',lines:[{itemId:'beef',quantity:1,unit:'kg',totalPriceMinor:12500}]});assert.equal(p.status,201);
  const path='/purchases/'+p.body.purchase.id,line=request(path).body.lines[0];
  const received=request(path+'/receive','POST',{lineId:line.id,usableQuantity:1,rejectedQuantity:0,unit:'kg',idempotencyKey:'qa-receive',shiftId:'next'});assert.equal(received.status,201);
  const next=request('/closing-purchases/next','GET',{},staff).body;assert.equal(next.receipts.length,1);assert.equal(next.receipts[0].itemId,'beef');
  assert.equal(request('/closing-purchases/next','PUT',{expectedRevision:0,fingerprint:next.fingerprint,decision:'additional',entries:[{itemId:'beef',quantity:1,unit:'kg'}]},staff).status,409);
  assert.equal(request('/closing-purchases/next','PUT',{expectedRevision:0,fingerprint:next.fingerprint,decision:'none',entries:[]},staff).status,200);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n,1,'no manual evidence posted stock movement');
 }finally{if(original.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=original.tenant;if(original.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=original.location;db.close()}
});

test('visibility writes default-off and wrong scope denied; stored visibility remains enforced read-only after disabling',()=>{
 const db=fixture(),owner={id:'owner',role:'Owner',tenantId:'a',onboardingLocationId:'one'},staff={id:'staff',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count'])};
 const original={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};
 const env={PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one'};
 const request=(path,method='GET',body={},user=owner)=>{let result;const res={writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}};handleStockControl(new URL('https://example.test/v5/api/stock-control'+path),method,res,db,user,body,{visibilityEnv:env,visibilityClock:()=>new Date('2026-11-20T10:00:00Z')});return result;};
 try{
  Object.assign(process.env,{PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one'});db.exec("ALTER TABLE shifts ADD COLUMN tenant_id TEXT; UPDATE shifts SET tenant_id='a',closed_at='2026-11-20T09:00:00Z' WHERE id='shift';");
  const body={expectedRevision:0,kind:'item',id:'beef',visible:false};
  assert.equal(request('/daily-form-visibility').body.writeEnabled,false);assert.equal(request('/daily-form-visibility','PUT',body).status,503);
  env.V5_DAILY_FORM_VISIBILITY_SCOPE='a/one';assert.equal(request('/daily-form-visibility','PUT',body).status,503); // marker not yet established
  assert.equal(request('/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);
  assert.equal(request('/items/beef','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'kg'}).status,200);
  assert.equal(request('/items/roll','PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'each'}).status,200);
  env.V5_DAILY_FORM_VISIBILITY_SCOPE='a/other';assert.equal(request('/daily-form-visibility','PUT',body).status,503);
  env.V5_DAILY_FORM_VISIBILITY_SCOPE='a/one';assert.equal(request('/daily-form-visibility','PUT',body).status,200);
  delete env.V5_DAILY_FORM_VISIBILITY_SCOPE;
  assert.equal(request('/daily-form-visibility').body.revision,1);assert.equal(request('/daily-form-visibility').body.writeEnabled,false);assert.equal(request('/daily-form-visibility','PUT',{...body,expectedRevision:1,visible:true}).status,503);
  db.exec("INSERT INTO shifts(id,opened_at,closed_at,opening_cash,tenant_id) VALUES('next','2026-11-20T11:00:00Z','2026-11-20T12:00:00Z',0,'a')");
  const count=request('/counts','POST',{shiftId:'next'},staff);assert.equal(count.status,201);assert.deepEqual(count.body.requiredItems.map(r=>r.id),['roll']);assert.equal(db.prepare('SELECT COUNT(*) n FROM daily_form_visibility_revisions').get().n,1);
 }finally{db.close();if(original.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=original.tenant;if(original.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=original.location;}
});