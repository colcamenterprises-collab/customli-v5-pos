import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel,handleFoodModel} from '../food-model.mjs';
import {migratePurchasing,handlePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting,costRecipe,handleRecipeCosting} from '../recipe-costing.mjs';
import {migrateStockControl,handleStockControl} from '../stock-control.mjs';
import {migrateSaleCosts} from '../sales-costs.mjs';
import {migrateLanguagePolicy} from '../language-policy.mjs';
import {migrateMenuTranslations} from '../menu-translations.mjs';
const tenant='tenant-a',location='location-a',scope={tenant,location};
const owner={id:'owner',role:'Owner',tenantId:tenant,device:{locationId:location},permissions:new Set(['operations.stock.configure','operations.purchasing','operations.stock.requisition','operations.stock.count','operations.stock.purchase','operations.stock.receive','operations.stock.history','operations.stock.approve','operations.recipes','operations.costing'])};
const staff={id:'staff',role:'Cashier',tenantId:tenant,device:{locationId:location},permissions:new Set(['operations.stock.requisition','operations.stock.count','operations.stock.receive'])};
const map={sourceItemId:'coke-offer',inventoryItemId:'coke-stock',kind:'offer',conversion:'retail-each',confirmedItemsPerPack:6,reviewed:true,evidence:'Verified supplier SKU and six retail cans',expectedVersion:0};
function fixture(fn){
 const oldTen=process.env.PLATFORM_TENANT_ID,oldLoc=process.env.PLATFORM_LOCATION_ID,oldArm=process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;
 process.env.PLATFORM_TENANT_ID=tenant;process.env.PLATFORM_LOCATION_ID=location;process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=JSON.stringify([tenant,location]);
 const db=new DatabaseSync(':memory:');
 try{
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER);CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_groups(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER);CREATE TABLE orders(id TEXT PRIMARY KEY,created_at TEXT,status TEXT);CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT);");
  migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);migrateSaleCosts(db);migrateStockControl(db);migrateLanguagePolicy(db);migrateMenuTranslations(db);
  db.exec("ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT;INSERT INTO purchasing_suppliers(id,name) VALUES('makro','Makro'),('other','Other supplier');INSERT INTO shifts VALUES('closed','2026-12-24T10:00:00Z','2026-12-24T20:00:00Z',0),('closed2','2026-12-25T10:00:00Z','2026-12-25T20:00:00Z',0);");
  const add=(id,name,pack,packUnit,each,eachUnit,base,price,sku,ownerId=tenant,brand='')=>db.prepare('INSERT INTO food_ingredients(id,name,brand,base_unit,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,supplier_id,supplier_sku,updated_at,active,tenant_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?)').run(id,name,brand,base,pack,packUnit,each,eachUnit,price,'makro',sku,'2026-12-24',ownerId);
  add('coke-stock','Coke Zero',6,'each',1,'each','each',8400,'',tenant,'Coke');
  add('coke-offer','Coke Zero 325ml',6,'each',325,'ml','ml',8100,'946082',null);
  add('foreign','Foreign SKU',6,'each',325,'ml','ml',9000,'fake','tenant-b');
  add('bun-stock','Burger Buns',1,'each',1,'each','each',800,'bun',tenant);
  add('bun-recipe','Burger Bun',1,'each',1,'each','each',800,'',tenant);
  add('milk','Milk',1,'L',1,'L','ml',8000,'milk',tenant);
  add('fries-stock','French Fries',1,'kg',1,'kg','g',12900,'',tenant);
  add('fries-offer','French Fries 7mm Savepak',2,'kg',2,'kg','g',9900,'142919',tenant);
  add('fries-offer2','French Fries 7mm other brand',2,'kg',2,'kg','g',10900,'other-fries',tenant);
  db.exec("INSERT INTO food_recipes(id,name,yield_quantity,packaging_cost_minor,waste_percent,updated_at) VALUES('recipe','Drink',1,0,0,'2026-12-24'),('bunrecipe','Burger',1,0,0,'2026-12-24');INSERT INTO recipe_cost_lines(id,recipe_id,item_id,line_type,quantity,unit_used,waste_percent) VALUES('r1','recipe','coke-stock','ingredient',1,'each',0),('r2','bunrecipe','bun-recipe','ingredient',1,'each',0);");
  const call=(method,path,user=owner,body={})=>{let output;const res={writeHead(status){output={status}},end(data){output.body=JSON.parse(data)}};handleStockControl(new URL('https://example.test/stock-control'+path),method,res,db,user,body);return output;};
  return fn(db,call,add);
 }finally{db.close();if(oldTen===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTen;if(oldLoc===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLoc;if(oldArm===undefined)delete process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;else process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=oldArm}
}
const endpoint='/procurement-links/coke-offer';
const activate=call=>{const r=call('PUT',endpoint,owner,map);assert.equal(r.status,200,JSON.stringify(r));return r.body.link};
const reqNew=(call,shift='closed')=>{const r=call('POST','/requisitions',staff,{shiftId:shift,mode:'manual',idempotencyKey:'key-'+shift});assert.equal(r.status,201,JSON.stringify(r));return r.body.id};
const dbAll=(db,t)=>JSON.stringify(db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all());
test('empty additive mapping, owner-only exact scoped link; no ingredient/recipe/price mutations',()=>fixture((db,call)=>{
 assert.deepEqual(call('GET','/procurement-links').body.links,[]);
 const before=dbAll(db,'food_ingredients'),recipes=dbAll(db,'recipe_cost_lines'),history=dbAll(db,'purchasing_price_history');
 assert.equal(call('GET','/procurement-links',staff).status,403);assert.equal(call('PUT',endpoint,staff,map).status,403);
 assert.equal(call('PUT','/procurement-links/foreign',owner,{...map,sourceItemId:'foreign'}).status,404);
 assert.equal(call('PUT',endpoint,{...owner,tenantId:'tenant-b'},map).status,403);
 assert.equal(call('PUT',endpoint,{...owner,device:{locationId:'other'}},map).status,403);
 assert.equal(call('PUT',endpoint,owner,{...map,confirmedItemsPerPack:5}).status,409);
 assert.equal(call('PUT',endpoint,owner,{...map,reviewed:false}).status,400);
 const l=activate(call);assert.equal(l.version,1);assert.equal(l.stale,false);
 assert.equal(call('PUT',endpoint,owner,map).status,409,'stale optimistic version rejected');
 assert.equal(dbAll(db,'food_ingredients'),before);assert.equal(dbAll(db,'recipe_cost_lines'),recipes);assert.equal(dbAll(db,'purchasing_price_history'),history);
 const stock=call('GET','/items',staff).body.items;
 const i=stock.find(r=>r.id==='coke-stock'),s=stock.find(r=>r.id==='coke-offer');
 assert.equal(i.requisition_available,true);assert.equal(s.requisition_available,false);assert.equal(i.base_unit,'each');assert.equal(i.pack_quantity,6);assert.equal(i.each_unit,'each');
 assert.deepEqual(i.requisition_offer,{brand:'',supplier_sku:'946082',supplier:'Makro',pack_quantity:6,pack_unit:'each',each_quantity:325,each_unit:'ml',pack_type:'',version:1});
 assert(!Object.hasOwn(i.requisition_offer,'pack_cost_minor'));assert(!Object.hasOwn(i.requisition_offer,'evidence'));
 assert.equal(call('GET','/procurement-links').body.links[0].source_item_id,'coke-offer');
}));
test('owner link blocked during open shift, draft, submitted order or unsettled purchase; stale row protected',()=>fixture((db,call)=>{
 db.exec("INSERT INTO shifts VALUES('open','2026-12-25T20:00:00Z',NULL,0)");
 assert.equal(call('PUT',endpoint,owner,map).status,409);db.exec("UPDATE shifts SET closed_at='2026-12-25T21:00:00Z' WHERE id='open'");
 activate(call);
 const req=reqNew(call);assert.equal(call('PUT',endpoint,owner,{sourceItemId:'coke-offer',expectedVersion:1,active:false}).status,409);
 assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'coke-stock',quantity:1,unit:'purchase',expectedProcurementVersion:1}]}).status,200);db.prepare("UPDATE stock_requisitions SET status='submitted' WHERE id=?").run(req);assert.equal(call('PUT',endpoint,owner,{sourceItemId:'coke-offer',expectedVersion:1,active:false}).status,409);
 db.prepare("UPDATE stock_requisitions SET status='cancelled' WHERE id=?").run(req);const retired=call('PUT',endpoint,owner,{sourceItemId:'coke-offer',expectedVersion:1,active:false});
 assert.equal(retired.status,200,JSON.stringify(retired));assert.equal(retired.body.link.version,2);assert.equal(retired.body.link.active,0);
 assert.equal(call('GET','/items',staff).body.items.find(x=>x.id==='coke-offer').requisition_available,true);
}));
test('real request/save/reload, supplier output and mapped partial receiving use immutable canonical units; no automatic COGS change',()=>fixture((db,call)=>{
 activate(call);
 const recipe=db.prepare('SELECT * FROM food_recipes WHERE id=?').get('recipe'),before=costRecipe(db,recipe).cost_per_serve_minor;
 assert.equal(before,1400);
 const req=reqNew(call);
 assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'coke-offer',quantity:1,unit:'purchase'}]}).status,409);
 assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'coke-stock',quantity:1.5,unit:'purchase',expectedProcurementVersion:1}]}).status,400);
 const reqInput=qty=>({items:[{itemId:'coke-stock',quantity:qty,unit:'purchase',expectedProcurementVersion:1}]});
 assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'coke-stock',quantity:2,unit:'purchase',expectedProcurementVersion:0}]}).status,409);assert.equal(call('PUT','/requisitions/'+req+'/items',staff,reqInput(2)).status,200);
 let detail=call('GET','/requisitions/'+req,staff).body.items[0];
 assert.equal(detail.requested_base,12);assert.equal(detail.requested_packs,2);assert.equal(detail.supplier_sku,'946082');assert.equal(detail.pack_quantity,6);assert.equal(detail.each_quantity,325);assert.equal(detail.pack_factor,6);assert.equal(detail.pack_cost_minor,8100);assert(!Object.hasOwn(detail.stock_procurement,'evidence'));assert(!Object.hasOwn(detail.stock_procurement.inventory_terms,'pack_cost_minor'));
 // Current offer edited by owner after the saved draft: no repack, old supplier copy stays pinned.
 db.prepare('UPDATE food_ingredients SET pack_quantity=12,pack_cost_minor=16100 WHERE id=?').run('coke-offer');
 assert.equal(call('GET','/items',staff).body.items.find(r=>r.id==='coke-stock').requisition_link_needs_review,true);
 assert.equal(call('PUT','/requisitions/'+req+'/items',staff,reqInput(1)).status,200);
 detail=call('GET','/requisitions/'+req,staff).body.items[0];assert.equal(detail.requested_base,6);assert.equal(detail.pack_cost_minor,8100);assert.equal(detail.pack_quantity,6);
 assert.equal(call('POST','/requisitions/'+req+'/submit',staff).status,200);
 const body={requisitionId:req,idempotencyKey:'purchase-1',lines:[{itemId:'coke-stock',quantity:1,unit:'purchase',totalPriceMinor:9000}]};
 assert.equal(call('POST','/purchases',owner,{...body,lines:[{...body.lines[0],supplierId:'other'}]}).status,409);
 const purchase=call('POST','/purchases',owner,body);assert.equal(purchase.status,201,JSON.stringify(purchase));assert.equal(call('POST','/purchases',owner,body).status,200);
 const purchaseId=purchase.body.purchase.id, l=call('GET','/purchases/'+purchaseId,owner).body.lines[0];
 assert.equal(l.purchased_base,6);assert.equal(l.received_pack.pack_factor,6);assert.equal(l.received_pack.inventory_base_unit,'each');
 const recv=call('GET','/purchases/'+purchaseId,staff).body.lines[0];assert(!Object.hasOwn(recv,'total_price_minor'));assert.equal(recv.received_pack.pack_factor,6);
 // Archived canonical item still receives against saved immutable historical terms.
 db.prepare('UPDATE food_ingredients SET active=0 WHERE id=?').run('coke-stock');
 const receipt={idempotencyKey:'receipt-1',lineId:l.id,usableQuantity:3,rejectedQuantity:0,unit:'each'};
 assert.equal(call('POST','/purchases/'+purchaseId+'/receive',staff,receipt).status,201);
 assert.equal(call('POST','/purchases/'+purchaseId+'/receive',staff,receipt).status,200);
 const second={...receipt,idempotencyKey:'receipt-2',usableQuantity:0.5,unit:'purchase'};
 assert.equal(call('POST','/purchases/'+purchaseId+'/receive',staff,second).status,201);
 const finished=call('GET','/purchases/'+purchaseId,owner);assert.equal(finished.body.purchase.status,'completed');assert.equal(finished.body.lines[0].received_base,6);
 const m=db.prepare("SELECT item_id,SUM(quantity_base) n,COUNT(*) count FROM stock_movements GROUP BY item_id").all();
 assert.equal(m.length,1);assert.equal(m[0].item_id,'coke-stock');assert.equal(m[0].n,6);assert.equal(m[0].count,2);
 assert.equal(costRecipe(db,recipe).cost_per_serve_minor,before);assert.equal(db.prepare('SELECT pack_cost_minor FROM food_ingredients WHERE id=?').get('coke-stock').pack_cost_minor,8400);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM purchasing_price_history').get().n,0);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_purchase_line_terms').get().n,1);
 assert.equal(call('GET','/requisitions/'+req,staff).body.items[0].pack_cost_minor,8100);
}));
test('new direct mapped purchase and generated replenishment use supplier pack; stale/chained/ambiguous links denied',()=>fixture((db,call)=>{
 activate(call);
 const f={sourceItemId:'fries-offer',inventoryItemId:'fries-stock',kind:'offer',conversion:'same-base',reviewed:true,evidence:'Verified same cut and gram stock',expectedVersion:0};
 assert.equal(call('PUT','/procurement-links/fries-offer',owner,f).status,200);
 assert.equal(call('PUT','/procurement-links/fries-offer2',owner,{...f,sourceItemId:'fries-offer2'}).status,409);
 assert.equal(call('PUT','/procurement-links/fries-stock',owner,{...f,sourceItemId:'fries-stock',inventoryItemId:'bun-stock',kind:'requisition_alias'}).status,409);
 assert.equal(call('PATCH','/items/coke-offer/nightly',owner,{countEnabled:true,countUnit:'each',countPlaceholder:''}).status,409);
 const policy=call('PUT','/items/coke-stock',owner,{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'each',par:13});
 assert.equal(policy.status,200,JSON.stringify(policy));
 const count=call('POST','/counts',staff,{shiftId:'closed'});assert.equal(count.status,201,JSON.stringify(count));
 const cid=count.body.id;assert.equal(count.body.requiredItems[0].id,'coke-stock');
 assert.equal(call('PUT','/counts/'+cid+'/entries',staff,{expectedRevision:0,entries:[{itemId:'coke-stock',quantity:2}]}).status,200);
 assert.equal(call('POST','/counts/'+cid+'/submit',staff).status,200);
 const req=call('POST','/requisitions',staff,{shiftId:'closed',countId:cid,idempotencyKey:'auto-1'});assert.equal(req.status,201,JSON.stringify(req));
 const lines=call('GET','/requisitions/'+req.body.id,staff).body.items;assert.equal(lines.length,1);assert.equal(lines[0].requested_packs,2);assert.equal(lines[0].requested_base,12);
 // Direct purchases also use canonical inventory quantities, hidden sources rejected.
 assert.equal(call('POST','/purchases',owner,{idempotencyKey:'direct-bad',lines:[{itemId:'fries-offer',quantity:1,unit:'purchase',totalPriceMinor:9900}]}).status,409);
 const purchase=call('POST','/purchases',owner,{idempotencyKey:'direct',lines:[{itemId:'fries-stock',quantity:1,unit:'purchase',totalPriceMinor:9900,expectedProcurementVersion:1}]});
 assert.equal(purchase.status,201,JSON.stringify(purchase));const line=call('GET','/purchases/'+purchase.body.purchase.id,owner).body.lines[0];assert.equal(line.purchased_base,2000);assert.equal(line.received_pack.supplier_sku,'142919');
}));
test('recipe-only alias hides new purchasing choice, preserves recipe cost, count policy and history',()=>fixture((db,call)=>{
 const alias={sourceItemId:'bun-recipe',inventoryItemId:'bun-stock',kind:'requisition_alias',conversion:'same-base',reviewed:true,evidence:'Verified same physical bakery bun',expectedVersion:0};
 const policy=call('PUT','/items/bun-stock',owner,{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'each',par:20});
 assert.equal(policy.status,200);
 assert.equal(call('PUT','/procurement-links/bun-recipe',owner,{...alias,kind:'offer'}).status,409,'recipe-linked supplier source rejected');
 const before=dbAll(db,'food_ingredients'),refs=dbAll(db,'recipe_cost_lines'),countPolicy=dbAll(db,'stock_item_policies');
 assert.equal(call('PUT','/procurement-links/bun-recipe',owner,alias).status,200);
 const items=call('GET','/items',staff).body.items;
 assert.equal(items.find(x=>x.id==='bun-recipe').requisition_available,false);assert.equal(items.find(x=>x.id==='bun-stock').requisition_available,true);assert.equal(items.find(x=>x.id==='bun-stock').count_enabled,1);
 assert.equal(dbAll(db,'food_ingredients'),before);assert.equal(dbAll(db,'recipe_cost_lines'),refs);assert.equal(dbAll(db,'stock_item_policies'),countPolicy);
 const req=reqNew(call);assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'bun-recipe',quantity:1,unit:'purchase'}]}).status,409);
 assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'bun-stock',quantity:1,unit:'purchase'}]}).status,200);
}));
test('unmapped normal stock price-update and receipt flow unchanged, no mapped terms inserted',()=>fixture((db,call)=>{
 const req=reqNew(call);assert.equal(call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'milk',quantity:2,unit:'purchase'}]}).status,200);
 assert.equal(call('POST','/requisitions/'+req+'/submit',staff).status,200);
 const purchase=call('POST','/purchases',owner,{requisitionId:req,idempotencyKey:'milk-buy',lines:[{itemId:'milk',quantity:2,unit:'purchase',totalPriceMinor:18000}]});
 assert.equal(purchase.status,201,JSON.stringify(purchase));const id=purchase.body.purchase.id,line=call('GET','/purchases/'+id,owner).body.lines[0];
 assert.equal(line.purchased_base,2000);assert.equal(line.received_pack,undefined);
 assert.equal(call('POST','/purchases/'+id+'/receive',staff,{lineId:line.id,idempotencyKey:'milk-receive',usableQuantity:2,unit:'L',rejectedQuantity:0}).status,201);
 assert.equal(db.prepare('SELECT pack_cost_minor FROM food_ingredients WHERE id=?').get('milk').pack_cost_minor,9000);assert.equal(db.prepare('SELECT COUNT(*) n FROM purchasing_price_history').get().n,1);assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_purchase_line_terms').get().n,0);
}));

