import {test} from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';import {customerDisplay} from '../customer-display.mjs';import {migratePrint} from '../print-model.mjs';import {migrateLanguagePolicy} from '../language-policy.mjs';import {migrateMenuTranslations} from '../menu-translations.mjs';
test('paid customer display shows exact charged fee but no contact, claim or standard fee; device attribution enforced',()=>{
 const prior={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};process.env.PLATFORM_TENANT_ID='tenant-a';process.env.PLATFORM_LOCATION_ID='loc-a';
 const db=new DatabaseSync(':memory:');try{
  migratePrint(db);migrateLanguagePolicy(db);migrateMenuTranslations(db);
  db.exec("CREATE TABLE products(id TEXT PRIMARY KEY,name TEXT,active INTEGER,price INTEGER);CREATE TABLE restaurant_setup(id TEXT PRIMARY KEY,profile_json TEXT);CREATE TABLE device_order_links(order_id TEXT,device_id TEXT);INSERT INTO device_order_links VALUES('order','pos1');INSERT INTO products VALUES('p1','Fixture Burger',1,10000)");
  let order={id:'order',receipt_number:'123',payment_method:'Cash',subtotal:10000,total:10500,discount_total:0,refund_total:0,delivery_fee_minor:500,delivery_fee_tax_minor:0,delivery_fee_refunded_minor:0,delivery_fee_standard_minor:900,customer_phone:'DO NOT EXPOSE',partnerIntakeId:'PRIVATE',items:[{product_id:'p1',name:'Fixture Burger',quantity:1,price:10000}]};
  const route=customerDisplay({db,bad:(status,message)=>{throw Object.assign(Error(message),{status})},priceOrderLine:()=>({price:10000}),channelFor:()=>({id:'in-store',kind:'direct'}),priceFor:()=>10000,getOrder:()=>order});
  const pos={id:'u1',role:'Owner',tenantId:'tenant-a',device:{id:'pos1',mode:'POS',tenantId:'tenant-a',locationId:'loc-a'}};
  const cds={id:'u2',role:'Cashier',tenantId:'tenant-a',device:{id:'cds1',mode:'CDS',tenantId:'tenant-a',locationId:'loc-a',posDeviceId:'pos1'}};
  function call(user,method='GET',body={}){let out;route({user,p:'/display',method,b:body,url:new URL('https://example.test/display'),res:{},send:(_,status,value)=>{assert.equal(status,200);out=value}});return out}
  const fake={revision:1,orderId:'order',deliveryFeeMinor:1,customer_phone:'LEAK'};assert.deepEqual(call(pos,'POST',fake),{ok:true});
  const display=call(cds);assert.equal(display.subtotal,10000);assert.equal(display.deliveryFeeMinor,500);assert.equal(display.total,10500);assert.deepEqual(display.items,[{name:'Fixture Burger',quantity:1,unitPrice:10000}]);assert(!JSON.stringify(display).match(/DO NOT EXPOSE|PRIVATE|standard_minor|LEAK/));
  assert.throws(()=>call({...pos,device:{...pos.device,id:'other'}},'POST',{revision:2,orderId:'order'}),e=>e.status===404);
  order={...order,delivery_fee_minor:0,total:10000};call(pos,'POST',{revision:2,orderId:'order'});assert.equal(call(cds).deliveryFeeMinor,undefined);assert.equal(call(cds).total,10000);
  // Arbitrary client fee in a normal cart is ignored and cannot affect amount.
  call(pos,'POST',{revision:3,items:[{productId:'p1',quantity:1}],deliveryFeeMinor:9999});assert.equal(call(cds).deliveryFeeMinor,undefined);assert.equal(call(cds).total,10000);
 }finally{db.close();if(prior.tenant===undefined)delete process.env.PLATFORM_TENANT_ID;else process.env.PLATFORM_TENANT_ID=prior.tenant;if(prior.location===undefined)delete process.env.PLATFORM_LOCATION_ID;else process.env.PLATFORM_LOCATION_ID=prior.location;}
});
