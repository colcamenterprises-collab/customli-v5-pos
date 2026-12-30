import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel,handleFoodModel} from '../food-model.mjs';
import {migratePurchasing,handlePurchasing} from '../purchasing.mjs';

function fixture(){
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON; CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER); CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT,active INTEGER);');
 migrateFoodModel(db);migratePurchasing(db);return db;
}
const owner={id:'owner',role:'Owner',permissions:new Set(['operations.purchasing','operations.costing'])};
function call(db,path,method='GET',body={},user=owner){
 const res={status:null,headers:null,body:'',writeHead(s,h){this.status=s;this.headers=h},end(s){this.body=s||''}};
 handlePurchasing(new URL('http://localhost/v5/api/purchasing'+path),method,res,db,user,body);
 return {...res,data:res.headers?.['Content-Type']?.startsWith('application/json')?JSON.parse(res.body):res.body};
}
function food(db,path,method='GET',body={}){
 const res={writeHead(s){this.status=s},end(s){this.data=JSON.parse(s)}};
 handleFoodModel(new URL('http://localhost/v5/api/food-model'+path),method,res,db,owner,body);return res;
}
test('migration preserves legacy ingredient IDs and costs',()=>{
 const db=fixture(),legacy=food(db,'/ingredients','POST',{name:'Beef',packQuantity:1,packUnit:'kg',packCostMinor:30000}).data.ingredient;
 migratePurchasing(db);
 assert.equal(call(db,'/items').data.items[0].id,legacy.id);
 assert.equal(call(db,'/items/'+legacy.id,'PATCH',{pack_cost_minor:999,purchaseCostMinor:40000}).data.item.pack_cost_minor,40000);
 assert.equal(call(db,'/items/'+legacy.id+'/history').data.history[0].change_minor,10000);
});
test('migration allows equivalent names across suppliers without changing recipe IDs',()=>{
 const db=new DatabaseSync(':memory:');db.exec('PRAGMA foreign_keys=ON;CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER)');migrateFoodModel(db);
 db.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at) VALUES('legacy','Bun','each',12,'each',12000,'2026-11-19');INSERT INTO food_recipes(id,name,yield_quantity,packaging_cost_minor,waste_percent,instructions,updated_at) VALUES('recipe','Single',1,0,0,'','2026-11-19');INSERT INTO food_recipe_components VALUES('recipe','legacy',1)");
 migratePurchasing(db);
 const a=call(db,'/suppliers','POST',{name:'Supplier A'}).data.record,b=call(db,'/suppliers','POST',{name:'Supplier B'}).data.record;
 assert.equal(call(db,'/items/legacy','PATCH',{supplierId:a.id}).status,200);
 assert.equal(call(db,'/items','POST',{name:'Bun',supplierId:b.id,packQuantity:12,packUnit:'each',purchaseCost:130}).status,201);
 assert.equal(db.prepare("SELECT ingredient_id FROM food_recipe_components WHERE recipe_id='recipe'").get().ingredient_id,'legacy');
 assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
});
test('supplier, category, search data, price history and safe deletion',()=>{
 const db=fixture();const s=call(db,'/suppliers','POST',{name:'Makro',website:'https://makro.pro'}).data.record;
 const c=call(db,'/categories','POST',{name:'Fresh Food',recipeEligible:true}).data.record;
 const item=call(db,'/items','POST',{name:'Burger Beef',brand:'Local',supplierId:s.id,supplierSku:'BB-90',categoryId:c.id,packQuantity:1,packUnit:'kg',purchaseCost:300,currency:'THB'}).data.item;
 assert.equal(item.supplier,'Makro');assert.equal(item.category,'Fresh Food');
 assert.equal(call(db,'/items/'+item.id,'PATCH',{purchaseCostMinor:35000,active:false}).data.item.active,0);
 assert.equal(call(db,'/items/'+item.id+'/history').data.history[0].change_percent,16.67);
 const recipe=food(db,'/recipes','POST',{name:'Patty',yieldQuantity:1,components:[{ingredientId:item.id,quantity:90}]}).data.recipe;
 assert.equal(recipe.cost_per_serve_minor,3150);
 assert.equal(call(db,'/items/'+item.id,'DELETE').status,409);
 assert.equal(call(db,'/items','GET',{}, {id:'other',role:'Cashier'}).status,403);
 assert.equal(call(db,'/items','GET',{}, {id:'manager',role:'Manager',permissions:new Set(['operations.purchasing'])}).status,200);
 const previous=process.env.PLATFORM_TENANT_ID;process.env.PLATFORM_TENANT_ID='tenant-one';
 try{assert.equal(call(db,'/items','GET',{}, {...owner,tenantId:'wrong'}).status,403);assert.equal(call(db,'/items','GET',{}, {...owner,tenantId:'tenant-one'}).status,200)}finally{if(previous===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=previous}
});
test('atomic import preview, stale confirmation and CSV reimport',()=>{
 const db=fixture();const supplier=call(db,'/suppliers','POST',{name:'Supplier'}).data.record;
 const records=[{name:'Coke',brand:'Brand',supplierId:supplier.id,supplierSku:'123',packQuantity:12,packUnit:'each',purchaseCost:49,currency:'THB'}];
 const preview=call(db,'/import','POST',{records});assert.equal(preview.data.summary.create,1);
 assert.equal(call(db,'/items').data.items.length,0);
 assert.equal(call(db,'/import','POST',{records,confirm:true,expected:[{action:'update',id:'wrong',updatedAt:null}]}).status,409);
 const expected=preview.data.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}));
 assert.equal(call(db,'/import','POST',{records,confirm:true,expected,expectedPreviewVersion:preview.data.previewVersion}).data.created,1);
 const csv=call(db,'/export').data;assert.match(csv,/supplier_sku/);assert.match(csv,/Coke/);
 const item=call(db,'/items').data.items[0];const update=[{...records[0],id:item.id,purchaseCostMinor:5500}];
 const p=call(db,'/import','POST',{records:update}).data;
 assert.equal(call(db,'/import','POST',{records:update,confirm:true,expectedPreviewVersion:p.previewVersion,expected:p.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}))}).data.updated,1);
 assert.equal(call(db,'/items/'+item.id+'/history').data.history.length,1);
 const bad=[{...records[0],id:item.id,purchaseCostMinor:6000},{...records[0],name:'Other',supplierSku:'different',purchaseCost:-1}];
 assert.equal(call(db,'/import','POST',{records:bad}).status,400);
 assert.equal(call(db,'/items/'+item.id).status,405);
 assert.equal(call(db,'/items').data.items[0].pack_cost_minor,5500);
});
test('new suppliers and categories join the same transaction as imported items',()=>{
 const db=fixture();const records=[{name:'Paper sleeves',supplier:'Other supplier',supplierSku:'P-1',category:'Packaging',packQuantity:100,packUnit:'each',purchaseCost:50,currency:'THB'}];
 const preview=call(db,'/import','POST',{records}).data;
 assert.deepEqual(preview.summary.newSuppliers,['Other supplier']);
 assert.equal(call(db,'/suppliers').data.suppliers.length,0);
 const expected=preview.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}));
 const committed=call(db,'/import','POST',{records,confirm:true,expected,expectedPreviewVersion:preview.previewVersion});assert.equal(committed.status,200);
 assert.equal(call(db,'/items').data.items[0].supplier,'Other supplier');
 assert.equal(call(db,'/items').data.items[0].category,'Packaging');
});
test('failed commit rolls back its new supplier, category, item and audit entries',()=>{
 const db=fixture();const records=[{name:'Sleeve',brand:'House',supplier:'New supplier',supplierSku:'A',category:'New category',packQuantity:100,packUnit:'each',purchaseCost:10},{name:'Sleeve',brand:'House',supplier:'New supplier',supplierSku:'B',category:'New category',packQuantity:100,packUnit:'each',purchaseCost:12}];
 const preview=call(db,'/import','POST',{records});assert.equal(preview.status,200);
 const expected=preview.data.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}));
 assert.equal(call(db,'/import','POST',{records,confirm:true,expected,expectedPreviewVersion:preview.data.previewVersion}).status,409);
 assert.equal(call(db,'/items').data.items.length,0);
 assert.equal(call(db,'/suppliers').data.suppliers.length,0);
 assert.equal(call(db,'/categories').data.categories.some(x=>x.name==='New category'),false);
 assert.equal(db.prepare("SELECT COUNT(*) AS n FROM food_model_audit WHERE entity_type='purchasing_item'").get().n,0);
});
test('renamed admin categories stay excluded from recipe selection',()=>{
 const db=fixture(),category=call(db,'/categories','POST',{name:'Admin',recipeEligible:false}).data.record;assert.equal(category.recipe_eligible,0);
 const renamed=call(db,'/categories/'+category.id,'PATCH',{name:'Office supplies',recipeEligible:false}).data.record;assert.equal(renamed.recipe_eligible,0);
 const item=call(db,'/items','POST',{name:'Paper',categoryId:category.id,packQuantity:100,packUnit:'each',purchaseCost:40}).data.item;
 assert.equal(item.recipe_eligible,0);
});
test('decimal purchase prices and modifier measurement families remain safe',()=>{
 const db=fixture();const item=call(db,'/items','POST',{name:'Sauce',packQuantity:1,packUnit:'kg',purchaseCost:19.99}).data.item;
 assert.equal(item.pack_cost_minor,1999);
 assert.equal(call(db,'/items/'+item.id,'PATCH',{purchaseCost:20.01}).data.item.pack_cost_minor,2001);
 assert.equal(call(db,'/items/'+item.id,'PATCH',{purchaseCost:20.001}).status,400);
 db.exec("CREATE TABLE food_modifier_ingredients(option_id TEXT,ingredient_id TEXT,quantity REAL);INSERT INTO food_modifier_ingredients VALUES('m','"+item.id+"',20)");
 assert.equal(call(db,'/items/'+item.id,'PATCH',{packUnit:'each'}).status,409);
 assert.equal(call(db,'/items/'+item.id,'PATCH',{packUnit:'g',packQuantity:1000}).status,200);
});
test('supplier price updates require exact SKU and retain recipe relationships',()=>{
 const db=fixture();const supplier=call(db,'/suppliers','POST',{name:'Makro'}).data.record;
 const item=call(db,'/items','POST',{name:'Bun',supplierId:supplier.id,supplierSku:'B-123',packQuantity:12,packUnit:'each',purchaseCost:120}).data.item;
 const recipe=food(db,'/recipes','POST',{name:'Burger',yieldQuantity:1,components:[{ingredientId:item.id,quantity:1}]}).data.recipe;
 const rows=[{supplier:'Makro',supplierSku:'B-123',purchaseCost:132,lastUpdated:'2026-11-17'}];
 const preview=call(db,'/price-update','POST',{records:rows}).data;
 assert.equal(preview.proposals[0].id,item.id);
 assert.equal(call(db,'/price-update','POST',{records:[{...rows[0],supplierSku:'wrong'}]}).status,409);
 assert.equal(call(db,'/price-update','POST',{records:rows,confirm:true,expectedPreviewVersion:preview.previewVersion,expected:preview.proposals.map(({id,updatedAt})=>({id,updatedAt}))}).status,200);
 assert.equal(food(db,'/recipes/'+recipe.id).data.recipe.cost_per_serve_minor,1100);
 assert.equal(call(db,'/items/'+item.id+'/history').data.history[0].source,'supplier price update');
});

