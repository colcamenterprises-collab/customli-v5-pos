import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const dir=mkdtempSync(path.join(tmpdir(),'customli-recipe-card-http-'));
const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId}),api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});
let log='';child.stderr.on('data',x=>log+=x);
async function req(p,method='GET',body,authenticated=true){const r=await fetch(api+p,{method,headers:{...(authenticated?{Authorization:'Bearer '+identity.token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
try{
 let ready=false;for(let i=0;i<150;i++){try{await fetch(api+'/health');ready=true;break}catch{await new Promise(r=>setTimeout(r,50))}}assert(ready,'Isolated API did not start: '+log);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));const id=randomUUID(),draft=randomUUID(),foreign=randomUUID(),now=new Date().toISOString();
 const add=db.prepare('INSERT INTO food_recipes(id,name,yield_quantity,updated_at,status,active,tenant_id,category,preparation_instructions,notes) VALUES(?,?,?,?,?,?,?,?,?,?)');
 add.run(id,'QA card',1,now,'Approved',1,identity.tenantId,'Food','Wash vegetables','Internal COST hidden');
 add.run(draft,'QA draft',1,now,'Draft',1,identity.tenantId,'Food','','secret');
 add.run(foreign,'QA foreign',1,now,'Approved',1,'foreign','Food','','secret');
 db.close();
 assert.equal((await req('/recipe-cards','GET',null,false)).status,401);
 assert.equal((await req('/recipe-cards/'+id+'/metadata','PUT',{equipment:'Knife',prepMinutes:10})).status,200);
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:[]}]);
 const staff=await req('/recipe-cards');assert.equal(staff.status,200,JSON.stringify(staff));assert.equal(staff.data.cards.find(c=>c.id===id).equipment,'Knife');assert.equal(staff.data.cards.find(c=>c.id===draft).approved,false);
 assert(!staff.data.cards.some(c=>c.id===foreign));assert(!JSON.stringify(staff.data).includes('Internal COST'));
 assert.equal((await req('/recipe-costing')).status,403);
 assert.equal((await req('/recipe-cards/'+id+'/metadata','PUT',{equipment:'Changed'})).status,403);
 identity.setStaffAccess([{tenantId:identity.tenantId,locations:[randomUUID()],permissions:[]}]);
 assert.equal((await req('/recipe-cards')).status,403);
 console.log('PASS authenticated staff-only recipe cards without costing permission, owner metadata, foreign and wrong-location exclusions');
}finally{if(child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}await identity.close();rmSync(dir,{recursive:true,force:true})}
