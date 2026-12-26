import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import {readFileSync,existsSync,statSync,mkdirSync} from 'node:fs';
import {chromium} from '@playwright/test';
const dist=path.resolve(process.env.CLEARED_TICKET_QA_DIST||'test-dist');
const server=http.createServer((req,res)=>{const p=new URL(req.url,'http://localhost').pathname.replace(/^\/v5-test(?=\/)/,'');const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);res.end();return}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port+'/v5-test/';
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
async function verify(width,role='Cashier'){
 const c=await browser.newContext({viewport:{width,height:900}});let calls=[],mode='fail',release,errors=[];
 try{
 await c.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 await c.route('**/api/**',async r=>{
  const p=new URL(r.request().url()).pathname,json=(data,status=200)=>r.fulfill({status,json:data});
  if(p.endsWith('/me'))return json({id:'cashier-1',tenantId:'fixture-tenant',username:'Fixture',role,printLocationVerified:true,languagePolicy:{enabledLocales:['en','th']}});
  if(p.endsWith('/products'))return json([{id:'item-one',name:'Fixture Burger',category:'Burgers',price:10000,available:1}]);
  if(p.endsWith('/modifier-groups'))return json([{id:'extras',name:'Extras',min_select:0,max_select:3,options:[{id:'bacon',name:'Extra bacon',price_minor:1500}]}]);
  if(p.endsWith('/categories'))return json([{id:'cat-one',name:'Burgers'}]);
  if(p.endsWith('/sales-channels'))return json([{id:'in-store',kind:'direct',active:true,name:'Direct'}]);
  if(p.endsWith('/sales-channels/prices'))return json({prices:[]});
  if(p.endsWith('/shift'))return json({shift:{id:'fixture-shift'}});
  if(p.endsWith('/membership/availability'))return json({enabled:false});
  if(p.endsWith('/cleared-tickets')){
   if(r.request().method()==='GET')return json({count:1,totalMinor:11500,unpricedCount:0,rows:[{id:'audit-id',ticket_id:'ticket-id',actor_name:'Fixture',shift_id:'fixture-shift',client_device_id:'browser-id',created_at:'2026-12-26T12:00:00Z',total_minor:11500,snapshot:calls[0].snapshot}]});
   calls.push(r.request().postDataJSON());if(mode==='fail')return json({message:'Storage unavailable'},503);
   await new Promise(ok=>release=ok);return json({id:'saved',recorded:true});
  }
  if(p.endsWith('/reports'))return json({data:[]});
  return json([]);
 });
 const p=await c.newPage();p.on('pageerror',e=>errors.push(e.message));await p.goto(base);
 await p.getByRole('button',{name:'Clear All',exact:true}).click();assert.equal(calls.length,0);
 await p.getByRole('button',{name:'Add to cart',exact:true}).click();const custom=p.getByRole('dialog',{name:'Customise Fixture Burger'});await custom.getByRole('button',{name:'Add Extra bacon',exact:true}).click();await custom.getByRole('button',{name:'Add to cart',exact:true}).click();await p.locator('.line').waitFor();
 await p.getByRole('button',{name:'Clear All',exact:true}).click();await p.getByText(/Ticket kept — audit capture failed/).waitFor();assert.equal(await p.locator('.line').count(),1);assert.equal(calls[0].snapshot.items[0].name,'Fixture Burger');assert.equal(calls[0].snapshot.totalMinor,11500);assert.equal(calls[0].snapshot.items[0].modifiers[0].name,'Extra bacon');assert.equal(calls[0].snapshot.items[0].modifiers[0].priceMinor,1500);
 mode='delay';await p.getByRole('button',{name:'Clear All',exact:true}).click();
 await p.waitForFunction(()=>document.querySelector('.shell')?.inert===true);assert.equal(await p.locator('.line').count(),1);assert.equal(calls.length,2);assert.equal(calls[0].requestId,calls[1].requestId);
 release();await p.getByText('No items yet',{exact:true}).waitFor();assert.equal(await p.locator('.line').count(),0);
 await p.getByRole('button',{name:'Receipts',exact:true}).click();
 if(role==='Owner'){
  await p.getByRole('button',{name:'Cleared unpaid tickets',exact:true}).click();const d=p.getByRole('dialog',{name:'Cleared unpaid tickets'});await d.getByText('Tickets:',{exact:false}).waitFor();await d.locator('summary').click();await d.getByText('1 × Fixture Burger',{exact:true}).waitFor();assert.equal(await d.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  mkdirSync('qa/release-results',{recursive:true});await p.screenshot({path:'qa/release-results/cleared-tickets-'+width+'.png'});await d.getByRole('button',{name:'Close',exact:true}).click();
 }else assert.equal(await p.getByRole('button',{name:'Cleared unpaid tickets',exact:true}).count(),0);
 assert.deepEqual(errors,[]);console.log('PASS clear audit failure/retry/pending/empty/owner access',width,role);
 }finally{await c.close()}
}
try{await verify(834);await verify(834,'Owner');await verify(390,'Owner')}finally{await browser.close();await new Promise(r=>server.close(r))}
