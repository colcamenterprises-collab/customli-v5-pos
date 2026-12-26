import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {chromium} from '@playwright/test';
const dist=path.resolve(process.env.PARTNER_QA_DIST||'test-dist');
const server=http.createServer((req,res)=>{let p=new URL(req.url,'http://localhost').pathname;if(p.startsWith('/v5-test/'))p=p.slice('/v5-test'.length);const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);return res.end()}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
const sample={id:'held-1',venueName:'Venue One',address:'Synthetic venue',foodMinor:12000,deliveryFeeMinor:0,expectedTotalMinor:12000,channelId:'online-direct',items:[{productId:'item-1',quantity:1,modifiers:[{optionId:'option-1',quantity:1}],instructions:'Fixture note',name:'Fixture Burger',priceMinor:12000,modifierSnapshot:[{id:'option-1',name:'Extra cheese'}]}],status:'held',payable:true,claimed:false,claimedByThisDevice:false};
async function verify(width,enabled){
 const c=await browser.newContext({viewport:{width,height:900}});let orders=[],claims=0,releases=0,claim=false;const errors=[];
 try{await c.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 await c.route('**/api/**',r=>{const p=new URL(r.request().url()).pathname,b=()=>r.request().postDataJSON(),json=(data,status=200)=>r.fulfill({status,json:data});
 if(p.endsWith('/me'))return json({id:'cashier-1',tenantId:'fixture-tenant',username:'Fixture',role:'Cashier'});
 if(p.endsWith('/partners/intake/checkout'))return enabled?json({requests:[{...sample,claimed:claim,claimedByThisDevice:claim},{...sample,id:'fee',venueName:'Fee Venue',deliveryFeeMinor:500,expectedTotalMinor:12500,payable:false},{...sample,id:'other',venueName:'Other Device Venue',claimed:true,payable:false,blockedReason:'Settlement blocked; contact the owner.'}]}):json({message:'Unavailable'},404);
 if(p.endsWith('/partners/intake/claim')){claims++;assert.deepEqual(b(),{id:'held-1'});claim=true;return json({request:{...sample,claimed:true,claimedByThisDevice:true}})}
 if(p.endsWith('/partners/intake/release')){releases++;assert.deepEqual(b(),{id:'held-1',noPaymentReceived:true});claim=false;return json({ok:true})}
 if(p.endsWith('/products'))return json([{id:'item-1',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
 if(p.endsWith('/categories'))return json([{id:'cat-1',name:'Burgers'}]);
 if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'},{id:'online-direct',kind:'direct',active:true,name:'Online'}]);
 if(p.endsWith('/sales-channels/prices'))return json({prices:[{product_id:'item-1',channel_id:'online-direct',price_minor:11000}]});
 if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift'}});
 if(p.endsWith('/orders')&&r.request().method()==='POST'){orders.push(b());return json({message:'Synthetic sale stop'},409)}
 return json([])});
 const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(base+'/v5-test/');
 await p.getByRole('button',{name:'Add to cart'}).waitFor();await p.waitForTimeout(200);
 if(!enabled){assert.equal(await p.getByRole('button',{name:/Partner requests/}).count(),0);return}
 const show=()=>p.getByRole('button',{name:/Partner requests/}).click();
 await show();const modal=p.getByRole('dialog',{name:'Held partner requests'});await modal.waitFor();
 assert(await modal.locator('article').filter({hasText:'Fee Venue'}).getByRole('button',{name:'Load unpaid request'}).isDisabled());assert(await modal.locator('article').filter({hasText:'Other Device Venue'}).getByRole('button',{name:'Load unpaid request'}).isDisabled());
 const load=()=>p.getByRole('dialog',{name:'Held partner requests'}).locator('article').filter({hasText:'Venue One'}).getByRole('button',{name:'Load unpaid request'}).click();
 await load();await p.getByText('Unpaid — awaiting staff settlement',{exact:true}).waitFor();assert.equal(claims,1);assert.equal(orders.length,0);assert(await p.getByRole('button',{name:'Add to cart'}).isDisabled());assert(await p.getByRole('button',{name:'Clear All'}).isDisabled());assert(await p.getByLabel('Notes for Fixture Burger').evaluate(e=>e.readOnly));assert.equal(await p.getByRole('button',{name:'Add discount'}).count(),0);assert(await p.getByRole('button',{name:'Complete Cash Sale'}).isDisabled());
 await p.getByRole('button',{name:'Unload request (remains held)'}).click();assert.equal(releases,0);assert.equal(orders.length,0);
 await show();await load();await p.getByText('Unpaid — awaiting staff settlement',{exact:true}).waitFor();assert.equal(claims,2);
 await p.getByRole('button',{name:'Release claim — no payment received'}).click();await p.getByRole('button',{name:'Confirm no payment received; release claim'}).click();await p.getByText('Claim released; request remains unpaid.',{exact:true}).waitFor();assert.equal(releases,1);assert.equal(orders.length,0);
 await show();await load();await p.getByText('Unpaid — awaiting staff settlement',{exact:true}).waitFor();assert.equal(claims,3);
 await p.getByRole('combobox',{name:'Payment method'}).click();await p.getByRole('option',{name:'QR',exact:true}).click();assert(await p.getByRole('button',{name:'Confirm QR Received'}).isDisabled());
 await p.getByRole('checkbox',{name:'I confirm payment has actually been received.'}).check();await p.getByRole('button',{name:'Confirm QR Received'}).click();await p.getByText('Synthetic sale stop',{exact:true}).waitFor();
 assert.equal(orders.length,1);assert.equal(orders[0].partnerIntakeId,'held-1');assert.equal(orders[0].expectedTotalMinor,12000);assert.equal(orders[0].channelId,'online-direct');assert.equal(orders[0].expectedShiftId,'fixture-shift');assert.equal(orders[0].mode,'Delivery');assert.equal(orders[0].paymentMethod,'QR');assert.deepEqual(orders[0].items,[{productId:'item-1',quantity:1,modifiers:[{optionId:'option-1',quantity:1}],instructions:'Fixture note'}]);assert.equal(orders[0].discountId,undefined);
 assert(await p.getByRole('button',{name:'Unload request (remains held)'}).isDisabled());assert.equal(await p.getByRole('button',{name:'Release claim — no payment received'}).count(),0);
 await p.getByRole('button',{name:'Confirm QR Received'}).click();await p.waitForTimeout(250);assert.deepEqual(orders[0],orders[1]);assert.equal(releases,1);assert.deepEqual(errors,[]);console.log('PASS',width,enabled?'enabled claim + settlement':'disabled');
 }finally{await c.close()}
}
try{await verify(834,true);await verify(390,true);await verify(834,false)}finally{await browser.close();await new Promise(r=>server.close(r))}
