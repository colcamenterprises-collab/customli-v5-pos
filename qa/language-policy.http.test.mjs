import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {mkdtempSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import net from 'node:net';import {randomUUID} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const dir=mkdtempSync(path.join(tmpdir(),'customli-locale-http-'));const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId});const api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'0',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});let log='';child.stderr.on('data',x=>log+=x);let bearer='';
async function req(p,method='GET',body){const r=await fetch(api+p,{method,headers:{...(bearer?{Authorization:'Bearer '+bearer}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
try{
 let ready=false;for(let i=0;i<150;i++){try{await fetch(api+'/health');ready=true;break}catch{await new Promise(r=>setTimeout(r,50))}}assert(ready,'Isolated API did not start: '+log);
 const policy={defaultLocale:'th',enabledLocales:['en','th'],revision:0};
 assert.equal((await req('/language-settings','POST',policy)).status,401);
 bearer=identity.token;identity.setLocations([]);
 assert.equal((await req('/language-settings','POST',policy)).status,403);
 identity.setLocations([{id:locationId,tenantId:identity.tenantId}]);
 const pre=await req('/me');assert.equal(pre.data.languagePolicy.defaultLocale,'en');assert.equal(pre.data.languagePolicy.canManage,true);
 assert.equal((await req('/language-settings','POST',{...policy,locationId:'forged'})).status,400);
 const res=await req('/language-settings','POST',policy);assert.equal(res.status,200);assert.equal(res.data.revision,1);assert.equal((await req('/me')).data.languagePolicy.defaultLocale,'th');
 const displayHeaders={Authorization:'Bearer '+bearer,'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'CDS'};
 const display=await fetch(api+'/language-policy',{headers:displayHeaders});assert.equal(display.status,200);const displayPolicy=await display.json();assert.equal(displayPolicy.tenantId,identity.tenantId);assert.equal(displayPolicy.locationId,locationId);assert.equal(displayPolicy.languagePolicy.defaultLocale,'th');assert.equal(displayPolicy.languagePolicy.canManage,false);
 assert.equal((await fetch(api+'/language-policy',{headers:{...displayHeaders,'X-Customli-Location':'forged'}})).status,401);
 assert.equal((await fetch(api+'/language-settings',{method:'POST',headers:{...displayHeaders,'Content-Type':'application/json'},body:JSON.stringify({...policy,revision:1})})).status,403);

 identity.setRole('Manager');const staff=await req('/me');assert.equal(staff.status,200);assert.equal(staff.data.languagePolicy.defaultLocale,'th');assert.equal(staff.data.languagePolicy.canManage,false);
 assert.equal((await req('/language-settings','POST',{...policy,revision:1})).status,403);
 identity.setRole('Owner');identity.setLocations([{id:'unrelated-location',tenantId:identity.tenantId}]);assert.equal((await req('/me')).data.languagePolicy.defaultLocale,'en');assert.equal((await req('/language-settings','POST',{...policy,revision:1})).status,403);
 identity.setLocations([{id:locationId,tenantId:identity.tenantId}]);assert.equal((await req('/language-settings','POST',policy)).status,409);
 assert.equal((await req('/language-settings','POST',{defaultLocale:'en',enabledLocales:['en'],revision:1})).status,200);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));try{assert.equal(db.prepare('SELECT count(*) n FROM tenant_language_policy').get().n,1);assert.equal(db.prepare('SELECT count(*) n FROM orders').get().n,0);assert.equal(db.prepare('SELECT count(*) n FROM shifts').get().n,0);}finally{db.close()}
 console.log('PASS: real HTTP authorization, verified owner scope, fallback, staff read only, optimistic revisions, no sales/shift writes.');
}finally{if(child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}await identity.close();rmSync(dir,{recursive:true,force:true})}
