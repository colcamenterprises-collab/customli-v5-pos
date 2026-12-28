import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
const {chromium}=await import(process.env.QA_PLAYWRIGHT_MODULE||'@playwright/test');
const dist=path.resolve(process.env.CHECKOUT_QA_DIST||'test-dist');
const server=http.createServer((req,res)=>{const p=new URL(req.url,'http://localhost').pathname;const assetPath=p.replace(/^\/v5-test(?=\/)/,'');const f=path.resolve(dist,'.'+(assetPath==='/'?'/index.html':assetPath));if(!f.startsWith(dist+path.sep)||!existsSync(f)||!statSync(f).isFile()){res.writeHead(404);res.end();return}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(f)]||'application/octet-stream');res.end(readFileSync(f))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 for(const scenario of ['reload-lost-response','approved-lost-response','reload-long429','changed-shift','changed-tenant','changed-account','changed-location','validation-rejected','unverified-location']){
  const c=await browser.newContext({viewport:{width:834,height:900}});let requests=[],payments=new Map(),tenant='fixture-tenant',account='cashier-1',shift='fixture-shift',location='fixture-location',verified=scenario!=='unverified-location';
  try{
   await c.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
   await c.route('**/api/**',r=>{const p=new URL(r.request().url()).pathname;const json=(data,status=200,headers={})=>r.fulfill({status,json:data,headers});
    if(p.endsWith('/me'))return json({id:account,tenantId:tenant,username:'Fixture',role:'Cashier',device:null,printLocationVerified:verified});
    if(p.endsWith('/products'))return json([{id:'item-one',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
    if(p.endsWith('/categories'))return json([{id:'cat-one',name:'Burgers'}]);
    if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'}]);
    if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
    if(p.endsWith('/shift'))return json({shift:{id:shift},fraudFinanceEnabled:true,...(verified?{fraudFinanceLocationId:location}:{})});
    if(p.endsWith('/food-model/recipes'))return json({recipes:[]});
    if(p.endsWith('/discount-catalog'))return json(scenario==='approved-lost-response'?[{id:'discount-one',name:'Fixture Manager Discount',kind:'percent',value:1000,access_mode:'manager_pin',active:true}]:[]);
    if(p.endsWith('/managers'))return json([{id:'fixture-manager',username:'Manager'}]);
    if(p.endsWith('/print/policy'))return json({manual:{},automatic:{}});
    if(p.endsWith('/orders')&&r.request().method()==='POST'){
     const b=r.request().postDataJSON();requests.push(b);assert.equal(b.expectedShiftId,'fixture-shift');assert.equal(b.paymentMethod,'QR');
     if(requests.length===1&&scenario==='validation-rejected')return json({message:'Fixture validation rejected'},400);
     if(requests.length===1&&!['reload-lost-response','approved-lost-response'].includes(scenario))return json({message:'Temporary service busy'},429,{'Retry-After':'60'});
     const order={id:'single-paid-order',receipt_number:42,total:10000,subtotal:10000,discount_total:0,refund_total:0,items:[],created_at:new Date().toISOString(),payment_method:'QR'};
     if(!payments.has(b.idempotencyKey))payments.set(b.idempotencyKey,order);
     if(['reload-lost-response','approved-lost-response'].includes(scenario)&&requests.length<=3)return r.abort('connectionreset');
     return json(payments.get(b.idempotencyKey));
    }
    return json([]);
   });
   const p=await c.newPage();const errors=[];p.on('pageerror',e=>errors.push(e.message));await p.goto(base);await p.getByRole('button',{name:'Shift Open'}).waitFor();
   await p.getByRole('button',{name:'Add to cart'}).click();if(scenario==='approved-lost-response'){await p.getByRole('button',{name:'Add discount'}).click();await p.getByRole('button',{name:/Fixture Manager Discount/}).click();}await p.getByRole('combobox',{name:'Payment method'}).click();await p.getByRole('option',{name:'QR',exact:true}).click();await p.getByRole('button',{name:'Confirm QR Received'}).click();if(scenario==='approved-lost-response'){for(const digit of ['1','2','3','4','5','6'])await p.getByRole('button',{name:digit,exact:true}).click();await p.getByRole('button',{name:'Approve',exact:true}).click();}
   if(scenario==='validation-rejected'){await p.getByText('Fixture validation rejected',{exact:true}).waitFor();assert(await p.getByRole('button',{name:'Confirm QR Received'}).isVisible());assert.equal(requests.length,1);assert.equal(payments.size,0);assert.equal(await p.getByRole('alertdialog',{name:'Saved payment'}).count(),0);console.log('PASS initial explicit validation rejection keeps editable cart and no payment committed');continue}
   if(!verified){await p.getByText('This browser has no verified recovery scope. Keep this page open and contact the owner if payment status is uncertain.').waitFor();assert.equal(requests.length,1);const dbs=await p.evaluate(()=>indexedDB.databases());assert(!dbs.some(x=>x.name==='customli-web-payment-v1'));console.log('PASS unverified location does not persist or replay');continue}
   await p.getByRole('alertdialog',{name:'Saved payment'}).waitFor();const initialCount=requests.length;assert(initialCount>=1);
   const read=()=>p.evaluate(async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('customli-web-payment-v1',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});try{return await new Promise((resolve,reject)=>{const req=db.transaction('payments').objectStore('payments').getAll();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)})}finally{db.close()}});
   const records=await read();assert.equal(records.length,1);const {approval,...financial}=requests[0];assert.deepEqual(JSON.parse(records[0].serialized),financial);assert.equal(records[0].requiresApproval,scenario==='approved-lost-response');if(approval)assert.equal(approval.pin,'123456');assert(!records[0].serialized.includes('fixture-token'));assert(!('approval' in JSON.parse(records[0].serialized)));
   if(scenario==='changed-shift')shift='new-shift';if(scenario==='changed-tenant')tenant='different-tenant';if(scenario==='changed-account')account='other-cashier';if(scenario==='changed-location')location='different-location';
   await p.reload();
   if(scenario==='changed-tenant'||scenario==='changed-account'||scenario==='changed-location'){await p.getByRole('button',{name:'Shift Open'}).waitFor();assert.equal(await p.getByRole('alertdialog',{name:'Saved payment'}).count(),0);await p.waitForTimeout(350);assert.equal(requests.length,initialCount);assert.equal((await read()).length,1);console.log('PASS '+scenario+' does not expose or replay the saved payment');continue}
   await p.getByRole('alertdialog',{name:'Saved payment'}).waitFor();assert(await p.getByText('Do not collect payment again. Retry only the original saved payment.').isVisible());await p.waitForTimeout(350);assert.equal(requests.length,initialCount);
   if(scenario==='changed-shift'){assert(await p.getByRole('button',{name:'Retry saved payment'}).isDisabled());assert.equal((await read()).length,1);console.log('PASS changed shift blocks recovery and preserves original');continue}
   const deadline=records[0].retryAt;assert(Number.isSafeInteger(deadline)&&deadline>0,'saved retry deadline is durable');
   const retryButton=p.getByRole('button',{name:'Retry saved payment'});
   if(scenario==='reload-long429'){
    const waitForIdle=()=>p.waitForFunction(()=>Array.from(document.querySelectorAll('button')).some(button=>button.textContent.trim()==='Retry saved payment'&&!button.disabled));
    // Advance only to times immediately BEFORE the persisted server deadline.
    // An early local hold must neither send a POST nor write a later deadline.
    for(const before of [deadline-1000,deadline-1]){
     await p.clock.setFixedTime(new Date(before));
     await retryButton.click();
     await p.getByText('The payment service asked us to wait. Try again after the displayed time.',{exact:true}).waitFor();
     await waitForIdle();
     assert.equal(requests.length,initialCount);
     const still=await read();assert.equal(still.length,1);assert.equal(still[0].retryAt,deadline,'early staff retry must not extend the server-directed deadline');
    }
   }
   // Use the actual durable deadline, not a host clock estimate. Await the
   // previous action's completion before the boundary-crossing retry.
   await p.clock.setFixedTime(new Date(Math.max(deadline,await p.evaluate(()=>Date.now()))+1));await retryButton.click();try{await p.waitForFunction(()=>document.body.innerText.includes('Receipt #42')||document.body.innerText.includes('#42'),{},{timeout:10000})}catch(e){console.error('RECOVERY DEBUG',scenario,requests.length,await p.locator('body').innerText(),errors);throw e}
   assert.equal(payments.size,1);assert.equal(requests.length,initialCount+1);for(const b of requests){const {approval:discard,...safe}=b;assert.deepEqual(safe,financial)}assert(!('approval' in requests.at(-1)));assert.equal((await read()).length,0);assert.deepEqual(errors,[]);console.log('PASS '+scenario+': reload/manual exact key, one receipt, no premature replay');
  }finally{await c.close()}
 }
}finally{await browser.close();await new Promise(r=>server.close(r))}
