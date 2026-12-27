import assert from 'node:assert/strict';import http from 'node:http';import path from 'node:path';import {spawn} from 'node:child_process';import {mkdtempSync,readFileSync,existsSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {randomUUID} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';import {chromium} from '@playwright/test';import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const nativeMode=process.env.TICKET_QA_NATIVE==='1',dist=path.resolve(process.env.TICKET_QA_DIST||'test-dist'),base='/v5-test/',data=mkdtempSync(path.join(tmpdir(),'v5-ticket-journal-ui-')),locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId});
const probe=http.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const apiPort=probe.address().port;await new Promise(r=>probe.close(r));
const api='http://127.0.0.1:'+apiPort+base+'api',server=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(apiPort),V5_DATA_DIR:data,V5_DEMO_SEED:'1',V5_API_PREFIX:base+'api',V5_PRINT_KDS_DB:'',V5_KDS_ROUTING_ENABLED:'0',V5_TICKET_JOURNAL_ENABLED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId},stdio:['ignore','pipe','pipe']});let log='';server.stderr.on('data',c=>log+=c);
const web=http.createServer(async(req,res)=>{try{if(req.url.startsWith(base+'api/')){const chunks=[];for await(const c of req)chunks.push(c);const headers={...req.headers};delete headers.host;delete headers.origin;const r=await fetch('http://127.0.0.1:'+apiPort+req.url,{method:req.method,headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})});res.writeHead(r.status,{'Content-Type':r.headers.get('content-type')||'application/json'});return res.end(Buffer.from(await r.arrayBuffer()))}const relative=decodeURIComponent(req.url.split('?')[0]).slice(base.length),file=path.resolve(dist,relative||'index.html');if(!file.startsWith(dist+path.sep)||!existsSync(file)){res.writeHead(404);return res.end()}res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.png')?'image/png':file.endsWith('.svg')?'image/svg+xml':'text/html');res.end(readFileSync(file))}catch(e){res.writeHead(500);res.end(e.message)}});
const req=async(p,method='GET',b)=>{const r=await fetch(api+p,{method,headers:{Authorization:'Bearer '+identity.token,...(b?{'Content-Type':'application/json'}:{})},body:b?JSON.stringify(b):undefined});const j=await r.json();assert(r.ok,JSON.stringify(j));return j};
let browser;
try{
 for(let i=0;i<200;i++){try{await fetch(api+'/health');break}catch{await new Promise(r=>setTimeout(r,50))}}
 await req('/shift/open','POST',{openingCash:0});const products=await req('/products');let product;
 for(const p of products){if(p.available&&!(await req('/products/'+p.id+'/modifier-groups')).length){product=p;break}}assert(product,'Unmodified product required');
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos','pos.order.create','pos.payment.process','pos.payment.request','pos.shift.close','pos.shift.open','pos.print.receipt']}]);
 await new Promise(r=>web.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+web.address().port;
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
 if(nativeMode){
  const context=await browser.newContext({viewport:{width:834,height:900}});let offline=false;const errors=[];
  await context.addInitScript(token=>{sessionStorage.setItem('customli-platform-session',token);sessionStorage.setItem('customli-device-id','fixture-native');sessionStorage.setItem('customli-location-id','fixture-location')},identity.token);
  await context.route('**/api/**',r=>{const path=new URL(r.request().url()).pathname;if(offline&&r.request().method()==='POST'&&(path.endsWith('/ticket-journal')||path.endsWith('/orders')||path.endsWith('/cleared-tickets')))return r.abort('internetdisconnected');return r.continue()});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin+base);
  const card=page.locator('article.product').filter({has:page.getByRole('heading',{name:product.name,exact:true})});
  const count=expected=>page.waitForFunction(n=>document.querySelector('.line .line-actions div span')?.textContent===String(n),expected);
  await card.getByRole('button',{name:'Add to cart'}).click();await count(1);
  // The checkpoint should be durable before we simulate backend transport loss.
  for(let i=0;i<100;i++){const db=new DatabaseSync(path.join(data,'pos.sqlite'));const n=db.prepare("SELECT count(*) n FROM fraud_audit_events WHERE event_type='ticket.opened'").get().n;db.close();if(n===1)break;await new Promise(r=>setTimeout(r,50))}
  offline=true;await card.getByRole('button',{name:'Add to cart'}).click();await count(2);
  await page.getByRole('button',{name:'Clear All',exact:true}).click();await page.getByText(/Ticket kept — audit capture failed/).waitFor();await count(2);
  await page.getByRole('combobox',{name:'Payment method'}).click();await page.getByRole('option',{name:'QR',exact:true}).click();
  await page.getByRole('button',{name:'Confirm QR Received'}).click();
  await page.getByText('Payment saved locally and queued for synchronization.',{exact:true}).waitFor();await page.getByText('No items yet',{exact:true}).waitFor();
  const db1=new DatabaseSync(path.join(data,'pos.sqlite'));assert.equal(db1.prepare('SELECT count(*) n FROM orders').get().n,0);db1.close();
  offline=false;await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await page.waitForFunction(()=>document.body.textContent.includes('Saved payment synchronized.'),{},{timeout:30000});
  const db2=new DatabaseSync(path.join(data,'pos.sqlite'));assert.equal(db2.prepare('SELECT count(*) n FROM orders').get().n,1);
  assert.equal(db2.prepare("SELECT count(*) n FROM fraud_audit_events WHERE event_type='ticket.paid'").get().n,1);
  assert.equal(db2.prepare("SELECT count(*) n FROM fraud_audit_events WHERE event_type='ticket.cleared'").get().n,0);
  assert.equal(db2.prepare("SELECT quantity FROM order_items LIMIT 1").get().quantity,2);
  assert.equal(db2.prepare("SELECT json_extract(revised_json,'$.journalWasPresent') present FROM fraud_audit_events WHERE event_type='ticket.paid'").get().present,1);db2.close();
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));await new Promise(r=>setTimeout(r,500));
  const db3=new DatabaseSync(path.join(data,'pos.sqlite'));assert.equal(db3.prepare('SELECT count(*) n FROM orders').get().n,1);db3.close();
  assert.deepEqual(errors,[]);await context.close();
  console.log('PASS compiled native mode + real API transport failure: durable offline cart, refused clear, queued payment, checkpoint synchronized before one paid sale, duplicate recovery does not duplicate order. Not a physical APK/hardware test.');
 }else{
 for(const width of [834,390]){
  const context=await browser.newContext({viewport:{width,height:900}}),errors=[];let failure=false;
  await context.addInitScript(token=>sessionStorage.setItem('customli-platform-session',token),identity.token);
  await context.route('**/api/ticket-journal',r=>{const b=r.request().postDataJSON();if(failure&&b.action==='checkpoint'&&b.snapshot.items[0]?.quantity===1){return r.fulfill({status:503,json:{message:'Fixture disk unavailable'}})}return r.continue()});
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept());
  const count=expected=>page.waitForFunction(n=>document.querySelector('.line .line-actions div span')?.textContent===String(n),expected);
  await page.goto(origin+base);
  const card=page.locator('article.product').filter({has:page.getByRole('heading',{name:product.name,exact:true})});
  await card.getByRole('button',{name:'Add to cart'}).click();await count(1);
  await card.getByRole('button',{name:'Add to cart'}).click();await count(2);
  failure=true;await page.locator('.line .line-actions div button').first().click();await page.getByText('Fixture disk unavailable').waitFor();await count(2);
  failure=false;await page.locator('.line .line-actions div button').first().click();await count(1);
  await page.getByRole('button',{name:'Payment request',exact:true}).click();const modal=page.getByRole('dialog',{name:'Unpaid payment request'});await modal.waitFor();await modal.getByRole('button',{name:'Close payment request'}).click();await modal.waitFor({state:'detached'});
  await page.reload();await count(1);await page.getByText('Unpaid ticket recovered. Review before recording payment.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Clear All',exact:true}).click();await page.getByText('No items yet',{exact:true}).waitFor();
  await card.getByRole('button',{name:'Add to cart'}).click();await count(1);
  // Preserve the active draft; the actual shift close across devices must capture it.
  assert.deepEqual(errors,[]);await context.close();
  console.log('PASS actual POS + API cart addition, failed reduction retention, exact retry, unpaid payment request close, active draft recovery, Clear All, new unpaid draft',width);
 }
 identity.setRole('Owner');identity.setStaffAccess(null);await req('/shift/close','POST',{closingCash:0,movements:[]});
 const db=new DatabaseSync(path.join(data,'pos.sqlite'));const types=db.prepare('SELECT event_type,count(*) n FROM fraud_audit_events GROUP BY event_type').all();const counts=Object.fromEntries(types.map(x=>[x.event_type,x.n]));
 assert.equal(counts['ticket.quantity_reduced'],2);assert.equal(counts['ticket.payment_cancelled'],2);assert.equal(counts['ticket.cleared'],2);assert.equal(counts['ticket.unpaid_at_shift_close'],2);assert(counts['ticket.reopened']>=2);assert.equal(db.prepare('SELECT count(*) n FROM orders').get().n,0);db.close();
 console.log('PASS two independent browser references, shift closure retains both unpaid drafts, zero duplicate sales');
 }
}catch(e){console.error(log);throw e}finally{if(browser)await browser.close();await new Promise(r=>web.close(r));if(server.exitCode===null){const done=new Promise(r=>server.once('exit',r));server.kill();await done}await identity.close();rmSync(data,{recursive:true,force:true})}
