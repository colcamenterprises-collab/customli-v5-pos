import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Explicit candidate->fallback proof, not a substitute for the 42 unmodified
// standard stock-control cases. No production service, DB or persistent files.
const [candidateDir,fallbackDir]=process.argv.slice(2);
assert.ok(candidateDir&&fallbackDir,'Usage: node stock-control-proof.mjs <candidate-dir> <fallback-dir>');
const blob=(dir,file)=>{const bytes=readFileSync(path.join(dir,file));return createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex')};
for(const [dir,pin] of [[candidateDir,'c553ba31466245cb1b6f6e8274c784e8438a16cc'],[fallbackDir,'fa8b2b22274ed1864d594b4a35a0a8e6b5544f10']]){
 assert.equal(blob(dir,'daily-form-visibility.mjs'),pin);
 assert.equal(blob(dir,'stock-control.mjs'),'d6591ad17e3adb3c3f3735cdfddde318bc3ff6ee');
 assert.equal(blob(dir,'purchasing.mjs'),'0171272959b2a0b3f0d8f6d1e4e7e08d60f91816');
}
assert.equal(blob(candidateDir,'qa/stock-control.test.mjs'),'e6a6ae510418e8a691f9b9dec253eabdbf209221');
const importFrom=(dir,file)=>import(pathToFileURL(path.resolve(dir,file)).href);
const candidate=await importFrom(candidateDir,'stock-control.mjs'),fallback=await importFrom(fallbackDir,'stock-control.mjs');
const {migrateFoodModel}=await importFrom(candidateDir,'food-model.mjs');
const {migratePurchasing}=await importFrom(candidateDir,'purchasing.mjs');
const {migrateRecipeCosting}=await importFrom(candidateDir,'recipe-costing.mjs');
const {migrateShiftReconciliation}=await importFrom(candidateDir,'shift-reconciliation.mjs');
const owner={id:'owner',role:'Owner',tenantId:'a',onboardingLocationId:'one',permissions:new Set(['operations.purchasing','operations.stock.configure','operations.stock.count','operations.stock.requisition','operations.stock.purchase','operations.stock.receive'])};
const staff={id:'staff',role:'Cashier',tenantId:'a',device:{locationId:'one'},permissions:new Set(['operations.stock.count','operations.stock.requisition'])};
function fixture(){
 const db=new DatabaseSync(':memory:');db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT NOT NULL,category TEXT NOT NULL,price INTEGER NOT NULL,image TEXT DEFAULT '',active INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT UNIQUE,sort_order INTEGER DEFAULT 0,active INTEGER DEFAULT 1);
 CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT NOT NULL,closed_at TEXT,opening_cash INTEGER NOT NULL);
 CREATE TABLE orders(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,status TEXT NOT NULL);
 CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES orders(id));
 CREATE TABLE order_item_cost_snapshots(order_item_id TEXT PRIMARY KEY,quantity INTEGER NOT NULL,complete INTEGER NOT NULL,reason TEXT NOT NULL,components_json TEXT NOT NULL);
 INSERT INTO shifts VALUES('shift','2026-11-20T00:00:00Z',NULL,0);`);
 migrateFoodModel(db);migratePurchasing(db);migrateRecipeCosting(db);candidate.migrateStockControl(db);migrateShiftReconciliation(db);
 db.exec("INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,each_quantity,each_unit) VALUES('beef','Beef','g',1,'kg',30000,'2026-11-20',1,'each'),('roll','Roll','each',12,'each',12000,'2026-11-20',1,'each');ALTER TABLE shifts ADD COLUMN tenant_id TEXT;UPDATE shifts SET tenant_id='a' WHERE id='shift';");
 const previous={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};
 Object.assign(process.env,{PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one'});
 const env={PLATFORM_TENANT_ID:'a',PLATFORM_LOCATION_ID:'one',V5_DAILY_FORM_VISIBILITY_SCOPE:'a/one'};
 let clock='2026-11-20T10:00:00Z',runtime=candidate;
 const call=(url,method='GET',body={},user=owner)=>{let result;const res={writeHead(status){result={status}},end(s){result.body=JSON.parse(s)}};runtime.handleStockControl(new URL('https://example.test/v5/api/stock-control'+url),method,res,db,user,body,{visibilityEnv:env,visibilityClock:()=>new Date(clock)});return result;};
 const change=(kind,id,visible,expectedRevision)=>call('/daily-form-visibility','PUT',{kind,id,visible,expectedRevision});
 const visibility=()=>call('/daily-form-visibility').body;
 const configure=()=>{assert.equal(call('/settings','PUT',{model:'basic',salesEnabled:true,countsEnabled:true,requisitionsEnabled:true,timezone:'Asia/Bangkok'}).status,200);for(const [id,unit] of [['beef','kg'],['roll','each']])assert.equal(call('/items/'+id,'PUT',{countEnabled:true,requisitionEnabled:true,frequency:'daily',countUnit:unit}).status,200)};
 const snapshot=(tables=['daily_form_visibility_revisions','stock_item_policies','food_ingredients','stock_counts','stock_count_entries'])=>JSON.stringify(tables.map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()));
 const restart=()=>{const before=snapshot();fallback.migrateStockControl(db);runtime=fallback;assert.equal(snapshot(),before,'fallback migration preserves committed revisions, count policies and captured values');assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);};
 const shift=(id,opened,closed)=>db.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,tenant_id) VALUES(?,?,?,0,?)').run(id,opened,closed,'a');
 const close=()=>{if(previous.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=previous.tenant;if(previous.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=previous.location;db.close()};
 return {db,env,call,change,visibility,configure,snapshot,restart,shift,close,at:value=>clock=value};
}
test("fallback: persisted item/category visibility applies only to future shifts; denied writes never alter counts",()=>{
 const f=fixture();try{
  f.db.exec("INSERT INTO purchasing_categories(id,name,active) VALUES('fresh','Fresh Food',1),('shelf','Shelf Items',1);UPDATE food_ingredients SET category_id='fresh' WHERE id IN ('beef','roll');INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,category_id) VALUES('sauce','Sauce','g',1,'kg',15000,'2026-11-20','shelf');");
  f.configure();
  const draft=f.call('/counts','POST',{shiftId:'shift'},staff).body;assert.deepEqual(draft.requiredItems.map(row=>row.id).sort(),['beef','roll']);
  assert.equal(f.change('category','fresh',false,0).status,200);
  f.at('2026-11-20T11:00:00Z');assert.equal(f.change('item','roll',false,1).status,200);
  f.at('2026-11-20T11:30:00Z');assert.equal(f.change('category','fresh',true,2).status,200);
  f.db.prepare("UPDATE shifts SET closed_at='2026-11-20T12:00:00Z' WHERE id='shift'").run();
  f.shift('next','2026-11-20T12:01:00Z','2026-11-20T13:00:00Z');
  f.restart();
  const before=f.snapshot();assert.equal(f.visibility().writeEnabled,false);assert.equal(f.change('category','fresh',false,3).status,503);assert.equal(f.change('item','roll',true,3).status,503);assert.equal(f.snapshot(),before);
  const old=f.call('/items?shiftId=shift','GET',{},staff).body;assert.equal(old.dailyFormVisibility.revision,0);assert.ok(old.items.every(row=>row.daily_form_visible));
  const future=f.call('/items?shiftId=next','GET',{},staff).body;assert.equal(future.dailyFormVisibility.revision,3);assert.equal(future.items.find(row=>row.id==='roll').daily_form_visible,false);assert.equal(future.items.find(row=>row.id==='sauce').daily_form_visible,true);
  assert.equal(f.call('/counts/'+draft.id+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'beef',quantity:1},{itemId:'roll',quantity:0}]},staff).status,200);
  assert.equal(f.call('/counts/'+draft.id+'/submit','POST',{},staff).status,200);
  const next=f.call('/counts','POST',{shiftId:'next'},staff).body;assert.deepEqual(next.requiredItems.map(row=>row.id),['beef']);
  const req=f.call('/requisitions','POST',{shiftId:'next',mode:'manual'},staff).body.id;assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:'roll',quantity:1,unit:'purchase'}]},staff).status,409);assert.equal(f.call('/requisitions/'+req+'/items','PUT',{items:[{itemId:'beef',quantity:1,unit:'purchase'}]},staff).status,200);assert.equal(f.call('/requisitions/'+req+'/submit','POST',{},staff).status,200);
  const schedule=f.call('/schedules','POST',{name:'Independent schedule',frequency:'daily',itemIds:['roll']}).body.id;const scheduled=f.call('/counts','POST',{shiftId:'next',scheduleId:schedule},staff).body.id;assert.ok(scheduled);assert.equal(f.call('/counts/'+scheduled+'/entries','PUT',{expectedRevision:0,entries:[{itemId:'roll',quantity:0}]},staff).status,200);assert.equal(f.call('/counts/'+scheduled+'/submit','POST',{},staff).status,200);
  assert.equal(f.db.prepare('SELECT active FROM food_ingredients WHERE id=?').get('beef').active,1);assert.equal(f.db.prepare('SELECT count_enabled FROM stock_item_policies WHERE item_id=?').get('roll').count_enabled,1);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM stock_item_policies WHERE item_id=?').get('sauce').n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM stock_count_entries e JOIN stock_counts c ON c.id=e.count_id WHERE e.item_id=? AND c.shift_id=?').get('roll','shift').n,1);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM daily_form_visibility_revisions').get().n,3);
  assert.throws(()=>f.db.exec("UPDATE daily_form_visibility_revisions SET actor_id='wrong'"),/immutable/);assert.throws(()=>f.db.exec('DELETE FROM daily_form_visibility_revisions'),/immutable/);assert.throws(()=>f.db.exec('INSERT OR REPLACE INTO daily_form_visibility_revisions SELECT * FROM daily_form_visibility_revisions'),/immutable/);
 }finally{f.close()}
});
test("fallback: persisted category membership drift stays pending; refresh and all visibility writes denied",()=>{
 const f=fixture();try{
  f.db.exec("INSERT INTO purchasing_categories(id,name,active) VALUES('first','First',1),('second','Second',1);UPDATE food_ingredients SET category_id='first' WHERE id='beef';");
  f.configure();assert.equal(f.change('category','first',false,0).status,200);f.db.prepare("UPDATE food_ingredients SET category_id='second' WHERE id='beef'").run();
  f.restart();const before=f.snapshot(),drift=f.visibility();
  assert.equal(drift.revision,1);assert.equal(drift.writeEnabled,false);assert.equal(drift.membershipChanged,true);assert.equal(drift.items.find(row=>row.itemId==='beef').effectiveVisible,false);assert.equal(drift.items.find(row=>row.itemId==='beef').pendingEffectiveVisible,true);
  assert.equal(f.call('/daily-form-visibility','GET',{}, {...owner,role:'Manager'}).status,403);assert.equal(f.call('/daily-form-visibility','GET',{}, {...owner,tenantId:'foreign'}).status,403);
  assert.equal(f.call('/daily-form-visibility','PUT',{expectedRevision:1,kind:'refresh'}).status,503);assert.equal(f.change('item','beef',true,0).status,503);assert.equal(f.change('category','missing',false,1).status,503);assert.equal(f.snapshot(),before);assert.equal(f.visibility().membershipChanged,true);
 }finally{f.close()}
});
test("fallback: persisted hidden rows reject additional manual purchase without losing receipts or declarations",()=>{
 const f=fixture();try{
  f.db.prepare("UPDATE shifts SET closed_at='2026-11-20T09:00:00Z' WHERE id='shift'").run();
  f.configure();assert.equal(f.call('/closing-purchases/settings','PUT',{enabled:true,expectedRevision:0}).status,200);
  const before=f.call('/closing-purchases/shift','GET',{},staff).body;const declared=f.call('/closing-purchases/shift','PUT',{expectedRevision:0,fingerprint:before.fingerprint,decision:'additional',entries:[{itemId:'beef',quantity:1,unit:'kg'}]},staff);assert.equal(declared.status,200);
  assert.equal(f.change('item','beef',false,0).status,200);f.shift('next','2026-11-20T11:00:00Z','2026-11-20T12:00:00Z');
  f.restart();const persisted=f.snapshot(['daily_form_visibility_revisions','stock_closing_purchase_declarations']);assert.equal(f.change('item','beef',true,1).status,503);assert.equal(f.snapshot(['daily_form_visibility_revisions','stock_closing_purchase_declarations']),persisted);
  assert.equal(f.call('/closing-purchases/shift','GET',{},staff).body.declaration.entries[0].quantityBase,1000);
  const p=f.call('/purchases','POST',{idempotencyKey:'qa-buy',lines:[{itemId:'beef',quantity:1,unit:'kg',totalPriceMinor:12500}]});assert.equal(p.status,201);const route='/purchases/'+p.body.purchase.id,line=f.call(route).body.lines[0];assert.equal(f.call(route+'/receive','POST',{lineId:line.id,usableQuantity:1,rejectedQuantity:0,unit:'kg',idempotencyKey:'qa-receive',shiftId:'next'}).status,201);
  const next=f.call('/closing-purchases/next','GET',{},staff).body;assert.equal(next.receipts.length,1);assert.equal(next.receipts[0].itemId,'beef');
  const receiptEvidence=f.snapshot(['stock_movements','stock_closing_purchase_declarations']);
  assert.equal(f.call('/closing-purchases/next','PUT',{expectedRevision:0,fingerprint:next.fingerprint,decision:'additional',entries:[{itemId:'beef',quantity:1,unit:'kg'}]},staff).status,409);assert.equal(f.snapshot(['stock_movements','stock_closing_purchase_declarations']),receiptEvidence);
  assert.equal(f.call('/closing-purchases/next','PUT',{expectedRevision:0,fingerprint:next.fingerprint,decision:'none',entries:[]},staff).status,200);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM stock_movements').get().n,1);assert.equal(f.call('/closing-purchases/shift','GET',{},staff).body.declaration.entries[0].quantityBase,1000);
 }finally{f.close()}
});
test("fallback: exact configured visibility writes still denied; persisted revision remains read-only and enforced",()=>{
 const f=fixture();try{
  f.db.prepare("UPDATE shifts SET closed_at='2026-11-20T09:00:00Z' WHERE id='shift'").run();f.configure();assert.equal(f.change('item','beef',false,0).status,200);
  f.restart();const before=f.snapshot();
  for(const scope of [undefined,'a/other','a/one']){if(scope===undefined)delete f.env.V5_DAILY_FORM_VISIBILITY_SCOPE;else f.env.V5_DAILY_FORM_VISIBILITY_SCOPE=scope;assert.equal(f.visibility().revision,1);assert.equal(f.visibility().writeEnabled,false);assert.equal(f.change('item','beef',true,1).status,503);assert.equal(f.snapshot(),before)}
  f.shift('next','2026-11-20T11:00:00Z','2026-11-20T12:00:00Z');const count=f.call('/counts','POST',{shiftId:'next'},staff);assert.equal(count.status,201);assert.deepEqual(count.body.requiredItems.map(r=>r.id),['roll']);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM daily_form_visibility_revisions').get().n,1);
 }finally{f.close()}
});
