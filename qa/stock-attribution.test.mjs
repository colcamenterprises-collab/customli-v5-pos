import {test} from 'node:test';import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';import {setTimeout as wait} from 'node:timers/promises';
import {migrateFoodModel} from '../food-model.mjs';
import {migratePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting,costRecipe} from '../recipe-costing.mjs';
import {migrateSaleCosts,snapshotSaleCost,shiftCostSummary} from '../sales-costs.mjs';
import {migrateStockControl,handleStockControl,stockVariance} from '../stock-control.mjs';
import {exactShiftStockReview} from '../shift-stock-review.mjs';
import {readStockAttributionEvents,futureStockConsumption} from '../stock-attribution.mjs';
const scope={tenant:'tenant-a',location:'location-a'};
const owner={id:'owner',role:'Owner',tenantId:scope.tenant,device:{locationId:scope.location},permissions:new Set(['operations.stock.configure','operations.purchasing','operations.stock.count','operations.stock.requisition','operations.stock.variance'])};
const raw={sourceItemId:'bun-recipe',inventoryItemId:'bun-count',kind:'requisition_alias',conversion:'same-base',evidence:'Verified same bakery bun physical piece',reviewed:true,expectedVersion:0,forwardCount:true};
const iso=()=>new Date().toISOString();
const tick=async()=>{await wait(8);return iso()};
async function fixture(fn){
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID,oldArm=process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;process.env.PLATFORM_TENANT_ID=scope.tenant;process.env.PLATFORM_LOCATION_ID=scope.location;process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=JSON.stringify([scope.tenant,scope.location]);
 const db=new DatabaseSync(':memory:');
 try{
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER);CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_groups(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER,tenant_id TEXT);CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,created_at TEXT,status TEXT,tenant_id TEXT);CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,quantity INTEGER);CREATE TABLE order_item_modifiers(order_item_id TEXT REFERENCES order_items(id),option_id TEXT REFERENCES modifier_options(id),option_name TEXT,quantity INTEGER);");
  migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);migrateSaleCosts(db);migrateStockControl(db);
  db.exec("ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT;INSERT INTO products VALUES('burger','Burger',1,15000);INSERT INTO modifier_options VALUES('no-bun','No Bun',1);");
  const add=(id,name,price)=>db.prepare("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,active,tenant_id) VALUES(?,?,'each',1,'each',?,'2026-12-24',1,?)").run(id,name,price,scope.tenant);
  add('bun-recipe','Burger Bun',800);add('bun-count','Burger Buns',900);
  db.exec("INSERT INTO food_recipes(id,name,yield_quantity,product_id,updated_at) VALUES('recipe','Burger recipe',1,'burger','2026-12-24');INSERT INTO recipe_cost_lines(id,recipe_id,item_id,line_type,quantity,unit_used) VALUES('recipe-line','recipe','bun-recipe','ingredient',1,'each');INSERT INTO food_recipe_components VALUES('recipe','bun-recipe',1);INSERT INTO food_modifier_removal_ingredients VALUES('no-bun','bun-recipe');");
  const call=(method,path,b={})=>{let out;const res={writeHead(status){out={status}},end(body){out.body=JSON.parse(body)}};handleStockControl(new URL('https://fixture.invalid/stock-control'+path),method,res,db,owner,b);return out};
  const createShift=(id,opened,closed)=>db.prepare('INSERT INTO shifts VALUES(?,?,?,0,?)').run(id,opened,closed,scope.tenant);
  const createSale=(id,shiftId,at,qty,noBun=false)=>{db.prepare("INSERT INTO orders VALUES(?,?,?,'paid',?)").run('order-'+id,shiftId,at,scope.tenant);db.prepare('INSERT INTO order_items VALUES(?,?,?)').run(id,'order-'+id,qty);if(noBun)db.prepare("INSERT INTO order_item_modifiers VALUES(?,'no-bun','No Bun',1)").run(id);snapshotSaleCost(db,id,'burger',qty);return db.prepare('SELECT * FROM order_item_cost_snapshots WHERE order_item_id=?').get(id)};
  const count=(id,shiftId,at,amount)=>{db.prepare("INSERT INTO stock_counts(id,tenant_id,location_id,shift_id,status,actor_id,created_at,submitted_at,nightly_snapshot_json) VALUES(?,?,?,?,'submitted','owner',?,?,?)").run(id,scope.tenant,scope.location,shiftId,at,at,JSON.stringify([{id:'bun-count',name:'Burger Buns',base_unit:'each',count_unit:'each',factor:1,unit_label:'each'}]));db.prepare("INSERT INTO stock_count_entries VALUES(?,'bun-count',?,'each','',?,'owner')").run(id,amount,at)};
  return await fn(db,call,createShift,createSale,count);
 }finally{db.close();if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation;if(oldArm===undefined)delete process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;else process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=oldArm}
}
const policy=(call)=>call('PUT','/items/bun-count',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'each'});
test('owner must explicitly verify forward same-unit alias; real sale-time snapshots preserve costs and exact count review respects cutover',async()=>fixture(async(db,call,createShift,sell,count)=>{
 const yesterday=new Date(Date.now()-86400000).toISOString(),beforeActivation=new Date(Date.now()-3600000).toISOString();
 createShift('old',yesterday,beforeActivation);
 const oldSale=sell('old-sale','old',yesterday,2),original=JSON.stringify(oldSale);
 assert.equal(oldSale.total_cost_minor,1600);assert.equal(JSON.parse(oldSale.components_json)[0].stock_attribution,undefined);
 count('old-count','old',new Date(Date.now()-1800000).toISOString(),10);
 assert.equal(call('PUT','/procurement-links/bun-recipe',raw).status,409,'target must have enabled count');
 assert.equal(policy(call).status,200);
 assert.equal(call('PUT','/procurement-links/bun-recipe',{...raw,forwardCount:'yes'}).status,400);
 const refs=JSON.stringify(db.prepare('SELECT * FROM recipe_cost_lines').all()),before=costRecipe(db,db.prepare("SELECT * FROM food_recipes WHERE id='recipe'").get()).cost_per_serve_minor;
 const saved=call('PUT','/procurement-links/bun-recipe',raw);assert.equal(saved.status,200,JSON.stringify(saved));assert.equal(saved.body.link.forward_count,1);
 const events=readStockAttributionEvents(db,scope);assert.equal(events.length,1);assert.equal(events[0].active,1);
 const midOpen=await tick();createShift('mid',midOpen,null);
 const normal=sell('mid-sale','mid',await tick(),2,false),removed=sell('mid-no-bun','mid',await tick(),1,true);
 assert.equal(normal.total_cost_minor,1600);assert.equal(removed.total_cost_minor,0);assert.equal(removed.complete,1);
 const c=JSON.parse(normal.components_json)[0];assert.equal(c.ingredient_id,'bun-recipe');assert.equal(c.cost_minor,800);assert.equal(c.stock_attribution.count_item_id,'bun-count');assert.equal(c.stock_attribution.quantity,1);
 const mods=JSON.parse(removed.components_json);assert.equal(mods[1].line_type,'modifier');assert.equal(mods[1].stock_attribution.quantity,-1);assert.equal(mods[1].cost_minor,-800);
 const midClose=await tick();db.prepare("UPDATE shifts SET closed_at=? WHERE id='mid'").run(midClose);count('mid-count','mid',await tick(),8);
 const mixed=stockVariance(db,scope,'mid-count','bun-count');assert.equal(mixed.consumption,null);assert.equal(mixed.status,'calculation_incomplete');assert.match(mixed.missing[0].reason,/attribution changed/);
 const exactMixed=exactShiftStockReview(db,scope,'mid');assert.equal(exactMixed.variance[0].status,'incomplete');assert.match(exactMixed.variance[0].reason,/attribution changed/);
 const open=await tick();createShift('future',open,null);sell('new-normal','future',await tick(),3,false);sell('new-removed','future',await tick(),1,true);
 const closed=await tick();db.prepare("UPDATE shifts SET closed_at=? WHERE id='future'").run(closed);count('future-count','future',await tick(),5);
 const verified=stockVariance(db,scope,'future-count','bun-count');assert.equal(verified.status,'within_tolerance');assert.equal(verified.consumption,3);assert.equal(verified.expected,5);assert.equal(verified.difference,0);
 const exact=exactShiftStockReview(db,scope,'future');assert.equal(exact.status,'available');assert.equal(exact.variance[0].used,3);assert.equal(exact.variance[0].difference,0);
 assert.equal(shiftCostSummary(db,'future').cogs_minor,2400);assert.equal(costRecipe(db,db.prepare("SELECT * FROM food_recipes WHERE id='recipe'").get()).cost_per_serve_minor,before);
 assert.equal(JSON.stringify(db.prepare("SELECT * FROM recipe_cost_lines").all()),refs);assert.equal(JSON.stringify(db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='old-sale'").get()),original);assert.equal(db.prepare("SELECT COUNT(*) n FROM purchasing_price_history").get().n,0);
 // Disable mapping creates a forward-only ending event; existing snapshot remains immutable.
 const beforeDisable=JSON.stringify(db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='new-normal'").get());
 const off=call('PUT','/procurement-links/bun-recipe',{sourceItemId:'bun-recipe',expectedVersion:1,active:false});assert.equal(off.status,200);assert.equal(readStockAttributionEvents(db,scope).length,2);
 const afterOff=await tick();createShift('off',afterOff,null);const newOff=sell('new-off','off',await tick(),1);assert.equal(JSON.parse(newOff.components_json)[0].stock_attribution,undefined);assert.equal(newOff.total_cost_minor,800);
 const endOff=await tick();db.prepare("UPDATE shifts SET closed_at=? WHERE id='off'").run(endOff);count('off-count','off',await tick(),4);
 assert.equal(stockVariance(db,scope,'off-count','bun-count').status,'calculation_incomplete');
 assert.equal(JSON.stringify(db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='new-normal'").get()),beforeDisable);
 // A wholly post-disable interval cannot silently return zero for source sales.
 const rows=[{...newOff,sale_created_at:afterOff}],after=await tick();
 const result=futureStockConsumption(rows,'bun-count',scope,{intervalFrom:afterOff,intervalTo:after,activations:readStockAttributionEvents(db,scope)});
 assert.equal(result.quantity,null);assert.match(result.missing[0].reason,/missing or changed/);
}));
test('stale physical alias never blocks POS money or rewrites old snapshots, stock report incomplete',async()=>fixture(async(db,call,createShift,sell,count)=>{
 assert.equal(policy(call).status,200);
 assert.equal(call('PUT','/procurement-links/bun-recipe',raw).status,200);
 // Simulate independent catalogue edit, not performed by the mapping system.
 db.prepare("UPDATE food_ingredients SET pack_quantity=2 WHERE id='bun-recipe'").run();
 const open=await tick();createShift('stale',open,null);const row=sell('stale-sale','stale',await tick(),1);
 assert.equal(row.complete,1);assert.equal(row.total_cost_minor,400); // real recipe after edit, not alias
 const c=JSON.parse(row.components_json)[0];assert.equal(c.ingredient_id,'bun-recipe');assert.ok(c.stock_attribution_error);assert.equal(c.stock_attribution,undefined);
 const projected=futureStockConsumption([{...row,sale_created_at:open}],'bun-count',scope,{intervalFrom:open,intervalTo:await tick(),activations:readStockAttributionEvents(db,scope)});assert.equal(projected.quantity,null);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM purchasing_price_history").get().n,0);
}));
