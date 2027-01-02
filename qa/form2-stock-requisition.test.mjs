import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel} from '../food-model.mjs';
import {migratePurchasing,handlePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting,handleRecipeCosting} from '../recipe-costing.mjs';
import {migrateStockControl,handleStockControl} from '../stock-control.mjs';

function makeDb(){
 const db=new DatabaseSync(':memory:');
 db.exec(`
  CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,price INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT NOT NULL,closed_at TEXT,tenant_id TEXT,location_id TEXT);
  CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,status TEXT,created_at TEXT);
  CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,product_id TEXT,quantity INTEGER);
  CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,unit_cost_minor INTEGER,components_json TEXT);
  CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT);
  CREATE TABLE food_modifier_ingredients(option_id TEXT,ingredient_id TEXT,quantity REAL,PRIMARY KEY(option_id,ingredient_id));
 `);
 migrateFoodModel(db);
 db.exec('ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT');
 migratePurchasing(db);
 migrateRecipeCosting(db);
 migrateStockControl(db);
 return db;
}

function call(handler,db,user,path,method='GET',body={}){
 let status=0,payload='';
 const res={writeHead(s){status=s},end(d){payload=d}};
 const handled=handler(new URL('http://localhost/v5/api'+path),method,res,db,user,body);
 assert.ok(status>0,'route should respond: '+method+' '+path);
 return {status,data:payload?JSON.parse(payload):null};
}

const ownerA={id:'owner-a',role:'Owner',tenantId:'tenant-a',device:{locationId:'loc-a'}};
const staffA={
 id:'staff-a',role:'Cashier',tenantId:'tenant-a',device:{locationId:'loc-a'},
 permissions:new Set(['operations.stock.count','operations.stock.requisition'])
};
const ownerB={id:'owner-b',role:'Owner',tenantId:'tenant-b',device:{locationId:'loc-b'}};

function categoryId(db,name){
 return db.prepare('SELECT id FROM purchasing_categories WHERE name=?').get(name).id;
}

test('AC1: every purchasing item has independent show_on_requisition and stock_count_eligible controls',()=>{
 const db=makeDb();
 const catId=categoryId(db,'Frozen Food');
 const created=call(handlePurchasing,db,ownerA,'/purchasing/items','POST',{
  name:'Shoestring Fries',packQuantity:2,packUnit:'kg',purchaseCost:'180.00',categoryId:catId,
  showOnRequisition:true,stockCountEligible:false
 });
 assert.equal(created.status,201);
 assert.equal(created.data.item.show_on_requisition,1);
 assert.equal(created.data.item.stock_count_eligible,0);

 // Toggle stockCountEligible independently ON without changing show_on_requisition
 const p1=call(handlePurchasing,db,ownerA,'/purchasing/items/'+created.data.item.id,'PATCH',{stockCountEligible:true});
 assert.equal(p1.status,200);
 assert.equal(p1.data.item.show_on_requisition,1);
 assert.equal(p1.data.item.stock_count_eligible,1);

 // Toggle showOnRequisition OFF without changing stock_count_eligible
 const p2=call(handlePurchasing,db,ownerA,'/purchasing/items/'+created.data.item.id,'PATCH',{showOnRequisition:false});
 assert.equal(p2.status,200);
 assert.equal(p2.data.item.show_on_requisition,0);
 assert.equal(p2.data.item.stock_count_eligible,1);

 // Toggle both OFF
 const p3=call(handlePurchasing,db,ownerA,'/purchasing/items/'+created.data.item.id,'PATCH',{showOnRequisition:false,stockCountEligible:false});
 assert.equal(p3.status,200);
 assert.equal(p3.data.item.show_on_requisition,0);
 assert.equal(p3.data.item.stock_count_eligible,0);

 // Invalid non-boolean rejected with 400
 const bad=call(handlePurchasing,db,ownerA,'/purchasing/items/'+created.data.item.id,'PATCH',{showOnRequisition:'yes'});
 assert.equal(bad.status,400);
});

