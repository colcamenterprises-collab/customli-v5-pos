import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import net from 'node:net';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {startPlatformAuthFixture} from './platform-auth-fixture.mjs';
const dir=mkdtempSync(path.join(tmpdir(),'customli-membership-http-'));
const probe=net.createServer();await new Promise(ok=>probe.listen(0,'127.0.0.1',ok));const port=probe.address().port;await new Promise(ok=>probe.close(ok));
const locationId=randomUUID(),identity=await startPlatformAuthFixture({locationId}),api='http://127.0.0.1:'+port+'/v5-test/api';
const child=spawn(process.execPath,['server.mjs'],{cwd:new URL('..',import.meta.url).pathname,env:{...process.env,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:identity.url+'/introspect',PLATFORM_AUTH_SERVICE_SECRET:identity.secret,PLATFORM_TENANT_ID:identity.tenantId,PLATFORM_LOCATION_ID:locationId,V5_MEMBERSHIP_ACTIVATION_SCOPE:JSON.stringify([{tenantId:identity.tenantId,locationId,country:'TH'}]),V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','pipe','pipe']});
let log='';child.stderr.on('data',x=>log+=x);
let auth=identity.token,device={};
async function req(p,method='GET',body){const r=await fetch(api+p,{method,headers:{...(auth?{Authorization:'Bearer '+auth}:{}),...device,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
try{
 let ready=false;for(let i=0;i<150;i++){try{await fetch(api+'/health');ready=true;break}catch{await new Promise(r=>setTimeout(r,50))}}assert(ready,'Isolated API did not start: '+log);
 const s=await req('/membership/settings');assert.equal(s.status,200);assert.equal(s.data.enabled,false);assert.equal(s.data.available,true);
 identity.setLocations([]);assert.equal((await req('/membership/settings','PUT',{enabled:true})).status,403);identity.setLocation(locationId);
 const set=await req('/membership/settings','PUT',{enabled:true,registrationEnabled:true});assert.equal(set.status,200);const registrationToken=set.data.registrationToken;
 const contact={registrationToken,firstName:'Synthetic',mobile:'0901234567',consent:true};
 auth='';assert.equal((await req('/membership/register','POST',{...contact,registrationToken:'invalid'})).status,404);assert.equal((await req('/membership/register','POST',{...contact,consent:false})).status,400);
 const created=await req('/membership/register','POST',contact);assert.equal(created.status,201);const member=created.data.member;assert(member.cardCode.startsWith('V5M-'));assert(member.cardQr.length>10);assert.equal(member.mobile,undefined);assert.equal(member.contactVerified,false);
 const duplicate=await req('/membership/register','POST',contact);assert.deepEqual(duplicate.data,{accepted:true});assert.equal((await req('/membership/members')).status,401);
 auth=identity.token;const list=await req('/membership/members?q=Synthetic');assert.equal(list.status,200);assert.equal(list.data.total,1);assert.equal(list.data.members[0].mobile,'+66901234567');
 assert.equal((await req('/membership/members?q=0901234567')).data.total,1);
 assert.equal((await req('/membership/members','POST',{firstName:'Duplicate',mobile:'66 90 123 4567',consent:true})).status,409);
 assert.equal((await req('/membership/members/'+member.id,'PATCH',{firstName:'Synthetic renamed'})).status,200);
 const negative=await req('/membership/import/preview','POST',{rows:[{firstName:'Test',mobile:'0901234567'}]});assert.equal(negative.data.canCommit,false);
 const double=await req('/membership/import/preview','POST',{rows:[{firstName:'One',mobile:'0812345678'},{firstName:'Two',mobile:'+66812345678'}]});assert.equal(double.data.canCommit,false);
 auth='';assert.deepEqual((await req('/membership/register','POST',{...contact,mobile:'+66 90 123 4567'})).data,{accepted:true});auth=identity.token;
 const firstPage=await req('/membership/members?limit=1');assert.equal(firstPage.data.total,1);
 const extra=await req('/membership/members','POST',{firstName:'Extra',email:'extra@example.test',consent:true});assert.equal(extra.status,201);
 const stable=await req('/membership/members?limit=1&snapshot='+firstPage.data.snapshot);assert.equal(stable.data.total,1);assert.equal(stable.data.members[0].id,member.id);
 assert.equal((await req('/membership/members?q=Extra&snapshot='+firstPage.data.snapshot)).status,400);
 const rows=[{firstName:'Imported',email:'NEW@example.test'},{firstName:'Imported Two',mobile:'0891234567'}];
 const preview=await req('/membership/import/preview','POST',{rows});assert.equal(preview.status,200);assert.equal(preview.data.ready,2);assert.equal((await req('/membership/members')).data.total,2);
 assert.equal((await req('/membership/import/commit','POST',{rows,previewHash:'bad'})).status,409);
 const imported=await req('/membership/import/commit','POST',{rows,previewHash:preview.data.previewHash});assert.deepEqual(imported.data,{imported:2,replayed:false});
 const same=await req('/membership/import/commit','POST',{rows,previewHash:preview.data.previewHash});assert.deepEqual(same.data,{imported:2,replayed:true});
 let rejects=await req('/membership/import/preview','POST',{rows:[{firstName:'Duplicate',email:'new@example.test'},{firstName:'=BAD',email:'formula@example.test'}]});assert.equal(rejects.data.canCommit,false);
 assert.equal((await req('/membership/import/commit','POST',{rows:[{firstName:'Duplicate',email:'new@example.test'},{firstName:'=BAD',email:'formula@example.test'}],previewHash:rejects.data.previewHash})).status,409);
 const rule=await req('/membership/offers','POST',{name:'Member 10%',type:'percent',value:1000,active:true});assert.equal(rule.status,201);const offer=rule.data.offer;
 const q=await req('/membership/registration-qr','POST',{url:'https://customli.io/v5-dashboard-test/#member-register='+registrationToken});assert.equal(q.status,200);assert(q.data.qr.length>10);
 const db=new DatabaseSync(path.join(dir,'pos.sqlite'));const foreignId=randomUUID();db.prepare('INSERT INTO membership_members(id,tenant_id,card_code,first_name,mobile,registered_at) VALUES(?,?,?,?,?,?)').run(foreignId,'foreign-tenant','foreign-card','Other tenant','0123456789',new Date().toISOString());const product=db.prepare('SELECT * FROM products LIMIT 1').get();db.close();
 device={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'};
 assert.equal((await req('/membership/members')).status,403);assert.equal((await req('/membership/lookup','POST',{query:'foreign-card'})).status,404);
 assert.equal((await req('/membership/lookup','POST',{query:'0901234567'})).data.member.id,member.id);
 const lookup=await req('/membership/lookup','POST',{query:member.cardCode});assert.equal(lookup.status,200);assert.equal(lookup.data.member.mobile,undefined);assert.equal(lookup.data.offers[0].id,offer.id);
 const shift=await req('/shift/open','POST',{openingCash:0});assert.equal(shift.status,201);
 const payload={idempotencyKey:randomUUID(),expectedShiftId:shift.data.shift.id,expectedTotalMinor:product.price-Math.round(product.price/10),items:[{productId:product.id,quantity:1}],mode:'Takeaway',channelId:'in-store',paymentMethod:'Cash',received:100,membership:{memberId:member.id,offerId:offer.id}};
 const display=await req('/display','POST',{revision:1,items:payload.items,channelId:'in-store',membership:payload.membership});assert.equal(display.status,200,JSON.stringify(display));
 const proofDb=new DatabaseSync(path.join(dir,'pos.sqlite'));const snap=JSON.parse(proofDb.prepare('SELECT payload FROM customer_displays').get().payload);proofDb.close();assert.equal(snap.total,payload.expectedTotalMinor);assert(!JSON.stringify(snap).includes(member.id));assert(!JSON.stringify(snap).includes(member.firstName));
 const quote=await req('/print/payment-request','POST',{items:payload.items,channelId:'in-store',membership:payload.membership,mode:'Takeaway'});assert.equal(quote.status,200,JSON.stringify({...quote,data:{...quote.data,image:undefined}}));assert.equal(quote.data.amountDueMinor,payload.expectedTotalMinor);
 const invalid=await req('/orders','POST',{...payload,membership:{memberId:foreignId,offerId:offer.id}});assert.equal(invalid.status,409,JSON.stringify(invalid));
 const order=await req('/orders','POST',payload);assert.equal(order.status,201,JSON.stringify(order));assert.equal(order.data.discount_total,Math.round(product.price/10));
 const replay=await req('/orders','POST',payload);assert.equal(replay.status,200);assert.equal(replay.data.id,order.data.id);
 device={};assert.equal((await req('/membership/members/'+foreignId+'/history')).status,404);
 const cross=await req('/membership/import/preview','POST',{rows:[{firstName:'Own contact',mobile:'0123456789'}]});assert.equal(cross.data.canCommit,true);
 const within=await req('/membership/import/preview','POST',{rows:[{firstName:'One',email:'duplicate@example.test'},{firstName:'Two',email:'DUPLICATE@example.test'}]});assert.equal(within.data.canCommit,false);
 const history=await req('/membership/members/'+member.id+'/history');assert.equal(history.status,200);assert.equal(history.data.purchases.length,1);assert.equal(history.data.purchases[0].orderId,order.data.id);assert.equal(history.data.purchases[0].offerName,'Member 10%');
 device={'X-Customli-Location':locationId,'X-Customli-Installation':randomUUID(),'X-Customli-Mode':'POS'};
 const second=await req('/orders','POST',{...payload,idempotencyKey:randomUUID()});assert.equal(second.status,201,JSON.stringify(second));
 device={};const stableHistory=await req('/membership/members/'+member.id+'/history?limit=1&snapshot='+history.data.snapshot);
 assert.equal(stableHistory.data.total,1);assert.equal(stableHistory.data.purchases[0].orderId,order.data.id);
 assert.equal((await req('/membership/members/'+member.id+'/history?snapshot='+firstPage.data.snapshot)).status,400);
 assert.equal((await req('/membership/offers/'+offer.id,'DELETE')).status,200);const after=await req('/membership/members/'+member.id+'/history');assert.equal(after.data.purchases[0].offerName,'Member 10%');
 auth='';device={};let limited=false;
 for(let i=0;i<45;i++){const attempt=await req('/membership/register','POST',contact);if(attempt.status===429){limited=true;break}assert.deepEqual(attempt.data,{accepted:true})}
 assert(limited,'Public registration rate limit not enforced');
 console.log('PASS membership HTTP public register, admin search/QR/offer, POS checkout idempotency, immutable offer history and permissions');
}finally{if(child.exitCode===null&&child.signalCode===null){const exited=new Promise(r=>child.once('exit',r));child.kill();await exited;}await identity.close();rmSync(dir,{recursive:true,force:true})}

import {migrateMembership,membershipRoute,resolveMembership} from '../membership.mjs';
const shared=new DatabaseSync(':memory:');shared.exec('CREATE TABLE orders(id TEXT PRIMARY KEY,receipt_number INTEGER,created_at TEXT,subtotal INTEGER,total INTEGER,discount_total INTEGER,refund_total INTEGER,status TEXT)');migrateMembership(shared);
const tenant=randomUUID(),a=randomUUID(),b=randomUUID(),unarmed=randomUUID();
Object.assign(process.env,{PLATFORM_TENANT_ID:tenant,PLATFORM_LOCATION_ID:a,V5_MEMBERSHIP_ACTIVATION_SCOPE:JSON.stringify([{tenantId:tenant,locationId:a},{tenantId:tenant,locationId:b}])});
const ownerUser=loc=>({id:'owner',role:'Owner',tenantId:tenant,onboardingLocationId:loc});
const posUser=loc=>({id:'cashier',role:'Cashier',tenantId:tenant,device:{mode:'POS',locationId:loc},permissions:new Set(['pos.order.create','pos.discount.apply'])});
const call=(user,p,method='GET',body={})=>membershipRoute({db:shared,p:p.split('?')[0],method,b:body,user,url:new URL('https://example.test'+p),res:null,send:(_res,status,data)=>({status,data})});
assert.equal(call(ownerUser(a),'/membership/settings').data.enabled,false);
call(ownerUser(a),'/membership/settings','PUT',{enabled:true});
const m=call(ownerUser(a),'/membership/members','POST',{firstName:'Shared',mobile:'0901112222',consent:true}).data.member;
const o=call(ownerUser(a),'/membership/offers','POST',{name:'Shared offer',type:'fixed',value:100}).data.offer;
process.env.PLATFORM_LOCATION_ID=b;
assert.equal(call(posUser(b),'/membership/availability').data.enabled,true);
assert.equal(call(posUser(b),'/membership/lookup','POST',{query:m.cardCode}).data.member.id,m.id);
assert.equal(resolveMembership(shared,posUser(b),{membership:{memberId:m.id,offerId:o.id}},500).discount,100);
assert.throws(()=>call(ownerUser(b),'/membership/members','POST',{firstName:'Duplicate',mobile:'0901112222',consent:true}),e=>e.status===409);
const stamp='2026-10-01T10:00:00.000Z';
 for(let i=0;i<205;i++){
  const id='receipt-'+String(i).padStart(3,'0');
  shared.prepare('INSERT INTO orders VALUES(?,?,?,?,?,?,?,?)').run(id,i,stamp,500,500,100,0,'paid');
  shared.prepare('INSERT INTO membership_purchases(order_id,tenant_id,member_id,discount_minor,created_at) VALUES(?,?,?,?,?)').run(id,tenant,m.id,100,stamp)
 }
 const results=[];
 for(let offset=0;offset<205;offset+=50){
  const page=call(ownerUser(b),'/membership/members/'+m.id+'/history?limit=50&offset='+offset).data;
  assert.equal(page.total,205);results.push(...page.purchases.map(p=>p.orderId));
 }
 assert.equal(results.length,205);assert.equal(new Set(results).size,205);assert.equal(results[0],'receipt-204');assert.equal(results.at(-1),'receipt-000');
 // No country means no inference from a local number; pre-existing exact records stay independent.
 const unknown=call(ownerUser(b),'/membership/members','POST',{firstName:'Unknown international',mobile:'+66901112222',consent:true}).data.member;
 assert.notEqual(unknown.id,m.id);
 // Enabling trusted Thai numbering must not silently merge historical rows.
 process.env.V5_MEMBERSHIP_ACTIVATION_SCOPE=JSON.stringify([{tenantId:tenant,locationId:a,country:'TH'},{tenantId:tenant,locationId:b,country:'TH'}]);
 assert.throws(()=>call(posUser(b),'/membership/lookup','POST',{query:'0901112222'}),e=>e.status===404);
 assert.throws(()=>call(ownerUser(b),'/membership/members','POST',{firstName:'Another',mobile:'66901112222',consent:true}),e=>e.status===409);
 assert.equal(call(posUser(b),'/membership/lookup','POST',{query:m.cardCode}).data.member.id,m.id);
 assert.equal(call(ownerUser(b),'/membership/members/'+m.id,'PATCH',{firstName:'Renamed'}).data.member.mobile,'0901112222');
 assert.equal(call(ownerUser(b),'/membership/members/'+unknown.id).data.member.mobile,'+66901112222');
 process.env.V5_MEMBERSHIP_ACTIVATION_SCOPE=JSON.stringify([{tenantId:tenant,locationId:a,country:'TH'},{tenantId:tenant,locationId:b}]);
 assert.equal(call(posUser(b),'/membership/availability').data.enabled,false);
 process.env.V5_MEMBERSHIP_ACTIVATION_SCOPE=JSON.stringify([{tenantId:tenant,locationId:a,country:'TH'},{tenantId:tenant,locationId:b,country:'TH'}]);
 process.env.PLATFORM_LOCATION_ID=unarmed;
assert.equal(call(posUser(unarmed),'/membership/availability').data.enabled,false);
assert.throws(()=>call(ownerUser(unarmed),'/membership/settings','PUT',{enabled:true}),e=>e.status===409);
assert.throws(()=>resolveMembership(shared,posUser(unarmed),{membership:{memberId:m.id}},500),e=>e.status===409);
shared.close();console.log('PASS shared DB tenant identity, offers, duplicate contact protection across armed locations and default-deny third outlet');
