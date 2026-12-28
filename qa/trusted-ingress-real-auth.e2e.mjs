// Actual private Auth source must be supplied locally; never fetch protected repo from public CI.
// Only fresh synthetic accounts, secrets, loopback processes and disposable SQLite.
import assert from 'node:assert/strict';
import {createHash,randomUUID,randomBytes,scryptSync} from 'node:crypto';
import {readFileSync,mkdtempSync,rmSync,mkdirSync,existsSync} from 'node:fs';
import {spawn} from 'node:child_process';import {once} from 'node:events';
import http from 'node:http';import net from 'node:net';import path from 'node:path';import {tmpdir} from 'node:os';import {DatabaseSync} from 'node:sqlite';
import {createTrustedIngress,createCentralScopeVerifier} from '../gateway/trusted-ingress.mjs';
import {openWriterFence,schemaFingerprint} from '../gateway/durable-writer-fence.mjs';
import {writerFenceConfig} from '../runtime-writer-admission.mjs';
const authRuntime=process.env.QA_AUTH_RUNTIME,posRuntime=process.env.QA_NEW_RUNTIME;assert(authRuntime&&posRuntime,'Supply local exact Auth and POS runtime source directories');
const authPin={"auth-server.mjs":"51f4ec3f0616f2e524a5f49c46c0e8a9fee25420","auth-security-audit.mjs":"d85e90a47f5d076814ca7840a1484729047adad6","profile-api.mjs":"5a4833f6dde8af11242089c41803b5c6f2773bae","staff-pin.mjs":"a9f81dc47dc00fa6b72152528971c5b56f738983","staff-access-admin.mjs":"91dbe51b41bb5c599ee71c34a233e9ca98be0a04","staff-access.mjs":"d2a18b8d773cd020cedc3bcb51e310c60335fd1d","device-registry.mjs":"255a3d8e618c0bc01b4623de7dafb0ef4656b094"};
for(const [file,sha] of Object.entries(authPin)){const bytes=readFileSync(path.join(authRuntime,file));assert.equal(createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex'),sha,'Auth source pin '+file);}
const root=mkdtempSync(path.join(tmpdir(),'v5-real-auth-ingress-')),children=[],candidate='a'.repeat(40),prefix='/v5-test/api';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));const free=async()=>{const s=net.createServer();await listen(s);const p=s.address().port;await new Promise(r=>s.close(r));return p};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const until=async(fn,label)=>{for(let i=0;i<300;i++){if(await fn())return;await sleep(30)}throw Error(label)};
const serviceSecret=randomBytes(32).toString('hex'),hashSecret=randomBytes(32).toString('hex'),password='Fixture-'+randomBytes(12).toString('hex')+'A1',now=()=>new Date().toISOString();
const [authPort,a0port,b0port,a1port,a2port,b1port]=await Promise.all(Array.from({length:6},free));assert.equal(new Set([authPort,a0port,b0port,a1port,a2port,b1port]).size,6);
const authBase='http://127.0.0.1:'+authPort+'/api/auth',authData=path.join(root,'auth'),authConfig={url:authBase+'/introspect',secret:serviceSecret};
const A={tenantId:randomUUID(),locationId:randomUUID(),label:'A'},B={tenantId:randomUUID(),locationId:randomUUID(),label:'B'},otherB=randomUUID();
const people=Object.fromEntries(['ownerA','ownerB','staffB','multi','pending','unassigned','limited'].map(label=>[label,{id:randomUUID(),email:label.toLowerCase()+'@fixture.example.test'}]));
let auth,fa,fb,server;
function spawnService(cwd,entry,env){const child=spawn(process.execPath,[entry],{cwd,env:{PATH:process.env.PATH,HOME:root,...env},stdio:['ignore','pipe','pipe']});const x={child,log:''};children.push(x);child.stdout.on('data',d=>x.log+=d);child.stderr.on('data',d=>x.log+=d);return x}
async function ready(x,url){await until(async()=>{if(x.child.exitCode!==null||x.child.signalCode!==null)throw Error(x.log);try{return (await fetch(url,{signal:AbortSignal.timeout(1000)})).ok}catch{return false}},'Health timed out '+x.log)}
async function stop(x){if(x.child.exitCode===null&&x.child.signalCode===null){const e=once(x.child,'exit');x.child.kill('SIGTERM');await e}}
async function startAuth(){const x=spawnService(authRuntime,'auth-server.mjs',{PLATFORM_AUTH_DATA_DIR:authData,PLATFORM_AUTH_PORT:String(authPort),PLATFORM_AUTH_HASH_SECRET:hashSecret,PLATFORM_AUTH_SERVICE_SECRET:serviceSecret,V5_STAFF_ACCESS_ENABLED:'true',PLATFORM_AUTH_ORIGIN:'http://127.0.0.1',PLATFORM_LOCATIONS_JSON:'[]'});await ready(x,'http://127.0.0.1:'+authPort+'/health');return x}
async function request(base,token,route,method='GET',body,headers={}){const r=await fetch(base+route,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});return {status:r.status,data:await r.json(),retryAfter:r.headers.get('Retry-After')}}
const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data};
const login=async p=>{const r=ok(await request(authBase,null,'/login','POST',{email:p.email,password}),200);p.token=r.token;assert.equal(r.user.id,p.id);return r};
const introspect=token=>request(authBase,null,'/introspect','POST',{token},{'X-Platform-Auth-Secret':serviceSecret});
function seed(){
 const d=new DatabaseSync(path.join(authData,'identity.sqlite'));try{d.exec('PRAGMA foreign_keys=ON;BEGIN IMMEDIATE');
 for(const t of [A,B])d.prepare('INSERT INTO tenants(id,name,status,created_at) VALUES(?,?,?,?)').run(t.tenantId,t.label,'active',now());
 for(const [id,t,label] of [[A.locationId,A,'A'],[B.locationId,B,'B'],[otherB,B,'B second']])d.prepare('INSERT INTO app_locations(id,tenant_id,name,active) VALUES(?,?,?,1)').run(id,t.tenantId,label);
 for(const [label,p] of Object.entries(people)){const salt=randomBytes(16).toString('hex');d.prepare('INSERT INTO accounts(id,email,email_verified_at,display_name,password_salt,password_hash,status,created_at,updated_at,must_change_password) VALUES(?,?,?,?,?,?,?,?,?,?)').run(p.id,p.email,now(),label,salt,scryptSync(password,salt,64).toString('hex'),'active',now(),now(),Number(label==='pending'))}
 for(const [label,tenant,role] of [['ownerA',A,'Owner'],['ownerB',B,'Owner'],['staffB',B,'Staff'],['multi',A,'Owner'],['multi',B,'Owner'],['pending',A,'Owner'],['unassigned',A,'Staff'],['limited',A,'Staff']])d.prepare('INSERT INTO memberships(account_id,tenant_id,role,active) VALUES(?,?,?,1)').run(people[label].id,tenant.tenantId,role);
 d.exec('COMMIT');}catch(e){d.exec('ROLLBACK');throw e}finally{d.close()}
}
function cfg(t){return {V5_DATA_DIR:path.join(root,t.label),PLATFORM_TENANT_ID:t.tenantId,PLATFORM_LOCATION_ID:t.locationId}}
const target=p=>'http://127.0.0.1:'+p+prefix;
async function pos(t,p,credential=null){
 const env={...cfg(t),PORT:String(p),V5_API_PREFIX:prefix,V5_DEMO_SEED:credential?'0':'1',PLATFORM_AUTH_INTROSPECT_URL:authConfig.url,PLATFORM_AUTH_SERVICE_SECRET:serviceSecret,V5_REQUIRE_STAFF_ACCESS:'true',V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1',...(credential?{V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(credential.epoch),V5_WRITER_TOKEN:credential.token,V5_WRITER_CANDIDATE:candidate}:{})};
 if(!existsSync(env.V5_DATA_DIR))mkdirSync(env.V5_DATA_DIR,{mode:0o700});const x=spawnService(posRuntime,'server.mjs',env);x.api=target(p);x.dir=env.V5_DATA_DIR;await ready(x,x.api+'/readyz');return x
}
const snap=x=>{const d=new DatabaseSync(path.join(x.dir,'pos.sqlite'),{readOnly:true});try{return {orders:d.prepare('SELECT id,shift_id,total FROM orders ORDER BY id').all(),open:d.prepare('SELECT id FROM shifts WHERE closed_at IS NULL').all(),outbox:d.prepare('SELECT * FROM kitchen_outbox ORDER BY rowid').all(),schema:schemaFingerprint(path.join(x.dir,'pos.sqlite')),integrity:d.prepare('PRAGMA integrity_check').get().integrity_check}}finally{d.close()}};
const command=(product,shift,k=randomUUID())=>({idempotencyKey:k,expectedShiftId:shift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
try{
 auth=await startAuth();seed();for(const p of Object.values(people))await login(p);
 const ownerA=people.ownerA,ownerB=people.ownerB,staffB=people.staffB;
 // Real staff-permission endpoint with owner session, not fabricated introspection claims.
 const assign=async(owner,t,member,locations,overrides)=>ok(await request(authBase,owner.token,'/staff-access/members/'+member.id,'PATCH',{locationIds:locations,overrides},{'X-Tenant-Id':t.tenantId}),200);
 await assign(ownerB,B,staffB,[B.locationId],{});await assign(ownerA,A,people.limited,[A.locationId],{'applications.pos':false,'applications.dashboard':true,'pos.order.create':false,'pos.payment.process':false});
 const staffProof=ok(await introspect(staffB.token),200);assert.equal(staffProof.locations.length,2);assert.deepEqual(staffProof.staffAccess[0].locations,[B.locationId]);assert(staffProof.staffAccess[0].permissions.includes('pos.order.create'));
 const pending=ok(await introspect(people.pending.token),200);assert.equal(pending.mustChangeCredential,true);assert.deepEqual(pending.memberships,[]);assert.deepEqual(pending.locations,[]);assert.deepEqual(pending.staffAccess,[]);
 assert.equal((await introspect(randomBytes(32).toString('base64url'))).status,401);
 const [a0,b0]=await Promise.all([pos(A,a0port),pos(B,b0port)]);
 const pa=ok(await request(a0.api,ownerA.token,'/products'),200)[0],pb=ok(await request(b0.api,staffB.token,'/products'),200)[0];
 const sa=ok(await request(a0.api,ownerA.token,'/shift/open','POST',{openingCash:0}),201).shift,sb=ok(await request(b0.api,staffB.token,'/shift/open','POST',{openingCash:0}),201).shift;
 const original=command(pa,sa),receipt=ok(await request(a0.api,ownerA.token,'/orders','POST',original),201);ok(await request(b0.api,staffB.token,'/orders','POST',command(pb,sb)),201);
 const schemaA=snap(a0).schema,schemaB=snap(b0).schema;await Promise.all([stop(a0),stop(b0)]);
 fa=openWriterFence(writerFenceConfig(cfg(A)));fb=openWriterFence(writerFenceConfig(cfg(B)));fa.acquire();fb.acquire();
 const ca=fa.reserve({candidate,expectedSchema:schemaA}),cb=fb.reserve({candidate,expectedSchema:schemaB});
 const [a1,b1]=await Promise.all([pos(A,a1port,ca),pos(B,b1port,cb)]);fa.activate(ca);fb.activate(cb);
 const gateway=createTrustedIngress([{tenantId:A.tenantId,locationId:A.locationId,key:'a',fence:fa,epoch:ca.epoch,target:a1.api,targets:[a1.api,target(a2port)]},{tenantId:B.tenantId,locationId:B.locationId,key:'b',fence:fb,epoch:cb.epoch,target:b1.api,targets:[b1.api]}],{verify:createCentralScopeVerifier(authConfig),maxQueue:2,waitMs:4000});
 server=http.createServer(gateway.handler);await listen(server);const base='http://127.0.0.1:'+server.address().port+prefix;
 assert.equal(ok(await request(base,ownerA.token,'/shift'),200).shift.id,sa.id);assert.equal(ok(await request(base,staffB.token,'/shift'),200).shift.id,sb.id);
 for(const label of ['ownerB','multi','pending','unassigned'])assert.equal((await request(base,people[label].token,'/shift','GET',undefined,{'X-Customli-Location':B.locationId})).status,403);
 // Ambiguous real owner/multi-membership cannot be made routable even with correct-looking requested location.
 for(const label of ['ownerB','multi'])assert.equal((await request(base,people[label].token,'/shift','GET',undefined,{'X-Customli-Location':B.locationId,'X-Tenant-Id':B.tenantId})).status,403);
 assert.equal((await request(base,ownerA.token,'/shift','GET',undefined,{'X-Customli-Location':B.locationId})).status,403);
 assert.equal((await request(base,staffB.token,'/shift','GET',undefined,{'X-Customli-Location':A.locationId})).status,403);
 assert.equal((await request(base,people.limited.token,'/orders','POST',command(pa,sa))).status,403);
 assert.equal((await request(base,randomBytes(32).toString('base64url'),'/shift')).status,401);
 console.log('PASS exact central Auth source, real login/introspection, real staff grant intersection, pending credential, unassigned/limited staff, multi-location and multi-membership denial despite scope headers');
 let a2,allowStop;const stopGate=new Promise(r=>allowStop=r);
 const handoff=gateway.handoff('a',{preflight:async()=>({target:target(a2port),candidate,expectedSchema:schemaA}),stopOld:async()=>{await stopGate;await stop(a1);return true},startNew:async cred=>{a2=await pos(A,a2port,cred);return true}});
 await until(()=>gateway.state('a').phase==='draining','Missing drain');const retry=request(base,ownerA.token,'/orders','POST',original);const next=command(pa,sa),fresh=request(base,ownerA.token,'/orders','POST',next);
 await until(()=>gateway.state('a').queued===2,'Missing queued payments');
 ok(await request(base,staffB.token,'/orders','POST',command(pb,sb)),201);allowStop();await handoff;
 assert.equal(ok(await retry,200).id,receipt.id);ok(await fresh,201);const aFinal=snap(a2),bFinal=snap(b1);assert.equal(aFinal.orders.length,2);assert.equal(bFinal.orders.length,2);assert.equal(aFinal.outbox.length,2);assert.equal(bFinal.outbox.length,2);assert.equal(aFinal.open[0].id,sa.id);assert.equal(bFinal.open[0].id,sb.id);assert.equal(aFinal.integrity,'ok');console.log('PASS real-auth gateway active-shift fenced handoff, same key replay once, separate staff tenant uninterrupted, exact orders/outboxes');
 // Auth loss is true process stop, not mocked error. Restart preserves legitimate synthetic sessions.
 await stop(auth);let unavailable=await request(base,ownerA.token,'/orders','POST',command(pa,sa));assert.equal(unavailable.status,503);assert.equal(unavailable.retryAfter,'1');assert.deepEqual(snap(a2),aFinal);assert.deepEqual(snap(b1),bFinal);
 auth=await startAuth();assert.equal(ok(await request(base,ownerA.token,'/shift'),200).shift.id,sa.id);assert.equal(ok(await request(base,staffB.token,'/shift'),200).shift.id,sb.id);
 // Real permission revocation takes effect without any service restart.
 await assign(ownerB,B,staffB,[],{});assert.equal((await request(base,staffB.token,'/orders','POST',command(pb,sb))).status,403);assert.deepEqual(snap(b1),bFinal);
 await assign(ownerB,B,staffB,[B.locationId],{});assert.equal(ok(await request(base,staffB.token,'/shift'),200).shift.id,sb.id);
 ok(await request(authBase,staffB.token,'/logout','POST',{}),200);assert.equal((await request(base,staffB.token,'/shift')).status,401);assert.equal((await introspect(staffB.token)).status,401);assert.deepEqual(snap(b1),bFinal);
 console.log('PASS actual Auth service stop503/no records, restart resumes same active shifts, real permission revocation403 and logout401');
}finally{if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}await Promise.all(children.map(stop));fa?.close();fb?.close();rmSync(root,{recursive:true,force:true})}