test('AC2 & AC3: Form 2 respects independent controls, per-shift count subset, requisition >0, and hides expected/variance from staff',()=>{
 const db=makeDb();
 const fresh=categoryId(db,'Fresh Food');
 const frozen=categoryId(db,'Frozen Food');
 const packaging=categoryId(db,'Packaging');
 const kitchen=categoryId(db,'Kitchen Supplies');

 // Seed supplier
 const sup=call(handlePurchasing,db,ownerA,'/purchasing/suppliers','POST',{name:'Makro Phuket'});
 assert.equal(sup.status,200);

 // Create 4 items covering all 4 combinations of the two independent controls
 const both=call(handlePurchasing,db,ownerA,'/purchasing/items','POST',{
  name:'Fries',supplierId:sup.data.record.id,packQuantity:2,packUnit:'kg',purchaseCost:'180.00',categoryId:frozen,
  showOnRequisition:true,stockCountEligible:true
 }).data.item;
 const countOnly=call(handlePurchasing,db,ownerA,'/purchasing/items','POST',{
  name:'House Sauce Batch',packQuantity:1,packUnit:'L',purchaseCost:'90.00',categoryId:fresh,
  showOnRequisition:false,stockCountEligible:true
 }).data.item;
 const reqOnly=call(handlePurchasing,db,ownerA,'/purchasing/items','POST',{
  name:'Burger Boxes',supplierId:sup.data.record.id,packQuantity:100,packUnit:'each',purchaseCost:'250.00',categoryId:packaging,
  showOnRequisition:true,stockCountEligible:false
 }).data.item;
 const neither=call(handlePurchasing,db,ownerA,'/purchasing/items','POST',{
  name:'Spare Mop Head',packQuantity:1,packUnit:'each',purchaseCost:'60.00',categoryId:kitchen,
  showOnRequisition:false,stockCountEligible:false
 }).data.item;

 // Configure stock settings and PAR levels (PAR must stay hidden from staff)
 db.prepare("INSERT INTO shifts(id,opened_at,tenant_id,location_id) VALUES('shift-1','2027-01-02T09:00:00Z','tenant-a','loc-a'),('shift-2','2027-01-03T09:00:00Z','tenant-a','loc-a')").run();
 const setRes=call(handleStockControl,db,ownerA,'/stock-control/settings','PUT',{
  model:'smart',salesEnabled:true,cleaningEnabled:false,countsEnabled:true,requisitionsEnabled:true,
  approvalRequired:false,receivingRequired:false,timezone:'Asia/Bangkok'
 });
 assert.equal(setRes.status,200);
 call(handleStockControl,db,ownerA,'/stock-control/items/'+both.id,'PUT',{
  countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'kg',par:10,minimum:4,tolerance:0.5,sortOrder:1,storage:'Freezer'
 });

 // Staff GET /stock-control/items sees both control flags, NEVER par_base/min_base/tolerance_base
 const staffItems=call(handleStockControl,db,staffA,'/stock-control/items?shiftId=shift-1','GET');
 assert.equal(staffItems.status,200);
 const byId=new Map(staffItems.data.items.map(r=>[r.id,r]));
 assert.equal(byId.get(both.id).show_on_requisition,1);
 assert.equal(byId.get(both.id).stock_count_eligible,1);
 assert.equal(byId.get(countOnly.id).show_on_requisition,0);
 assert.equal(byId.get(countOnly.id).stock_count_eligible,1);
 assert.equal(byId.get(reqOnly.id).show_on_requisition,1);
 assert.equal(byId.get(reqOnly.id).stock_count_eligible,0);
 assert.equal(byId.get(neither.id).show_on_requisition,0);
 assert.equal(byId.get(neither.id).stock_count_eligible,0);
 for(const row of staffItems.data.items){
  assert.equal(Object.hasOwn(row,'par_base'),false,'staff must not receive par_base');
  assert.equal(Object.hasOwn(row,'min_base'),false,'staff must not receive min_base');
  assert.equal(Object.hasOwn(row,'tolerance_base'),false,'staff must not receive tolerance_base');
 }

 // Shift 1: staff tries to count reqOnly (stock_count_eligible=0) -> 409
 const badCount=call(handleStockControl,db,staffA,'/stock-control/counts','POST',{shiftId:'shift-1',itemIds:[reqOnly.id]});
 assert.equal(badCount.status,409);

 // Shift 1: staff selects subset [both, countOnly] (note: countOnly has show_on_requisition=0, still countable!)
 const c1=call(handleStockControl,db,staffA,'/stock-control/counts','POST',{shiftId:'shift-1',itemIds:[both.id,countOnly.id]});
 assert.equal(c1.status,201);
 assert.deepEqual(c1.data.requiredItems.map(r=>r.id),[both.id,countOnly.id]);

 // Save and submit count for Shift 1
 const e1=call(handleStockControl,db,staffA,'/stock-control/counts/'+c1.data.id+'/entries','PUT',{
  expectedRevision:0,
  entries:[{itemId:both.id,quantity:6},{itemId:countOnly.id,quantity:2}]
 });
 assert.equal(e1.status,200);
 const sub1=call(handleStockControl,db,staffA,'/stock-control/counts/'+c1.data.id+'/submit','POST',{mode:'manual'});
 assert.equal(sub1.status,200);

 // Shift 2: staff chooses a DIFFERENT subset [countOnly] (skips Fries today!)
 const c2=call(handleStockControl,db,staffA,'/stock-control/counts','POST',{shiftId:'shift-2',itemIds:[countOnly.id]});
 assert.equal(c2.status,201);
 assert.deepEqual(c2.data.requiredItems.map(r=>r.id),[countOnly.id]);

 // Verify count detail has no expected/variance values for staff
 const detail1=call(handleStockControl,db,staffA,'/stock-control/counts/'+c1.data.id+'?shiftId=shift-1','GET');
 assert.equal(detail1.status,200);
 assert.equal(detail1.data.entries.length,2);
 for(const entry of detail1.data.entries){
  assert.equal(Object.hasOwn(entry,'expected_base'),false);
  assert.equal(Object.hasOwn(entry,'variance_base'),false);
 }

 // Variance: staff gets 403, Owner gets 200 with variance data
 const staffVar=call(handleStockControl,db,staffA,'/stock-control/variance/'+c1.data.id,'GET');
 assert.equal(staffVar.status,403);
 const ownerVar=call(handleStockControl,db,ownerA,'/stock-control/variance/'+c1.data.id,'GET');
 assert.equal(ownerVar.status,200);
 assert.equal(ownerVar.data.variance.length,2);
 assert.equal(ownerVar.data.variance.some(v=>v.itemId===both.id),true);

 // Requisition for Shift 1: create draft
 const r1=call(handleStockControl,db,staffA,'/stock-control/requisitions','POST',{shiftId:'shift-1',countId:c1.data.id,mode:'manual'});
 assert.equal(r1.status,201);

 // Attempting to request countOnly (show_on_requisition=0) -> 409
 const badReq=call(handleStockControl,db,staffA,'/stock-control/requisitions/'+r1.data.id+'/items','PUT',{
  items:[{itemId:countOnly.id,quantity:2,unit:'purchase'}]
 });
 assert.equal(badReq.status,409);

 // Requesting both + reqOnly (even though reqOnly has stock_count_eligible=0) -> 200!
 const okReq=call(handleStockControl,db,staffA,'/stock-control/requisitions/'+r1.data.id+'/items','PUT',{
  items:[
   {itemId:both.id,quantity:3,unit:'purchase'},
   {itemId:reqOnly.id,quantity:2,unit:'purchase'}
  ]
 });
 assert.equal(okReq.status,200);
 const subReq=call(handleStockControl,db,staffA,'/stock-control/requisitions/'+r1.data.id+'/submit','POST',{});
 assert.equal(subReq.status,200);

 // Verify item IDs and links preserved in DB, and staff GET hides suggested_base
 const staffReqDetail=call(handleStockControl,db,staffA,'/stock-control/requisitions/'+r1.data.id,'GET');
 assert.equal(staffReqDetail.status,200);
 assert.equal(staffReqDetail.data.items.length,2);
 for(const row of staffReqDetail.data.items){
  assert.equal(Object.hasOwn(row,'suggested_base'),false,'staff must not receive suggested_base');
 }
 const reqItemIds=new Set(staffReqDetail.data.items.map(r=>r.item_id));
 assert.equal(reqItemIds.has(both.id),true);
 assert.equal(reqItemIds.has(reqOnly.id),true);

 // Even if owner later disables show_on_requisition on reqOnly, submitted requisition history stays intact
 call(handlePurchasing,db,ownerA,'/purchasing/items/'+reqOnly.id,'PATCH',{showOnRequisition:false});
 const histReq=call(handleStockControl,db,ownerA,'/stock-control/requisitions/'+r1.data.id,'GET');
 assert.equal(histReq.status,200);
 assert.equal(histReq.data.items.length,2);
 assert.equal(histReq.data.items.find(r=>r.item_id===reqOnly.id).supplier,'Makro Phuket');
});

