import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel} from '../food-model.mjs';
import {migratePurchasing} from '../purchasing.mjs';
import {migrateRecipeCosting} from '../recipe-costing.mjs';
import {migrateStockControl,handleStockControl} from '../stock-control.mjs';
import {migrateShiftReconciliation} from '../shift-reconciliation.mjs';
import {permitsStaffRequest} from '../staff-app-access.mjs';
const tenant='a',location='one';
const user=(grant)=>({id:grant||'fixture-owner',role:grant?'Staff':'Owner',tenantId:tenant,intelligenceLocationVerified:true,...(grant?{permissions:new Set([grant])}:{})});
function call(db,path,u,method='GET',body={}){let result;handleStockControl(new URL('https://example.test/v5/api/stock-control'+path),method,{writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}},db,u,body);return result}
function scoped(fn){const previous=[process.env.PLATFORM_TENANT_ID,process.env.PLATFORM_LOCATION_ID];process.env.PLATFORM_TENANT_ID=tenant;process.env.PLATFORM_LOCATION_ID=location;try{return fn()}finally{for(const [idx,key] of ['PLATFORM_TENANT_ID','PLATFORM_LOCATION_ID'].entries())previous[idx]===undefined?delete process.env[key]:process.env[key]=previous[idx]}}
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT NOT NULL,category TEXT NOT NULL,price INTEGER NOT NULL,image TEXT DEFAULT '',active INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT UNIQUE,sort_order INTEGER DEFAULT 0,active INTEGER DEFAULT 1);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT NOT NULL,closed_at TEXT,opening_cash INTEGER NOT NULL,tenant_id TEXT);
 CREATE TABLE orders(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,status TEXT NOT NULL);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id));
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,quantity INTEGER NOT NULL,complete INTEGER NOT NULL,reason TEXT NOT NULL,components_json TEXT NOT NULL);
 INSERT INTO shifts VALUES('shift','2026-11-20T00:00:00Z',NULL,0,'a');`);
 migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);migrateStockControl(db);migrateShiftReconciliation(db);
 if(!db.prepare('PRAGMA table_info(food_ingredients)').all().some(c=>c.name==='tenant_id'))db.exec('ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT');
 const insert=db.prepare('INSERT INTO food_ingredients(id,name,tenant_id,active,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,each_quantity,each_unit) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
 for(const [id,name,scope,active] of [['beef','Beef',tenant,1],['inactive','Retired',tenant,0],['foreign','Foreign private item','b',1],['legacy','Unassigned item',null,1]])insert.run(id,name,scope,active,'g',1,'kg',12345,'2026-11-20',1,'each');
 assert.equal(call(db,'/settings',user(),'PUT',{model:'smart',countsEnabled:true,requisitionsEnabled:true,receivingRequired:true,timezone:'Asia/Bangkok'}).status,200);
 return db;
}
const snapshot=db=>JSON.stringify(['food_ingredients','stock_settings','stock_item_policies','stock_counts','stock_purchases','stock_purchase_lines','stock_receipts','stock_movements','stock_audit'].map(t=>db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all()));
test('exact gateway movement-only GET permission; no broad stock read or unrelated app mode',()=>{
 const permit=(g,path,method='GET',mode)=>permitsStaffRequest({permissions:new Set(['applications.dashboard','applications.pos',g]),mode,path,method,query:new URLSearchParams(),body:{}});
 for(const grant of ['operations.stock.waste','operations.stock.adjust']){
  assert.equal(permit(grant,'/stock-control/movement-items'),true);
  for(const path of ['/stock-control/items','/stock-control/counts','/stock-control/variance','/stock-control/movements','/stock-control/requisitions','/stock-control/movement-items/extra'])assert.equal(permit(grant,path),false,path);
  for(const method of ['HEAD','POST','PUT','PATCH','DELETE'])assert.equal(permit(grant,'/stock-control/movement-items',method),false);
  for(const mode of ['POS','KDS','CDS'])assert.equal(permit(grant,'/stock-control/movement-items','GET',mode),false);
 }
 for(const grant of ['operations.stock.receive','operations.stock.purchase','operations.stock.count','operations.stock.requisition','operations.stock.approve','operations.stock.history'])assert.equal(permit(grant,'/stock-control/movement-items'),false,grant);
});
test('minimal active exact-tenant movement items, no policy/price/candidate exposure; legacy only dedicated',()=>scoped(()=>{
 const db=fixture(),before=snapshot(db);
 for(const grant of ['operations.stock.waste','operations.stock.adjust']){
  const result=call(db,'/movement-items',user(grant));assert.equal(result.status,200);
  assert.deepEqual(result.body,{items:[{id:'beef',name:'Beef',base_unit:'g'}]});
  assert.equal(call(db,'/items',user(grant)).status,403);assert.equal(call(db,'/counts',user(grant)).status,403);assert.equal(call(db,'/variance',user(grant)).status,403);assert.equal(call(db,'/movements',user(grant)).status,403);
 }
 assert.equal(snapshot(db),before);
 const w=user('operations.stock.waste');
 for(const other of [user('operations.stock.receive'),user('operations.stock.count'),{...w,tenantId:'b'},{...w,intelligenceLocationVerified:false},{...w,device:{locationId:location,mode:'POS'}},{...w,permissions:undefined,role:'Manager'}])assert.equal(call(db,'/movement-items',other).status,403);
 assert.equal(call(db,'/movement-items?tenantId=b',w).status,400);
 assert.equal(call(db,'/movement-items/extra',w).status,405);
 assert.equal(call(db,'/movement-items',w,'POST',{}).status,405);
 db.exec("DELETE FROM food_ingredients WHERE id='foreign'");
 assert.deepEqual(call(db,'/movement-items',w).body.items.map(x=>x.id),['beef','legacy']);
 db.exec("INSERT INTO shifts VALUES('foreign-shift','2026-11-20T00:00:00Z',NULL,0,'b')");
 assert.deepEqual(call(db,'/movement-items',w).body.items.map(x=>x.id),['beef']);
 db.close();
}));
test('legitimate existing movement writes remain role-specific; reading projection does not write',()=>scoped(()=>{
 const db=fixture(),w=user('operations.stock.waste'),a=user('operations.stock.adjust');
 assert.equal(call(db,'/movement-items',w).status,200);
 const body={itemId:'beef',unit:'g',quantity:150,idempotencyKey:'synthetic-waste',reason:'Dropped'};
 assert.equal(call(db,'/movements',w,'POST',{...body,kind:'waste'}).status,201);
 assert.equal(call(db,'/movements',w,'POST',{...body,kind:'reduction'}).status,403);
 assert.equal(call(db,'/movements',a,'POST',{...body,kind:'waste'}).status,403);
 assert.equal(call(db,'/movements',a,'POST',{...body,idempotencyKey:'synthetic-adjust',kind:'reduction'}).status,201);
 assert.equal(db.prepare('SELECT count(*) AS n FROM stock_movements').get().n,2);db.close();
}));
test('receive-only sees item label and base unit only on exact existing purchase, no generic access or price, existing receipt works',()=>scoped(()=>{
 const db=fixture();
 const created=call(db,'/purchases',user(),'POST',{idempotencyKey:'synthetic-purchase',lines:[{itemId:'beef',quantity:1,unit:'purchase',totalPriceMinor:12345}]});assert.equal(created.status,201);
 const id=created.body.purchase.id,r=user('operations.stock.receive'),before=snapshot(db);
 const result=call(db,'/purchases/'+id,r);assert.equal(result.status,200);
 const line=result.body.lines[0];assert.deepEqual(line.receipt_item,{id:'beef',name:'Beef',base_unit:'g'});assert.equal(line.total_price_minor,undefined);
 assert.equal(call(db,'/items',r).status,403);assert.equal(call(db,'/movement-items',r).status,403);assert.equal(call(db,'/requisitions',r).status,403);
 assert.equal(snapshot(db),before);
 const existing=call(db,'/purchases/'+id,user());assert.equal(existing.body.lines[0].total_price_minor,12345);assert.equal(Object.hasOwn(existing.body.lines[0],'receipt_item'),false);
 assert.equal(call(db,'/purchases/'+id,{...r,tenantId:'b'}).status,403);
 const receipt=call(db,'/purchases/'+id+'/receive',r,'POST',{lineId:line.id,usableQuantity:500,rejectedQuantity:0,unit:'g',idempotencyKey:'synthetic-receipt'});
 assert.equal(receipt.status,201);assert.equal(receipt.body.receipt.usable_base,500);
 assert.equal(call(db,'/purchases/'+id+'/receive',user('operations.stock.waste'),'POST',{lineId:line.id,usableQuantity:500,rejectedQuantity:0,unit:'g',idempotencyKey:'denied'}).status,403);
 db.exec("UPDATE food_ingredients SET active=0 WHERE id='beef'");
 assert.equal(call(db,'/purchases/'+id,r).body.lines[0].receipt_item,null);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_receipts').get().n,1);
 db.close();
}));

test('linked receiving projection uses only verified scoped original base unit, rejects changed dimension or parent',()=>scoped(()=>{
 const db=fixture(),r=user('operations.stock.receive'),o=user();
 const req=call(db,'/requisitions',o,'POST',{shiftId:'shift',idempotencyKey:'linked-request'});assert.equal(req.status,201);
 assert.equal(call(db,'/requisitions/'+req.body.id+'/items',o,'PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'}]}).status,200);
 assert.equal(call(db,'/requisitions/'+req.body.id+'/submit',o,'POST').status,200);
 const p=call(db,'/purchases',o,'POST',{idempotencyKey:'linked-purchase',requisitionId:req.body.id,lines:[{itemId:'beef',quantity:1,unit:'purchase',totalPriceMinor:12345}]});assert.equal(p.status,201);
 const path='/purchases/'+p.body.purchase.id;
 const before=call(db,path,r).body.lines[0];assert.deepEqual(before.receipt_item,{id:'beef',name:'Beef',base_unit:'g'});
 const saved=db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items WHERE requisition_id=? AND item_id=?').get(req.body.id,'beef').pack_snapshot_json;
 db.prepare('UPDATE stock_requisition_items SET pack_snapshot_json=? WHERE requisition_id=? AND item_id=?').run(JSON.stringify({...JSON.parse(saved),base_unit:'ml'}),req.body.id,'beef');
 assert.equal(call(db,path,r).body.lines[0].receipt_item,null);
 assert.equal(call(db,path+'/receive',r,'POST',{lineId:before.id,usableQuantity:1,rejectedQuantity:0,unit:'g',idempotencyKey:'wrong-dimension'}).status,409);
 db.prepare('UPDATE stock_requisition_items SET pack_snapshot_json=? WHERE requisition_id=? AND item_id=?').run(saved,req.body.id,'beef');
 db.exec("INSERT INTO shifts VALUES('foreign-shift','2026-11-20T00:00:00Z',NULL,0,'b')");
 db.prepare('UPDATE stock_requisitions SET shift_id=? WHERE id=?').run('foreign-shift',req.body.id);
 assert.equal(call(db,path,r).body.lines[0].receipt_item,null);
 assert.equal(db.prepare('SELECT count(*) n FROM stock_receipts').get().n,0);db.close();
}));
