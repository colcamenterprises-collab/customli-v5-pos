import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,readFileSync,existsSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
import {chromium} from '@playwright/test';

const root=path.resolve(path.dirname(new URL(import.meta.url).pathname),'..');
const dir=mkdtempSync(path.join(tmpdir(),'customli-v5-membership-paired-'));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId});
const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_MEMBERSHIP_ACTIVATION_SCOPE:JSON.stringify([{tenantId:identity.tenantId,locationId}]),V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});
let log='';child.stderr.on('data',v=>log+=v);
const device={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'};
async function req(p,method='GET',body,deviceHeaders={}){
 const r=await fetch(api+p,{method,headers:{Authorization:'Bearer '+identity.token,...deviceHeaders,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
 return {status:r.status,data:await r.json()};
}
const dist=path.resolve(process.env.MEMBER_QA_DIST||path.join(root,'test-dist'));
const server=http.createServer(async(req,res)=>{
 try {
 const url=new URL(req.url,'http://localhost');
 if(/^(?:\/v5(?:-test)?)?\/api(?:\/|$)/.test(url.pathname)) {
   const suffix=url.pathname.replace(/^(?:\/v5(?:-test)?)?\/api/,'')+url.search;
   let raw='';if(req.method!=='GET')for await(const chunk of req)raw+=chunk;
   const resp=await fetch(api+suffix,{method:req.method,headers:{Authorization:'Bearer '+identity.token,...device,...(raw?{'Content-Type':'application/json'}:{})},body:raw||undefined});
   res.writeHead(resp.status,{'Content-Type':resp.headers.get('content-type')||'application/json'});res.end(Buffer.from(await resp.arrayBuffer()));return
 }
 const assetPath=url.pathname.replace(/^\/v5-test(?=\/)/,'');
 const file=path.resolve(dist,'.'+(assetPath==='/'?'/index.html':assetPath));
 if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);res.end();return}
 res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)]||'application/octet-stream');res.end(readFileSync(file));
 }catch(e){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({message:e.message}))}
});
let browser;try {
 let ready=false;for(let i=0;i<150;i++){try{await fetch(api+'/health');ready=true;break}catch{await new Promise(r=>setTimeout(r,50))}}assert(ready,'isolated API not ready: '+log);
 assert.equal((await req('/membership/settings','PUT',{enabled:true,registrationEnabled:true})).status,200);
 const m=await req('/membership/members','POST',{firstName:'Paired Fixture',email:'fixture@example.test',consent:true});assert.equal(m.status,201);
 const offer=await req('/membership/offers','POST',{name:'Paired Ten',type:'percent',value:1000,active:true});assert.equal(offer.status,201);
 const opened=await req('/shift/open','POST',{openingCash:0},device);assert.equal(opened.status,201);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
 const context=await browser.newContext({viewport:{width:834,height:900}});await context.addInitScript(()=>sessionStorage.setItem('customli-platform-session','fixture'));
 const page=await context.newPage();page.on('pageerror',e=>console.log('pageerror',e.message));
 const payloads=[];page.on('request',r=>{if(r.method()==='POST'&&/\/orders$/.test(r.url()))payloads.push(r.postDataJSON())});
 await page.goto(base);await page.getByRole('button',{name:'Add to cart'}).first().click();
 await page.getByRole('button',{name:'Add member',exact:true}).click();
 const input=page.getByRole('textbox',{name:'Member code, mobile or email'});await input.pressSequentially(m.data.member.cardCode);await input.press('Enter');
 await page.getByText('Paired Fixture',{exact:true}).waitFor();assert.equal(payloads.length,0,'scan triggers no sale');
 await page.getByRole('combobox',{name:'Member offer',exact:true}).click();await page.getByRole('option',{name:'Paired Ten · 10%',exact:true}).click();
 await page.getByRole('combobox',{name:'Payment method'}).click();await page.getByRole('option',{name:'QR',exact:true}).click();
 const response=page.waitForResponse(r=>r.request().method()==='POST'&&/\/orders$/.test(r.url()));
 await page.getByRole('button',{name:'Confirm QR Received'}).click();const resp=await response;const sale=await resp.json();assert.equal(resp.status(),201,JSON.stringify(sale));
 assert.equal(payloads[0].membership.memberId,m.data.member.id);assert.equal(payloads[0].membership.offerId,offer.data.offer.id);
 assert.equal(sale.total-sale.discount_total,payloads[0].expectedTotalMinor);
 const history=await req('/membership/members/'+m.data.member.id+'/history');assert.equal(history.status,200);assert.equal(history.data.purchases.length,1);assert.equal(history.data.purchases[0].orderId,sale.id);assert.equal(history.data.purchases[0].offerName,'Paired Ten');
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));assert.equal(db.prepare('SELECT count(*) n FROM membership_purchases').get().n,1);db.close();
 console.log('PASS actual built POS UI + backend: QR card keyboard wedge, real member offer paid checkout, one immutable history and attributed purchase.');
 await context.close();
}finally{if(browser)await browser.close();if(server.listening)await new Promise(r=>server.close(r));if(child.exitCode===null&&child.signalCode===null){const done=new Promise(r=>child.once('exit',r));child.kill();await done;}await identity.close();rmSync(dir,{recursive:true,force:true})}