test('AC4: recipe ingredients remain separate and never auto-create purchasing items',()=>{
 const db=makeDb();
 const beforeCount=db.prepare('SELECT COUNT(*) c FROM food_ingredients').get().c;

 // Create a standalone recipe ingredient in recipe_ingredient_library
 const ing=call(handleRecipeCosting,db,ownerA,'/recipe-costing/ingredients','POST',{
  name:'House Pickled Jalapenos',packQuantity:1,packUnit:'kg',packCostMinor:12000
 });
 assert.equal(ing.status,201);
 assert.equal(ing.data.ingredient.name,'House Pickled Jalapenos');
 assert.equal(db.prepare('SELECT COUNT(*) c FROM food_ingredients').get().c,beforeCount,'standalone recipe ingredient must not create a purchasing item');

 // Create a recipe using manual costing ingredients
 const rec=call(handleRecipeCosting,db,ownerA,'/recipe-costing','POST',{
  name:'Spicy Smash Burger',yieldQuantity:1,
  lines:[{
   manual:true,lineType:'ingredient',manualName:'Secret Smash Sauce',
   quantity:30,unitUsed:'g',manualPackQuantity:1,manualPackUnit:'kg',manualPackCostMinor:15000
  }]
 });
 assert.equal(rec.status,201);
 assert.equal(rec.data.recipe.total_cost_minor,450);
 assert.equal(db.prepare('SELECT COUNT(*) c FROM food_ingredients').get().c,beforeCount,'creating a recipe with ingredients must not create purchasing items');

 // Verify ingredient appears in recipe_ingredient_library for tenant A, NOT tenant B
 const listA=call(handleRecipeCosting,db,ownerA,'/recipe-costing/ingredients','GET');
 assert.equal(listA.status,200);
 assert.equal(listA.data.ingredients.length,2);
 const listB=call(handleRecipeCosting,db,ownerB,'/recipe-costing/ingredients','GET');
 assert.equal(listB.status,200);
 assert.equal(listB.data.ingredients.length,0);
});

