import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const port=4445;
const dirname=mkdtempSync(path.join(tmpdir(),'v5-phase1-'));
const root='http://127.0.0.1:'+port+'/v5/api';
const identity=await startPlatformAuthFixture();
const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,
 env:{...process.env,PORT:String(port),V5_DATA_DIR:dirname,V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId},
 stdio:['ignore','pipe','pipe']});
let serverLog='';child.stderr.on('data',c=>serverLog+=c.toString());
const wait=async()=>{for(let i=0;i<100;i++){if(child.exitCode!==null)throw Error('QA server exited: '+serverLog);try{const r=await fetch(root+'/health');if(r.ok||r.status===401)return}catch{}await new Promise(r=>setTimeout(r,60))}throw Error('QA server failed: '+serverLog)};
let bearer;
async function call(route,method='GET',data=null,auth=true){
 const headers={'Content-Type':'application/json'};
 if(auth&&bearer)headers.Authorization='Bearer '+bearer;
 const response=await fetch(root+route,{method,headers,...(data?{body:JSON.stringify(data)}:{})});
 const value=await response.json();
 return{status:response.status,body:value};
}
function success(x,code=200){assert.equal(x.status,code,JSON.stringify(x.body));return x.body;}
try{
 await wait();
 const readiness=await call('/readyz','GET',null,false);
 success(readiness);
 assert.deepEqual(readiness.body,{ready:true},'Local readiness must verify database access and required recipe/menu schema without authentication');
 const legacyHealth=await call('/health','GET',null,false);
 assert.equal(legacyHealth.status,401,'Existing application health route remains protected by login');
 bearer=identity.token;
 const cats=success(await call('/categories')),products=success(await call('/products'));
 assert(cats.length>=1&&products.length>=1);
 const product=products[0];
 const group=success(await call('/modifier-groups','POST',{name:'Sauce selection',minSelect:1,maxSelect:2}),201);
 const normal=success(await call('/modifier-groups/'+group.id+'/options','POST',{name:'Extra sauce',priceMinor:150,sortOrder:1}),201);
 const noCost=success(await call('/modifier-groups/'+group.id+'/options','POST',{name:'No sauce',priceMinor:0}),201);
 success(await call('/products/'+product.id+'/modifier-groups','POST',{groupIds:[group.id]}));
 const assigned=success(await call('/products/'+product.id+'/modifier-groups'));
 assert.equal(assigned.length,1);assert.equal(assigned[0].options.length,2);
 const badRequired=await call('/orders','POST',{idempotencyKey:'missing-modifier',items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
 assert.equal(badRequired.status,409,'Should require a shift first');
 success(await call('/shift/open','POST',{openingCash:0}),201);
 assert.equal((await call('/orders','POST',{idempotencyKey:'required-test',items:[{productId:product.id,quantity:1}],paymentMethod:'QR'})).status,400);
 const withOption={idempotencyKey:'modifier-test',items:[{productId:product.id,quantity:2,modifiers:[{optionId:normal.id,quantity:1}],instructions:'Less salt'}],paymentMethod:'QR'};
 const sale=success(await call('/orders','POST',withOption),201);
 assert.equal(sale.items.length,1);
 assert.equal(sale.items[0].price,product.price+150);
 assert.equal(sale.subtotal,(product.price+150)*2);
 assert.equal(sale.items[0].modifiers[0].name,'Extra sauce');
 assert.equal(sale.items[0].instructions,'Less salt');
 const retry=success(await call('/orders','POST',withOption));
 assert.equal(retry.id,sale.id);
 const db=new DatabaseSync(path.join(dirname,'pos.sqlite'),{readOnly:true});
 const out=db.prepare('SELECT * FROM kitchen_outbox').all();
 assert.equal(out.length,1,'Idempotent retries must not create extra KDS deliveries');
 const snapshot=JSON.parse(out[0].payload);
 assert.equal(snapshot.items[0].quantity,2);
 assert.equal(snapshot.items[0].instructions,'Less salt');
 assert.equal(snapshot.items[0].modifiers[0].priceMinor,150);
 assert.equal(snapshot.routingStatus,'awaiting_configuration','Cannot pretend station routing is complete');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM order_item_modifiers').get().n,1);
 db.close();
 assert.equal((await call('/orders','POST',{idempotencyKey:'invalid-option',items:[{productId:product.id,quantity:1,modifiers:[{optionId:'fabricated',quantity:1}]}],paymentMethod:'QR'})).status,400);
 assert.equal((await call('/orders','POST',{idempotencyKey:'too-many',items:[{productId:product.id,quantity:1,modifiers:[{optionId:normal.id,quantity:3}]}],paymentMethod:'QR'})).status,400);
 success(await call('/modifier-options/'+normal.id,'PATCH',{priceMinor:250}));
 const old=success(await call('/orders/'+sale.id));
 assert.equal(old.items[0].modifiers[0].priceMinor,150,'Historical receipt price must stay unchanged');
 const second=success(await call('/orders','POST',{idempotencyKey:'new-price',items:[{productId:product.id,quantity:1,modifiers:[{optionId:normal.id,quantity:1}]}],paymentMethod:'QR'}),201);
 assert.equal(second.items[0].price,product.price+250,'Future sale must use current server price');

 // A complete modifier and all its options commit together, without a business maximum.
 const unlimited=success(await call('/modifier-groups','POST',{name:'Level Up',minSelect:0,maxSelect:null,description:'Extras',options:[{name:'Cheese',priceMinor:2000,quantity:2},{name:'Bacon',priceMinor:3000,quantity:1}]}),201);
 assert.equal(unlimited.max_unlimited,1);assert.equal(unlimited.options.length,2);assert.equal(unlimited.options[0].default_quantity,2);
 success(await call('/products/'+product.id+'/modifier-groups','POST',{groupIds:[unlimited.id]}));
 const plain=success(await call('/orders','POST',{idempotencyKey:'optional-none',items:[{productId:product.id,quantity:1}],paymentMethod:'QR'}),201);
 assert.equal(plain.items[0].price,product.price);
 const large=success(await call('/orders','POST',{idempotencyKey:'optional-no-maximum',items:[{productId:product.id,quantity:1,modifiers:unlimited.options.map((o,i)=>({optionId:o.id,quantity:i?2:30}))}],paymentMethod:'QR'}),201);
 assert.equal(large.items[0].price,product.price+30*2000+2*3000);
 const bad=await call('/modifier-groups','POST',{name:'Invalid batch',minSelect:0,maxSelect:null,options:[{name:'OK',priceMinor:100,quantity:1},{name:'Bad',priceMinor:-1,quantity:1}]});
 assert.equal(bad.status,400);assert(!success(await call('/modifier-groups')).some(g=>g.name==='Invalid batch'),'Invalid batch must leave no partial modifier');
 const swapped=success(await call('/modifier-groups/'+unlimited.id,'PATCH',{name:'Level Up edited',options:unlimited.options.map((o,i)=>({id:o.id,name:i?'Cheese':'Bacon',priceMinor:o.price_minor,quantity:o.default_quantity}))}));
 assert.equal(swapped.max_unlimited,1,'Editing options preserves unlimited policy');
 assert.equal(swapped.options.find(o=>o.id===unlimited.options[0].id).name,'Bacon','Renaming options preserves IDs');
 assert.equal((await call('/modifier-groups/'+unlimited.id,'PATCH',{options:[{id:normal.id,name:'Foreign',priceMinor:1,quantity:1}]})).status,400);
 assert.equal(success(await call('/modifier-groups')).find(g=>g.id===unlimited.id).name,'Level Up edited');
 assert.equal((await call('/modifier-groups/'+unlimited.id,'PATCH',{maxSelect:1})).status,400,'Limits cannot make an existing option quantity impossible');
 success(await call('/modifier-groups/'+unlimited.id,'PATCH',{maxSelect:2}));
 assert.equal((await call('/orders','POST',{idempotencyKey:'finite-limit-restored',items:[{productId:product.id,quantity:1,modifiers:[{optionId:unlimited.options[0].id,quantity:3}]}],paymentMethod:'QR'})).status,400);
 assert.equal(success(await call('/orders/'+large.id)).items[0].modifiers.find(o=>o.name==='Cheese').priceMinor,2000,'Saved receipts survive modifier edits');
 identity.setRole('Cashier');
 assert.equal((await call('/modifier-groups','POST',{name:'Escalation',minSelect:0,maxSelect:null,options:[{name:'Bad',priceMinor:0}]})).status,403);
 identity.setRole('Owner');
 console.log('PASS atomic modifier/options creation, unlimited optional checkout over 30 selections, configured quantities, edits, finite bounds, foreign IDs and cashier denial');
 console.log('PASS: modifier group setup, required selection, server pricing, per-line immutable receipt snapshot, amendment-proof cost and idempotent KDS outbox');
 console.log('PASS: client cannot insert nonexistent option, exceed limits, or omit required modifier');
}finally{
 child.kill('SIGTERM');
 await new Promise(r=>child.once('close',r));
 await identity.close();
 rmSync(dirname,{recursive:true,force:true});
 console.log('Isolated QA database and service removed. Production never touched.');
}
