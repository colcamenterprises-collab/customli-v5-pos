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
let child;const launch=legacyScope=>spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_RECIPE_CARDS_LEGACY_SCOPE:legacyScope||''},stdio:['ignore','pipe','pipe']});
let log='';function start(scope){child=launch(scope);child.stderr.on('data',x=>log+=x)}
async function stop(){if(child&&child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}}
async function ready(){for(let i=0;i<150;i++){try{await fetch(api+'/health');return}catch{await new Promise(r=>setTimeout(r,50))}}assert.fail('Isolated API did not start: '+log)}
start();
async function req(p,method='GET',body,authenticated=true){const r=await fetch(api+p,{method,headers:{...(authenticated?{Authorization:'Bearer '+identity.token}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
try{
 await ready();
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));const id=randomUUID(),draft=randomUUID(),foreign=randomUUID(),legacy=randomUUID(),now=new Date().toISOString();
 const add=db.prepare('INSERT INTO food_recipes(id,name,yield_quantity,updated_at,status,active,tenant_id,category,preparation_instructions,notes) VALUES(?,?,?,?,?,?,?,?,?,?)');
 add.run(id,'QA card',1,now,'Approved',1,identity.tenantId,'Food','French private sum 12345 / ยอดซื้อภายใน 9876','Internal COST hidden');
 add.run(draft,'QA draft',1,now,'Draft',1,identity.tenantId,'Food','','secret');
 add.run(foreign,'QA foreign',1,now,'Approved',1,'foreign','Food','','secret');
 add.run(legacy,'QA ambiguous',1,now,'Draft',1,null,'Food','private legacy','secret');
 db.close();
 assert.equal((await req('/recipe-cards','GET',null,false)).status,401);
 const p='/recipe-cards/'+id,meta=p+'/metadata';
 assert.equal((await req(meta)).data.legacyReview.preparationInstructions.includes('ยอดซื้อ'),true);
 assert.equal((await req('/recipe-cards')).data.excludedLegacyCount,1);
 assert.equal((await req(meta,'PUT',{draft:{equipment:'Knife',prepMinutes:10,preparationInstructions:'Wash vegetables',servingQuantity:1,servingUnit:'portion'},expectedRevision:0,publish:false})).status,200);
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos']}]);
 let staff=await req('/recipe-cards');assert.equal(staff.status,200,JSON.stringify(staff));assert.equal(staff.data.cards.find(c=>c.id===id).equipment,null);
 assert.equal(staff.data.cards.find(c=>c.id===draft).approved,false);
 assert(!staff.data.cards.some(c=>[foreign,legacy].includes(c.id)));assert(!/private sum|ยอดซื้อ|Internal COST|Knife|Wash vegetables/.test(JSON.stringify(staff.data)));
 assert.equal((await req(meta)).status,403);assert.equal((await req('/recipe-costing')).status,403);
 assert.equal((await req(meta,'PUT',{draft:{equipment:'Changed'},expectedRevision:1,publish:true})).status,403);
 for(const excluded of [foreign,legacy])assert.equal((await req('/recipe-cards/'+excluded)).status,404);
 identity.setRole('Owner');identity.setStaffAccess(null);
 assert.equal((await req(meta,'PUT',{draft:{},expectedRevision:1,publish:true})).status,200);
 assert.equal((await req(meta,'PUT',{draft:{notes:'Unpublished secret'},expectedRevision:2,publish:false})).status,200);
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos']}]);
 staff=await req('/recipe-cards');const card=staff.data.cards.find(c=>c.id===id);
 assert.equal(card.equipment,'Knife');assert.equal(card.preparationInstructions,'Wash vegetables');assert.equal(card.publicationRevision,2);assert.equal(card.notes,null);assert.equal(card.published,true);
 identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:[]}]);
 assert.equal((await req('/recipe-cards')).status,200);
 identity.setStaffAccess([{tenantId:identity.tenantId,locations:[randomUUID()],permissions:[]}]);
 assert.equal((await req('/recipe-cards')).status,403);
 identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:[]}]);identity.setLocation(randomUUID());
 assert.equal((await req('/recipe-cards')).status,403);
 // Reopen only the disposable synthetic database with explicit ownership attestation.
 await stop();identity.setLocation(locationId);identity.setRole('Owner');identity.setStaffAccess(null);
 const legacyScope=JSON.stringify({ownership:'verified-dedicated-location',tenantId:identity.tenantId,locationId,databasePath:path.join(dir,'pos.sqlite')});
 start(legacyScope);await ready();
 assert.equal((await req('/recipe-cards/'+legacy)).status,404,'Foreign tenant evidence must disable legacy compatibility');
 const isolated=new DatabaseSync(path.join(dir,'pos.sqlite'));isolated.prepare('DELETE FROM food_recipes WHERE id=?').run(foreign);isolated.close();
 assert.equal((await req('/recipe-cards/'+legacy)).status,200,'Attested uncontaminated dedicated runtime may read active NULL recipe');
 assert.equal((await req('/recipe-cards')).data.excludedLegacyCount,0);
 identity.setRole('Staff');identity.setStaffAccess([{tenantId:identity.tenantId,locations:[locationId],permissions:['applications.pos']}]);
 assert.equal((await req('/recipe-cards/'+legacy)).data.card.preparationInstructions,null);
 assert.equal((await req('/recipe-cards/'+legacy+'/metadata')).status,403);
 await stop();start(JSON.stringify({...JSON.parse(legacyScope),locationId:randomUUID()}));await ready();
 assert.equal((await req('/recipe-cards/'+legacy)).status,404,'Wrong attested location must fail closed');
 console.log('PASS authenticated assigned staff without costing permission, owner-only review and versioned publication, private EN/TH draft exclusion, foreign and unknown ownership, wrong-location exclusions');
}finally{await stop();await identity.close();rmSync(dir,{recursive:true,force:true})}
