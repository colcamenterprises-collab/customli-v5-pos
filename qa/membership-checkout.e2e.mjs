import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync} from 'node:fs';
import {chromium} from '@playwright/test';
const dist=path.resolve(process.env.MEMBER_QA_DIST||'test-dist');
const server=http.createServer((req,res)=>{const p=new URL(req.url,'http://localhost').pathname;const assetPath=p.replace(/^\/v5-test(?=\/)/,'');const file=path.resolve(dist,'.'+(assetPath==='/'?'/index.html':assetPath));if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);res.end();return}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
async function verify(width,enabled,scan){
 const c=await browser.newContext({viewport:{width,height:900}});let orders=[],lookups=[];const errors=[];
 try{await c.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 await c.route('**/api/**',r=>{const p=new URL(r.request().url()).pathname, b=()=>r.request().postDataJSON(),json=(data,status=200)=>r.fulfill({status,json:data});
 if(p.endsWith('/cleared-tickets')&&r.request().method()==='POST')return json({id:'membership-clear-fixture',recorded:true});
 if(p.endsWith('/me'))return json({id:'cashier-1',tenantId:'fixture-tenant',username:'Fixture',role:'Cashier'});
 if(p.endsWith('/membership/availability'))return json({enabled});
 if(p.endsWith('/membership/lookup')){lookups.push(b().query);return json({member:{id:'member-one',firstName:'Test Member',active:true},offers:[{id:'member-offer',name:'Membership ten',type:'percent',value:1000,active:true}]})}
 if(p.endsWith('/products'))return json([{id:'item-one',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
 if(p.endsWith('/categories'))return json([{id:'cat-one',name:'Burgers'}]);
 if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'}]);
 if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
 if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift'}});
 if(p.endsWith('/discount-catalog'))return json([{id:'other-discount',name:'Other discount',kind:'percent',value:500,active:true}]);
 if(p.endsWith('/orders')&&r.request().method()==='POST'){orders.push(b());return json({message:'Synthetic sale stop'},409)}
 return json([])});
 const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(base);
 await p.getByRole('button',{name:'Add to cart'}).click();await p.waitForTimeout(200);
 if(!enabled){assert.equal(await p.getByRole('button',{name:'Add member',exact:true}).count(),0);assert.deepEqual(lookups,[]);return}
 await p.getByRole('button',{name:'Add member',exact:true}).click();
 const field=p.getByRole('textbox',{name:'Member code, mobile or email'});
 if(scan){await field.pressSequentially('V5-FIXTURE-OPAQUE');await field.press('Enter')}else{await field.fill('fixture@example.invalid');await p.getByRole('button',{name:'Find member',exact:true}).click()}
 await p.getByText('Test Member',{exact:true}).waitFor();assert.deepEqual(lookups,[scan?'V5-FIXTURE-OPAQUE':'fixture@example.invalid']);assert.equal(orders.length,0,'scan must never submit sale');
 await p.getByRole('combobox',{name:'Member offer',exact:true}).click();await p.getByRole('option',{name:'Membership ten · 10%',exact:true}).click();assert(await p.getByRole('button',{name:'Add discount',exact:true}).isDisabled());
 await p.getByRole('combobox',{name:'Payment method'}).click();await p.getByRole('option',{name:'QR',exact:true}).click();await p.getByRole('button',{name:'Confirm QR Received'}).click();
 await p.getByText('Synthetic sale stop',{exact:true}).waitFor();assert.equal(orders[0].expectedTotalMinor,9000);assert.deepEqual(orders[0].membership,{memberId:'member-one',offerId:'member-offer'});assert.equal(orders[0].discountId,undefined);
 await p.getByRole('button',{name:'Remove member',exact:true}).click();assert.equal(await p.getByRole('button',{name:'Add discount',exact:true}).isDisabled(),false);
 await p.getByRole('button',{name:'Confirm QR Received'}).click();await p.waitForTimeout(250);assert.equal(orders[1].membership,undefined);assert.equal(orders[1].expectedTotalMinor,10000);
 await p.getByRole('button',{name:'Add discount',exact:true}).click();await p.getByRole('button',{name:/Other discount/}).click();
 await p.getByRole('button',{name:'Add member',exact:true}).click();await p.getByRole('textbox',{name:'Member code, mobile or email'}).fill('V5-FIXTURE-OPAQUE');await p.getByRole('button',{name:'Find member',exact:true}).click();await p.getByText('Test Member',{exact:true}).waitFor();
 assert(await p.getByRole('combobox',{name:'Member offer',exact:true}).isDisabled());
 await p.getByRole('button',{name:'Confirm QR Received'}).click();await p.waitForTimeout(250);assert.deepEqual(orders[2].membership,{memberId:'member-one'});assert.equal(orders[2].discountId,'other-discount');assert.equal(orders[2].expectedTotalMinor,9500);
 await p.getByRole('button',{name:'Clear All'}).click();await p.getByText('Test Member',{exact:true}).waitFor({state:'detached'});
 assert.deepEqual(errors,[]);console.log('PASS',width,scan?'scanner':'manual');
 }finally{await c.close()}
}
try{await verify(834,true,true);await verify(390,true,false);await verify(834,false,false);console.log('PASS disabled')}finally{await browser.close();await new Promise(r=>server.close(r))}
