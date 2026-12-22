/** Synthetic paired browser -> actual local receipt POS API; never connect to deployed servers or printers. */
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync,existsSync,readFileSync,statSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';

const {chromium}=await import(process.env.RECEIPT_QA_PLAYWRIGHT_MODULE||'@playwright/test');
const dist=path.resolve(process.env.RECEIPT_QA_DASHBOARD_DIST||'');assert(existsSync(path.join(dist,'index.html')),'Pass the local Dashboard production bundle');
const output=process.env.RECEIPT_QA_OUTPUT_DIR;
const root=new URL('..',import.meta.url).pathname;
const dir=mkdtempSync(path.join(tmpdir(),'receipt-paired-qa-'));
const locationId='qa-platform-receipt';
const identity=await startPlatformAuthFixture({locationId});
const open=s=>new Promise(resolve=>s.listen(0,'127.0.0.1',resolve));
const close=s=>new Promise(resolve=>s.close(resolve));
const probe=http.createServer();await open(probe);const port=probe.address().port;await close(probe);
const base='http://127.0.0.1:'+port+'/v5/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:String(port),V5_API_PREFIX:'/v5/api',
 V5_DATA_DIR:dir,V5_DEMO_SEED:'1',V5_PRINT_KDS_DB:'',V5_KDS_ROUTING_ENABLED:'0',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',
 PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_REQUIRE_STAFF_ACCESS:'false'},
 stdio:['ignore','ignore','pipe']});
