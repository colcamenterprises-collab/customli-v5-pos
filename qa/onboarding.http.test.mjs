import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';

const dir=mkdtempSync(path.join(tmpdir(),'customli-v5-onboard-http-'));
const probe=net.createServer();
await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));
const port=probe.address().port;
await new Promise(ok=>probe.close(ok));
const locationId=randomUUID();
const identity=await startPlatformAuthFixture({locationId});
const api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{
 cwd:new URL('..',import.meta.url).pathname,
 env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'0',
 PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},
 stdio:['ignore','pipe','pipe']
});
let log='';child.stderr.on('data',x=>log+=x);
const account={snapshot:{organization:{id:identity.tenantId,name:'First Restaurant'},
 locations:[{id:locationId,name:'First Restaurant',address_line1:'1 Restaurant Road',timezone:'Asia/Bangkok',currency:'THB'}],
 onboarding:{intake_data:{screens:['A till at the counter','A receipt printer'],source:'restaurant-ops-v3-site',version:1}}}};
let bearer='';
async function req(p,method='GET',body) {
 const res=await fetch(api+p,{method,headers:{...(bearer?{Authorization:'Bearer '+bearer}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
 return {code:res.status,data:await res.json()};
}
try{
 let ready=false;
 for(let i=0;i<150;i++){try{await fetch(api+'/health');ready=true;break}catch{await new Promise(r=>setTimeout(r,50))}}
 assert(ready,'Isolated API did not start: '+log);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));
 assert.equal(db.prepare('SELECT count(*) AS n FROM products').get().n,0,'LIVE-mode setup must never include demo sushi');
 db.close();
 assert.equal((await req('/onboarding')).code,401,'Public cannot import website data');
 bearer=identity.token;
 identity.setLocations([]);
 assert.equal((await req('/onboarding')).code,403,'Owner membership alone must not prove location access');
 identity.setLocations([{id:locationId,tenantId:identity.tenantId}]);
 assert.equal((await req('/onboarding')).data.readiness.profile,false);
 const forgedTenant={snapshot:{...account.snapshot,organization:{...account.snapshot.organization,id:randomUUID()}}};
 const forgedLocation={snapshot:{...account.snapshot,locations:[{...account.snapshot.locations[0],id:randomUUID()}]}};
 assert.equal((await req('/onboarding/preview','POST',forgedTenant)).code,403);
 assert.equal((await req('/onboarding/apply','POST',forgedTenant)).code,403);
 assert.equal((await req('/onboarding/apply','POST',forgedLocation)).code,403);
 const pre=new DatabaseSync(path.join(dir,'pos.sqlite'));
 assert.equal(pre.prepare('SELECT count(*) n FROM restaurant_setup').get().n,0);
 assert.equal(pre.prepare('SELECT count(*) n FROM stock_settings').get().n,0);
 pre.close();
 const preview=await req('/onboarding/preview','POST',account);
 assert.equal(preview.code,200);
 assert.equal(preview.data.suggestions.printer.suggested,true);
 const [apply,concurrent]=await Promise.all([req('/onboarding/apply','POST',account),req('/onboarding/apply','POST',account)]);
 assert.equal(apply.code,200);assert.equal(concurrent.code,200);
 assert.deepEqual([apply.data.changed,concurrent.data.changed].sort(),[false,true]);
 const seeded=new DatabaseSync(path.join(dir,'pos.sqlite'));
 const marker=seeded.prepare('SELECT * FROM stock_settings').get();
 assert.equal(marker.tenant_id,identity.tenantId);assert.equal(marker.location_id,locationId);
 assert.equal(marker.model,'disabled');assert.equal(marker.sales_enabled,0);assert.equal(marker.counts_enabled,0);assert.equal(marker.requisitions_enabled,0);
 assert.equal(seeded.prepare('SELECT count(*) n FROM products').get().n,0);
 assert.equal(seeded.prepare('SELECT count(*) n FROM orders').get().n,0);
 assert.equal(seeded.prepare('SELECT count(*) n FROM stock_settings').get().n,1);
 assert.equal(seeded.prepare('SELECT count(*) n FROM restaurant_setup_events').get().n,1);
 seeded.close();
 const me=await req('/me');
 assert.equal(Object.hasOwn(me.data,'onboardingLocationId'),false,'Internal location proof must not alter /me shape');
 assert.equal((await req('/onboarding/apply','POST',account)).data.changed,false);
 const after=await req('/onboarding');
 assert.equal(after.data.profile.restaurantName,'First Restaurant');
 assert.equal(after.data.readiness.menu,false,'Import cannot fabricate a menu or claim sellable status');
 const print=await req('/print/state');
 assert.equal(print.code,200);
 assert(print.data.templates.some(t=>t.config.businessName==='First Restaurant'),'Receipt Studio must use imported name');
 console.log('PASS isolated HTTP signup-intake -> V5 owner approval -> receipt templates; demo-seed disabled; auth enforced; no fake menu or readiness.');
}finally{
 child.kill('SIGTERM');await new Promise(ok=>child.once('exit',ok));
 await identity.close();
 rmSync(dir,{recursive:true,force:true});
}
