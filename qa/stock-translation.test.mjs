import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {migrateFoodModel} from '../food-model.mjs';
import {migratePurchasing,handlePurchasing} from '../purchasing.mjs';
import {migrateStockControl,handleStockControl} from '../stock-control.mjs';
import {migrateLanguagePolicy,saveLanguagePolicy} from '../language-policy.mjs';
import {migrateMenuTranslations,readMenuTranslations,saveMenuTranslation,localizedStockItems} from '../menu-translations.mjs';
test('stock translation stays scoped, owner-only, display-only; actual stock and purchasing reads preserve quantities and original source',()=>{
 const oldTenant=process.env.PLATFORM_TENANT_ID,oldLocation=process.env.PLATFORM_LOCATION_ID;process.env.PLATFORM_TENANT_ID='tenant-a';process.env.PLATFORM_LOCATION_ID='location-a';
 const db=new DatabaseSync(':memory:');
 const owner={id:'owner',role:'Owner',tenantId:'tenant-a',onboardingLocationId:'location-a'},staff={id:'staff',role:'Cashier',tenantId:'tenant-a',intelligenceLocationVerified:true,permissions:new Set(['operations.stock.count'])};
 try{
  db.exec("PRAGMA foreign_keys=ON;CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER);CREATE TABLE categories(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_groups(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE modifier_options(id TEXT PRIMARY KEY,name TEXT,active INTEGER);CREATE TABLE shifts(id TEXT PRIMARY KEY,opened_at TEXT,closed_at TEXT,opening_cash INTEGER);CREATE TABLE orders(id TEXT PRIMARY KEY,created_at TEXT,status TEXT);CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT);");
  migrateFoodModel(db);migratePurchasing(db);migrateStockControl(db);migrateLanguagePolicy(db);migrateMenuTranslations(db);
  db.exec("ALTER TABLE food_ingredients ADD COLUMN tenant_id TEXT;INSERT INTO food_ingredients(id,name,base_unit,pack_quantity,pack_unit,pack_cost_minor,updated_at,active,tenant_id) VALUES('i1','French fries','g',2,'kg',12345,'2026-12-24',1,'tenant-a'),('i2','Foreign item','g',1,'kg',1000,'2026-12-24',1,'tenant-b'),('legacy','Legacy item','g',1,'kg',500,'2026-12-24',1,NULL)");
  const input={kind:'ingredient',id:'i1',locale:'th',sourceName:'French fries',label:'เฟรนช์ฟรายส์',revision:0};
  assert.throws(()=>saveMenuTranslation(db,staff,input),e=>e.status===403);
  assert.throws(()=>saveMenuTranslation(db,owner,{...input,id:'i2',sourceName:'Foreign item'}),e=>e.status===404);
  assert.deepEqual(readMenuTranslations(db,owner,process.env,true).entities.filter(x=>x.kind==='ingredient').map(x=>x.id).sort(),['i1','legacy']);
  const prior=JSON.stringify(db.prepare('SELECT * FROM food_ingredients ORDER BY id').all());
  assert.equal(saveMenuTranslation(db,owner,input).revision,1);
  assert.equal(readMenuTranslations(db,{...staff,device:{mode:'POS',tenantId:'tenant-a',locationId:'location-a'}},process.env).translations.length,0,'POS must never receive stock catalogue names');
  const row={id:'i1',name:'French fries',pack_quantity:2,pack_unit:'kg',pack_cost_minor:12345};
  assert.deepEqual(localizedStockItems(db,staff,[row]),[{...row,localizedNames:{th:'เฟรนช์ฟรายส์'}}]);
  assert.equal(localizedStockItems(db,{...staff,tenantId:'tenant-b'},[row])[0].localizedNames,undefined);
  assert.equal(localizedStockItems(db,{...staff,intelligenceLocationVerified:false},[row])[0].localizedNames,undefined);
  const call=(handler,p,user)=>{let out;const res={writeHead(status){out={status}},end(data){out.body=JSON.parse(data)}};handler(new URL('https://example.test'+p),'GET',res,db,user,{});return out};
  const stock=call(handleStockControl,'/stock-control/items',staff);assert.equal(stock.status,200);
  const item=stock.body.items.find(x=>x.id==='i1');assert.equal(item.name,'French fries');assert.equal(item.pack_quantity,2);assert.equal(item.pack_unit,'kg');assert.deepEqual(item.localizedNames,{th:'เฟรนช์ฟรายส์'});assert(!stock.body.items.some(x=>x.id==='i2'));assert(!Object.hasOwn(item,'par_base'));
  // Purchasing is a dedicated restaurant catalogue, unlike the scoped display-only stock projection.
 // A synthetic foreign row must close the owner catalogue rather than return a misleading partial list.
 const mixedPurchase=call(handlePurchasing,'/purchasing/items',owner);assert.equal(mixedPurchase.status,403);assert.equal(mixedPurchase.body.message,'This purchasing catalogue requires exact restaurant scope.');assert.equal(JSON.stringify(db.prepare('SELECT * FROM food_ingredients ORDER BY id').all()),prior);
 // Remove only the deliberate foreign fixture row to exercise the legitimate dedicated owner read.
 db.prepare('DELETE FROM food_ingredients WHERE id=? AND tenant_id=?').run('i2','tenant-b');
 const dedicatedPrior=JSON.stringify(db.prepare('SELECT * FROM food_ingredients ORDER BY id').all());
 const purchase=call(handlePurchasing,'/purchasing/items',owner);assert.equal(purchase.status,200);
  const r=purchase.body.items.find(x=>x.id==='i1');assert.equal(r.name,'French fries');assert.equal(r.pack_cost_minor,12345);assert.deepEqual(r.localizedNames,{th:'เฟรนช์ฟรายส์'});assert(!purchase.body.items.some(x=>x.id==='i2'));
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM food_ingredients ORDER BY id').all()),dedicatedPrior);
  saveLanguagePolicy(db,owner,{defaultLocale:'en',enabledLocales:['en'],revision:0});assert.equal(localizedStockItems(db,staff,[row])[0].localizedNames,undefined);
  saveLanguagePolicy(db,owner,{defaultLocale:'th',enabledLocales:['en','th'],revision:1});
  db.prepare('UPDATE food_ingredients SET name=? WHERE id=?').run('New fries','i1');
  assert.equal(localizedStockItems(db,staff,[row])[0].localizedNames,undefined);assert.equal(readMenuTranslations(db,owner,process.env,true).edits[0].stale,true);
 }finally{db.close();if(oldTenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=oldTenant;if(oldLocation===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=oldLocation}
});
