import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {chromium} from '@playwright/test';
const dist=path.resolve(process.env.PARTNER_QA_DIST||'test-dist');
const server=http.createServer((req,res)=>{let p=new URL(req.url,'http://localhost').pathname;if(p.startsWith('/v5-test/'))p=p.slice('/v5-test'.length);const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);return res.end()}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
const sample={id:'held-1',venueName:'Venue One',address:'Synthetic venue',foodMinor:10000,deliveryFeeMinor:500,expectedTotalMinor:10500,channelId:'online-direct',items:[{productId:'item-1',quantity:1,modifiers:[],instructions:'',name:'Fixture Burger',priceMinor:10000}],status:'held',payable:true,feeAccountingEnabled:true,claimed:false,claimedByThisDevice:false};
const original={id:'order-fee',receipt_number:'001',created_at:'2026-12-26T03:00:00Z',status:'paid',payment_method:'Cash',channel_id:'online-direct',mode:'Delivery',subtotal:10000,total:10500,discount_total:0,tax:0,refund_total:0,received:11000,change_due:500,delivery_fee_minor:500,delivery_fee_tax_minor:0,delivery_fee_refunded_minor:0,delivery_fee_refund_available:true,items:[{id:'line',product_id:'item-1',name:'Fixture Burger',price:10000,quantity:1,refunded_quantity:0,modifiers:[],instructions:''}]};
async function verify(width){
 const c=await browser.newContext({viewport:{width,height:900}});let orders=[],quotes=[],refunds=[],statusChecks=[],recorded=false,claim=false,receipt={...original};const errors=[];
 try{await c.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 await c.route('**/api/**',r=>{const req=r.request(),u=new URL(req.url()),p=u.pathname,b=()=>req.postDataJSON(),json=(data,status=200)=>r.fulfill({status,json:data});
 if(p.endsWith('/me'))return json({id:'manager-1',tenantId:'fixture-tenant',username:'Fixture',role:'Manager'});
 if(p.endsWith('/partners/intake/checkout'))return json({requests:recorded?[]:[{...sample,claimed:claim,claimedByThisDevice:claim},{...sample,id:'unarmed',venueName:'Unarmed fee venue',feeAccountingEnabled:false,payable:false}]});
 if(p.endsWith('/partners/intake/claim')){assert.equal(b().id,'held-1');claim=true;return json({request:{...sample,claimed:true,claimedByThisDevice:true}})}
 if(p.endsWith('/products'))return json([{id:'item-1',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
 if(p.endsWith('/categories'))return json([{id:'cat-1',name:'Burgers'}]);
 if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'},{id:'online-direct',kind:'direct',active:true,name:'Online'}]);
 if(p.endsWith('/sales-channels/prices'))return json({prices:[{product_id:'item-1',channel_id:'online-direct',price_minor:10000}]});
 if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift'}});
 if(p.endsWith('/print/payment-request')){quotes.push(b());return json({image:'',amountDueMinor:10500,status:'unpaid'})}
 if(p.endsWith('/orders')&&req.method()==='POST'){orders.push(b());recorded=true;return json(receipt,201)}
 if(p.endsWith('/orders'))return json([receipt]);
 if(p.endsWith('/orders/order-fee'))return json(receipt);
 if(p.endsWith('/delivery-charge-refunds')&&req.method()==='POST'){refunds.push(b());receipt={...receipt,refund_total:200,delivery_fee_refunded_minor:200};return json({message:'interrupted synthetic response'},503)}
 if(p.endsWith('/delivery-charge-refunds/status')){statusChecks.push(Object.fromEntries(u.searchParams));return json({recorded:true,order:receipt})}
 return json([])});
 const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(base+'/v5-test/');
 await p.getByRole('button',{name:/Partner requests/}).click();const modal=p.getByRole('dialog',{name:'Held partner requests'});await modal.waitFor();assert(await modal.locator('article').filter({hasText:'Unarmed fee venue'}).getByRole('button',{name:'Load unpaid request'}).isDisabled());
 await modal.locator('article').filter({hasText:'Venue One'}).getByRole('button',{name:'Load unpaid request'}).click();await p.getByText('Unpaid — awaiting staff settlement',{exact:true}).waitFor();
 const checkout=p.locator('.checkout');assert.match(await checkout.innerText(),/Delivery fee[\s\S]*5\.00/);assert.match(await checkout.innerText(),/105\.00/);
 await Promise.all([p.waitForResponse(r=>r.url().endsWith('/print/payment-request')),p.getByRole('button',{name:'Payment request',exact:true}).click()]);await p.getByText('Verify payment before recording the sale.',{exact:true}).waitFor();assert.equal(quotes[0].partnerIntakeId,'held-1');assert.equal(quotes[0].expectedTotalMinor,10500);assert.equal(quotes[0].deliveryFeeMinor,undefined);assert.equal(orders.length,0);
 await p.getByRole('button',{name:'Close payment request'}).click();
 await p.getByPlaceholder('Cash received (THB)').fill('110.00');assert.match(await checkout.innerText(),/Change[\s\S]*5\.00/);await p.getByRole('checkbox',{name:'I confirm payment has actually been received.'}).check();await p.getByRole('button',{name:'Complete Cash Sale'}).click();await p.getByText('Payment recorded',{exact:true}).waitFor();
 assert.equal(orders[0].expectedTotalMinor,10500);assert.equal(orders[0].deliveryFeeMinor,undefined);assert.equal(orders[0].items.length,1);assert.match(await p.locator('.receipt-detail').innerText(),/Delivery fee[\s\S]*5\.00/);
 await p.getByRole('button',{name:'Done',exact:true}).click();await p.getByRole('button',{name:'Receipts',exact:true}).click();await p.getByRole('button',{name:/Receipt #001/}).click();
 await p.getByRole('button',{name:'Refund delivery fee',exact:true}).click();const refund=p.getByRole('dialog',{name:'Refund delivery fee'});await refund.waitFor();
 await refund.getByLabel('Refund amount (THB)').fill('2.00');await refund.getByLabel('Reason (no customer details)').fill('Fixture correction');await refund.getByLabel('Your manager PIN').fill('123456');
 await refund.getByRole('button',{name:'Record delivery fee refund'}).click();await refund.getByText('Refund not confirmed. Retry the same request or ask the manager to verify it.').waitFor();assert.equal(refunds.length,1);assert.deepEqual(refunds[0].approval,{managerId:'manager-1',pin:'123456'});assert.equal(refunds[0].amountMinor,200);
 assert(await refund.getByRole('button',{name:'Cancel'}).isDisabled());await refund.getByRole('button',{name:'Check refund status'}).click();await p.getByText('Delivery fee refund recorded',{exact:true}).waitFor();assert.equal(refunds.length,1);assert.equal(statusChecks[0].idempotencyKey,refunds[0].idempotencyKey);assert.match(await p.locator('.receipt-detail').innerText(),/Delivery fee refunded[\s\S]*2\.00/);assert.deepEqual(errors,[]);console.log('PASS fee checkout + unpaid quote + exact-key refund recovery',width);
 }finally{await c.close()}
}
try{await verify(834);await verify(390)}finally{await browser.close();await new Promise(r=>server.close(r))}
