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
let child;const launch=legacyScope=>spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'0',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_RECIPE_CARDS_LEGACY_SCOPE:legacyScope||''},stdio:['ignore','pipe','pipe']});
let log='';function start(scope){child=launch(scope);child.stderr.on('data',x=>log+=x)}
async function stop(){if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}}
async function ready(){for(let i=0;i<150;i++){try{await fetch(api+'/health');return}catch{await new Promise(r=>setTimeout(r,50))}}assert.fail('Isolated API did not start: '+log)}
start();
async function req(p,method='GET',body,authenticated=true){const r=await fetch(api+p,{method,headers:{...(authenticated?{Authorization:'Bearer '+identity.token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
try{
 await ready();
 const provisioned=await req('/onboarding/apply','POST',{organization:{id:identity.tenantId,name:'Cleared-ticket QA'},locations:[{id:locationId,name:'Cleared-ticket QA',timezone:'Asia/Bangkok',currency:'THB'}]});assert.equal(provisioned.status,200,JSON.stringify(provisioned));
 const snapshot={ticketId:randomUUID(),clientDeviceId:randomUUID(),expectedShiftId:null,channelId:'in-store',mode:'Takeaway',table:'Counter',partnerReference:'',discountLabel:'Discount',subtotalMinor:33000,discountMinor:1000,totalMinor:32000,items:[{productId:randomUUID(),name:'Burger',quantity:2,unitPriceMinor:16500,itemDiscountMinor:0,instructions:'No onion',modifiers:[{optionId:randomUUID(),name:'Extra bacon',quantity:1,priceMinor:1500}]}]};
 const body={requestId:randomUUID(),snapshot,actor_id:'forged',created_at:'2000-01-01'};
 assert.equal((await req('/cleared-tickets','POST',body,false)).status,401);
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos','pos.order.create']}]);
 const saved=await req('/cleared-tickets','POST',body);assert.equal(saved.status,201,JSON.stringify(saved));assert.equal(saved.data.recorded,true);
 assert.equal((await req('/cleared-tickets','POST',body)).data.id,saved.data.id);
 assert.equal((await req('/cleared-tickets','POST',{...body,snapshot:{...snapshot,totalMinor:1}})).status,409);
 assert.equal((await req('/cleared-tickets')).status,403);
 assert.equal((await req('/cleared-tickets','DELETE')).status,403);
 identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos']}]);assert.equal((await req('/cleared-tickets','POST',{...body,requestId:randomUUID()})).status,403);
 identity.setRole('Owner');identity.setStaffAccess(null);
 let result=await req('/cleared-tickets');assert.equal(result.status,200);assert.equal(result.data.count,1);assert.equal(result.data.totalMinor,32000);assert.equal(result.data.rows[0].actor_id,identity.accountId);assert.equal(result.data.rows[0].actor_name,'QA Owner');assert.equal(result.data.rows[0].snapshot.items[0].modifiers[0].name,'Extra bacon');assert.notEqual(result.data.rows[0].created_at,'2000-01-01');
 for(const method of ['DELETE','PUT','PATCH'])assert.equal((await req('/cleared-tickets',method,{})).status,405);
 assert.equal((await req('/cleared-tickets','POST',{requestId:randomUUID(),snapshot:{...snapshot,items:[]}})).status,400);
 assert.equal((await req('/cleared-tickets','POST',{requestId:randomUUID(),snapshot:{...snapshot,expectedShiftId:randomUUID()}})).status,409);
 identity.setLocation(randomUUID());assert.equal((await req('/cleared-tickets','POST',{...body,requestId:randomUUID()})).status,403);identity.setLocation(locationId);
 const opened=await req('/shift/open','POST',{openingCash:100});assert.equal(opened.status,201,JSON.stringify(opened));const shift=(await req('/shift')).data.shift;
 assert.equal((await req('/cleared-tickets','POST',{...body,requestId:randomUUID()})).status,409);
 const shifted={requestId:randomUUID(),snapshot:{...snapshot,ticketId:randomUUID(),expectedShiftId:shift.id}};
 assert.equal((await req('/cleared-tickets','POST',shifted)).status,201);
 result=await req('/cleared-tickets?shiftId='+shift.id);assert.equal(result.data.count,1);assert.equal(result.data.rows[0].shift_id,shift.id);
 result=await req('/cleared-tickets?limit=1&offset=1');assert.equal(result.data.count,2);assert.equal(result.data.rows.length,1);assert.equal(result.data.totalMinor,64000);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));
 assert.throws(()=>db.prepare('DELETE FROM cleared_ticket_audit').run(),/immutable/);assert.throws(()=>db.prepare("UPDATE cleared_ticket_audit SET actor_name='changed'").run(),/immutable/);
 db.prepare(`INSERT INTO cleared_ticket_audit SELECT ?,?,location_id,request_id,ticket_id,actor_id,actor_name,device_id,client_device_id,shift_id,created_at,snapshot,total_minor FROM cleared_ticket_audit LIMIT 1`).run(randomUUID(),'foreign-tenant');db.close();
 assert.equal((await req('/cleared-tickets')).data.count,2);
 const detail=await req('/shift-analytics/detail?shiftId='+shift.id);assert.equal(detail.status,200,JSON.stringify(detail));assert.equal(detail.data.cleared_tickets.count,1);
 identity.setRole('Manager');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.dashboard','reporting.shifts']}]);assert.equal((await req('/cleared-tickets')).status,403);const managerDetail=await req('/shift-analytics/detail?shiftId='+shift.id);assert.equal(managerDetail.status,200,JSON.stringify(managerDetail));assert.equal(Object.hasOwn(managerDetail.data,'cleared_tickets'),false);assert.equal(Object.hasOwn(managerDetail.data.shift,'expected_cash'),false);assert.equal(managerDetail.data.cogs_minor,null);
 await stop();identity.setRole('Owner');identity.setStaffAccess(null);start();await ready();assert.equal((await req('/cleared-tickets')).data.count,2);
 console.log('PASS staff capture, immutable durable evidence, exact retry, identity/location checks, empty/stale rejection, pagination, owner-only shift audit');
}finally{await stop();await identity.close();rmSync(dir,{recursive:true,force:true})}