test('mapped supplier offer cannot be linked to a new recipe or modifier; canonical costing remains available',()=>fixture((db,call)=>{
 activate(call);
 const request=(handler,path,method,b={})=>{let out;handler(new URL('https://fixture.invalid'+path),method,{writeHead(status){out={status}},end(data){out.body=JSON.parse(data)}},db,owner,b);return out};
 const items=request(handlePurchasing,'/purchasing/items','GET').body.items;
 assert.equal(items.find(i=>i.id==='coke-offer').procurement_offer_only,true);assert(!items.find(i=>i.id==='coke-stock').procurement_offer_only);
 const payload={name:'New cola',yieldQuantity:1,lines:[{itemId:'coke-offer',lineType:'ingredient',quantity:325,unitUsed:'ml'}]};
 assert.equal(request(handleRecipeCosting,'/recipe-costing','POST',payload).status,409);
 assert.equal(request(handleRecipeCosting,'/recipe-costing','POST',{...payload,lines:[{itemId:'coke-stock',lineType:'ingredient',quantity:1,unitUsed:'each'}]}).status,201);
 db.exec("INSERT INTO modifier_options VALUES('m','Modifier',1)");
 assert.equal(request(handleFoodModel,'/food-model/modifier-costs','POST',{optionId:'m',ingredientId:'coke-offer',quantity:325}).status,409);
 assert.equal(request(handleFoodModel,'/food-model/modifier-costs','POST',{optionId:'m',ingredientId:'coke-stock',quantity:1}).status,200);
 assert(!db.prepare('SELECT 1 FROM recipe_cost_lines WHERE item_id=?').get('coke-offer'));
 assert(!db.prepare('SELECT 1 FROM food_modifier_ingredients WHERE ingredient_id=?').get('coke-offer'));
}));

