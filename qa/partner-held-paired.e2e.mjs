import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,existsSync,statSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {chromium} from '@playwright/test';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const dir=mkdtempSync(path.join(tmpdir(),'customli-partner-paired-'));
const probe=net.createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId}),channel=randomUUID(),api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_PARTNERS_ACTIVATION_SCOPE:JSON.stringify([{tenantId:identity.tenantId,locationId}]),V5_PARTNER_INTAKE_SCOPE:JSON.stringify([{tenantId:identity.tenantId,locationId,channelId:channel}]),V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});
let log='';child.stderr.on('data',x=>log+=x);
let device={},auth=identity.token;
async function req(p,method='GET',body){const r=await fetch(api+p,{method,headers:{...(auth?{Authorization:'Bearer '+auth}:{}),...device,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
function ok(r,status){assert.equal(r.status,status,JSON.stringify(r)+'\n'+log);return r.data}
const dist=path.resolve(process.env.PARTNER_QA_DIST||'test-dist');
const staticServer=http.createServer((req,res)=>{let p=new URL(req.url,'http://localhost').pathname;if(p.startsWith('/v5-test/'))p=p.slice('/v5-test'.length);const file=path.resolve(dist,'.'+(p==='/'?'/index.html':p));if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);return res.end()}res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file))});
await new Promise(r=>staticServer.listen(0,'127.0.0.1',r));const uiBase='http://127.0.0.1:'+staticServer.address().port;
let browser;
try {
 let ready=false;
 // Health from another listener (for example the static fixture server on a
 // reused port) does not prove that this test's own database is initialized.
 for(let i=0;i<200;i++){
  if(child.exitCode!==null||child.signalCode!==null)break;
  let probeDb;
  try{
   const response=await fetch(api+'/readyz',{signal:AbortSignal.timeout(1000)});
   const body=response.ok?await response.json():null;
   const file=path.join(dir,'pos.sqlite');
   if(body?.ready===true&&existsSync(file)){
    probeDb=new DatabaseSync(file,{readOnly:true});
    const table=probeDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='products'").get();
    if(table&&probeDb.prepare('SELECT 1 FROM products LIMIT 1').get()){ready=true;break;}
   }
  }catch{}finally{if(probeDb)probeDb.close();}
  await new Promise(r=>setTimeout(r,50));
 }
 assert(ready,'Isolated API did not start: '+log);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite')),product=db.prepare('SELECT * FROM products LIMIT 1').get(),ts=new Date().toISOString(),price=product.price+100;
 db.prepare('UPDATE products SET tenant_id=? WHERE id=?').run(identity.tenantId,product.id);
 db.prepare("INSERT INTO sales_channels(id,name,kind,active,is_default,created_at,updated_at,tenant_id) VALUES(?,?,'direct',1,0,?,?,?)").run(channel,'Fixture Online',ts,ts,identity.tenantId);
 db.prepare('INSERT INTO channel_prices(channel_id,product_id,price_minor,updated_at,tenant_id) VALUES(?,?,?,?,?)').run(channel,product.id,price,ts,identity.tenantId);db.close();
 ok(await req('/partners/settings','PUT',{enabled:true}),200);
 const venue=ok(await req('/partners/venues','POST',{name:'Fixture venue',code:'V',address:'Synthetic venue address',deliveryFeeMinor:0}),201).venue;
 const qr=ok(await req('/partners/venues/'+venue.id+'/qr','POST',{}),201).code;
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
 const customer=await browser.newContext({viewport:{width:390,height:900}});const publicPage=await customer.newPage();
 await publicPage.goto(api+'/partner-intake/page#'+qr.token);await publicPage.getByRole('heading',{name:product.name,exact:true}).waitFor({timeout:15000});
 await publicPage.getByLabel('Quantity',{exact:true}).fill('1');await publicPage.getByLabel('First name').fill('Fixture');await publicPage.getByLabel('Mobile').fill('0000000000');await publicPage.getByLabel('I agree to share these details',{exact:false}).check();
 await publicPage.getByRole('button',{name:'Send unpaid request'}).click();await publicPage.getByRole('button',{name:'Request sent'}).waitFor();
 assert.match(await publicPage.locator('#status').textContent(),/pending.*Not paid or confirmed/);await customer.close();
 const pending=ok(await req('/partners/intake'),200).requests;assert.equal(pending.length,1);const request=pending[0].id;
 const before=new DatabaseSync(path.join(dir,'pos.sqlite'));assert.equal(before.prepare('SELECT count(*) n FROM orders').get().n,0);before.close();
 ok(await req('/partners/intake/hold','POST',{id:request}),200);
 device={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'};
 const shift=ok(await req('/shift/open','POST',{openingCash:0}),201).shift;
 const staff=await browser.newContext({viewport:{width:834,height:900}});await staff.addInitScript(token=>sessionStorage.setItem('customli-platform-session',token),identity.token);
 let sent=[];await staff.route('**/v5-test/api/**',async route=>{const r=route.request(),p=new URL(r.url()).pathname.replace('/v5-test/api','');if(p==='/orders'&&r.method()==='POST')sent.push(r.postDataJSON());const response=await fetch(api+p,{method:r.method(),headers:{...device,...(r.headers().authorization?{Authorization:r.headers().authorization}:{}),...(r.postData()?{'Content-Type':'application/json'}:{})},body:r.postData()||undefined});await route.fulfill({status:response.status,headers:{'content-type':response.headers.get('content-type')||'application/json'},body:await response.text()})});
 const staffPage=await staff.newPage();const errors=[];staffPage.on('pageerror',e=>errors.push(e.message));await staffPage.goto(uiBase+'/v5-test/');
 await staffPage.getByRole('button',{name:/Partner requests/}).click();await staffPage.getByRole('button',{name:'Load unpaid request'}).click();await staffPage.getByText('Unpaid — awaiting staff settlement',{exact:true}).waitFor();
 assert.equal(sent.length,0);assert(await staffPage.getByRole('button',{name:'Complete Cash Sale'}).isDisabled());
 const [quoteResponse]=await Promise.all([staffPage.waitForResponse(r=>r.url().endsWith('/print/payment-request')),staffPage.getByRole('button',{name:'Payment request',exact:true}).click()]);
 assert.equal(quoteResponse.status(),200,await quoteResponse.text());const quoted=await quoteResponse.json();assert.equal(quoted.status,'unpaid');assert.equal(quoted.amountDueMinor,price);assert.equal(sent.length,0);await staffPage.getByRole('button',{name:'Close payment request'}).click();
 await staffPage.getByPlaceholder('Cash received (THB)').fill((price/100).toFixed(2));await staffPage.getByRole('checkbox',{name:'I confirm payment has actually been received.'}).check();await staffPage.getByRole('button',{name:'Complete Cash Sale'}).click();
 await staffPage.waitForFunction(()=>document.querySelector('.receipt')!==null,{},{timeout:15000});
 assert.equal(sent.length,1);assert.equal(sent[0].partnerIntakeId,request);assert.equal(sent[0].expectedTotalMinor,price);assert.equal(sent[0].expectedShiftId,shift.id);
 const proof=new DatabaseSync(path.join(dir,'pos.sqlite'));const order=proof.prepare('SELECT * FROM orders').all();assert.equal(order.length,1);assert.equal(proof.prepare('SELECT paid_order_id FROM partner_intake_requests WHERE id=?').get(request).paid_order_id,order[0].id);assert.equal(proof.prepare('SELECT count(*) n FROM partner_order_attribution WHERE order_id=?').get(order[0].id).n,1);proof.close();
 const replay=ok(await req('/orders','POST',sent[0]),200);assert.equal(replay.id,order[0].id);ok(await req('/orders','POST',{...sent[0],idempotencyKey:randomUUID()}),409);
 assert.deepEqual(errors,[]);console.log('PASS actual QR browser request → owner hold → staff POS claim and explicit Cash settlement → one attributed canonical receipt; replay unchanged');await staff.close();
}finally{if(browser)await browser.close();await new Promise(r=>staticServer.close(r));if(child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}await identity.close();rmSync(dir,{recursive:true,force:true})}
