import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {handleShiftValuation,valueShortfall} from '../shift-valuation.mjs';
const tenant='t',location='l',s='11111111-1111-4111-8111-111111111111',previous='22222222-2222-4222-8222-222222222222',order='33333333-3333-4333-8333-333333333333';
const opening='2026-12-29T14:00:00Z',closing='2026-12-29T20:30:00Z',count='2026-12-29T20:35:00Z',prior='2026-12-28T20:30:00Z';
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec(`CREATE TABLE stock_settings(tenant_id,location_id,timezone);
 CREATE TABLE restaurant_setup(id,organization_id,location_id,profile_json);
 CREATE TABLE shifts(id,tenant_id,opened_at,closed_at);
 CREATE TABLE orders(id,tenant_id,receipt_number,created_at,shift_id,channel_id,discount_total,status);
 CREATE TABLE order_items(id,order_id,product_id,name,price,quantity,discount_amount,partner_discount);
 CREATE TABLE order_item_modifiers(order_item_id);
 CREATE TABLE order_item_cost_snapshots(order_item_id,quantity,complete,per_item_cost_minor,total_cost_minor,components_json,reason);
 CREATE TABLE stock_counts(id,tenant_id,location_id,shift_id,status,schedule_id,submitted_at,nightly_snapshot_json);
 CREATE TABLE stock_count_entries(count_id,item_id,quantity_base);
 CREATE TABLE food_ingredients(id,name,tenant_id);
 CREATE TABLE daily_close_archives(tenant_id,location_id,shift_id);
 CREATE TABLE stock_movements(id,tenant_id,location_id,item_id,kind,quantity_base,source_ref,created_at);
 CREATE TABLE stock_item_policies(tenant_id,location_id,item_id,tolerance_base);
 CREATE TABLE stock_purchase_lines(id,purchase_id,item_id,purchased_base,received_base,rejected_base,total_price_minor);
 CREATE TABLE stock_purchases(id,tenant_id,location_id,status);
 CREATE TABLE stock_receipts(id,tenant_id,location_id,purchase_id,line_id,usable_base,rejected_base);
 CREATE TABLE stock_audit(tenant_id,location_id,entity,entity_id,action,next_json);
 INSERT INTO stock_settings VALUES('t','l','Asia/Bangkok');
 INSERT INTO food_ingredients VALUES('fries','Fries','t');
 INSERT INTO stock_item_policies VALUES('t','l','fries',0);
 INSERT INTO stock_purchase_lines VALUES('line','purchase','fries',5000,5000,0,50000);
 INSERT INTO stock_purchases VALUES('purchase','t','l','completed');
 INSERT INTO stock_receipts VALUES('receipt','t','l','purchase','line',5000,0);
 INSERT INTO stock_audit VALUES('t','l','receipt','receipt','confirmed','{"lineId":"line","receiptBaseUnit":"g","usable":5000,"rejected":0}');
 INSERT INTO stock_audit VALUES('t','l','purchase','purchase','recorded','[{"itemId":"fries","purchased":5000,"price":50000}]');
 `);
 db.prepare('INSERT INTO restaurant_setup VALUES(?,?,?,?)').run('primary',tenant,location,JSON.stringify({organizationId:tenant,locationId:location,currency:'THB',timezone:'Asia/Bangkok'}));
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?)').run(previous,tenant,'2026-12-28T14:00:00Z','2026-12-28T20:25:00Z');
 db.prepare('INSERT INTO shifts VALUES(?,?,?,?)').run(s,tenant,opening,closing);
 const unit=JSON.stringify([{id:'fries',name:'Fries',base_unit:'g'}]);
 db.prepare('INSERT INTO stock_counts VALUES(?,?,?,?,?,?,?,?)').run('prior',tenant,location,previous,'submitted',null,prior,unit);
 db.prepare('INSERT INTO stock_counts VALUES(?,?,?,?,?,?,?,?)').run('count',tenant,location,s,'submitted',null,count,unit);
 db.exec("INSERT INTO stock_count_entries VALUES('prior','fries',0),('count','fries',1000)");
 db.prepare('INSERT INTO stock_movements VALUES(?,?,?,?,?,?,?,?)').run('receipt-movement',tenant,location,'fries','receipt',5000,'receipt:receipt','2026-12-29T12:00:00Z');
 db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(order,tenant,99,'2026-12-29T19:00:00Z',s,'direct',0,'refunded');
 db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?,?,?)').run('item',order,'menu-fries','Fries',9900,20,0,0);
 db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,?,?,?,?,?)').run('item',20,1,1500,30000,JSON.stringify([{ingredient_id:'fries',line_type:'ingredient',stock_unit:'g',stock_base_per_item:150,per_serve_cost_minor:1500,cost_source:'purchasing'}]),'');
 return db;
}
const owner={role:'Owner',tenantId:tenant,onboardingLocationId:location};
function request(db,path='/shift-analytics/valuation?shiftId='+s,user=owner,method='GET'){
 const url=new URL('http://localhost'+path);let result;
 assert.equal(handleShiftValuation({db,url,p:url.pathname,user,method,res:{},send:(_,status,body)=>{result={status,body}},tenantId:tenant,locationId:location}),true);return result;
}
test('exact fries shortage, overnight opening date, fractional portions, recorded full prepared COGS after refund',()=>{
 const db=fixture(),{status,body}=request(db);assert.equal(status,200,JSON.stringify(body));const r=body.stock.rows[0];assert.equal(body.businessDate,'2026-12-29');assert.equal(r.usage,3000);assert.equal(r.expected,2000);assert.equal(r.actual,1000);assert.equal(r.variance,-1000);assert.equal(r.costLoss,10000);assert.equal(r.retailExposure,66000);assert.equal(r.profitExposure,null);assert.equal(r.portion.fullPortionCogs,null);assert.equal(r.portion.recordedPortionCogs,1500);assert.equal(r.portion.equivalentPortions,1000/150);assert.equal(body.orders.rows[0].cogs,30000);assert.equal(body.orders.rows[0].costQuality.status,'purchase_sourced');
 const detail=request(db,'/orders/'+order+'/valuation');assert.equal(detail.status,200);assert.equal(detail.body.cogs,30000);db.close();
});
test('manual estimate remains recorded but not verified profit; no guessed purchase cost',()=>{const db=fixture();db.exec("UPDATE order_item_cost_snapshots SET components_json=replace(components_json,'purchasing','manual estimate'); DELETE FROM stock_audit WHERE entity='purchase'");const {body}=request(db);const r=body.stock.rows[0];assert.equal(r.retailExposure,66000);assert.equal(r.costLoss,null);assert.equal(r.profitExposure,null);assert.equal(body.orders.rows[0].cogs,30000);assert.equal(body.orders.rows[0].costQuality.estimatedCogs,30000);assert.equal(body.orders.rows[0].costQuality.status,'contains_estimates');db.close()});
test('no exact sale-price or portion when modifier exists or different channels; no fabricated valuation',()=>{const db=fixture();db.exec("INSERT INTO order_item_modifiers VALUES('item')");let r=request(db).body.stock.rows[0];assert.equal(r.retailExposure,null);assert.equal(r.profitExposure,null);assert.equal(r.costLoss,10000);db.exec("DELETE FROM order_item_modifiers; UPDATE orders SET channel_id=NULL");r=request(db).body.stock.rows[0];assert.equal(r.retailExposure,null);db.close()});
test('surplus is not negative theft exposure, missing sale cost is not zero',()=>{const db=fixture();db.exec("UPDATE stock_count_entries SET quantity_base=3000 WHERE count_id='count'");let r=request(db).body.stock.rows[0];assert.equal(r.variance,1000);assert.equal(r.costLoss,null);assert.equal(r.retailExposure,null);db.exec("UPDATE order_item_cost_snapshots SET complete=0,total_cost_minor=NULL");let body=request(db).body;assert.equal(body.stock.rows[0].variance,null);assert.equal(body.orders.rows[0].cogs,null);assert.equal(body.orders.rows[0].knownCogs,null);db.close()});
test('deny manager, staff, POS owner, wrong tenant, duplicate parameters, writes and mixed tenant data',()=>{const db=fixture();for(const u of [{...owner,role:'Manager'},{...owner,role:'Cashier'},{...owner,device:{}},{...owner,tenantId:'foreign'}])assert.equal(request(db,undefined,u).status,403);assert.equal(request(db,undefined,owner,'POST').status,405);assert.equal(request(db,'/shift-analytics/valuation?shiftId='+s+'&tenantId=foreign').status,400);db.exec("INSERT INTO shifts VALUES('foreign','foreign','2026-12-29T14:00:00Z','2026-12-29T20:30:00Z')");assert.equal(request(db).status,409);db.close()});
test('missing order lines invalidate stock rather than silently zero consumption',()=>{const db=fixture();db.exec("DELETE FROM order_items");let body=request(db).body;assert.equal(body.stock.rows[0].variance,null);assert.equal(body.orders.rows[0].cogs,null);db.close()});
test('pure estimates never aggregate stock cost with alternative retail or margin',()=>{assert.deepEqual(valueShortfall({variance:-1000,portion:{quantity:150,salePrice:9900,fullPortionCogs:1500},costBasis:{unitCostMinor:10}}),{costLoss:10000,retailExposure:66000,profitExposure:56000,portion:{quantity:150,salePrice:9900,fullPortionCogs:1500,equivalentPortions:1000/150}});assert.equal(valueShortfall({variance:1000}).retailExposure,null)});
test('multiple channels with distinct recorded prices cannot choose a retail valuation; prepared modifier costs remain counted once',()=>{
 const db=fixture();
 db.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run('order-two',tenant,100,'2026-12-29T18:30:00Z',s,'grab',0,'paid');
 db.prepare('INSERT INTO order_items VALUES(?,?,?,?,?,?,?,?)').run('item-two','order-two','menu-fries','Fries',11900,1,0,0);
 const parts=JSON.stringify([{ingredient_id:'fries',line_type:'ingredient',stock_unit:'g',stock_base_per_item:150,per_serve_cost_minor:1500,cost_source:'purchasing'}]);
 db.prepare('INSERT INTO order_item_cost_snapshots VALUES(?,?,?,?,?,?,?)').run('item-two',1,1,1500,1500,parts,'');
 let body=request(db).body;assert.equal(body.stock.rows[0].usage,3150);assert.equal(body.stock.rows[0].retailExposure,null);assert.equal(body.stock.rows[0].costLoss,8500);
 // A meal-deal line containing a second ingredient contributes to consumption
 // but is never selected as a standalone retail equivalent.
 db.prepare("UPDATE order_items SET product_id='meal',price=25000 WHERE id='item-two'").run();
 const meal=JSON.stringify([...JSON.parse(parts),{ingredient_id:'bun',line_type:'ingredient',stock_unit:'each',stock_base_per_item:1,per_serve_cost_minor:500,cost_source:'purchasing'},{ingredient_id:'fries',line_type:'modifier',stock_unit:'g',stock_base_per_item:50,cost_minor:500}]);
 db.prepare("UPDATE order_item_cost_snapshots SET components_json=?,per_item_cost_minor=2500,total_cost_minor=2500 WHERE order_item_id='item-two'").run(meal);
 db.exec("INSERT INTO order_item_modifiers VALUES('item-two')");
 body=request(db).body;assert.equal(body.stock.rows[0].usage,3200);assert.equal(body.stock.rows[0].retailExposure,52800);assert.equal(body.orders.rows.find(r=>r.orderId==='order-two').cogs,2500);assert.equal(body.orders.rows.find(r=>r.orderId==='order-two').costQuality.status,'unverified');db.close()
});
test('mismatched snapshot count/total and invalid purchase pack evidence never silently zero cost',()=>{const db=fixture();db.exec("UPDATE order_item_cost_snapshots SET total_cost_minor=29000; UPDATE stock_purchase_lines SET purchased_base=2500");const b=request(db).body;assert.equal(b.orders.rows[0].cogs,null);assert.equal(b.stock.rows[0].costLoss,null);db.close()});
test('manual packaging with nullable ingredient ID retains exact line label, estimate and unclassified residual',()=>{const db=fixture();const parts=[{ingredient_id:'fries',line_type:'ingredient',stock_unit:'g',stock_base_per_item:150,per_serve_cost_minor:1500,cost_source:'purchasing',ingredient_name:'Fries'},{ingredient_id:null,line_type:'packaging',per_serve_cost_minor:2000,cost_source:'manual estimate',line_name:'Packaging allowance'}];db.prepare('UPDATE order_item_cost_snapshots SET per_item_cost_minor=3500,total_cost_minor=70000,components_json=?').run(JSON.stringify(parts));const row=request(db,'/orders/'+order+'/valuation').body;assert.equal(row.cogs,70000);assert.equal(row.costQuality.status,'contains_estimates');assert.equal(row.costQuality.estimatedCogs,40000);assert.equal(row.costQuality.components[1].ingredientId,null);assert.equal(row.costQuality.components[1].name,'Packaging allowance');db.close()});
import {closingManualPurchaseEvidence,guardManualPurchaseVariance} from '../stock-closing-manual-evidence.mjs';
import {createHash} from 'node:crypto';
const fingerprint=createHash('sha256').update(JSON.stringify({receipts:[],unassigned:[]})).digest('hex');
function declaration(db,{decision='additional',entries=[{itemId:'fries',name:'Fries',quantity:1,unit:'kg',quantityBase:1000,baseUnit:'g'}],unassigned=0,proof=true,countId='count'}={}){
 db.exec('CREATE TABLE stock_closing_purchase_declarations(tenant_id,location_id,shift_id,status,count_id,revision,decision,entries_json,receipts_json,receipt_fingerprint,unassigned_count,confirmed_at,finalized_at)');
 db.prepare('INSERT INTO stock_closing_purchase_declarations VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(tenant,location,s,'finalized',countId,1,decision,JSON.stringify(entries),'[]',fingerprint,unassigned,closing,count);
 db.exec('ALTER TABLE stock_audit ADD COLUMN previous_json');
 if(proof)db.prepare('INSERT INTO stock_audit(tenant_id,location_id,entity,entity_id,action,next_json,previous_json) VALUES(?,?,?,?,?,?,?)').run(tenant,location,'closing_purchase_declaration',s,'finalized',JSON.stringify({countId,fingerprint}),JSON.stringify({revision:1}));
}
test('finalized extra manual purchase retains actual, used and recorded receipts but MUST NOT post or compute false variance',()=>{const db=fixture();declaration(db);const n=db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n;const b=request(db).body;const r=b.stock.rows[0];assert.equal(b.stock.status,'partial');assert.equal(r.actual,1000);assert.equal(r.usage,3000);assert.equal(r.purchases,5000);assert.equal(r.expected,null);assert.equal(r.variance,null);assert.equal(r.costLoss,null);assert.equal(r.retailExposure,null);assert.equal(r.manualPurchaseEvidence.entries[0].quantityBase,1000);assert.equal(r.manualPurchaseEvidence.ledgerPosting,'not_posted');assert.equal(db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n,n);const review=closingManualPurchaseEvidence(db,{tenant,location},s,'count');assert.equal(guardManualPurchaseVariance({expected:2000,difference:-1000},review,'fries').expected,null);assert.equal(guardManualPurchaseVariance({expected:42,difference:0},review,'other').expected,42);db.close()});
test('explicit none and valid receipt assignment allows original exact variance; unassigned receipts require owner review',()=>{const db=fixture();declaration(db,{decision:'none',entries:[]});assert.equal(request(db).body.stock.rows[0].variance,-1000);db.exec('UPDATE stock_closing_purchase_declarations SET unassigned_count=1');const r=request(db).body.stock.rows[0];assert.equal(r.variance,null);assert.equal(r.manualPurchaseEvidence.unassignedCount,1);db.close()});
test('malformed declaration, count mismatch and missing finalization audit never silently treated as no purchases',()=>{for(const options of [{proof:false},{countId:'wrong'},{entries:[{itemId:'unknown',name:'Unknown unit',quantity:1,quantityBase:1,baseUnit:'box',unit:'box'}]}]){const db=fixture();declaration(db,options);const r=request(db).body.stock.rows[0];assert.equal(r.expected,null);assert.equal(r.variance,null);assert.equal(r.manualPurchaseEvidence.status,'review_required');db.close()}});

test('sale-time owner-attested receipt revision is distinct from legacy purchasing, scoped to immutable revision and exact effective evidence',()=>{
 const db=fixture();
 db.exec('CREATE TABLE verified_recipe_cost_revisions(id,tenant_id,location_id,recipe_id,revision,approved_at,lines_json)');
 const revisionId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',evidence={receiptId:'receipt',purchaseId:'purchase',supplierId:'supplier',baseUnit:'g',unitCostMinor:10,effectiveAt:'2026-12-28T20:00:00Z',source:'owner_attested_recorded_receipt'};
 db.prepare('INSERT INTO verified_recipe_cost_revisions VALUES(?,?,?,?,?,?,?)').run(revisionId,tenant,location,'recipe',2,'2026-12-29T13:00:00Z',JSON.stringify([{ingredientId:'fries',baseUnit:'g',evidence:{...evidence,ownerInvoiceReference:'private owner invoice reference'}}]));
 const approved={ingredient_id:'fries',name:'Fries',line_type:'ingredient',stock_unit:'g',stock_base_per_item:150,per_serve_cost_minor:1500,cost_source:'approved purchase revision',cost_revision_id:revisionId,cost_revision_status:'approved',cost_evidence:evidence};
 const update=parts=>db.prepare('UPDATE order_item_cost_snapshots SET components_json=?').run(JSON.stringify(parts));
 update([approved]);let row=request(db,'/orders/'+order+'/valuation').body;
 assert.equal(row.costQuality.status,'owner_attested_receipt');assert.equal(row.costQuality.approvedReceiptCogs,30000);assert.equal(row.costQuality.purchaseSourcedCogs,0);assert.equal(row.costQuality.fullyApprovedLines,1);assert.deepEqual(row.costQuality.revisionIds,[revisionId]);assert.equal(row.costQuality.components[0].revision,2);assert.equal(row.costQuality.components[0].receiptId,'receipt');assert.equal(row.costQuality.components[0].evidenceSource,'owner_attested_recorded_receipt');assert.ok(!JSON.stringify(row).includes('private owner invoice reference'));
 update([{...approved,cost_revision_status:'review_required'}]);row=request(db,'/orders/'+order+'/valuation').body;assert.equal(row.costQuality.status,'review_required');assert.equal(row.costQuality.reviewRequiredCogs,30000);assert.equal(row.costQuality.approvedReceiptCogs,0);assert.equal(row.costQuality.components[0].revisionStatus,'review_required');
 const stock=request(db).body.stock.rows[0];assert.equal(stock.profitExposure,null);
 update([{...approved,per_serve_cost_minor:1000},{ingredient_id:'pack',line_type:'packaging',per_serve_cost_minor:500,cost_source:'purchasing'}]);row=request(db,'/orders/'+order+'/valuation').body;assert.equal(row.costQuality.status,'mixed_sources');assert.equal(row.costQuality.approvedReceiptCogs,20000);assert.equal(row.costQuality.purchaseSourcedCogs,10000);
 update([{...approved,per_serve_cost_minor:1000},{ingredient_id:null,line_type:'packaging',per_serve_cost_minor:500,cost_source:'manual estimate'}]);row=request(db,'/orders/'+order+'/valuation').body;assert.equal(row.costQuality.status,'contains_estimates');assert.equal(row.costQuality.estimatedCogs,10000);assert.equal(row.costQuality.approvedReceiptCogs,20000);
 update([{...approved,cost_evidence:{...evidence,unitCostMinor:11}}]);row=request(db,'/orders/'+order+'/valuation').body;assert.equal(row.costQuality.status,'unverified');assert.equal(row.costQuality.approvedReceiptCogs,0);assert.equal(row.costQuality.components[0].revisionId,undefined);
 update([approved]);db.exec("UPDATE verified_recipe_cost_revisions SET tenant_id='foreign'");assert.equal(request(db,'/orders/'+order+'/valuation').body.costQuality.status,'unverified');db.exec("UPDATE verified_recipe_cost_revisions SET tenant_id='t',approved_at='2026-12-30T00:00:00Z'");assert.equal(request(db,'/orders/'+order+'/valuation').body.costQuality.status,'unverified');
 db.close();
});