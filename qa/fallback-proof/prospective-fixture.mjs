import test from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {handleProspectiveRecipePreview} from './prospective-recipe-cost.mjs';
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
import {approveProspectiveCost,handleProspectiveCostRevision} from './prospective-cost-revision.mjs';
import {snapshotSaleCost,migrateSaleCosts} from './sales-costs.mjs';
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
function approve(db,b=approvalBody(db)){return approveProspectiveCost({db,user:approver,env:revisionEnv,body:b})}
function sale(db,id,{qty=1,mods=[],env=revisionEnv}={}){
 db.prepare("INSERT INTO orders VALUES(?,?,'paid',?)").run('order-'+id,'t',new Date().toISOString());
 db.prepare("INSERT INTO order_items VALUES(?,?,?,?)").run(id,'order-'+id,'fries-menu',qty);
 for(const m of mods)db.prepare('INSERT INTO order_item_modifiers VALUES(?,?,?,?)').run(id,m.id,m.name,m.quantity);
 snapshotSaleCost(db,id,'fries-menu',qty,{env});
 return db.prepare('SELECT * FROM order_item_cost_snapshots WHERE order_item_id=?').get(id);
}
import {createHash} from 'node:crypto';
import {approveProspectiveCost as fallbackApprove,handleProspectiveCostRevision as fallbackHandler} from './prospective-cost-revision.mjs?fallback';
import {snapshotSaleCost as fallbackSnapshot} from './sales-costs.mjs?fallback';
const db=fixture();extend(db);db.exec("UPDATE food_ingredients SET pack_quantity=2");const approval=approve(db);const first=sale(db,'first',{qty:2});const rows=()=>JSON.stringify(db.prepare('SELECT * FROM verified_recipe_cost_revisions').all());const historical=()=>createHash('sha256').update(JSON.stringify(db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='first'").get())).digest('hex');const before=rows(),h=historical();assert.throws(()=>fallbackApprove({db,user:approver,env:revisionEnv,body:approvalBody(db,{expectedRevision:1})}),e=>e.status===503);let result;const url=new URL('https://example.test/recipe-costing/verified-revision?recipeId=recipe');fallbackHandler({db,user:approver,url,p:url.pathname,method:'GET',res:{},send:(_,status,body)=>result={status,body},env:revisionEnv});assert.equal(result.status,200);assert.equal(result.body.revision.id,approval.id);db.prepare("INSERT INTO orders VALUES(?,?,'paid',?)").run('order-fallback','t',new Date().toISOString());db.prepare("INSERT INTO order_items VALUES(?,?,?,?)").run('fallback','order-fallback','fries-menu',2);fallbackSnapshot(db,'fallback','fries-menu',2,{env:revisionEnv});const fb=db.prepare("SELECT * FROM order_item_cost_snapshots WHERE order_item_id='fallback'").get();assert.equal(fb.total_cost_minor,first.total_cost_minor);assert.equal(JSON.parse(fb.components_json)[0].cost_revision_id,approval.id);assert.equal(rows(),before);assert.equal(historical(),h);assert.equal(sale(db,'return',{qty:2}).total_cost_minor,first.total_cost_minor);db.close();console.log('PASS candidate→fallback→candidate prospective checkout frozen cost and revision/history unchanged; fallback writes held, GET available');