import test from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {resolve,join} from 'node:path';import {pathToFileURL} from 'node:url';
const [candidateDir,fallbackDir]=process.argv.slice(2);assert.ok(candidateDir&&fallbackDir);const moduleAt=(dir,name)=>import(pathToFileURL(join(resolve(dir),name)).href);
const {handleProspectiveRecipePreview}=await moduleAt(fallbackDir,'prospective-recipe-cost.mjs');
const tenant='t',location='l',recipeId='recipe',owner={role:'Owner',tenantId:tenant,onboardingLocationId:location},env={V5_PROSPECTIVE_COST_PREVIEW_SCOPE:'t/l'};
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE stock_settings(tenant_id,location_id,timezone);
 CREATE TABLE restaurant_setup(id,organization_id,location_id,profile_json);
 CREATE TABLE food_recipes(id PRIMARY KEY,tenant_id,name,yield_quantity,yield_unit,packaging_cost_minor,waste_percent,product_id,updated_at,target_price_minor,direct_price_minor,delivery_price_minor,historical_metadata);
 CREATE TABLE food_ingredients(id PRIMARY KEY,tenant_id,name,base_unit,currency,active,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,category_id);
 CREATE TABLE recipe_cost_lines(id,recipe_id,item_id,line_type,quantity,unit_used,waste_percent,manual_unit_cost_minor,sort_order);
 CREATE TABLE manual_recipe_cost_lines(id,recipe_id,line_type,name,quantity,unit_used,waste_percent,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,manual_line_cost_minor,costing_incomplete,sort_order);
 CREATE TABLE food_manual_recipe_stock_links(manual_line_id,ingredient_id,stock_unit);
 CREATE TABLE products(id,name,price);
 CREATE TABLE recipe_menu_links(recipe_id,product_id);
 CREATE TABLE purchasing_suppliers(id,tenant_id);
 CREATE TABLE stock_receipts(id,tenant_id,location_id,purchase_id,line_id,usable_base,rejected_base,received_at);
 CREATE TABLE stock_purchases(id,tenant_id,location_id,status,purchased_at);
 CREATE TABLE stock_purchase_lines(id,purchase_id,item_id,supplier_id,purchased_base,received_base,rejected_base,total_price_minor);
 CREATE TABLE stock_audit(tenant_id,location_id,entity,entity_id,action,next_json);
 INSERT INTO stock_settings VALUES('t','l','Asia/Bangkok');
 INSERT INTO food_recipes VALUES('recipe','t','Fries batch',10,'portions',0,0,NULL,'2026-12-28T00:00:00Z',9900,9900,NULL,'{}');
 INSERT INTO food_ingredients VALUES('fries','t','Fries','g','THB',1,1,'kg',1,'each',12900,NULL);
 INSERT INTO recipe_cost_lines VALUES('canonical','recipe','fries','ingredient',1.5,'kg',0,NULL,0);
 INSERT INTO purchasing_suppliers VALUES('supplier','t');
 INSERT INTO stock_purchases VALUES('purchase','t','l','completed','2026-12-28T00:00:00Z');
 INSERT INTO stock_purchase_lines VALUES('purchase-line','purchase','fries','supplier',2000,2000,0,12900);
 INSERT INTO stock_receipts VALUES('receipt','t','l','purchase','purchase-line',2000,0,'2026-12-28T01:00:00Z');
 INSERT INTO stock_audit VALUES('t','l','receipt','receipt','confirmed','{"lineId":"purchase-line","receiptBaseUnit":"g","usable":2000,"rejected":0}');
 INSERT INTO stock_audit VALUES('t','l','purchase','purchase','recorded','[{"itemId":"fries","purchased":2000,"price":12900}]');
 `);
 db.prepare('INSERT INTO restaurant_setup VALUES(?,?,?,?)').run('primary',tenant,location,JSON.stringify({organizationId:tenant,locationId:location,currency:'THB',timezone:'Asia/Bangkok'}));
 return db;
}
function request(db,{method='GET',b,user=owner,flags=env,path='/recipe-costing/verified-preview'+(method==='GET'?'?recipeId=recipe':'')}={}){
 const url=new URL('http://localhost'+path);let result;assert.equal(handleProspectiveRecipePreview({db,user,url,p:url.pathname,method,b,res:{},send:(_,status,body)=>{result={status,body}},tenantId:tenant,locationId:location,env:flags}),true);return result;
}
const select=(db,lineId='canonical',receiptId='receipt')=>request(db,{method:'POST',b:{recipeId,selections:[{lineId,receiptId}]}});
const {approveProspectiveCost,handleProspectiveCostRevision}=await moduleAt(candidateDir,'prospective-cost-revision.mjs');
const {approveProspectiveCost:fallbackApprove,handleProspectiveCostRevision:fallbackHandler}=await moduleAt(fallbackDir,'prospective-cost-revision.mjs');
const {snapshotSaleCost,migrateSaleCosts}=await moduleAt(fallbackDir,'sales-costs.mjs');
const revisionEnv={PLATFORM_TENANT_ID:'t',PLATFORM_LOCATION_ID:'l',V5_PROSPECTIVE_COST_REVISION_SCOPE:'t/l'};
const approver={...owner,id:'owner-id'};
function extend(db){
 db.exec("ALTER TABLE food_ingredients ADD COLUMN supplier_id; ALTER TABLE food_ingredients ADD COLUMN supplier_sku; UPDATE food_ingredients SET supplier_id='supplier',supplier_sku='FRIES-2KG'; CREATE TABLE food_recipe_components(recipe_id,ingredient_id,quantity); CREATE TABLE orders(id PRIMARY KEY,tenant_id,status,created_at); CREATE TABLE order_items(id PRIMARY KEY,order_id,product_id,quantity); CREATE TABLE modifier_options(id PRIMARY KEY); CREATE TABLE order_item_modifiers(order_item_id,option_id,option_name,quantity); INSERT INTO recipe_menu_links VALUES('recipe','fries-menu')");
 migrateSaleCosts(db);
}
const purchaseEvidence=(lineId='canonical')=>({lineId,supplierSku:'FRIES-2KG',packQuantityBase:2000,packCount:1,invoiceReference:'Owner-confirmed synthetic invoice'});
function approvalBody(db,{expectedRevision=0,lineId='canonical'}={}){
 const preview=select(db,lineId);
 assert.equal(preview.status,200,JSON.stringify(preview.body));return {recipeId,selections:[{lineId,receiptId:'receipt'}],fingerprint:preview.body.fingerprint,expectedRevision,confirm:true,reason:'Verified measured pack and price',packEvidence:[purchaseEvidence(lineId)]};
}
function fallbackReadWrite(db,b,a){const before=JSON.stringify(db.prepare('SELECT * FROM verified_recipe_cost_revisions').all());const denial={...b,expectedRevision:a.revision};assert.throws(()=>fallbackApprove({db,user:approver,env:revisionEnv,body:denial}),e=>e.status===503);const call=(method,user=approver,env=revisionEnv)=>{const url=new URL('http://localhost/recipe-costing/verified-revision'+(method==='GET'?'?recipeId='+encodeURIComponent(b.recipeId):''));let result;assert.equal(fallbackHandler({db,user,url,p:url.pathname,method,b:denial,res:{},send:(_,status,body)=>result={status,body},env}),true);return result};assert.equal(call('GET').body.revision.id,a.id);assert.equal(call('POST').status,503);assert.equal(call('GET',{...approver,role:'Manager'}).status,403);assert.equal(call('GET',approver,{}).status,409);assert.equal(JSON.stringify(db.prepare('SELECT * FROM verified_recipe_cost_revisions').all()),before)}
function approve(db,b=approvalBody(db)){const a=approveProspectiveCost({db,user:approver,env:revisionEnv,body:b});fallbackReadWrite(db,b,a);return a}
function sale(db,id,{qty=1,mods=[],env=revisionEnv}={}){
 db.prepare("INSERT INTO orders VALUES(?,?,'paid',?)").run('order-'+id,'t',new Date().toISOString());
 db.prepare("INSERT INTO order_items VALUES(?,?,?,?)").run(id,'order-'+id,'fries-menu',qty);
 for(const m of mods)db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?)').run(id,m.id,m.name,m.quantity);
 snapshotSaleCost(db,id,'fries-menu',qty,{env});
 return db.prepare('SELECT * FROM order_item_cost_snapshots WHERE order_item_id=?').get(id);
}
test('prospective-01: owner explicitly approves prospective corrected 2kg pack; no price rewrite; immutable sale survives later catalogue price and refund',()=>{
 const db=fixture();extend(db);
 // Existing malformed 1kg catalogue cannot be approved on a 2kg receipt.
 const initial=approvalBody(db);assert.throws(()=>approve(db,initial),e=>e.status===409);assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='verified_recipe_cost_revisions'").get(),undefined);
 db.exec("UPDATE food_ingredients SET pack_quantity=2");const before=db.prepare('SELECT * FROM food_ingredients').get();
 const a=approve(db);assert.equal(a.revision,1);assert.equal(a.perServeCostMinor,968);assert.deepEqual(db.prepare('SELECT * FROM food_ingredients').get(),before);
 const x=sale(db,'first',{qty:2});assert.equal(x.total_cost_minor,1936);const component=JSON.parse(x.components_json)[0];assert.equal(component.cost_revision_id,a.id);assert.equal(component.cost_evidence.receiptId,'receipt');assert.equal(component.cost_evidence.ownerInvoiceReference,undefined);
 db.exec("UPDATE food_ingredients SET pack_cost_minor=99999; UPDATE orders SET status='refunded' WHERE id='order-first'");
 const y=sale(db,'second');assert.equal(y.per_item_cost_minor,968);assert.equal(JSON.parse(y.components_json)[0].cost_revision_status,'review_required');assert.equal(component.cost_revision_status,'approved');assert.equal(db.prepare("SELECT total_cost_minor FROM order_item_cost_snapshots WHERE order_item_id='first'").get().total_cost_minor,1936);
 assert.throws(()=>db.exec("UPDATE verified_recipe_cost_revisions SET per_serve_cost_minor=1"));assert.throws(()=>db.exec("DELETE FROM verified_recipe_cost_revisions"));assert.throws(()=>approve(db,approvalBody(db,{expectedRevision:0})),e=>e.status===409);
 db.close();
});
test('prospective-02: missing pack evidence, stale fingerprint, wrong owner scope, disabled flag deny; changed yield leaves new sale standard not certified',()=>{
 const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2");const body=approvalBody(db);
 assert.throws(()=>approveProspectiveCost({db,user:approver,env:{},body}),e=>e.status===409);
 assert.throws(()=>approveProspectiveCost({db,user:{...approver,role:'Manager'},env:revisionEnv,body}),e=>e.status===403);
 assert.throws(()=>approve(db,{...body,packEvidence:[]}),e=>e.status===400);
 assert.throws(()=>approve(db,{...body,fingerprint:'wrong'}),e=>e.status===409);
 approve(db,body);db.exec("UPDATE food_recipes SET yield_quantity=5,updated_at='changed'");
 const x=sale(db,'changed');assert.equal(x.per_item_cost_minor,1935);assert.equal(JSON.parse(x.components_json)[0].cost_revision_id,undefined);
 db.close();
});
test('prospective-03: same exact approved ingredient direct modifier adds cost once; modifier recipe approval and bundle ingredients use frozen cost',()=>{
 const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2; INSERT INTO modifier_options VALUES('extra'),('meal'); INSERT INTO food_modifier_ingredients VALUES('extra','fries',50)");
 const a=approve(db);
 const x=sale(db,'extra-sale',{mods:[{id:'extra',name:'Extra fries',quantity:2}]});
 assert.equal(x.per_item_cost_minor,1613);assert.equal(JSON.parse(x.components_json)[1].cost_revision_id,a.id);
 // A second exact recipe is a meal component; it receives an independent approved revision.
 db.exec("INSERT INTO food_recipes SELECT 'side',tenant_id,'Side fries',yield_quantity,yield_unit,packaging_cost_minor,waste_percent,NULL,updated_at,target_price_minor,direct_price_minor,delivery_price_minor,historical_metadata FROM food_recipes WHERE id='recipe'; INSERT INTO recipe_cost_lines SELECT 'side-line','side',item_id,line_type,quantity,unit_used,waste_percent,manual_unit_cost_minor,sort_order FROM recipe_cost_lines WHERE id='canonical'; INSERT INTO food_modifier_recipe_links VALUES('meal','side')");
 const p=request(db,{method:'POST',b:{recipeId:'side',selections:[{lineId:'side-line',receiptId:'receipt'}]}});assert.equal(p.status,200,JSON.stringify(p.body));
 const side=approve(db,{recipeId:'side',selections:[{lineId:'side-line',receiptId:'receipt'}],fingerprint:p.body.fingerprint,expectedRevision:0,confirm:true,reason:'Side recipe verified',packEvidence:[purchaseEvidence('side-line')]});
 const y=sale(db,'meal-sale',{mods:[{id:'meal',name:'Meal side',quantity:1}]});assert.equal(y.per_item_cost_minor,1936);assert.equal(JSON.parse(y.components_json)[1].cost_revision_id,side.id);
 db.close();
});

test('prospective-04: actual revision handler requires exact scoped Owner, GET current revision and explicit POST; no hidden writes on invalid requests',()=>{
 const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2");const body=approvalBody(db);
 const call=(method,user=approver,env=revisionEnv,b=body)=>{const url=new URL('http://localhost/recipe-costing/verified-revision'+(method==='GET'?'?recipeId=recipe':''));let result;assert.equal(handleProspectiveCostRevision({db,user,url,p:url.pathname,method,b,res:{},send:(_,status,body)=>{result={status,body}},env}),true);return result;};
 assert.equal(call('GET').body.revision,null);assert.equal(call('POST',approver,{},body).status,409);assert.equal(call('POST',{...approver,device:{}},revisionEnv,body).status,403);assert.equal(call('POST',approver,revisionEnv,{...body,confirm:false}).status,400);const a=call('POST');assert.equal(a.status,201,JSON.stringify(a.body));assert.equal(call('GET').body.revision.id,a.body.revision.id);assert.equal(call('POST').status,409);fallbackReadWrite(db,body,a.body.revision);db.close();
});
test('prospective-05: true two-ingredient bundle uses both frozen lines; remove ingredient cost once; missing mapping remains incomplete',()=>{
 const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2; INSERT INTO food_ingredients VALUES('bun','t','Bun','each','THB',1,10,'each',1,'each',2500,NULL,'supplier','BUN-10'); INSERT INTO recipe_cost_lines VALUES('bun-line','recipe','bun','ingredient',10,'each',0,NULL,1); INSERT INTO stock_purchases VALUES('bun-purchase','t','l','completed','2026-12-28T00:00:00Z'); INSERT INTO stock_purchase_lines VALUES('bun-purchase-line','bun-purchase','bun','supplier',10,10,0,2500); INSERT INTO stock_receipts VALUES('bun-receipt','t','l','bun-purchase','bun-purchase-line',10,0,'2026-12-28T01:00:00Z'); INSERT INTO stock_audit VALUES('t','l','receipt','bun-receipt','confirmed','{\"lineId\":\"bun-purchase-line\",\"receiptBaseUnit\":\"each\",\"usable\":10,\"rejected\":0}'); INSERT INTO stock_audit VALUES('t','l','purchase','bun-purchase','recorded','[{\"itemId\":\"bun\",\"purchased\":10,\"price\":2500}]'); INSERT INTO modifier_options VALUES('remove-bun'),('unknown'); INSERT INTO food_modifier_removal_ingredients VALUES('remove-bun','bun')");
 const selections=[{lineId:'canonical',receiptId:'receipt'},{lineId:'bun-line',receiptId:'bun-receipt'}];
 const preview=request(db,{method:'POST',b:{recipeId,selections}});assert.equal(preview.status,200,JSON.stringify(preview.body));
 const a=approve(db,{recipeId,selections,fingerprint:preview.body.fingerprint,expectedRevision:0,confirm:true,reason:'Bundle measured',packEvidence:[purchaseEvidence(),{lineId:'bun-line',supplierSku:'BUN-10',packQuantityBase:10,packCount:1,invoiceReference:'Bun invoice'}]});
 assert.equal(a.perServeCostMinor,1218);
 const x=sale(db,'bundle',{qty:2});assert.equal(x.total_cost_minor,2436);
 const y=sale(db,'no-bun',{mods:[{id:'remove-bun',name:'No bun',quantity:1}]});assert.equal(y.per_item_cost_minor,968);assert.equal(JSON.parse(y.components_json).find(c=>c.component_source==='remove_parent').cost_revision_id,a.id);
 const z=sale(db,'unmapped',{mods:[{id:'unknown',name:'Unknown',quantity:1}]});assert.equal(z.complete,0);assert.equal(z.total_cost_minor,null);db.close();
});
test('prospective-06: approval cannot select older price when newer exact qualifying receipt is recorded',()=>{const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2; INSERT INTO stock_purchases VALUES('new-purchase','t','l','completed','2026-12-28T02:00:00Z'); INSERT INTO stock_purchase_lines VALUES('new-line','new-purchase','fries','supplier',2000,2000,0,13900); INSERT INTO stock_receipts VALUES('new-receipt','t','l','new-purchase','new-line',2000,0,'2026-12-28T03:00:00Z'); INSERT INTO stock_audit VALUES('t','l','receipt','new-receipt','confirmed','{\"lineId\":\"new-line\",\"receiptBaseUnit\":\"g\",\"usable\":2000,\"rejected\":0}'); INSERT INTO stock_audit VALUES('t','l','purchase','new-purchase','recorded','[{\"itemId\":\"fries\",\"purchased\":2000,\"price\":13900}]')");assert.throws(()=>approve(db),e=>e.status===409);const selections=[{lineId:'canonical',receiptId:'new-receipt'}],p=request(db,{method:'POST',b:{recipeId,selections}});const a=approve(db,{recipeId,selections,fingerprint:p.body.fingerprint,expectedRevision:0,confirm:true,reason:'Newest recorded receipt',packEvidence:[purchaseEvidence()]});assert.equal(a.perServeCostMinor,1043);db.close()});
test('prospective-07: newer recorded receipt signals future approved STANDARD review without auto-repricing immutable snapshot',()=>{const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2");const a=approve(db);const before=sale(db,'first-standard');assert.equal(JSON.parse(before.components_json)[0].cost_revision_status,'approved');db.exec("INSERT INTO stock_purchases VALUES('later','t','l','completed','2026-12-29T01:00:00Z'); INSERT INTO stock_purchase_lines VALUES('later-line','later','fries','supplier',2000,2000,0,15900); INSERT INTO stock_receipts VALUES('later-receipt','t','l','later','later-line',2000,0,'2026-12-29T02:00:00Z')");const after=sale(db,'review-standard');assert.equal(after.per_item_cost_minor,before.per_item_cost_minor);const part=JSON.parse(after.components_json)[0];assert.equal(part.cost_revision_id,a.id);assert.equal(part.cost_revision_status,'review_required');assert.equal(JSON.parse(db.prepare("SELECT components_json FROM order_item_cost_snapshots WHERE order_item_id='first-standard'").get().components_json)[0].cost_revision_status,'approved');db.close()});
test('prospective-08: lost or altered selected receipt audit leaves historical standard intact and flags only future sale for review',()=>{const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2");approve(db);const before=sale(db,'verified-before');assert.equal(JSON.parse(before.components_json)[0].cost_revision_status,'approved');db.exec("DELETE FROM stock_audit WHERE entity='receipt'");const later=sale(db,'receipt-proof-missing');assert.equal(later.per_item_cost_minor,before.per_item_cost_minor);assert.equal(JSON.parse(later.components_json)[0].cost_revision_status,'review_required');assert.equal(JSON.parse(db.prepare("SELECT components_json FROM order_item_cost_snapshots WHERE order_item_id='verified-before'").get().components_json)[0].cost_revision_status,'approved');db.close()});