test('SBB source measurements and historical unit cost survive export and reimport',()=>{
 const db=fixture(),record={name:'Coke',supplier:'Makro',supplierSku:'177800',packQuantity:6,packUnit:'each',unitsPerPack:6,eachQuantity:1,eachUnit:'each',purchaseCost:81,externalId:'1',sourceBaseUnit:'6 Cans',sourceUnitCost:'13.5'};
 const preview=call(db,'/import','POST',{records:[record]}).data;
 assert.equal(call(db,'/import','POST',{records:[record],confirm:true,expectedPreviewVersion:preview.previewVersion,expected:preview.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}))}).status,200);
 const item=call(db,'/items').data.items[0];
 assert.equal(item.source_base_unit,'6 Cans');
 assert.equal(item.source_unit_cost,'13.5');
 assert.equal(item.pack_quantity,6);
 const csv=call(db,'/export').data;
 assert.match(csv,/"source_base_unit","source_unit_cost"/);
 assert.match(csv,/"6 Cans","13.5"/);
 assert.equal(call(db,'/items/'+item.id,'PATCH',{purchaseCost:84}).data.item.source_base_unit,'6 Cans');
 const other={...record,name:'Paper',brand:'',supplierSku:'',purchaseCost:10,externalId:'1'};
 assert.equal(call(db,'/import','POST',{records:[other]}).status,409);
 assert.equal(call(db,'/items').data.items.length,1);
});

