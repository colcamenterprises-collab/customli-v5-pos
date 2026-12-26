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
const dir=mkdtempSync(path.join(tmpdir(),'customli-v5-recipe-paired-'));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId});
const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_RECIPE_CARDS_LEGACY_SCOPE:'',V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});
let log='';child.stderr.on('data',v=>log+=v);
const device={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'};
async function req(p,method='GET',body,deviceHeaders={}){
 const r=await fetch(api+p,{method,headers:{Authorization:'Bearer '+identity.token,...deviceHeaders,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
 return {status:r.status,data:await r.json()};
}
const dist=path.resolve(process.env.RECIPE_QA_DIST||path.join(root,'test-dist'));
const server=http.createServer(async(req,res)=>{
 try {
 const url=new URL(req.url,'http://localhost');
 if(/^(?:\/v5(?:-test)?)?\/api(?:\/|$)/.test(url.pathname)) {
   const suffix=url.pathname.replace(/^(?:\/v5(?:-test)?)?\/api/,'')+url.search;
   let raw='';if(req.method!=='GET')for await(const chunk of req)raw+=chunk;
   const resp=await fetch(api+suffix,{method:req.method,headers:{Authorization:req.headers.authorization||'',...device,...(raw?{'Content-Type':'application/json'}:{})},body:raw||undefined});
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
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));const reviewed=randomUUID(),draft=randomUUID(),foreign=randomUUID(),legacy=randomUUID(),now=new Date().toISOString();
 const add=db.prepare('INSERT INTO food_recipes(id,name,yield_quantity,updated_at,status,active,tenant_id,category,preparation_instructions,notes) VALUES(?,?,?,?,?,?,?,?,?,?)');
 add.run(reviewed,'Paired Reviewed Burger',4,now,'Approved',1,identity.tenantId,'Fixture Kitchen','Private original purchase amount 999; ยอดซื้อภายใน 12345','Private secret');
 add.run(draft,'Paired Draft Recipe',2,now,'Draft',1,identity.tenantId,'Fixture Kitchen','DRAFT PRIVATE METHOD','secret');
 add.run(foreign,'FOREIGN NOT VISIBLE',1,now,'Approved',1,'foreign','Fixture Kitchen','private','secret');
 add.run(legacy,'LEGACY NOT VISIBLE',1,now,'Draft',1,null,'Fixture Kitchen','private','secret');
 db.prepare("INSERT INTO manual_recipe_cost_lines(id,recipe_id,line_type,name,quantity,unit_used,pack_quantity,pack_unit,pack_cost_minor,sort_order,supplier,notes) VALUES(?,?,'ingredient',?,?,?,?,?,?,?,?,?)").run(randomUUID(),reviewed,'Fixture salt',0.25,'g',1000,'g',999,0,'SECRET SUPPLIER','Private cost');
 db.close();
 assert.equal((await req('/recipe-cards/'+reviewed+'/metadata','PUT',{draft:{preparationInstructions:'Reviewed wash method',cookingInstructions:'Reviewed cook method',servingQuantity:1,servingUnit:'portion'},expectedRevision:0,publish:true})).status,200);
 assert.equal((await req('/recipe-cards/'+reviewed+'/metadata','PUT',{draft:{notes:'UNPUBLISHED PRIVATE DRAFT'},expectedRevision:1,publish:false})).status,200);
 const opened=await req('/shift/open','POST',{openingCash:0},device);assert.equal(opened.status,201);
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos','pos.order.create','pos.payment.process']}]);
 assert.equal((await req('/recipe-cards/'+reviewed+'/metadata','GET',null,device)).status,403);
 assert.equal((await req('/recipe-cards/'+reviewed+'/metadata','PUT',{draft:{notes:'bad'},expectedRevision:2,publish:true},device)).status,403);
 assert.equal((await req('/recipe-cards/'+foreign,'GET',null,device)).status,404);
 assert.equal((await req('/recipe-cards/'+legacy,'GET',null,device)).status,404);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port+'/v5-test/';
 browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
 const context=await browser.newContext({viewport:{width:834,height:900}});await context.addInitScript(token=>{sessionStorage.setItem('customli-platform-session',token);window.print=()=>{window._printed=true}},identity.token);
 const page=await context.newPage();const calls=[];page.on('request',r=>{if(/\/recipe-cards(?:\/|$)/.test(r.url()))calls.push({method:r.method(),path:new URL(r.url()).pathname})});
 await page.goto(base);await page.getByRole('button',{name:'Add to cart'}).first().click();
 assert.equal(await page.getByRole('button',{name:'Dashboard',exact:true}).count(),0);
 await page.getByRole('button',{name:'Recipe Cards',exact:true}).click();const dialog=page.getByRole('dialog',{name:'Recipe Cards'});
 await dialog.getByRole('button',{name:/Paired Reviewed Burger/}).waitFor();assert.equal(await dialog.getByText(/FOREIGN NOT VISIBLE|LEGACY NOT VISIBLE/).count(),0);
 await dialog.getByRole('button',{name:/Paired Reviewed Burger/}).click();
 await dialog.getByText('Reviewed wash method',{exact:true}).waitFor();await dialog.getByText('Reviewed cook method',{exact:true}).waitFor();
 assert.equal(await dialog.getByText('0.25 · g',{exact:true}).count(),1);assert.equal(await dialog.getByText(/private|ยอดซื้อ|SECRET SUPPLIER/i).count(),0);
 await dialog.getByRole('button',{name:'Print recipe card'}).click();await page.waitForFunction(()=>window._printed===true);await page.emulateMedia({media:'print'});assert.equal(await page.locator('#root').isHidden(),true);
 const pdf=await page.pdf({preferCSSPageSize:true});assert(pdf.length>1000);await page.evaluate(()=>window.dispatchEvent(new Event('afterprint')));await page.emulateMedia({media:'screen'});
 await dialog.getByRole('button',{name:'Back to recipe list'}).click();await dialog.getByRole('button',{name:/Paired Draft Recipe/}).click();
 await dialog.getByText('DRAFT / NOT APPROVED',{exact:true}).waitFor();await dialog.getByText('INCOMPLETE — REVIEW REQUIRED',{exact:true}).waitFor();assert.equal(await dialog.getByText('DRAFT PRIVATE METHOD').count(),0);
 await dialog.getByRole('button',{name:'Close'}).click();
 assert(calls.length>=4);assert(calls.every(c=>c.method==='GET'&&!c.path.endsWith('/metadata')));
 const after=new DatabaseSync(path.join(dir,'pos.sqlite'),{readOnly:true});assert.equal(after.prepare('SELECT count(*) n FROM orders').get().n,0);after.close();
 console.log('PASS actual built POS and authenticated recipe API: POS-only staff read/print, reviewed method, private drafts excluded, foreign and unknown legacy denied, no sale.');
 await context.close();
}finally{if(browser)await browser.close();if(server.listening)await new Promise(r=>server.close(r));if(child.exitCode===null&&child.signalCode===null){const done=new Promise(r=>child.once('exit',r));child.kill();await done;}await identity.close();rmSync(dir,{recursive:true,force:true})}