let logs='';child.stderr.on('data',x=>logs+=String(x));
const fetchApi=async(p,b)=>{
 const response=await fetch(base+p,{method:b===undefined?'GET':'POST',headers:{Authorization:'Bearer '+identity.token,'Content-Type':'application/json','X-Customli-Location':locationId},...(b===undefined?{}:{body:JSON.stringify(b)})});
 const data=await response.json();assert(response.ok,JSON.stringify(data));return data;
};
const previewLog=[],writes=[],proxyErrors=[];
let browserRole='Owner';
const managerGrants=[{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.dashboard','reporting.sales','administration.printers']}];
const extTypes={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp','.jpg':'image/jpeg','.woff2':'font/woff2','.woff':'font/woff'};
const local=http.createServer(async(req,res)=>{
 try{
  const u=new URL(req.url,'http://localhost');let target,relative;
  if(/^\/v5-auth(?:-test)?\/api\/auth\//.test(u.pathname)){
   relative=u.pathname.replace(/^\/v5-auth(?:-test)?\/api\/auth/,'');target=identity.url+relative+u.search;
  }else if(/^\/v5(?:-test)?\/api\//.test(u.pathname)){
   relative=u.pathname.replace(/^\/v5(?:-test)?\/api/,'');target=base+relative+u.search;
  }
  if(target){
   let payload;if(!['GET','HEAD'].includes(req.method)){const chunks=[];for await(const part of req)chunks.push(part);payload=Buffer.concat(chunks);}
   const headers={};for(const key of ['authorization','content-type','x-customli-location','x-customli-installation','x-customli-mode'])if(req.headers[key])headers[key]=req.headers[key];
   const fetched=await fetch(target,{method:req.method,headers,...(payload?{body:payload}:{})});
   let raw=Buffer.from(await fetched.arrayBuffer());
   // Synthetic central auth /me fixture omits staffAccess, unlike real Dashboard identity route.
   // Provide the exact same grants as the central introspection fixture for this paired role.
   if(relative==='/me'&&target.startsWith(identity.url)&&browserRole==='Manager'&&fetched.ok){
     const account=JSON.parse(raw.toString('utf8'));raw=Buffer.from(JSON.stringify({...account,staffAccess:managerGrants}));
   }
   if(relative==='/print/preview'&&fetched.ok){const preview=JSON.parse(raw.toString('utf8'));previewLog.push({body:JSON.parse(payload.toString('utf8')),response:preview});}
   if(['/print/templates','/print/receipt-selection','/print/policy','/print/receipt'].includes(relative)&&req.method==='POST'){writes.push({relative,status:fetched.status,body:JSON.parse(payload.toString('utf8'))});}
   res.writeHead(fetched.status,{'Content-Type':fetched.headers.get('content-type')||'application/json','Cache-Control':'no-store'});
   return res.end(raw);
  }
  if(!u.pathname.startsWith('/v5-dashboard/')){res.writeHead(404);return res.end('Not found');}
  const rel=decodeURIComponent(u.pathname.slice('/v5-dashboard/'.length))||'index.html',file=path.resolve(dist,rel);
  if(!file.startsWith(dist+path.sep)||!existsSync(file)||!statSync(file).isFile()){res.writeHead(404);return res.end('Not found');}
  res.writeHead(200,{'Content-Type':extTypes[path.extname(file)]||'application/octet-stream'});return res.end(readFileSync(file));
 }catch(e){proxyErrors.push(String(e?.message||e));if(!res.headersSent)res.writeHead(502);res.end('Proxy failed');}
});
await open(local);
const origin='http://127.0.0.1:'+local.address().port;
let browser,db;
try{
 let ready=false;for(let i=0;i<120;i++){if(child.exitCode!==null)break;try{if((await fetch(base+'/readyz')).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,50));}
 assert(ready,'POS server did not start: '+logs.slice(-2000));
 const first=await fetchApi('/print/state'),original=first.activeReceipt,name=original.name||original.config.name;
 assert(first.canManageTemplates);assert.equal(original.version,1);
 const policy=first.policy,other=first.templates.filter(t=>t.purpose!=='customer');
 db=new DatabaseSync(path.join(dir,'pos.sqlite'));
 const ledger=()=>Object.fromEntries(['orders','shifts','order_items','refunds','print_jobs','native_auto_jobs'].map(t=>[t,db.prepare('SELECT * FROM '+t+' ORDER BY rowid').all()]));
 const snapshot=ledger();
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH,args:['--no-sandbox','--disable-dev-shm-usage']});
 const errors=[];
 const makePage=async(width)=>{
   const page=await browser.newPage({viewport:{width,height:900}});
   page.on('pageerror',e=>errors.push(e.message));
   await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
   await page.addInitScript(token=>sessionStorage.setItem('customli-platform-session',token),identity.token);
   return page;
 };
 const visit=async page=>{
   await page.goto(origin+'/v5-dashboard/');
   try{await page.getByRole('heading',{name:'Home',exact:true}).waitFor({timeout:10000});}
   catch(e){throw Error('Dashboard did not open Home for '+browserRole+': '+(await page.locator('body').innerText()).slice(0,700),{cause:e});}
   const expand=page.getByRole('button',{name:'Expand sidebar'});
   if(await expand.isVisible())await expand.click();
   await page.getByRole('button',{name:'Settings',exact:true}).click();
   await page.getByRole('button',{name:'Receipt Studio',exact:true}).click();
   await page.getByRole('heading',{name:'Saved receipts'}).waitFor();
 };
 const screenshot=async(page,width,file)=>{
   const img=page.getByRole('img',{name:'Customer receipt preview'});
   await img.waitFor({timeout:15000});
   assert.equal(await img.getAttribute('width'),String(width));
   const src=await img.getAttribute('src');assert(src?.startsWith('data:image/png;base64,'),'Expected real backend PNG');
   if(output){mkdirSync(output,{recursive:true});writeFileSync(path.join(output,file),Buffer.from(src.split(',')[1],'base64'));}
 };
 let page=await makePage(834);
 await visit(page);
 await screenshot(page,576,'baseline-pinned-80.png');
 assert.deepEqual(previewLog.at(-1).body,{templateId:original.id,templateVersion:1});
 assert(await page.getByText('Active: '+name+' · v1',{exact:true}).isVisible());
 await page.getByRole('button',{name:'Preview updated layout'}).click();
 const check=page.getByRole('checkbox',{name:'Name and signature lines'});
 await check.check();
 await page.getByLabel('Business name',{exact:true}).fill('QA Restaurant / ร้านอาหาร');
 await page.getByLabel('Welcome message',{exact:true}).fill('Welcome to QA');await screenshot(page,576,'modern-preview-80.png');
 assert.equal(previewLog.at(-1).body.config.receiptLayoutVersion,3);
 await page.getByRole('button',{name:'Save changes'}).click();
 await page.getByRole('status').filter({hasText:'Version saved. Printing still uses '+name+' · v1.'}).waitFor();
 let actual=await fetchApi('/print/state');
 assert.equal(actual.activeReceipt.version,1);assert.equal(actual.activeReceipt.id,original.id);
 const updated=actual.templates.find(x=>x.id===original.id);
 assert.equal(updated.version,2);assert(updated.config.signoff);assert(updated.config.checkboxes);
 assert.deepEqual(actual.templates.filter(x=>x.purpose!=='customer'),other);assert.deepEqual(actual.policy,policy);
 await page.getByRole('combobox',{name:'Receipt template'}).click();await page.getByRole('option',{name:name+' · v1 (Active)',exact:true}).click();
 await screenshot(page,576,'historical-pinned-80.png');assert.deepEqual(previewLog.at(-1).body,{templateId:original.id,templateVersion:1});
 assert(await page.getByRole('button',{name:'Save changes'}).isDisabled());
 await page.getByRole('combobox',{name:'Receipt template'}).click();await page.getByRole('option',{name:name+' · v2',exact:true}).click();
 await page.getByRole('combobox',{name:'Paper width'}).click();await page.getByRole('option',{name:'58 mm',exact:true}).click();
 await page.getByLabel('Thank-you message',{exact:true}).fill('Promotion footer');
 await screenshot(page,384,'modern-preview-58.png');
 await page.getByRole('button',{name:'Save as new'}).click();
 await page.getByLabel('New template name',{exact:true}).fill('QA Promotion receipt');await page.getByRole('button',{name:'Save new template'}).click();
 await page.getByRole('status').filter({hasText:'New template saved. Printing selection unchanged.'}).waitFor();
 actual=await fetchApi('/print/state');const promo=actual.templates.find(x=>x.name==='QA Promotion receipt');
 assert(promo&&promo.id!==original.id);assert.equal(promo.version,1);assert.equal(actual.activeReceipt.id,original.id);assert.equal(actual.activeReceipt.version,1);
 await page.getByRole('button',{name:'Use for printing'}).click();
 await page.getByRole('status').filter({hasText:'Active receipt changed to QA Promotion receipt · v1.'}).waitFor();
 actual=await fetchApi('/print/state');assert.equal(actual.activeReceipt.id,promo.id);assert.equal(actual.activeReceipt.version,1);
 assert.equal(actual.activeReceipt.config.footer,'Promotion footer');assert.deepEqual(actual.policy,policy);
 assert.deepEqual(actual.templates.filter(x=>x.purpose!=='customer'),other);
 const raster=await fetchApi('/print/native-test',{purpose:'customer',paperWidth:58});assert.equal(raster.templateId,promo.id);assert.equal(raster.templateVersion,1);assert(Buffer.from(raster.base64,'base64').length>1000);
 await page.setViewportSize({width:390,height:844});await visit(page);await screenshot(page,384,'active-promotion-58.png');
 assert(await page.getByText('Active: QA Promotion receipt · v1',{exact:true}).isVisible());
 assert.equal(await page.getByLabel('Business name',{exact:true}).inputValue(),'QA Restaurant / ร้านอาหาร');
 assert.equal(await page.getByLabel('Thank-you message',{exact:true}).inputValue(),'Promotion footer');
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
 assert.deepEqual(ledger(),snapshot,'Receipt preview, template edit and activation must not transmit or mutate sales/print jobs');
 assert.equal(writes.filter(x=>x.relative==='/print/templates'&&x.status===200).length,2);
 assert.equal(writes.filter(x=>x.relative==='/print/receipt-selection'&&x.status===200).length,1);
 assert.equal(writes.filter(x=>x.relative==='/print/receipt'||x.relative==='/print/policy').length,0);
 await page.close();
 browserRole='Manager';identity.setRole('Manager');identity.setStaffAccess(managerGrants);
 page=await makePage(834);await visit(page);await screenshot(page,384,'manager-preview-58.png');
 assert.equal(await page.getByRole('button',{name:'Save changes'}).count(),0);
 assert.equal(await page.getByRole('button',{name:'Save as new'}).count(),0);
 assert.equal(await page.getByRole('button',{name:'Use for printing'}).count(),0);
 assert(await page.getByLabel('Business name',{exact:true}).isDisabled());
 assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
 assert.deepEqual(ledger(),snapshot);assert.deepEqual(errors,[]);assert.deepEqual(proxyErrors,[]);
 console.log('PASS paired actual Receipt Studio owner: exact 80/58mm PNGs, new version/copy, pinned legacy version, explicit activation and native bytes, reload on 390px, unchanged policy and ledger.');
 console.log('PASS paired actual Receipt Studio manager 834px: view-only controls, real backend PNG, no policy/ledger mutations.');
}finally{
 if(browser)await browser.close();if(db)db.close();
 if(child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
 await close(local);await identity.close();rmSync(dir,{recursive:true,force:true});
}