test('fresh purchasing categories are empty, explicit tenant-created/imported names only, and old migration does not reseed',()=>{
 const db=fixture();try{
  assert.deepEqual(call(db,'/categories').data.categories,[]);
  assert.equal(db.prepare("SELECT value FROM purchasing_catalogue_meta WHERE key='defaults_seeded'").get().value,'1');
  const previous=process.env.PLATFORM_TENANT_ID;process.env.PLATFORM_TENANT_ID='tenant-one';
  try{
   const scoped={...owner,tenantId:'tenant-one'},manager={id:'mgr',tenantId:'tenant-one',role:'Manager',permissions:new Set(['operations.purchasing'])};
   const record={name:'Sample food',category:'Tenant uploaded exact label',packQuantity:2,packUnit:'kg',purchaseCost:123};
   const preview=call(db,'/import','POST',{records:[record]},manager).data;
   assert.deepEqual(preview.summary.newCategories,['Tenant uploaded exact label']);assert.deepEqual(call(db,'/categories','GET',{},scoped).data.categories,[]);
   const expected=preview.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}));
   assert.equal(call(db,'/import','POST',{records:[{...record,category:'Changed label'}],confirm:true,expected,expectedPreviewVersion:preview.previewVersion},manager).status,409);
   assert.equal(call(db,'/import','POST',{records:[record],confirm:true,expected},manager).status,409);
   assert.equal(call(db,'/import','POST',{records:[record],confirm:true,expected,expectedPreviewVersion:preview.previewVersion},manager).status,200);
   const c=call(db,'/categories','GET',{},scoped).data.categories;assert.equal(c.length,1);assert.equal(c[0].name,'Tenant uploaded exact label');assert.equal(c[0].tenant_id,'tenant-one');
   assert.equal(call(db,'/categories','GET',{},owner).status,403);
   assert.equal(call(db,'/categories','GET',{}, {...owner,tenantId:'foreign'}).status,403);
   const ownerMade=call(db,'/categories','POST',{name:'Owner own category',recipeEligible:false},scoped).data.record;
   assert.equal(ownerMade.tenant_id,'tenant-one');assert.equal(ownerMade.recipe_eligible,0);
   migratePurchasing(db);assert.equal(call(db,'/categories','GET',{},scoped).data.categories.length,2);
   const uncategorised=call(db,'/items','POST',{name:'No category',packQuantity:1,packUnit:'each',purchaseCost:0},scoped).data.item;
   assert.equal(uncategorised.category_id,null);assert.equal(uncategorised.pack_cost_minor,0);
  }finally{if(previous===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=previous;}
 }finally{db.close();}
});
test('only exact upload price and measured purchasing terms can be confirmed; no blank or inferred unit/price',()=>{
 const db=fixture();try{
  const supplier=call(db,'/suppliers','POST',{name:'Supplier'}).data.record;
  const base={name:'Cans',supplierId:supplier.id,supplierSku:'C-1',packQuantity:6,packUnit:'each',eachQuantity:325,eachUnit:'ml',unitsPerPack:6,purchaseCost:79};
  for(const invalid of [{...base,purchaseCost:''},{...base,purchaseCostMinor:null},{...base,packQuantity:true},{...base,packQuantity:6.5},{...base,eachUnit:undefined},{...base,eachQuantity:null},{...base,unitsPerPack:1.5},{...base,packUnit:''}])assert.equal(call(db,'/items','POST',invalid).status,400);
  const preview=call(db,'/import','POST',{records:[base]}).data;
  const expected=preview.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}));
  for(const changed of [{...base,purchaseCost:80},{...base,eachQuantity:355},{...base,packQuantity:12}])assert.equal(call(db,'/import','POST',{records:[changed],confirm:true,expected,expectedPreviewVersion:preview.previewVersion}).status,409);
  assert.equal(call(db,'/import','POST',{records:[base],confirm:true,expected,expectedPreviewVersion:preview.previewVersion}).status,200);
  const item=call(db,'/items').data.items[0];assert.equal(item.base_unit,'ml');assert.equal(item.pack_quantity*item.each_quantity,1950);assert.equal(item.pack_cost_minor,7900);
  const prices=[{supplierId:supplier.id,supplierSku:'C-1',purchaseCost:82}];const p=call(db,'/price-update','POST',{records:prices}).data,ex=p.proposals.map(({id,updatedAt})=>({id,updatedAt}));
  assert.equal(call(db,'/price-update','POST',{records:[{...prices[0],purchaseCost:1}],confirm:true,expected:ex,expectedPreviewVersion:p.previewVersion}).status,409);
  assert.equal(call(db,'/price-update','POST',{records:prices,confirm:true,expected:ex,expectedPreviewVersion:p.previewVersion}).status,200);
  const history=call(db,'/items/'+item.id+'/history').data.history;assert.equal(history[0].previous_minor,7900);assert.equal(history[0].new_minor,8200);
  assert.equal(call(db,'/items/'+item.id,'DELETE').status,409);assert.equal(call(db,'/items/'+item.id+'/history').data.history.length,1);
 }finally{db.close()}
});
test('name-only reimport cannot alter existing ingredient identity and missing category on update preserves existing explicit category',()=>{
 const db=fixture();try{
  const cat=call(db,'/categories','POST',{name:'Tenant category'}).data.record;
  const item=call(db,'/items','POST',{name:'Loose product',categoryId:cat.id,packQuantity:1,packUnit:'kg',purchaseCost:10}).data.item;
  const row={name:'Loose product',packQuantity:1,packUnit:'kg',purchaseCost:11};assert.equal(call(db,'/import','POST',{records:[row]}).status,409);
  const explicit={...row,id:item.id},p=call(db,'/import','POST',{records:[explicit]}).data;
  assert.equal(call(db,'/import','POST',{records:[explicit],confirm:true,expected:p.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt})),expectedPreviewVersion:p.previewVersion}).status,200);
  assert.equal(call(db,'/items').data.items[0].category_id,cat.id);
  assert.equal(call(db,'/items/'+item.id,'PATCH',{categoryId:null}).data.item.category_id,null);
  assert.equal(call(db,'/items/'+item.id,'PATCH',{packQuantity:null}).status,400);
 }finally{db.close()}
});

