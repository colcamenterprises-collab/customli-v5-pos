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
 for(const mode of ['temporary-503','rate-limit-429','network-response-lost','long-rate-limit']){
  const c=await browser.newContext({viewport:{width:834,height:900}});let requests=[],payments=new Map();const errors=[];
  try{
   await c.addInitScript(()=>{sessionStorage.setItem('customli-platform-session','fixture');sessionStorage.setItem('customli-device-id','fixture-device');sessionStorage.setItem('customli-location-id','fixture-location')});
   await c.route('**/api/**',r=>{const p=new URL(r.request().url()).pathname;const json=(data,status=200,headers={})=>r.fulfill({status,json:data,headers});
    if(p.endsWith('/me'))return json({id:'cashier-1',tenantId:'fixture-tenant',username:'Fixture',role:'Cashier',device:{id:'fixture-device',mode:'POS'}});
    if(p.endsWith('/products'))return json([{id:'item-one',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
    if(p.endsWith('/categories'))return json([{id:'cat-one',name:'Burgers'}]);
    if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'}]);
    if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
    if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift'}});
    if(p.endsWith('/food-model/recipes'))return json({recipes:[]});
    if(p.endsWith('/display/revision'))return json({revision:0});
    if(p.endsWith('/display'))return json({revision:1});
    if(p.endsWith('/print/policy'))return json({manual:{},automatic:{}});
    if(p.endsWith('/orders')&&r.request().method()==='POST'){
     const b=r.request().postDataJSON();requests.push(b);assert.equal(b.expectedShiftId,'fixture-shift');assert.equal(b.paymentMethod,'QR');
     if(requests.length===1&&mode!=='network-response-lost')return json({message:'Temporary service busy'},mode==='rate-limit-429'||mode==='long-rate-limit'?429:503,{'Retry-After':mode==='long-rate-limit'?'60':'1'});
     if(!payments.has(b.idempotencyKey))payments.set(b.idempotencyKey,{id:'single-paid-order',receipt_number:42,total:10000,subtotal:10000,discount_total:0,refund_total:0,items:[],created_at:new Date().toISOString(),payment_method:'QR'});
     if(requests.length===1)return r.abort('connectionreset'); // committed, response lost
     return json(payments.get(b.idempotencyKey));
    }
    return json([]);
   });
   const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(base);
   await p.getByRole('button',{name:'Add to cart'}).click();
   await p.getByRole('combobox',{name:'Payment method'}).click();await p.getByRole('option',{name:'QR',exact:true}).click();
   await p.getByRole('button',{name:'Confirm QR Received'}).click();
   if(mode==='long-rate-limit'){
    if(process.env.CHECKOUT_QA_NATIVE==='1'){
      await p.getByText('Payment saved locally and queued for synchronization.',{exact:true}).waitFor();
      const queue=await p.evaluate(async()=>{const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('customli-native-v1',1);r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error)});try{return await new Promise((resolve,reject)=>{const req=db.transaction('commands','readonly').objectStore('commands').getAll();req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error)});}finally{db.close()}});
      assert.equal(queue.length,1);assert.equal(queue[0].state,'pending');assert.deepEqual(JSON.parse(JSON.stringify(queue[0].body)),requests[0]);assert(queue[0].retryAt>Date.now()+50000);
      await p.evaluate(()=>window.dispatchEvent(new Event('online')));await p.waitForTimeout(500);assert.equal(requests.length,1);
    }else{
      await p.getByText('Payment confirmation was interrupted. Keep this ticket unchanged and retry; do not collect payment again.',{exact:true}).waitFor();
      assert(await p.getByRole('button',{name:'Confirm QR Received'}).isVisible());assert.equal(requests.length,1);
    }
    assert.equal(payments.size,0);assert.deepEqual(errors,[]);console.log('PASS compiled long Retry-After: native pending storage or web unchanged checkout; no premature automatic resend');continue;
   }
   await p.waitForFunction(()=>document.body.innerText.includes('Receipt #42')||document.body.innerText.includes('#42'),{},{timeout:10000});
   assert.equal(requests.length,2);assert.deepEqual(requests[0],requests[1]);assert.equal(payments.size,1);assert.deepEqual(errors,[]);
   console.log('PASS compiled checkout '+mode+': one staff confirmation, two byte-equivalent requests, one committed order and receipt');
  }finally{await c.close()}
 }
}finally{await browser.close();await new Promise(r=>server.close(r))}
