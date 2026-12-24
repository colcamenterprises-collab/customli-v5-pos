import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {customerDisplay} from '../customer-display.mjs';import {migratePrint} from '../print-model.mjs';import {migrateLanguagePolicy,saveLanguagePolicy} from '../language-policy.mjs';import {migrateMenuTranslations} from '../menu-translations.mjs';
test('assigned CDS receives only current item translated labels, never IDs or history changes',()=>{
 const prior={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};process.env.PLATFORM_TENANT_ID='tenant-a';process.env.PLATFORM_LOCATION_ID='loc-a';
 const db=new DatabaseSync(':memory:');try{
  migratePrint(db);migrateLanguagePolicy(db);migrateMenuTranslations(db);
  db.exec("CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER); CREATE TABLE restaurant_setup(id TEXT PRIMARY KEY,profile_json TEXT);CREATE TABLE device_order_links(order_id TEXT,device_id TEXT);INSERT INTO products VALUES('p1','Special Burger',1,8000),('p2','Other Item',1,2000)");
  const owner={id:'owner',role:'Owner',tenantId:'tenant-a',onboardingLocationId:'loc-a'};
  saveLanguagePolicy(db,owner,{defaultLocale:'th',enabledLocales:['en','th'],revision:0});
  const add=db.prepare('INSERT INTO menu_translations VALUES(?,?,?,?,?,?,?,?,?,?)');
  add.run('tenant-a','loc-a','product','p1','th','Special Burger','เบอร์เกอร์พิเศษ',1,'owner','2026-12-24');
  add.run('tenant-a','loc-a','product','p2','th','Other Item','DO NOT LEAK',1,'owner','2026-12-24');
  add.run('tenant-b','loc-a','product','p1','th','Special Burger','FOREIGN',1,'owner','2026-12-24');
  const route=customerDisplay({db,bad:(status,message)=>{throw Object.assign(Error(message),{status})},priceOrderLine:()=>({price:8000}),channelFor:()=>({id:'in-store',kind:'direct'}),priceFor:()=>8000,getOrder:()=>null});
  const pos={id:'u1',role:'Cashier',tenantId:'tenant-a',device:{id:'pos1',mode:'POS',tenantId:'tenant-a',locationId:'loc-a'}};
  const cds={id:'u2',role:'Cashier',tenantId:'tenant-a',device:{id:'cds1',mode:'CDS',tenantId:'tenant-a',locationId:'loc-a',posDeviceId:'pos1'}};
  function call(user,method='GET',body={},query=''){let out;route({user,p:'/display',method,b:body,url:new URL('https://example.test/display'+query),res:{},send:(_,status,value)=>{assert.equal(status,200);out=value}});return out}
  assert.deepEqual(call(pos,'POST',{revision:1,items:[{productId:'p1',quantity:2}]}),{ok:true});
  const saved=db.prepare('SELECT payload FROM customer_displays WHERE pos_device_id=?').get('pos1').payload;
  assert.equal(JSON.parse(saved).items[0].productId,'p1');assert.equal(JSON.parse(saved).items[0].name,'Special Burger');
  const response=call(cds);assert.deepEqual(response.items,[{name:'Special Burger',quantity:2,unitPrice:8000,localizedNames:{th:'เบอร์เกอร์พิเศษ'}}]);assert.equal(response.total,16000);
  assert(!JSON.stringify(response).includes('DO NOT LEAK'));assert(!JSON.stringify(response).includes('FOREIGN'));assert.equal(db.prepare('SELECT payload FROM customer_displays WHERE pos_device_id=?').get('pos1').payload,saved);
  assert.throws(()=>call({...cds,device:{...cds.device,posDeviceId:'pos1'}},'GET',{},'?posDeviceId=other'),e=>e.status===403);
  // Existing device authorization remains the server boundary. Unverified locale scope must not expose translated names.
  assert.equal(call({...cds,tenantId:'tenant-b',device:{...cds.device,tenantId:'tenant-b'}}).items[0].localizedNames,undefined);
  db.prepare('UPDATE products SET name=? WHERE id=?').run('Renamed Burger','p1');
  assert.equal(call(cds).items[0].localizedNames,undefined);assert.equal(call(cds).items[0].name,'Special Burger');
  db.prepare('UPDATE products SET name=? WHERE id=?').run('Special Burger','p1');
  saveLanguagePolicy(db,owner,{defaultLocale:'en',enabledLocales:['en'],revision:1});assert.equal(call(cds).items[0].localizedNames,undefined);
  // Old stored snapshots without product identity are unchanged and retain original label.
  db.prepare('UPDATE customer_displays SET payload=? WHERE pos_device_id=?').run(JSON.stringify({...JSON.parse(saved),items:[{name:'Special Burger',quantity:2,unitPrice:8000}]}),'pos1');
  assert.deepEqual(call(cds).items,[{name:'Special Burger',quantity:2,unitPrice:8000}]);
 }finally{db.close();if(prior.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=prior.tenant;if(prior.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=prior.location;}
});