test('PAR eligibility is independent from manual requisitions and mapped offers',()=>fixture((db,call)=>{
 assert.equal(call('PUT','/items/coke-stock',owner,{countEnabled:false,countUnit:'each',requisitionEnabled:false,frequency:'weekly',par:10,tolerance:2,storage:''}).status,200);
 assert.equal(call('PUT','/items/milk',owner,{countEnabled:false,countUnit:'ml',requisitionEnabled:false,frequency:'weekly',par:10,tolerance:2,storage:''}).status,200);
 activate(call);
 const items=call('GET','/items',staff).body.items;
 for(const id of ['coke-stock','milk'])assert.equal(items.find(i=>i.id===id).requisition_available,true);
 const req=reqNew(call);
 const result=call('PUT','/requisitions/'+req+'/items',staff,{items:[{itemId:'coke-stock',quantity:1,unit:'purchase',expectedProcurementVersion:1},{itemId:'milk',quantity:1,unit:'purchase'}]});
 assert.equal(result.status,200,JSON.stringify(result));
}));

test('unarmed or differently scoped release cannot create/edit links; existing mapped reads and safe disable survive',()=>fixture((db,call)=>{
 delete process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;
 assert.equal(call('GET','/procurement-links').body.activationAllowed,false);
 assert.equal(call('PUT',endpoint,owner,map).status,409);
 assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_procurement_links').get().n,0);
 process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=JSON.stringify([tenant,'other-location']);
 assert.equal(call('PUT',endpoint,owner,map).status,409);
 process.env.V5_PROCUREMENT_ACTIVATION_SCOPE=JSON.stringify([tenant,location]);
 assert.equal(call('GET','/procurement-links').body.activationAllowed,true);
 activate(call);
 delete process.env.V5_PROCUREMENT_ACTIVATION_SCOPE;
 assert.equal(call('GET','/items',staff).body.items.find(i=>i.id==='coke-stock').requisition_offer.version,1);
 assert.equal(call('PUT',endpoint,owner,{...map,expectedVersion:1}).status,409);
 assert.equal(call('PUT',endpoint,owner,{sourceItemId:'coke-offer',expectedVersion:1,active:false}).status,200);
}));