test('supplier index migration isolates scoped and NULL identities, is idempotent and preserves legacy references',()=>{
 const db=fixture();try{
  const s=call(db,'/suppliers','POST',{name:'Makro'}).data.record;
  const terms={name:'Exact source',brand:'Supplier brand',supplierId:s.id,supplierSku:'AB12',packQuantity:6,packUnit:'each',purchaseCost:60,externalId:'source-1'};
  const legacy=call(db,'/items','POST',terms).data.item;
  const recipe=food(db,'/recipes','POST',{name:'Legacy recipe',yieldQuantity:1,components:[{ingredientId:legacy.id,quantity:1}]}).data.recipe;
  db.exec("DROP INDEX purchasing_supplier_sku;DROP INDEX purchasing_supplier_sku_legacy;DROP INDEX purchasing_supplier_product;DROP INDEX purchasing_supplier_product_legacy;CREATE UNIQUE INDEX purchasing_supplier_sku ON food_ingredients(supplier_id,supplier_sku) WHERE supplier_id IS NOT NULL AND supplier_sku<>'';CREATE UNIQUE INDEX purchasing_supplier_product ON food_ingredients(supplier_id,name COLLATE NOCASE,brand COLLATE NOCASE) WHERE supplier_id IS NOT NULL;");
  const before=db.prepare('SELECT * FROM food_ingredients').all(),refs=db.prepare('SELECT * FROM food_recipe_components').all();migratePurchasing(db);migratePurchasing(db);
  assert.deepEqual(db.prepare('SELECT * FROM food_ingredients').all(),before);
  assert.deepEqual(db.prepare('SELECT * FROM food_recipe_components').all(),refs);
  const previous=process.env.PLATFORM_TENANT_ID;process.env.PLATFORM_TENANT_ID='tenant-one';
  try{
   const scoped={...owner,tenantId:'tenant-one'};
   const preview=call(db,'/import','POST',{records:[terms]},scoped);assert.equal(preview.status,200);assert.equal(preview.data.summary.create,1);
   const expected=preview.data.proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}));
   assert.equal(call(db,'/import','POST',{records:[terms],confirm:true,expected,expectedPreviewVersion:preview.data.previewVersion},scoped).status,200);
   const item=call(db,'/items','GET',{},scoped).data.items.find(x=>x.tenant_id==='tenant-one');assert.ok(item);assert.notEqual(item.id,legacy.id);
   assert.equal(call(db,'/import','POST',{records:[terms]},scoped).status,409);
   assert.equal(call(db,'/import','POST',{records:[{...terms,id:item.id}]},scoped).data.summary.update,1);
   assert.equal(call(db,'/price-update','POST',{records:[{supplierId:s.id,supplierSku:'AB12',purchaseCost:61}]},scoped).status,409);
   assert.equal(call(db,'/items','POST',{...terms,name:'Other',supplierSku:'ab12'},scoped).status,409);
   assert.equal(call(db,'/items','POST',{...terms,supplierSku:'other'},scoped).status,409);
   const insert=db.prepare("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,supplier_id,supplier_sku,brand,tenant_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
   assert.doesNotThrow(()=>insert.run('tenant-two-id',terms.name,'each',6,'each',6000,'2026-11-19',s.id,'AB12',terms.brand,'tenant-two'));
   assert.throws(()=>insert.run('global-duplicate','Another','each',6,'each',6000,'2026-11-19',s.id,'ab12',terms.brand,null),/UNIQUE/);
   // A dedicated process containing a foreign tenant's catalogue still denies the route.
   assert.equal(call(db,'/items','GET',{},scoped).status,403);
   migratePurchasing(db);
   assert.deepEqual(db.prepare('SELECT * FROM food_ingredients WHERE id=?').get(legacy.id),before[0]);
   assert.deepEqual(db.prepare('SELECT * FROM food_recipe_components').all(),refs);
   assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0);
   assert.equal(food(db,'/recipes/'+recipe.id).data.recipe.cost_per_serve_minor,1000);
  }finally{if(previous===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=previous}
 }finally{db.close()}
});
test('case-collision on old SKU index aborts the swap without deleting rows or indexes',()=>{
 const db=fixture();try{
  const supplier=call(db,'/suppliers','POST',{name:'Makro'}).data.record;
  db.exec("DROP INDEX purchasing_supplier_sku;DROP INDEX purchasing_supplier_sku_legacy;DROP INDEX purchasing_supplier_product;DROP INDEX purchasing_supplier_product_legacy;CREATE UNIQUE INDEX purchasing_supplier_sku ON food_ingredients(supplier_id,supplier_sku) WHERE supplier_id IS NOT NULL AND supplier_sku<>'';CREATE UNIQUE INDEX purchasing_supplier_product ON food_ingredients(supplier_id,name COLLATE NOCASE,brand COLLATE NOCASE) WHERE supplier_id IS NOT NULL;");
  for(const [name,sku] of [['A','CASE'],['B','case']])assert.equal(call(db,'/items','POST',{name,supplierId:supplier.id,supplierSku:sku,packQuantity:1,packUnit:'each',purchaseCost:5}).status,201);
  const before=db.prepare("SELECT * FROM sqlite_master WHERE type='index' ORDER BY name").all(),rows=db.prepare('SELECT * FROM food_ingredients ORDER BY id').all();
  assert.throws(()=>migratePurchasing(db),/UNIQUE/);
  assert.deepEqual(db.prepare("SELECT * FROM sqlite_master WHERE type='index' ORDER BY name").all(),before);
  assert.deepEqual(db.prepare('SELECT * FROM food_ingredients ORDER BY id').all(),rows);
 }finally{db.close()}
});
test('unbound scoped caller cannot read or mutate legacy items, suppliers, categories or indirect upload metadata',()=>{
 const db=fixture();try{
  const supplier=call(db,'/suppliers','POST',{name:'Makro'}).data.record;
  const category=call(db,'/categories','POST',{name:'Legacy category'}).data.record;
  const spare=call(db,'/categories','POST',{name:'Unused category'}).data.record;
  const terms={name:'Exact source',supplierId:supplier.id,categoryId:category.id,supplierSku:'A',packQuantity:6,packUnit:'each',purchaseCost:60};
  const legacy=call(db,'/items','POST',terms).data.item,unbound={...owner,tenantId:'unbound'};
  const tables=['purchasing_suppliers','purchasing_categories','food_ingredients','food_model_audit','purchasing_price_history'];
  const before=tables.map(t=>db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all());
  for(const [route,method,body] of [
   ['/items','GET',{}],['/export','GET',{}],['/items/'+legacy.id+'/history','GET',{}],['/items/'+legacy.id,'PATCH',{purchaseCost:1}],['/items/'+legacy.id,'DELETE',{}],
   ['/suppliers','GET',{}],['/suppliers','POST',{name:'Injected'}],['/suppliers/'+supplier.id,'PATCH',{name:'Hijacked supplier'}],
   ['/categories','GET',{}],['/categories','POST',{name:'Injected'}],['/categories/'+category.id,'PATCH',{name:'Hijacked category'}],['/categories/'+spare.id,'DELETE',{}],
   ['/import','POST',{records:[{...terms,id:legacy.id}]}],['/import','POST',{records:[{...terms,supplier:'Injected',category:'Injected'}],confirm:true}],
   ['/price-update','POST',{records:[{supplierId:supplier.id,supplierSku:'A',purchaseCost:1}]}],['/authority','GET',{}],['/config','GET',{}]
  ])assert.equal(call(db,route,method,body,unbound).status,403,route);
  assert.deepEqual(tables.map(t=>db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all()),before);
  // Dedicated configured owner retains exact legacy metadata access, while an
  // unscoped legacy process retains its local owner workflows.
  assert.equal(call(db,'/suppliers').status,200);
  const previous=process.env.PLATFORM_TENANT_ID;process.env.PLATFORM_TENANT_ID='bound';
  try{
   const bound={...owner,tenantId:'bound'};
   assert.equal(call(db,'/suppliers','GET',{},bound).status,200);
   assert.equal(call(db,'/categories/'+category.id,'PATCH',{name:'Reviewed category'},bound).status,200);
   assert.equal(call(db,'/categories/'+spare.id,'DELETE',{},bound).status,200);
   assert.equal(call(db,'/suppliers','GET',{},unbound).status,403);
  }finally{if(previous===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=previous}
 }finally{db.close()}
});
