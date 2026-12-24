// Native POS local-browser acceptance; no live URLs or physical checkout.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {chromium} from '@playwright/test';
const dist=path.resolve(process.env.OFFLINE_QA_DIST||'android-dist/pos');
assert(existsSync(path.join(dist,'index.html')));
const server=http.createServer((req,res)=>{
 const p=new URL(req.url,'http://127.0.0.1').pathname;
 if(p==='/fixture.html'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><title>Seed a local queue</title>');return;}
 const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));
 if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);res.end();return;}
 res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
const shiftId='same-shift';
async function verify(initialState){
 const context=await browser.newContext({viewport:{width:834,height:850}});
 let shift={id:shiftId,opened_at:'2026-12-21T11:00:00Z',opening_cash:0},allowed=false,closeCalls=0,attempts=0;const orders=new Map();
 try{
  await context.addInitScript(()=>{sessionStorage.setItem('customli-platform-session','fixture-owner');sessionStorage.setItem('customli-device-id','fixture-pos');sessionStorage.setItem('customli-location-id','fixture-location');});
  await context.route('**/api/**',route=>{
   const request=route.request(), p=new URL(request.url()).pathname;
   const json=(data,status=200)=>route.fulfill({status,json:data});
   if(p.endsWith('/me'))return json({id:'fixture-owner',username:'Owner',role:'Owner',device:{id:'fixture-pos',mode:'POS'}});
   if(p.endsWith('/shift/close')){closeCalls++;assert.equal(request.postDataJSON().closingCash,137.5);shift=null;return json({message:'Shift closed'});}
   if(p.endsWith('/shift'))return json({shift});
   if(p.endsWith('/orders')&&request.method()==='POST'){
    attempts++;const body=request.postDataJSON();assert.equal(body.expectedShiftId,shiftId);assert.equal(body.idempotencyKey,'offline-payment');
    if(!allowed)return json({message:'Temporarily unavailable'},503);
    if(!orders.has(body.idempotencyKey))orders.set(body.idempotencyKey,{id:'recorded-order',receipt_number:1,total:13750,items:[]});
    return json(orders.get(body.idempotencyKey));
   }
   if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
   if(p.endsWith('/food-model/recipes'))return json({recipes:[]});
   if(p.endsWith('/display/revision'))return json({revision:0});
   if(p.endsWith('/display'))return json({revision:1});
   if(p.endsWith('/print/policy'))return json({manual:{},automatic:{}});
   return json([]);
  });
  const page=await context.newPage();
  await page.goto(base+'/fixture.html');
  await page.evaluate(async({state,shiftId})=>{
   const db=await new Promise((resolve,reject)=>{const r=indexedDB.open('customli-native-v1',1);r.onupgradeneeded=()=>{r.result.createObjectStore('cache');r.result.createObjectStore('commands',{keyPath:'id'});r.result.createObjectStore('prints',{keyPath:'id'});};r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
   await new Promise((resolve,reject)=>{const tx=db.transaction('commands','readwrite');tx.objectStore('commands').put({id:'fixture-pos@fixture-location:offline-payment',scope:'fixture-pos@fixture-location',state,createdAt:Date.now(),message:'Needs review',body:{idempotencyKey:'offline-payment',expectedShiftId:shiftId,expectedTotalMinor:13750,paymentMethod:'Cash',received:137.5,items:[{productId:'fixture-product',quantity:1}]}});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});db.close();
  },{state:initialState,shiftId});
  await page.goto(base+'/');
  await page.getByRole('button',{name:'Saved payments',exact:true}).click();
  await page.getByRole('heading',{name:'Saved payments'}).waitFor();
  await page.getByText(initialState==='pending'?'Waiting to reconnect and synchronize.':'Needs review',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Done',exact:true}).click();
  await page.getByRole('button',{name:'Shift Open',exact:true}).click();
  await page.getByRole('button',{name:'Close shift',exact:true}).click();
  await page.getByLabel('Cash counted in register (THB)').fill('137.50');
  await page.getByRole('button',{name:'Confirm Close Shift',exact:true}).click();
  await page.getByRole('heading',{name:'Saved payments'}).waitFor();
  assert.equal(closeCalls,0,'Unsynchronized paid order must block close');
  assert.equal(orders.size,0);
  allowed=true;
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await page.waitForFunction(async()=>{const db=await new Promise((res,rej)=>{const r=indexedDB.open('customli-native-v1',1);r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error)});try{return await new Promise((res,rej)=>{const r=db.transaction('commands','readonly').objectStore('commands').count();r.onsuccess=()=>res(r.result===0);r.onerror=()=>rej(r.error);});}finally{db.close();}},{},{timeout:20000});
  assert.equal(orders.size,1);
  assert(attempts>=1);
  await page.getByRole('button',{name:'Refresh',exact:true}).click();
  await page.getByText('No unresolved saved payments on this tablet.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Done',exact:true}).click();
  assert.equal(await page.getByLabel('Cash counted in register (THB)').inputValue(),'137.50');
  await page.getByRole('button',{name:'Confirm Close Shift',exact:true}).click();
  await page.getByRole('button',{name:'Shift Closed',exact:true}).waitFor();
  assert.equal(closeCalls,1);
  assert.equal(orders.size,1);
  console.log('PASS native '+initialState+' payment blocks close; same idempotency key acknowledged exactly once; closing count preserved and close resumes');
 }finally{await context.close();}
}
try{await verify('pending');await verify('needs_attention')}finally{await browser.close();await new Promise(resolve=>server.close(resolve))}
