import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {migrateStockControl,handleStockControl} from '../stock-control.mjs';
import {migrateNativePurchasingShortlistAudit,previewNativePurchasingShortlist,applyNativePurchasingShortlist,rollbackNativePurchasingShortlist} from '../native-purchasing-shortlist.mjs';
const tenant='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',location='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',one='11111111-1111-4111-8111-111111111111',two='22222222-2222-4222-8222-222222222222',extra='33333333-3333-4333-8333-333333333333',inactive='44444444-4444-4444-8444-444444444444';
const owner={id:'qa-owner',tenantId:tenant,role:'Owner',onboardingLocationId:location,permissions:new Set(['operations.stock.configure','operations.purchasing','operations.stock.requisition','operations.stock.count'])};
const staff={...owner,id:'qa-staff',role:'Cashier',permissions:new Set(['operations.stock.requisition','operations.stock.count'])};
function fixture(full=false,locationId=location){
 const location=locationId,scopedOwner={...owner,onboardingLocationId:location},scopedStaff={...staff,onboardingLocationId:location};
 const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE food_ingredients(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,base_unit TEXT NOT NULL,pack_quantity REAL NOT NULL,pack_unit TEXT NOT NULL,pack_type TEXT,units_per_pack REAL,each_quantity REAL NOT NULL,each_unit TEXT NOT NULL,brand TEXT,supplier_id TEXT,supplier_sku TEXT,supplier_product_name TEXT,supplier_url TEXT,pack_cost_minor INTEGER,currency TEXT,category_id TEXT,updated_at TEXT,external_id TEXT);
 CREATE TABLE purchasing_suppliers(id TEXT PRIMARY KEY,name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE purchasing_categories(id TEXT PRIMARY KEY,name TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,recipe_eligible INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,opened_at TEXT NOT NULL,closed_at TEXT,opening_cash INTEGER NOT NULL);
 CREATE TABLE food_recipe_components(ingredient_id TEXT,quantity REAL);
 CREATE TABLE purchasing_price_history(item_id TEXT,new_minor INTEGER);
 INSERT INTO purchasing_suppliers VALUES('supplier','QA Supplier',1);
 INSERT INTO purchasing_categories VALUES('fresh','Fresh Food',1,1),('drinks','Drinks',1,0),('other','Beverages',1,0),('kitchen','Kitchen Supplies',1,0);
 INSERT INTO shifts VALUES('shift','${tenant}','${location}','2026-12-28T10:00:00Z','2026-12-28T20:00:00Z',0);
 INSERT INTO food_ingredients VALUES('${one}','${tenant}',NULL,'Canonical food',1,'g',2,'kg','pack',1,1,'each',NULL,'supplier','SKU-1','Food',NULL,12500,'THB','other','2026-12-29T00:00:00Z','1');
 INSERT INTO food_ingredients VALUES('${two}','${tenant}',NULL,'Canonical drink',1,'each',12,'each','pack',12,1,'each',NULL,'supplier','SKU-2','Drink',NULL,8000,'THB','drinks','2026-12-29T00:00:00Z','');
 INSERT INTO food_ingredients VALUES('${extra}',NULL,NULL,'Alternate food',1,'g',1,'kg','pack',1,1,'each',NULL,'supplier','SKU-X','Alt',NULL,9999,'THB','other','2026-12-29T00:00:00Z','');
 INSERT INTO food_ingredients VALUES('${inactive}','${tenant}',NULL,'Inactive supply',0,'each',1,'each','pack',1,1,'each',NULL,'supplier','SKU-3','Inactive',NULL,500,'THB','kitchen','2026-12-29T00:00:00Z','3');
 INSERT INTO food_recipe_components VALUES('${extra}',150),('${one}',200);
 INSERT INTO purchasing_price_history VALUES('${extra}',9999),('${one}',12500);`);
 migrateStockControl(db);migrateNativePurchasingShortlistAudit(db);
 const env={PLATFORM_TENANT_ID:tenant,PLATFORM_LOCATION_ID:location},original={PLATFORM_TENANT_ID:process.env.PLATFORM_TENANT_ID,PLATFORM_LOCATION_ID:process.env.PLATFORM_LOCATION_ID};Object.assign(process.env,env);
 let routeOptions={shortlistEnv:env};
 function call(path,method='GET',body={},user=scopedStaff){let response;const res={writeHead(status){response={status}},end(s){response.body=JSON.parse(s)}};handleStockControl(new URL('https://example.test/v5/api/stock-control'+path),method,res,db,user,body,routeOptions);return response;}
 assert.equal(call('/settings','PUT',{model:'basic',countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'},scopedOwner).status,200);
 assert.equal(call('/items/'+extra,'PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:'kg',par:3,minimum:1,tolerance:0.5,sortOrder:5,storage:'Shelf'},scopedOwner).status,200);
 const source=(sourceId,name,category,supplierSku,packQuantity,packUnit,packCostMinor,flags=[])=>({sourceId,name,category,active:true,supplier:'QA Supplier',brand:null,supplierSku,packQuantity,packUnit,packCostMinor,sourceTerms:packQuantity===null?[]:[packQuantity+' '+packUnit],supplierOptions:['QA Supplier'],brandOptions:[],skuOptions:[supplierSku],lastReview:['2026-12-29'],priceOptionsMinor:[packCostMinor],flags});
 const entries=[source(1,'Food','Fresh Food','SKU-1',2000,'g',12500),source(2,'Drink','Drinks','SKU-2',null,null,7000,['pack_unconfirmed']),source(3,'Supply','Kitchen Supplies','SKU-3',1,'each',500)];
 if(full)for(let id=4;id<=68;id++){const nativeId='44444444-4444-4444-8444-'+String(id).padStart(12,'0');entries.push(source(id,'Held '+id,'Kitchen Supplies','SKU-'+id,1,'each',500));db.prepare('INSERT INTO food_ingredients SELECT ?,tenant_id,location_id,name,active,base_unit,pack_quantity,pack_unit,pack_type,units_per_pack,each_quantity,each_unit,brand,supplier_id,?,supplier_product_name,supplier_url,pack_cost_minor,currency,category_id,updated_at,? FROM food_ingredients WHERE id=?').run(nativeId,'SKU-'+id,String(id),inactive)}
 const doc={schema:1,tenantId:tenant,locationId:location,source:{kind:'sbb-export',label:'Synthetic approved source',snapshotDate:'2026-12-29',activeStateVerifiedDate:'2026-12-29',parsedRowsSha256:'a'.repeat(64),physicalRows:entries.length,totalCount:entries.length,activeCount:entries.length},entries},sourceBytes=Buffer.from(JSON.stringify(doc)),sourceVersion=createHash('sha256').update(sourceBytes).digest('hex'),options={env,sourceBytes},scope={tenant,location};
 routeOptions={shortlistEnv:{...env,V5_API_PREFIX:'/v5/api',V5_DATA_DIR:'/var/lib/customli-v5',V5_NATIVE_PURCHASING_SHORTLIST_SCOPE:tenant+'/'+location,V5_NATIVE_PURCHASING_SHORTLIST_SOURCE_SHA256:sourceVersion},readShortlistSource:()=>sourceBytes};
 assert.deepEqual(call('/purchasing-shortlist/categories','GET',{},scopedOwner).body.categories,[]);
 const categoryMappings=['Fresh Food','Drinks','Kitchen Supplies','Packaging'].map((label,sortOrder)=>{const created=call('/purchasing-shortlist/categories','POST',{label,confirm:true,sortOrder},scopedOwner);assert.equal(created.status,200);return {sourceLabel:label,categoryId:created.body.category.id}}).filter(row=>row.sourceLabel!=='Packaging');

 const input={sourceVersion,categoryMappings,approvedCurrentTerms:[],unresolvedSourceIds:full?Array.from({length:67},(_,i)=>i+2):[2,3]};
 const preview=(payload=input,user=scopedOwner,opts=options)=>previewNativePurchasingShortlist(db,user,scope,payload,opts);
 const apply=(plan,payload=input)=>applyNativePurchasingShortlist(db,scopedOwner,scope,{...payload,expectedPlanVersion:plan.planVersion,confirm:true,confirmNoLocalDrafts:true,reason:'Synthetic reviewed source shortlist'},options);
 const rollback=(plan,auditId)=>rollbackNativePurchasingShortlist(db,scopedOwner,scope,{expectedPlanVersion:plan.planVersion,auditId,confirm:true,confirmNoLocalDrafts:true,reason:'Synthetic rollback'},{env});
 const policy=id=>db.prepare('SELECT * FROM stock_item_policies WHERE item_id=?').get(id)||null;
 function close(){db.close();for(const [k,v] of Object.entries(original))if(v===undefined)delete process.env[k];else process.env[k]=v;}
 return {db,owner:scopedOwner,staff:scopedStaff,scope,preview,apply,rollback,policy,call,input,options,close,setRouteOptions:value=>{routeOptions=value}};
}
test('exact source shortlist keeps original active identity, holds inactive and incomplete current terms; native staff requisition blocked for extras but counts preserved',()=>{
 const f=fixture();try{
  const original=f.policy(extra),recipes=f.db.prepare('SELECT * FROM food_recipe_components').all(),prices=f.db.prepare('SELECT * FROM purchasing_price_history').all();
  const initial=f.preview();assert.equal(initial.orderableCount,1);assert.deepEqual(initial.heldSources,[2,3]);assert.equal(initial.mappings.find(r=>r.sourceId===2).status,'current_terms_review_required');
  const drink=initial.mappings.find(row=>row.sourceId===2);const input={...f.input,approvedCurrentTerms:[{itemId:two,termVersion:drink.termVersion}],unresolvedSourceIds:[3]};
  const plan=f.preview(input);assert.equal(plan.orderableCount,2);assert.equal(plan.mappings[1].identity,'supplier-sku');assert.equal(plan.mappings[1].sourcePack.priceMinor,7000);assert.equal(plan.mappings[1].currentTerms.packCostMinor,8000);
  const applied=f.apply(plan,input);assert.equal(applied.orderableCount,2);
  const after=f.policy(extra);assert.deepEqual({...after,requisition_enabled:original.requisition_enabled,updated_at:original.updated_at},{...original});assert.equal(after.requisition_enabled,0);
  assert.equal(f.db.prepare('SELECT category_id FROM food_ingredients WHERE id=?').get(one).category_id,'other');assert.equal(f.policy(one).requisition_category_id,input.categoryMappings[0].categoryId);assert.equal(f.policy(two).requisition_category_id,input.categoryMappings[1].categoryId);
  assert.equal(f.db.prepare('SELECT active FROM food_ingredients WHERE id=?').get(inactive).active,0);
  assert.deepEqual(f.db.prepare('SELECT * FROM food_recipe_components').all(),recipes);assert.deepEqual(f.db.prepare('SELECT * FROM purchasing_price_history').all(),prices);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM food_ingredients').get().n,4);
  const list=f.call('/items').body.items;assert.ok(list.find(row=>row.id===extra).count_enabled);assert.equal(list.find(row=>row.id===extra).requisition_enabled,0);assert.equal(list.find(row=>row.id===one).requisition_category,'Fresh Food');assert.equal(list.find(row=>row.id===one).category,'Beverages');
  const req=f.call('/requisitions','POST',{shiftId:'shift',mode:'manual'}).body.id;
  assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:extra,quantity:1,unit:'purchase'}]}).status,409);
  assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:one,quantity:2,unit:'purchase'}]}).status,200);
  assert.equal(f.call('/requisitions/'+req+'/submit','POST',{}).status,200);assert.equal(f.db.prepare('SELECT requested_base FROM stock_requisition_items').get().requested_base,4000);
  assert.throws(()=>f.db.exec('DELETE FROM native_purchasing_shortlist_audit'),/immutable/);
  assert.equal(f.rollback(plan,applied.auditId).status,'rolled_back');assert.deepEqual(f.policy(extra),original);
  assert.equal(f.db.prepare('SELECT category_id FROM food_ingredients WHERE id=?').get(one).category_id,'other');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM native_purchasing_shortlist_audit').get().n,2);
 }finally{f.close();}
});
test('scope, digest, later values, unacknowledged holds, inactive categories and identity conflict fail closed',()=>{
 const f=fixture();try{
  assert.throws(()=>f.preview(f.input,staff),e=>e.status===403);
  assert.throws(()=>f.preview({...f.input,sourceVersion:'0'.repeat(64)}),e=>e.status===503);
  const noAck={...f.input,unresolvedSourceIds:[]},plan=f.preview(noAck);assert.equal(plan.holdsAcknowledged,false);assert.throws(()=>f.apply(plan,noAck),e=>e.status===409);
  const initial=f.preview();f.db.prepare("UPDATE purchasing_categories SET active=0 WHERE id='drinks'").run();assert.equal(f.preview().mappings[1].status,'current_terms_review_required');
  const altered=JSON.parse(f.options.sourceBytes);altered.entries[0].category='Packaging';const alteredBytes=Buffer.from(JSON.stringify(altered)),alteredVersion=createHash('sha256').update(alteredBytes).digest('hex');assert.equal(f.preview({...f.input,categoryMappings:f.input.categoryMappings.filter(row=>row.sourceLabel!=='Fresh Food'),sourceVersion:alteredVersion},owner,{...f.options,sourceBytes:alteredBytes}).mappings[0].status,'source_group_unmapped');
  f.db.prepare("UPDATE food_ingredients SET tenant_id=?,supplier_sku='SKU-1' WHERE id=?").run(tenant,extra);assert.equal(f.preview().mappings[0].status,'identity_conflict');
  f.db.prepare("UPDATE food_ingredients SET tenant_id='foreign' WHERE id=?").run(extra);assert.throws(()=>f.preview(),e=>e.status===409);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM native_purchasing_shortlist_audit').get().n,0);
 }finally{f.close()}
});
test('rollback refuses intervening count-policy changes; immutable applied history retained',()=>{
 const f=fixture();try{
  const plan=f.preview(),result=f.apply(plan);assert.equal(result.status,'applied');
  f.db.prepare('UPDATE stock_item_policies SET count_enabled=0 WHERE item_id=?').run(extra);assert.throws(()=>f.rollback(plan,result.auditId),e=>e.status===409);
  assert.equal(f.policy(extra).requisition_enabled,0);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM native_purchasing_shortlist_audit').get().n,1);
 }finally{f.close()}
});

test('staff purchasing groups never move linked or packaging ingredients into a recipe-ineligible category',()=>{
 const f=fixture();try{
  f.db.prepare("UPDATE purchasing_categories SET recipe_eligible=0 WHERE id='fresh'").run();
  const original=f.db.prepare('SELECT * FROM food_recipe_components').all();const plan=f.preview();assert.equal(plan.mappings[0].status,'orderable');assert.equal(plan.changes.find(row=>row.itemId===one).requisitionCategory,'Fresh Food');assert.equal(f.apply(plan).status,'applied');assert.equal(f.policy(one).requisition_category_id,f.input.categoryMappings[0].categoryId);
  assert.equal(f.db.prepare('SELECT category_id FROM food_ingredients WHERE id=?').get(one).category_id,'other');assert.deepEqual(f.db.prepare('SELECT * FROM food_recipe_components').all(),original);
 }finally{f.close()}
});

test('mounted owner route requires exact 68 source mappings, reviewed tenant-created groups and source pin; staff never sees owner evidence',()=>{
 const f=fixture(true);try{
  const {sourceVersion,...draft}=f.input;
  assert.equal(f.call('/purchasing-shortlist/status','GET',{},staff).status,403);
  assert.equal(f.call('/purchasing-shortlist/preview','POST',draft,staff).status,403);
  assert.equal(f.call('/purchasing-shortlist/categories','POST',{label:'No confirm'},owner).status,400);
  assert.equal(f.call('/purchasing-shortlist/categories','POST',{label:'drinks',confirm:true},owner).status,409);
  assert.equal(f.call('/purchasing-shortlist/preview','POST',{...draft,categoryMappings:[{sourceLabel:'Fresh Food',categoryId:'99999999-9999-4999-8999-999999999999'}]},owner).status,409);
  const preview=f.call('/purchasing-shortlist/preview','POST',draft,owner);assert.equal(preview.status,200,JSON.stringify(preview.body));assert.equal(preview.body.sourceActiveCount,68);assert.equal(preview.body.orderableCount,1);
  const mapping=preview.body.mappings.map(({sourceId,itemId})=>({sourceId,itemId})),approved={...draft,sourceVersion,approvedMappings:mapping,expectedPlanVersion:preview.body.planVersion,confirm:true,confirmNoLocalDrafts:true,reason:'Exact synthetic source review'};
  assert.equal(f.call('/purchasing-shortlist/apply','POST',{...approved,approvedMappings:mapping.slice(1)},owner).status,409);
  assert.equal(f.call('/purchasing-shortlist/apply','POST',{...approved,approvedMappings:[mapping[0],...mapping.slice(0,-1)]},owner).status,409);
  const applied=f.call('/purchasing-shortlist/apply','POST',approved,owner);assert.equal(applied.status,200,JSON.stringify(applied.body));
  assert.equal(f.call('/purchasing-shortlist/status','GET',{},owner).body.orderableCount,1);
  const list=f.call('/items').body.items;assert.equal(list.find(row=>row.id===one).requisition_category,'Fresh Food');assert.equal(list.find(row=>row.id===one).requisition_category_sort_order,0);assert.equal(list.find(row=>row.id===two).requisition_enabled,0);assert.equal(list.find(row=>row.id===extra).requisition_enabled,0);
  const newId='55555555-5555-4555-8555-555555555555';f.db.prepare('INSERT INTO food_ingredients SELECT ?,tenant_id,location_id,name,active,base_unit,pack_quantity,pack_unit,pack_type,units_per_pack,each_quantity,each_unit,brand,supplier_id,?,supplier_product_name,supplier_url,pack_cost_minor,currency,category_id,updated_at,? FROM food_ingredients WHERE id=?').run(newId,'NEW','999',one);
  assert.equal(f.call('/items').body.items.find(row=>row.id===newId).requisition_enabled,0);
  const req=f.call('/requisitions','POST',{shiftId:'shift',mode:'manual'}).body.id;
  assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:newId,quantity:1,unit:'purchase'}]}).status,409);
  assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:one,quantity:1,unit:'kg'}]}).status,400);
  assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:one,quantity:1,unit:'purchase'}]}).status,200);
  const frozen=f.db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items').get().pack_snapshot_json;
  f.db.prepare('UPDATE food_ingredients SET pack_cost_minor=12600 WHERE id=?').run(one);
  assert.equal(f.call('/items').body.items.find(row=>row.id===one).requisition_enabled,0);
  assert.equal(f.call('/requisitions/'+req+'/submit','POST',{}).status,409);assert.equal(f.db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items').get().pack_snapshot_json,frozen);
  assert.equal(f.call('/purchasing-shortlist/revert','POST',{auditId:applied.body.auditId,expectedPlanVersion:preview.body.planVersion,confirm:true,confirmNoLocalDrafts:true,reason:'Rollback after catalogue drift'},staff).status,403);
  assert.equal(f.call('/purchasing-shortlist/revert','POST',{auditId:applied.body.auditId,expectedPlanVersion:preview.body.planVersion,confirm:true,confirmNoLocalDrafts:true,reason:'Synthetic rollback'},owner).status,409);assert.equal(f.db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items').get().pack_snapshot_json,frozen);
  f.db.prepare("UPDATE stock_requisitions SET status='cancelled' WHERE id=?").run(req); // synthetic fixture: owner has resolved the pending draft
  assert.equal(f.call('/purchasing-shortlist/revert','POST',{auditId:applied.body.auditId,expectedPlanVersion:preview.body.planVersion,confirm:true,confirmNoLocalDrafts:true,reason:'Synthetic rollback'},owner).status,200);
  assert.equal(f.call('/purchasing-shortlist/status','GET',{},owner).body.active,false);assert.equal(f.db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items').get().pack_snapshot_json,frozen);
 }finally{f.close()}
});

test('configured native slug is accepted with exact manifest scope while foreign or unsafe location is rejected; legacy Test source remains strict',()=>{
 const f=fixture(true,'sbb-rawai');try{
  const {sourceVersion,...draft}=f.input;
  const p=f.call('/purchasing-shortlist/preview','POST',draft,f.owner);assert.equal(p.status,200,JSON.stringify(p.body));assert.equal(p.body.locationId,'sbb-rawai');assert.equal(p.body.sourceScope.locationId,'sbb-rawai');
  const approved={...draft,sourceVersion,approvedMappings:p.body.mappings.map(({sourceId,itemId})=>({sourceId,itemId})),expectedPlanVersion:p.body.planVersion,confirm:true,confirmNoLocalDrafts:true,reason:'Exact slug source'};
  assert.equal(f.call('/purchasing-shortlist/apply','POST',approved,f.owner).status,200);
  for(const other of ['sbb-other','../sbb-rawai']){const doc=JSON.parse(f.options.sourceBytes);doc.locationId=other;const bytes=Buffer.from(JSON.stringify(doc)),hash=createHash('sha256').update(bytes).digest('hex');assert.throws(()=>f.preview({...f.input,sourceVersion:hash},f.owner,{...f.options,sourceBytes:bytes}),e=>e.status===503)}
  assert.equal(f.call('/purchasing-shortlist/status','GET',{}, {...f.owner,onboardingLocationId:'other'}).status,403);
 }finally{f.close()}
});
test('initial apply must attest synced local drafts and recheck open shift, stock/requisition/financial draft inside transaction',()=>{
 const f=fixture();try{
  const plan=f.preview(),original=f.policy(extra);
  assert.throws(()=>applyNativePurchasingShortlist(f.db,f.owner,f.scope,{...f.input,expectedPlanVersion:plan.planVersion,confirm:true,reason:'No local draft confirmation'},f.options),e=>e.status===400);
  f.db.exec("UPDATE shifts SET closed_at=NULL");assert.throws(()=>f.apply(plan),e=>e.status===409);f.db.exec("UPDATE shifts SET closed_at='2026-12-28T20:00:00Z'");
  const count=f.call('/counts','POST',{shiftId:'shift'});assert.ok(count.body.id);assert.throws(()=>f.apply(plan),e=>e.status===409);f.db.prepare("DELETE FROM stock_counts WHERE id=?").run(count.body.id);
  const draft=f.call('/requisitions','POST',{shiftId:'shift',mode:'manual'});assert.ok(draft.body.id);assert.throws(()=>f.apply(plan),e=>e.status===409);f.db.prepare("DELETE FROM stock_requisitions WHERE id=?").run(draft.body.id);
  f.db.exec("CREATE TABLE shift_reconciliations(tenant_id,location_id,status)");f.db.prepare("INSERT INTO shift_reconciliations VALUES(?,?,'draft')").run(tenant,location);assert.throws(()=>f.apply(plan),e=>e.status===409);f.db.exec("DELETE FROM shift_reconciliations");
  assert.deepEqual(f.policy(extra),original);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM native_purchasing_shortlist_audit').get().n,0);
  assert.equal(f.apply(f.preview()).status,'applied');
 }finally{f.close()}
});
test('new native category creation requires configured exact pinned source, reads remain available when disabled',()=>{const f=fixture();try{f.setRouteOptions({shortlistEnv:f.options.env});assert.equal(f.call('/purchasing-shortlist/categories','GET',{},f.owner).status,200);assert.equal(f.call('/purchasing-shortlist/categories','POST',{label:'New',confirm:true},f.owner).status,503);assert.equal(f.db.prepare("SELECT COUNT(*) n FROM stock_requisition_categories").get().n,4);const cfg={...f.options.env,V5_API_PREFIX:'/v5/api',V5_DATA_DIR:'/var/lib/customli-v5',V5_NATIVE_PURCHASING_SHORTLIST_SCOPE:tenant+'/'+location,V5_NATIVE_PURCHASING_SHORTLIST_SOURCE_SHA256:'0'.repeat(64)};f.setRouteOptions({shortlistEnv:cfg,readShortlistSource:()=>f.options.sourceBytes});assert.equal(f.call('/purchasing-shortlist/categories','POST',{label:'New',confirm:true},f.owner).status,503)}finally{f.close()}});
test('same supplier namespace required; external and SKU conflicts and visible legacy matches remain held even with terms approval',()=>{
 const f=fixture();try{
  const original=f.preview(),term=original.mappings.find(x=>x.sourceId===2).termVersion;
  const attempt={...f.input,approvedCurrentTerms:[{itemId:two,termVersion:term}]};
  f.db.exec("INSERT INTO purchasing_suppliers VALUES('wrong','Different supplier',1)");
  f.db.prepare("UPDATE food_ingredients SET supplier_id='wrong' WHERE id=?").run(two);
  let row=f.preview(attempt).mappings[1];assert.equal(row.status,'identity_conflict');assert.equal(row.itemId,null);
  f.db.prepare("UPDATE food_ingredients SET supplier_id='supplier',external_id='1' WHERE id=?").run(two);
  assert.equal(f.preview().mappings[0].status,'identity_conflict');
  f.db.prepare("UPDATE food_ingredients SET external_id='2',supplier_sku='SKU-1' WHERE id=?").run(two);
  assert.equal(f.preview().mappings[0].status,'identity_conflict');assert.equal(f.preview().mappings[1].status,'identity_conflict');
  f.db.prepare("UPDATE food_ingredients SET external_id='',supplier_sku='SKU-2' WHERE id=?").run(two);
  f.db.prepare("UPDATE food_ingredients SET supplier_sku='SKU-2' WHERE id=?").run(extra);
  row=f.preview(attempt).mappings[1];assert.equal(row.status,'identity_conflict');assert.equal(row.itemId,null);
 }finally{f.close()}
});
