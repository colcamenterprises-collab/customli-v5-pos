// Real packaged POS + IndexedDB. Transport is simulated; no device/hardware claim.
import assert from 'node:assert/strict';
import http from 'node:http';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {chromium} from '@playwright/test';
const root=path.resolve('android-dist');
const server=http.createServer((req,res)=>{try{const url=new URL(req.url,'http://localhost');if(url.pathname==='/harness.html'){res.setHeader('Content-Type','text/html');res.end('<iframe title="Point of sale" width="1250" height="760" src="/pos/index.html"></iframe>');return;}const file=path.resolve(root,'.'+url.pathname);if(!file.startsWith(root+'/'))throw Error();const bytes=readFileSync(file);res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'text/html');res.end(bytes)}catch{res.writeHead(404);res.end()}});await new Promise(r=>server.listen(0,'127.0.0.1',r));
const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
try{
 const page=await browser.newPage({viewport:{width:1280,height:800}});page.setDefaultTimeout(8000);const errors=[];page.on('pageerror',e=>errors.push(e.message));let online=true,dropSale=true;const attempts=[],closes=[];
 await page.addInitScript(()=>{sessionStorage.setItem('customli-platform-session','isolated-device-token');sessionStorage.setItem('customli-device-id','test-pos');sessionStorage.setItem('customli-location-id','test-location')});
 await page.route('https://customli.io/v5/api/**',async route=>{
  const req=route.request(),p=new URL(req.url()).pathname.slice('/v5/api'.length);if(!online)return route.abort('failed');const cors={'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'GET,POST,OPTIONS'};if(req.method()==='OPTIONS')return route.fulfill({status:204,headers:cors});let value=[];
  if(p==='/me')value={id:'device:test-pos',username:'Counter',role:'Cashier',device:{id:'test-pos',mode:'POS',locationId:'test-location'}};
  if(p==='/products')value=[{id:'burger',name:'Test Burger',category:'Burgers',price:10000,active:1,available:1}];
  if(p==='/categories')value=[{id:'burgers',name:'Burgers',active:1}];
  if(p==='/shift')value={shift:{id:'original-shift',opening_cash:0,opened_at:new Date().toISOString()}};
  if(p==='/shift/close'&&req.method()==='POST'){closes.push(req.postDataJSON());value={message:'Shift closed'}}
  if(p==='/sales-channels')value=[{id:'in-store',name:'Direct',kind:'direct',active:1}];
  if(p==='/sales-channels/prices')value={prices:[]};
  if(p==='/display/revision')value={revision:0};
  if(p==='/display')value={ok:true};
  if(p==='/orders'&&req.method()==='POST'){
   const body=req.postDataJSON();attempts.push(body);if(dropSale)return route.abort('failed');value={id:'recorded-order',receipt_number:99,subtotal:10000,total:10000,discount_total:0,items:[{id:'line',name:'Test Burger',price:10000,quantity:1}],payment_method:'Cash'};
  }
  return route.fulfill({status:200,headers:cors,contentType:'application/json',body:JSON.stringify(value)});
 });
 await page.goto(`http://127.0.0.1:${server.address().port}/harness.html`);const pos=page.frameLocator('iframe[title="Point of sale"]');await pos.getByText('Test Burger',{exact:true}).waitFor();await pos.getByRole('button',{name:'Add to cart',exact:false}).click();await pos.getByRole('textbox',{name:'Notes for Test Burger'}).fill('No salt');await pos.getByPlaceholder('Cash received (THB)').fill('100');await pos.getByRole('button',{name:'Complete Cash Sale',exact:true}).click();
 await pos.getByText(/Payment saved locally and queued for synchronization/).waitFor();assert.equal(attempts.length,1);const original=attempts[0];assert.equal(original.expectedShiftId,'original-shift');assert.equal(original.expectedTotalMinor,10000);assert.equal(original.items[0].instructions,'No salt');
 online=false;await page.reload();await pos.getByText('Test Burger',{exact:true}).waitFor();assert.equal(await pos.getByRole('button',{name:'Shift Open',exact:true}).count(),1,'Complete cached configuration loads offline');
 await pos.getByRole('button',{name:'Shift Open',exact:true}).click();await pos.getByRole('button',{name:'Saved payments',exact:true}).click();await pos.getByRole('heading',{name:'Saved payments',exact:true}).waitFor();assert.equal(await pos.getByRole('button',{name:'Review with manager',exact:true}).count(),1);await pos.getByRole('button',{name:'Done',exact:true}).click();
 online=true;await pos.getByRole('button',{name:'Shift Open',exact:true}).click();
 await pos.getByRole('button',{name:'Close shift',exact:true}).click();
 await pos.getByRole('spinbutton',{name:/cash counted in register/i}).fill('100');
 await pos.getByRole('button',{name:'Confirm Close Shift'}).click();
 await pos.getByRole('heading',{name:'Saved payments'}).waitFor();
 assert.equal(closes.length,0,'An unresolved collected payment must prevent a close request');
 await pos.getByRole('button',{name:'Done',exact:true}).click();
 dropSale=false;await page.evaluate(()=>document.querySelector('iframe').contentWindow.dispatchEvent(new Event('online')));await pos.getByText(/Saved payment synchronized. Receipt #99/).waitFor();assert.equal(attempts.length,2);assert.equal(attempts[1].idempotencyKey,original.idempotencyKey);assert.equal(attempts[1].expectedShiftId,'original-shift');
 await pos.getByRole('button',{name:'Shift Open',exact:true}).click();await pos.getByRole('button',{name:'Saved payments',exact:true}).click();await pos.getByText('All saved payments are synchronized.').waitFor();
 await pos.getByRole('button',{name:'Done',exact:true}).click();
 await pos.getByRole('button',{name:'Shift Open',exact:true}).click();
 await pos.getByRole('button',{name:'Close shift',exact:true}).click();
 await pos.getByRole('spinbutton',{name:/cash counted in register/i}).fill('100');
 const closed=page.waitForResponse(response=>response.url().endsWith('/shift/close'));
 await pos.getByRole('button',{name:'Confirm Close Shift'}).click();await closed;
 assert.equal(closes.length,1);assert.equal(closes[0].expectedShiftId,'original-shift');
 assert.deepEqual(errors,[]);
 console.log('PASS packaged POS: cash intent survives interrupted send/reload; full offline menu/shift/prices load; original key/shift preserved; recovery acknowledged once');
}finally{await browser.close();await new Promise(r=>server.close(r))}
