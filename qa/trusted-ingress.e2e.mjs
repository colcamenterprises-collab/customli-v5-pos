import assert from 'node:assert/strict';
import http from 'node:http';import net from 'node:net';import {spawn,fork} from 'node:child_process';import {once} from 'node:events';
import {mkdtempSync,rmSync,existsSync,mkdirSync,chmodSync,renameSync,copyFileSync,writeFileSync,unlinkSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';import {fileURLToPath} from 'node:url';
import {openWriterFence,schemaFingerprint} from '../gateway/durable-writer-fence.mjs';
import {writerFenceConfig} from '../runtime-writer-admission.mjs';
import {createCentralScopeVerifier,createTrustedIngress,verifiedScope} from '../gateway/trusted-ingress.mjs';
import {createIsolatedTenantSupervisor,runtimeInventoryDigest} from '../gateway/isolated-tenant-supervisor.mjs';
assert.equal(!!process.env.QA_MANAGED_RUNTIME_COMMIT,!!process.env.QA_MANAGED_RUNTIME_DIGEST,'Both verified artifact pins required');
const candidate=process.env.QA_MANAGED_RUNTIME_COMMIT||'a'.repeat(40),prefix='/v5-test/api';
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,label)=>{for(let i=0;i<250;i++){if(await fn())return;await sleep(20)}throw Error(label)};
const free=async()=>{const s=net.createServer();await listen(s);const p=s.address().port;await new Promise(r=>s.close(r));return p};
const target=port=>'http://127.0.0.1:'+port+prefix;
if(process.argv[2]==='supervisor'){
 // Separate real supervisor process; parent harness launches fixture backend.
 const c=JSON.parse(process.argv[3]),f=openWriterFence(c.config);f.acquire();let server;
 process.on('message',async m=>{try{
  if(m.op==='reserve'){process.send({ok:true,credential:f.reserve({candidate,expectedSchema:c.schema})});return}
  if(m.op==='serve'){if(m.activate)f.activate(m.credential);const gateway=createTrustedIngress([{tenantId:c.i.tenantId,locationId:c.i.locationId,key:'c',fence:f,epoch:m.credential.epoch,target:c.target,targets:[c.target]}],{verify:createCentralScopeVerifier(c.auth)});server=http.createServer(gateway.handler);await listen(server);process.send({ok:true,url:'http://127.0.0.1:'+server.address().port+prefix,phase:gateway.state('c').phase});return}
 }catch(e){process.send({ok:false,error:e.message})}});
}else{
 const runtime=process.env.QA_NEW_RUNTIME;assert(runtime);
 const root=mkdtempSync(path.join(tmpdir(),process.env.QA_MANAGED_RUNTIME_DIGEST?'v5-protected-test-fixture-':'v5-trusted-ingress-')),children=[],supervisors=[];
 const ids=['A','B','C'].map(label=>({label,id:randomUUID(),tenantId:randomUUID(),locationId:randomUUID(),token:randomUUID()+randomUUID()}));
 const [ia,ib,ic]=ids,secret=randomUUID(),identities=new Map();
 const identity=i=>({id:i.id,email:i.label+'@fixture.example.test',displayName:i.label,mustChangeCredential:false,memberships:[{tenantId:i.tenantId,role:'Owner'}],locations:[{id:i.locationId,tenantId:i.tenantId}]});
 for(const i of ids)identities.set(i.token,identity(i));
 const token=()=>randomUUID()+randomUUID(),multi=token(),pending=token(),staff=token(),device=token(),denied=token(),revoked=token(),reauth=token(),ambiguousGrant=token();
 identities.set(multi,{...identity(ia),memberships:[...identity(ia).memberships,...identity(ib).memberships],locations:[...identity(ia).locations,...identity(ib).locations]});
 identities.set(pending,{...identity(ia),mustChangeCredential:true});
 identities.set(staff,{...identities.get(multi),staffAccess:[{tenantId:ib.tenantId,locations:[ib.locationId],permissions:['applications.pos','pos.order.create','pos.payment.process']}]});
 identities.set(ambiguousGrant,{...identity(ia),staffAccess:[]});
 identities.set(device,{...identity(ib),device:{id:randomUUID(),tenantId:ib.tenantId,locationId:ib.locationId,mode:'POS'}});
 identities.set(revoked,{...identity(ib),device:{id:randomUUID(),tenantId:ib.tenantId,locationId:ib.locationId,mode:'POS',revokedAt:'now'}});
 identities.set(denied,{...identity(ia),locations:[]});identities.set(reauth,identity(ia));
 let authUnavailable=false;
 const auth=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;let b={};try{b=JSON.parse(raw)}catch{}const i=identities.get(b.token);const service=req.url==='/api/auth/introspect'&&req.headers['x-platform-auth-secret']===secret;const status=authUnavailable?503:!service?403:!i?401:200;res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(status===200?i:{}))});await listen(auth);
 const authCfg={url:'http://127.0.0.1:'+auth.address().port+'/api/auth/introspect',secret},verifier=createCentralScopeVerifier(authCfg);
 const cfg=i=>({V5_DATA_DIR:path.join(root,i.label),PLATFORM_TENANT_ID:i.tenantId,PLATFORM_LOCATION_ID:i.locationId});
 async function launch(i,port,extra={}){
  const env={PATH:process.env.PATH,HOME:root,PORT:String(port),...cfg(i),V5_API_PREFIX:prefix,V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:authCfg.url,PLATFORM_AUTH_SERVICE_SECRET:secret,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1',...extra};
  if(!existsSync(env.V5_DATA_DIR))mkdirSync(env.V5_DATA_DIR,{mode:0o700});
  const child=spawn(process.execPath,['server.mjs'],{cwd:runtime,env,stdio:['ignore','pipe','pipe']});const x={child,i,dir:env.V5_DATA_DIR,api:target(port),log:''};children.push(x);child.stdout.on('data',d=>x.log+=d);child.stderr.on('data',d=>x.log+=d);
  await until(async()=>{if(child.exitCode!==null||child.signalCode!==null)throw Error(x.log);try{return (await fetch(x.api+'/readyz',{signal:AbortSignal.timeout(1000)})).ok}catch{return false}},'Runtime readiness timed out '+x.log);return x;
 }
 async function stop(x){if(x.child.exitCode===null&&x.child.signalCode===null){const e=once(x.child,'exit');x.child.kill('SIGTERM');await e}}
 const fenced=credential=>({V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(credential.epoch),V5_WRITER_TOKEN:credential.token,V5_WRITER_CANDIDATE:candidate,V5_DEMO_SEED:'0'});
 async function req(base,i,route,method='GET',body,headers={}){const r=await fetch(base+route,{method,headers:{...(i?{Authorization:'Bearer '+(typeof i==='string'?i:i.token)}:{}),...(body?{'Content-Type':'application/json'}:{}),...headers},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json(),retryAfter:r.headers.get('Retry-After')}}
 const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data};
 const snap=x=>{const d=new DatabaseSync(path.join(x.dir,'pos.sqlite'),{readOnly:true});try{return {orders:d.prepare('SELECT id,shift_id,total FROM orders ORDER BY id').all(),open:d.prepare('SELECT id FROM shifts WHERE closed_at IS NULL').all(),outbox:d.prepare('SELECT * FROM kitchen_outbox ORDER BY rowid').all(),schema:schemaFingerprint(path.join(x.dir,'pos.sqlite')),integrity:d.prepare('PRAGMA integrity_check').get().integrity_check}}finally{d.close()}};
 const order=(product,shift,k=randomUUID())=>({idempotencyKey:k,expectedShiftId:shift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
 let fa,fb,server,manager;
 async function kill(p){if(p.exitCode!==null||p.signalCode!==null)return;const e=once(p,'exit');p.kill('SIGKILL');await e;}
 async function ask(p,m){const response=once(p,'message');p.send(m);const [r]=await response;assert.equal(r.ok,true,r.error);return r;}
 const childSupervisor=c=>{const p=fork(fileURLToPath(import.meta.url),['supervisor',JSON.stringify(c)],{stdio:['ignore','ignore','inherit','ipc']});supervisors.push(p);return p};
 try{
  const [ap,bp,cp,a1port,a2port,b1port,c1port]=await Promise.all(Array.from({length:7},free));assert.equal(new Set([ap,bp,cp,a1port,a2port,b1port,c1port]).size,7);
  const [a0,b0,c0]=await Promise.all([launch(ia,ap),launch(ib,bp),launch(ic,cp)]);
  const pa=ok(await req(a0.api,ia,'/products'),200)[0],pb=ok(await req(b0.api,ib,'/products'),200)[0],pc=ok(await req(c0.api,ic,'/products'),200)[0];
  const sa=ok(await req(a0.api,ia,'/shift/open','POST',{openingCash:0}),201).shift,sb=ok(await req(b0.api,ib,'/shift/open','POST',{openingCash:0}),201).shift,sc=ok(await req(c0.api,ic,'/shift/open','POST',{openingCash:0}),201).shift;
  const initialA=order(pa,sa);const initialReceipt=ok(await req(a0.api,ia,'/orders','POST',initialA),201);ok(await req(b0.api,ib,'/orders','POST',order(pb,sb)),201);ok(await req(c0.api,ic,'/orders','POST',order(pc,sc)),201);
  const schemaA=snap(a0).schema,schemaB=snap(b0).schema,schemaC=snap(c0).schema;await Promise.all([stop(a0),stop(b0),stop(c0)]);
  fa=openWriterFence(writerFenceConfig(cfg(ia)));fb=openWriterFence(writerFenceConfig(cfg(ib)));fa.acquire();fb.acquire();
  const ca=fa.reserve({candidate,expectedSchema:schemaA}),cb=fb.reserve({candidate,expectedSchema:schemaB});
  let a1,b1;
  if(process.env.QA_MANAGED_RUNTIME_DIGEST){
   const artifact={root:runtime,commit:candidate,inventory:process.env.QA_MANAGED_RUNTIME_DIGEST};
   const registry=(key,i,ports,schema)=>({key,tenantId:i.tenantId,locationId:i.locationId,dir:cfg(i).V5_DATA_DIR,slots:ports.map((port,index)=>({key:'slot'+index,port,schema,artifact}))});
   const records=[registry('a',ia,[a1port,a2port],schemaA),registry('b',ib,[b1port,bp],schemaB)];
   for(const rec of records)chmodSync(path.join(rec.dir,'pos.sqlite'),0o600);
   const fakeRoot=path.join(root,'artifact-negative');mkdirSync(fakeRoot,{mode:0o700});
   writeFileSync(path.join(fakeRoot,'CUSTOMLI_V5_SOURCE_COMMIT'),candidate,{mode:0o600});
   const file=path.join(fakeRoot,'server.mjs');writeFileSync(file,'// disposable negative fixture',{mode:0o600});
   const fakeArtifact={root:fakeRoot,commit:candidate,inventory:runtimeInventoryDigest(fakeRoot)};
   const wrongGeneration=createIsolatedTenantSupervisor({sandboxRoot:root,auth:authCfg,entries:[{...records[0],slots:records[0].slots.map(s=>({...s,artifact:fakeArtifact}))}]});
   renameSync(file,file+'.prior');copyFileSync(file+'.prior',file);chmodSync(file,0o600);unlinkSync(file+'.prior');
   assert.equal(runtimeInventoryDigest(fakeRoot),fakeArtifact.inventory);
   await assert.rejects(wrongGeneration.preflight('a','slot0'),/generation changed/);
   console.log('PASS late identical-byte artifact replacement denied by inode generation proof');
   assert.throws(()=>createIsolatedTenantSupervisor({sandboxRoot:root,auth:authCfg,entries:[{...records[0],slots:records[0].slots.map(s=>({...s,artifact:{...artifact,inventory:'0'.repeat(64)}}))}]}),/artifact bytes/);
   manager=createIsolatedTenantSupervisor({sandboxRoot:root,auth:authCfg,entries:records});
   const dbPath=path.join(records[0].dir,'pos.sqlite');
   renameSync(dbPath,dbPath+'.prior');copyFileSync(dbPath+'.prior',dbPath);chmodSync(dbPath,0o600);
   await assert.rejects(manager.preflight('a','slot0'),/identity changed/);
   unlinkSync(dbPath);renameSync(dbPath+'.prior',dbPath);
   const otherListener=http.createServer((_,res)=>res.end('{"ready":true}'));
   await new Promise(resolve=>otherListener.listen(a1port,'127.0.0.1',resolve));
   try{await assert.rejects(manager.start('a','slot0',ca),/Quiescent/);assert.equal(manager.state('a'),null);}
   finally{await new Promise(resolve=>otherListener.close(resolve));}
   console.log('PASS replaced DB inode and unrelated ready listener denied before spawn');
   assert.equal(await manager.start('a','slot0',ca),true);assert.equal(await manager.start('b','slot0',cb),true);
   assert.notEqual(manager.state('a').pid,manager.state('b').pid);
   await assert.rejects(manager.start('a','slot1',ca),/Previous managed child/);
   await assert.rejects(manager.preflight('a','unknown'),/Unknown fixed/);
   a1={i:ia,dir:cfg(ia).V5_DATA_DIR,api:manager.target('a','slot0')};b1={i:ib,dir:cfg(ib).V5_DATA_DIR,api:manager.target('b','slot0')};
   console.log('PASS exact artifact pin and registry: two actual managed fenced children, wrong digest and overlap rejected');
  }else{[a1,b1]=await Promise.all([launch(ia,a1port,fenced(ca)),launch(ib,b1port,fenced(cb))]);}
  fa.activate(ca);fb.activate(cb);
  const entries=[{tenantId:ia.tenantId,locationId:ia.locationId,key:'a',fence:fa,epoch:ca.epoch,target:a1.api,targets:[a1.api,target(a2port)]},{tenantId:ib.tenantId,locationId:ib.locationId,key:'b',fence:fb,epoch:cb.epoch,target:b1.api,targets:[b1.api]}];
  assert.throws(()=>createTrustedIngress([...entries,{...entries[1],key:'dup'}],{verify:verifier}),/distinct|Duplicate/);
  assert.throws(()=>createTrustedIngress([{...entries[0],target:'http://example.com/v5-test/api'}],{verify:verifier}),/loopback/);
  const gateway=createTrustedIngress(entries,{verify:verifier,maxQueue:2,waitMs:manager?7000:1800,bodyWaitMs:manager?8000:1000});server=http.createServer(gateway.handler);await listen(server);const base='http://127.0.0.1:'+server.address().port+prefix;
  assert.equal(ok(await req(base,ia,'/shift'),200).shift.id,sa.id);assert.equal(ok(await req(base,ib,'/shift'),200).shift.id,sb.id);
  assert.equal((await req(base,null,'/shift')).status,401);assert.equal((await req(base,token(),'/shift')).status,401);
  for(const t of [multi,pending,denied,revoked,ambiguousGrant])assert.equal((await req(base,t,'/shift','GET',undefined,{'X-Customli-Location':ia.locationId})).status,403);
  assert.equal((await req(base,ib,'/shift','GET',undefined,{'X-Customli-Location':ia.locationId})).status,403);
  assert.equal((await req(base,ia,'/shift','GET',undefined,{'X-Tenant-Id':ib.tenantId})).status,403);
  assert.equal(ok(await req(base,staff,'/shift'),200).shift.id,sb.id);assert.equal(ok(await req(base,device,'/shift'),200).shift.id,sb.id);
  assert.equal((await req(base,ia,'/tenant/b/shift')).status,404);assert.equal((await req(base,ia,'/readyz')).status,404);assert.equal((await req(base,ia,'/membership/register','POST',{})).status,404);assert.equal((await req(base,ia,'/partner-intake/session','POST',{})).status,404);
  authUnavailable=true;assert.equal((await req(base,ia,'/shift')).status,503);authUnavailable=false;
  console.log('PASS exact introspection routing, 401/403 invalid/foreign/ambiguous/credential/staff/device scope, no client route selector, outage503, distinct targets');
  await assert.rejects(gateway.handoff('a',{preflight:async()=>({target:b1.api,candidate,expectedSchema:schemaA}),stopOld:async()=>{throw Error('must not stop')},startNew:async()=>{throw Error('must not start')}}),/preflight/);assert.equal(gateway.state('a').phase,'active');
  const pendingOrder=order(pa,sa),raw=JSON.stringify(pendingOrder);let partial;
  const oldResult=new Promise((resolve,reject)=>{partial=http.request(base+'/orders',{method:'POST',headers:{Authorization:'Bearer '+ia.token,'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}},res=>{let s='';res.on('data',d=>s+=d);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(s)}))});partial.on('error',reject);partial.write(raw.slice(0,-1))});
  await until(()=>gateway.state('a').active===1,'Old partial order not admitted');let a2;
  const oldPid=manager?.state('a').pid,bPid=manager?.state('b').pid;
  const switching=gateway.handoff('a',{preflight:async()=>manager?manager.preflight('a','slot1'):({target:target(a2port),candidate,expectedSchema:schemaA}),
    stopOld:async()=>manager?manager.stop('a'):(await stop(a1),true),
    startNew:async reservation=>{if(manager){assert.equal(manager.state('a'),null);assert.equal(await manager.start('a','slot1',reservation),true);a2={i:ia,dir:cfg(ia).V5_DATA_DIR,api:manager.target('a','slot1')};assert.notEqual(manager.state('a').pid,oldPid);assert.equal(manager.state('b').pid,bPid);}else a2=await launch(ia,a2port,fenced(reservation));return true}});

  if(manager){assert.equal(gateway.state('a').phase,'active');assert.equal(ok(await req(base,ib,'/shift'),200).shift.id,sb.id);console.log('PASS other tenant read succeeds while asynchronous artifact preflight runs');}
  await until(()=>gateway.state('a').phase==='draining','No drain');
  const replay=req(base,ia,'/orders','POST',pendingOrder),freshOrder=order(pa,sa),fresh=req(base,reauth,'/orders','POST',freshOrder);
  await until(()=>gateway.state('a').queued===2,'Expected queue');
  assert.equal((await req(base,ia,'/orders','POST',order(pa,sa))).status,503);
  assert.equal((await req(base,ia,'/shift/open','POST',{openingCash:20})).status,503);
  ok(await req(base,ib,'/orders','POST',order(pb,sb)),201);assert.equal(ok(await req(base,ib,'/shift'),200).shift.id,sb.id);
  identities.set(reauth,identity(ib)); // revoked original routing scope during queue
  partial.end(raw.slice(-1));const oldReceipt=ok(await oldResult,201);await switching;
  assert.equal(ok(await replay,200).id,oldReceipt.id);assert.equal((await fresh).status,503,'Queued auth change must not forward');
  assert.equal(snap(a2).orders.length,2);const accepted=ok(await req(base,ia,'/orders','POST',freshOrder),201);assert.notEqual(accepted.id,oldReceipt.id);
  assert.equal(ok(await req(base,ia,'/orders','POST',initialA),200).id,initialReceipt.id);assert.equal((await req(base,ia,'/orders','POST',{...initialA,expectedTotalMinor:initialA.expectedTotalMinor+1})).status,409);
  assert.equal(gateway.state('a').epoch,ca.epoch+1);const after=snap(a2);assert.equal(after.orders.length,3);assert.equal(after.outbox.length,3);assert.equal(after.open[0].id,sa.id);assert.equal(after.integrity,'ok');
  assert.equal(snap(b1).orders.length,2);
  let slow;const slowResult=new Promise((resolve,reject)=>{slow=http.request(base+'/orders',{method:'POST',headers:{Authorization:'Bearer '+ia.token,'Content-Type':'application/json','Content-Length':100}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode))});slow.on('error',reject);slow.write('{')});assert.equal(await slowResult,408);slow.destroy();assert.deepEqual(snap(a2),after);
  console.log('PASS active shift handoff, bounded checkout queue, pre-admitted exact replay, re-introspection rejects changed queued scope, no duplicate, tenant B unaffected');
  // Failed stop proof holds route. Queue deadline returns same-key503; no fallback.
  let releaseStop;const stopGate=new Promise(r=>releaseStop=r);
  const failure=gateway.handoff('a',{preflight:async()=>({target:a1.api,candidate,expectedSchema:schemaA}),stopOld:async()=>{await stopGate;return false},startNew:async()=>{throw Error('must not start')}}).catch(e=>e);
  await until(()=>gateway.state('a').phase==='draining','No failed drain');const waiting=await req(base,ia,'/orders','POST',order(pa,sa));assert.equal(waiting.status,503);assert.equal(waiting.retryAfter,'1');releaseStop();assert.match((await failure).message,/exit not verified/);assert.equal(gateway.state('a').phase,'held');assert.equal((await req(base,ia,'/shift')).status,503);assert.deepEqual(snap(a2),after);assert.equal(ok(await req(base,ib,'/shift'),200).shift.id,sb.id);
  console.log('PASS queue timeout/failed stop holds exact tenant only; no write/fallback');
  // Actual separate supervisor process restart: old live writer held, new ingress does not guess.
  const supervisorCfg={config:writerFenceConfig(cfg(ic)),i:ic,schema:schemaC,target:target(c1port),auth:authCfg};
  const sup=childSupervisor(supervisorCfg),credential=(await ask(sup,{op:'reserve'})).credential,c1=await launch(ic,c1port,fenced(credential));
  const first=await ask(sup,{op:'serve',credential,activate:true});assert.equal(first.phase,'active');assert.equal(ok(await req(first.url,ic,'/shift'),200).shift.id,sc.id);
  const last=snap(c1);await kill(sup);const next=childSupervisor(supervisorCfg);const reopened=await ask(next,{op:'serve',credential,activate:false});assert.equal(reopened.phase,'held');assert.equal((await req(reopened.url,ic,'/orders','POST',order(pc,sc))).status,503);assert.equal((await req(c1.api,ic,'/shift')).status,503);assert.deepEqual(snap(c1),last);
  console.log('PASS actual SIGKILL supervisor/restart with surviving backend: durable held route, direct backend stale admission503, no financial change');
 }finally{if(manager){assert.equal(await manager.stop('a'),true);assert.equal(await manager.stop('b'),true);}for(const p of supervisors)await kill(p);await Promise.all(children.map(stop));fa?.close();fb?.close();if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}await new Promise(r=>auth.close(r));rmSync(root,{recursive:true,force:true})}
}