test('AC5 & tenant isolation: tenant A cannot see or submit against tenant B items; migration preserves legacy data and daily-form visibility',()=>{
 const db=makeDb();
 const fresh=categoryId(db,'Fresh Food');
 // Seed Tenant A item and Tenant B item directly with tenant_id
 db.prepare("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,category_id,tenant_id,active,show_on_requisition,stock_count_eligible) VALUES('item-a','Tenant A Beef','g',1,'kg',30000,'2027-01-01',?,'tenant-a',1,1,1),('item-b','Tenant B Beef','g',1,'kg',32000,'2027-01-01',?,'tenant-b',1,1,1)").run(fresh,fresh);
 db.prepare("INSERT INTO shifts(id,opened_at,tenant_id,location_id) VALUES('shift-a','2027-01-02T09:00:00Z','tenant-a','loc-a')").run();

 // Staff A GET /stock-control/items sees ONLY Tenant A item
 const listA=call(handleStockControl,db,staffA,'/stock-control/items?shiftId=shift-a','GET');
 assert.equal(listA.status,200);
 assert.deepEqual(listA.data.items.map(r=>r.id),['item-a']);

 // Staff A cannot include Tenant B item in a count
 const badCount=call(handleStockControl,db,staffA,'/stock-control/counts','POST',{shiftId:'shift-a',itemIds:['item-b']});
 assert.equal(badCount.status,409);

 // Staff A cannot submit a requisition with Tenant B item
 const reqA=call(handleStockControl,db,staffA,'/stock-control/requisitions','POST',{shiftId:'shift-a',mode:'manual'});
 assert.equal(reqA.status,201);
 const badReqItem=call(handleStockControl,db,staffA,'/stock-control/requisitions/'+reqA.data.id+'/items','PUT',{
  items:[{itemId:'item-b',quantity:1,unit:'purchase'}]
 });
 assert.equal(badReqItem.status,404);

 // Legacy DB migration with pre-cb464262 categories + prior daily_form_visibility_revisions + existing counts/requisitions
 const legacyDb=new DatabaseSync(':memory:');
 legacyDb.exec(`
  CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,price INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT NOT NULL,closed_at TEXT,tenant_id TEXT,location_id TEXT);
 `);
 migrateFoodModel(legacyDb);
 legacyDb.exec(`
  CREATE TABLE purchasing_suppliers(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,contact_name TEXT NOT NULL DEFAULT '',email TEXT NOT NULL DEFAULT '',phone TEXT NOT NULL DEFAULT '',website TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE purchasing_categories(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,active INTEGER NOT NULL DEFAULT 1,recipe_eligible INTEGER NOT NULL DEFAULT 1,tenant_id TEXT);
  ALTER TABLE food_ingredients ADD COLUMN category_id TEXT;
  ALTER TABLE food_ingredients ADD COLUMN supplier_id TEXT;
  ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT;
  ALTER TABLE food_ingredients ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
 `);
 legacyDb.prepare("INSERT INTO purchasing_suppliers(id,name) VALUES('sup-1','Legacy Supplier')").run();
 legacyDb.prepare("INSERT INTO purchasing_categories(id,name,active,recipe_eligible) VALUES('old-cat-meat','Meat',1,1),('old-cat-clean','Cleaning',1,0)").run();
 legacyDb.prepare("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,category_id,supplier_id,tenant_id,active) VALUES('leg-beef','Legacy Beef','g',5,'kg',125000,'2026-12-01','old-cat-meat','sup-1','tenant-a',1)").run();
 legacyDb.prepare("INSERT INTO shifts(id,opened_at,tenant_id,location_id) VALUES('leg-shift','2027-01-02T09:00:00Z','tenant-a','loc-a')").run();
 migrateStockControl(legacyDb);
 const prevT=process.env.PLATFORM_TENANT_ID,prevL=process.env.PLATFORM_LOCATION_ID,prevS=process.env.V5_DAILY_FORM_VISIBILITY_SCOPE;
 process.env.PLATFORM_TENANT_ID='tenant-a';process.env.PLATFORM_LOCATION_ID='loc-a';process.env.V5_DAILY_FORM_VISIBILITY_SCOPE='tenant-a/loc-a';
 try{
  const ownerWithPerms={id:'owner-a',role:'Owner',tenantId:'tenant-a',onboardingLocationId:'loc-a',permissions:new Set(['operations.stock.configure','operations.stock.count','operations.stock.requisition','operations.stock.variance','operations.purchasing'])};
  call(handleStockControl,legacyDb,ownerWithPerms,'/stock-control/settings','PUT',{
   model:'smart',salesEnabled:true,cleaningEnabled:false,countsEnabled:true,requisitionsEnabled:true,
   approvalRequired:false,receivingRequired:false,timezone:'Asia/Bangkok'
  });
  // Save a real pre-cb464262 daily_form_visibility revision referencing the old category ID
  const preVis=call(handleStockControl,legacyDb,ownerWithPerms,'/stock-control/daily-form-visibility','PUT',{
   expectedRevision:0,kind:'category',id:'old-cat-meat',visible:true
  });
  assert.equal(preVis.status,200);

  // Now run migratePurchasing (which runs migrateCanonicalPurchasingCategories and deletes old-cat-meat)
  migratePurchasing(legacyDb);
  const migrated=legacyDb.prepare("SELECT * FROM food_ingredients WHERE id='leg-beef'").get();
  assert.equal(migrated.id,'leg-beef');
  assert.equal(migrated.supplier_id,'sup-1');
  assert.equal(migrated.pack_cost_minor,125000);
  assert.equal(migrated.pack_quantity,5);
  assert.equal(migrated.pack_unit,'kg');
  assert.equal(migrated.show_on_requisition,1);
  assert.equal(migrated.stock_count_eligible,1);

  // Daily-form visibility endpoint must NOT crash after old category rows were deleted
  const vis=call(handleStockControl,legacyDb,ownerWithPerms,'/stock-control/daily-form-visibility','GET');
  assert.equal(vis.status,200);
  assert.equal(vis.data.membershipChanged,true);
  assert.equal(vis.data.items.some(i=>i.itemId==='leg-beef'&&i.effectiveVisible===true),true);
 }finally{
  if(prevT===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=prevT;
  if(prevL===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=prevL;
  if(prevS===undefined)delete process.env.V5_DAILY_FORM_VISIBILITY_SCOPE;else process.env.V5_DAILY_FORM_VISIBILITY_SCOPE=prevS;
 }
});

function withoutPlatformTenant(fn){
 const previous=process.env.PLATFORM_TENANT_ID;
 delete process.env.PLATFORM_TENANT_ID;
 try{return fn()}finally{if(previous===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=previous}
}

function sharedCatalogue(){
 const db=makeDb(),fresh=categoryId(db,'Fresh Food');
 db.prepare("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,category_id,tenant_id,active,show_on_requisition,stock_count_eligible) VALUES('shared-a','Tenant A Fries','g',1,'kg',18000,'2027-01-01',?,'tenant-a',1,1,1),('shared-b','Tenant B Fries','g',1,'kg',19000,'2027-01-01',?,'tenant-b',1,1,1),('shared-legacy','Legacy Fries','g',1,'kg',20000,'2027-01-01',?,NULL,1,1,1)").run(fresh,fresh,fresh);
 return db;
}

test('shared catalogue: each tenant can toggle the Form 2 controls on its own items',()=>withoutPlatformTenant(()=>{
 const db=sharedCatalogue();
 try{
  const row=id=>({...db.prepare('SELECT * FROM food_ingredients WHERE id=?').get(id)});
  const beforeA=row('shared-a'),beforeB=row('shared-b');
  const a=call(handlePurchasing,db,ownerA,'/purchasing/items/shared-a','PATCH',{showOnRequisition:false});
  assert.equal(a.status,200);
  assert.equal(a.data.item.id,'shared-a');
  assert.equal(a.data.item.show_on_requisition,0);
  assert.equal(a.data.item.stock_count_eligible,1);
  assert.equal(a.data.item.category,'Fresh Food');
  assert.deepEqual(row('shared-b'),beforeB);

  const a2=call(handlePurchasing,db,ownerA,'/purchasing/items/shared-a','PATCH',{stock_count_eligible:false});
  assert.equal(a2.status,200);
  assert.equal(row('shared-a').show_on_requisition,0);
  assert.equal(row('shared-a').stock_count_eligible,0);
  for(const key of Object.keys(beforeA))if(!['show_on_requisition','stock_count_eligible','updated_at'].includes(key))assert.deepEqual(row('shared-a')[key],beforeA[key]);

  const b=call(handlePurchasing,db,ownerB,'/purchasing/items/shared-b','PATCH',{showOnRequisition:false,stockCountEligible:false});
  assert.equal(b.status,200);
  assert.equal(row('shared-b').show_on_requisition,0);
  assert.equal(row('shared-b').stock_count_eligible,0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM food_model_audit WHERE action='controls_updated'").get().n,3);
 }finally{db.close()}
}));

test('shared catalogue: cross-tenant control toggles and unscoped purchasing access are denied',()=>withoutPlatformTenant(()=>{
 const db=sharedCatalogue();
 try{
  const snapshot=()=>JSON.stringify({
   items:db.prepare('SELECT * FROM food_ingredients ORDER BY id').all(),
   audit:db.prepare('SELECT * FROM food_model_audit ORDER BY 1').all()
  });
  const missing=call(handlePurchasing,db,ownerA,'/purchasing/items/does-not-exist','PATCH',{showOnRequisition:false});
  assert.equal(missing.status,404);
  const before=snapshot();
  for(const [user,id] of [[ownerA,'shared-b'],[ownerB,'shared-a'],[ownerA,'shared-legacy'],[ownerB,'shared-legacy']]){
   for(const body of [{showOnRequisition:false},{stockCountEligible:false},{show_on_requisition:false,stock_count_eligible:false},{showOnRequisition:true}]){
    const denied=call(handlePurchasing,db,user,'/purchasing/items/'+id,'PATCH',body);
    assert.equal(denied.status,404);
    assert.deepEqual(denied.data,missing.data);
   }
  }
  assert.equal(call(handlePurchasing,db,staffA,'/purchasing/items/shared-a','PATCH',{showOnRequisition:false}).status,403);
  assert.equal(call(handlePurchasing,db,{id:'no-tenant',role:'Owner'},'/purchasing/items/shared-a','PATCH',{showOnRequisition:false}).status,403);
  assert.equal(call(handlePurchasing,db,ownerA,'/purchasing/items/shared-b','PATCH',{showOnRequisition:false,tenant_id:'tenant-a'}).status,403);
  assert.equal(call(handlePurchasing,db,ownerA,'/purchasing/items/shared-a','PATCH',{showOnRequisition:false,name:'Mixed edit'}).status,403);
  assert.equal(call(handlePurchasing,db,ownerA,'/purchasing/items/shared-a/history','PATCH',{showOnRequisition:false}).status,403);
  for(const [path,method] of [['/purchasing/items','GET'],['/purchasing/items/shared-b/history','GET'],['/purchasing/suppliers','GET']]){
   const denied=call(handlePurchasing,db,ownerA,path,method);
   assert.equal(denied.status,403);
   assert.equal(JSON.stringify(denied.data).includes('Tenant B'),false);
  }
  assert.equal(call(handlePurchasing,db,ownerA,'/purchasing/items/shared-b','DELETE').status,403);

  process.env.PLATFORM_TENANT_ID='tenant-a';
  assert.equal(call(handlePurchasing,db,ownerB,'/purchasing/items/shared-b','PATCH',{showOnRequisition:false}).status,403);
  assert.equal(call(handlePurchasing,db,ownerB,'/purchasing/items/shared-legacy','PATCH',{showOnRequisition:false}).status,403);
  assert.equal(snapshot(),before);
  assert.equal(call(handlePurchasing,db,ownerA,'/purchasing/items/shared-legacy','PATCH',{stockCountEligible:false}).status,200);
 }finally{db.close()}
}));

test('shared catalogue: control update responses hide linked supplier and category data of another tenant',()=>withoutPlatformTenant(()=>{
 const db=sharedCatalogue();
 try{
  db.exec("ALTER TABLE purchasing_suppliers ADD COLUMN tenant_id TEXT");
  db.prepare("INSERT INTO purchasing_suppliers(id,name,tenant_id) VALUES('sup-a','Supplier A','tenant-a'),('sup-b','Private Supplier B','tenant-b')").run();
  db.prepare("INSERT INTO purchasing_categories(id,name,tenant_id) VALUES('cat-b','Private Category B','tenant-b')").run();
  db.prepare("UPDATE food_ingredients SET supplier_id='sup-a' WHERE id='shared-a'").run();
  const own=call(handlePurchasing,db,ownerA,'/purchasing/items/shared-a','PATCH',{showOnRequisition:false});
  assert.equal(own.status,200);
  assert.equal(own.data.item.supplier,'Supplier A');

  db.prepare("UPDATE food_ingredients SET supplier_id='sup-b',category_id='cat-b' WHERE id='shared-a'").run();
  const linked=call(handlePurchasing,db,ownerA,'/purchasing/items/shared-a','PATCH',{stockCountEligible:false});
  assert.equal(linked.status,200);
  assert.equal(linked.data.item.supplier,null);
  assert.equal(linked.data.item.category,null);
  assert.equal(JSON.stringify(linked.data).includes('Private'),false);
  const stored=db.prepare("SELECT supplier_id,category_id FROM food_ingredients WHERE id='shared-a'").get();
  assert.equal(stored.supplier_id,'sup-b');
  assert.equal(stored.category_id,'cat-b');
 }finally{db.close()}
}));
