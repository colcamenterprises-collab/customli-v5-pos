import assert from 'node:assert/strict';
import {createOneWriterAdmission} from '../gateway/one-writer-admission.mjs';
import http from 'node:http';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

// Deliberately only loopback, disposable databases; no live/Test configuration.
const oldRuntime=process.env.QA_OLD_RUNTIME, newRuntime=process.env.QA_NEW_RUNTIME;
assert(oldRuntime&&newRuntime,'Pin both immutable runtime directories.');
// Default: fail acceptance on an overlap HTTP error. QA_AUDIT_ONLY=1 records
// the known blocker without labelling the platform ready.
// KDS routing intentionally disabled: this verifies the durable outbox only,
// not successful physical device consumption or real network failover.
const root=mkdtempSync(path.join(tmpdir(),'v5-rolling-qa-'));
const children=[]; const identities=['A','B'].map(label=>({label,id:randomUUID(),tenantId:randomUUID(),locationId:randomUUID(),token:randomUUID()+randomUUID()}));
const secret=randomUUID(), auth=http.createServer(async(req,res)=>{
 let raw='';for await(const c of req)raw+=c;
 let b={};try{b=JSON.parse(raw||'{}')}catch{}
 const i=identities.find(x=>x.token===b.token);
 const valid=req.url==='/introspect'&&req.headers['x-platform-auth-secret']===secret&&i;
 res.writeHead(valid?200:401,{'Content-Type':'application/json'});
 res.end(JSON.stringify(valid?{id:i.id,email:i.label+'@qa.example.test',displayName:i.label,memberships:[{tenantId:i.tenantId,role:'Owner'}],locations:[{id:i.locationId,tenantId:i.tenantId}]}:{message:'Unauthorized'}));
});
const listen=server=>new Promise(r=>server.listen(0,'127.0.0.1',r));
await listen(auth);
const url='http://127.0.0.1:'+auth.address().port+'/introspect';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function start(runtime,i){
 const probe=net.createServer();await listen(probe);const port=probe.address().port;await new Promise(r=>probe.close(r));
 const dir=path.join(root,i.label);
 const child=spawn(process.execPath,['server.mjs'],{cwd:runtime,env:{PATH:process.env.PATH,HOME:root,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:url,PLATFORM_AUTH_SERVICE_SECRET:secret,PLATFORM_TENANT_ID:i.tenantId,PLATFORM_LOCATION_ID:i.locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1'},stdio:['ignore','pipe','pipe']});
 const service={child,dir,i,api:'http://127.0.0.1:'+port+'/v5-test/api',log:''};children.push(service);child.stderr.on('data',d=>service.log+=d);child.stdout.on('data',d=>service.log+=d);
 for(let n=0;n<300;n++){if(child.exitCode!==null)throw Error(service.log);try{const r=await fetch(service.api+'/readyz',{signal:AbortSignal.timeout(1000)});if(r.ok)return service;service.lastReady=r.status}catch{}await sleep(50)}
 throw Error('readiness failed '+service.lastReady+' '+service.log);
}
async function stop(s){if(s.child.exitCode===null&&s.child.signalCode===null){const x=new Promise(r=>s.child.once('exit',r));s.child.kill();await x;}}
async function req(s,route,method='GET',body,identity=s.i,loc=identity.locationId){
 const r=await fetch(s.api+route,{method,headers:{Authorization:'Bearer '+identity.token,'X-Customli-Location':loc,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,retryAfter:r.headers.get('Retry-After'),data:await r.json()};
}
const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data;};
function snapshot(s){const d=new DatabaseSync(path.join(s.dir,'pos.sqlite'),{readOnly:true});try{return {orders:d.prepare('SELECT id,tenant_id,shift_id,total,receipt_number FROM orders ORDER BY id').all(),outbox:d.prepare('SELECT * FROM kitchen_outbox ORDER BY rowid').all(),open:d.prepare('SELECT id FROM shifts WHERE closed_at IS NULL').all(),integrity:d.prepare('PRAGMA integrity_check').get().integrity_check}}finally{d.close()}}
let routerServer,timeoutServer;
const until=async(fn,label)=>{for(let i=0;i<1000;i++){if(fn())return;await sleep(20);}throw Error(label);};
try{
 const [a,b]=await Promise.all(identities.map(i=>start(oldRuntime,i)));
 const [pa,pb]=await Promise.all([a,b].map(async s=>ok(await req(s,'/products'),200)[0]));
 const [sa,sb]=await Promise.all([a,b].map(async s=>ok(await req(s,'/shift/open','POST',{openingCash:0}),201).shift));
 const command=(product,shift,k=randomUUID())=>({idempotencyKey:k,expectedShiftId:shift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
 const ca=command(pa,sa),cb=command(pb,sb);
 const oa=ok(await req(a,'/orders','POST',ca),201),ob=ok(await req(b,'/orders','POST',cb),201);
 const router=createOneWriterAdmission({a:a.api,b:b.api},{maxQueue:8,waitMs:5000});routerServer=http.createServer(router.handler);await listen(routerServer);
 const origin='http://127.0.0.1:'+routerServer.address().port;
 const through=async(key,i,route,method='GET',payload,signal)=>{
   const r=await fetch(origin+'/tenant/'+key+route,{method,signal,headers:{Authorization:'Bearer '+i.token,'X-Customli-Location':i.locationId,...(payload?{'Content-Type':'application/json'}:{})},body:payload?JSON.stringify(payload):undefined});return {status:r.status,data:await r.json()};
 };
 assert.equal(ok(await through('a',a.i,'/shift'),200).shift.id,sa.id);
 assert.equal((await through('a',b.i,'/shift')).status,401);
 // An actual isolated new candidate starts / migrates on its own disposable DB, never A's DB.
 let a2,started=false,exitVerified=false;
 await assert.rejects(router.handoff('a',{preflight:async()=>false,stopOld:async()=>{throw Error('must not stop')},startNew:async()=>{throw Error('must not start')},verifyReady:async()=>true}),/preflight/);
 assert.equal(router.state('a').phase,'active');
 const pending=command(pa,sa);const raw=JSON.stringify(pending);
 let partial;const oldResponse=new Promise((resolve,reject)=>{partial=http.request(origin+'/tenant/a/orders',{method:'POST',headers:{Authorization:'Bearer '+a.i.token,'X-Customli-Location':a.i.locationId,'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw)}},res=>{let r='';res.on('data',c=>r+=c);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(r)}));});partial.on('error',reject);partial.write(raw.slice(0,-1));});
 await until(()=>router.state('a').active>0,'admitted partial body not tracked');
 const transition=router.handoff('a',{
   preflight:async()=>{const probe=await start(newRuntime,{...a.i,label:'A-preflight'});assert.notEqual(probe.dir,a.dir);assert.equal(snapshot(probe).orders.length,0);await stop(probe);return true;},
   stopOld:async()=>{await stop(a);exitVerified=a.child.exitCode!==null||a.child.signalCode!==null;return exitVerified;},
   startNew:async()=>{assert(exitVerified,'old writer must have exited');assert(!started);started=true;a2=await start(newRuntime,a.i);return a2.api;},
   verifyReady:async target=>{assert.equal(target,a2.api);const ready=await fetch(target+'/readyz');return ready.status===200&&(await ready.json()).ready===true;}
 });
 await until(()=>router.state('a').phase==='draining','route did not close admission');
 assert.equal(started,false);
 const replay=through('a',a.i,'/orders','POST',pending);
 const fresh=through('a',a.i,'/orders','POST',command(pa,sa));const ac=new AbortController();
 const dropped=through('a',a.i,'/orders','POST',command(pa,sa),ac.signal).catch(()=>null);
 await until(()=>router.state('a').queued===3,'checkout requests not queued');
 ac.abort();await dropped;await until(()=>router.state('a').queued===2,'disconnected queued request not removed');
 assert.equal((await through('a',a.i,'/shift/open','POST',{openingCash:1})).status,503);
 assert.equal((await through('a',a.i,'/orders','POST',{items:[]})).status,503);
 const bNext=ok(await through('b',b.i,'/orders','POST',command(pb,sb)),201);
 assert.equal(ok(await through('b',b.i,'/shift'),200).shift.id,sb.id);
 assert.equal(started,false);assert.equal(snapshot(b).orders.length,2);
 partial.end(raw.slice(-1));const old=ok(await oldResponse,201);await transition;
 assert.equal(ok(await replay,200).id,old.id);const newOrder=ok(await fresh,201);assert.notEqual(newOrder.id,old.id);
 const after=snapshot(a2);assert.equal(after.orders.length,3);assert.equal(after.outbox.length,3);assert.equal(after.open[0].id,sa.id);assert.equal(after.integrity,'ok');
 assert.equal(ok(await through('a',a.i,'/shift'),200).shift.id,sa.id);
 assert.equal(ok(await through('a',a.i,'/orders','POST',ca),200).id,oa.id);
 assert.equal(ok(await through('b',b.i,'/orders/'+bNext.id),200).id,bNext.id);
 assert.equal((await through('a',b.i,'/shift')).status,401);
 const rows=ok(await through('a',a.i,'/reports?type=transactions&shiftId='+sa.id),200).data;assert.deepEqual(rows.map(x=>x.id).sort(),after.orders.map(x=>x.id).sort());
 console.log('PASS isolated preflight, active-shift one-writer exit-before-start, partial admitted checkout completes, bounded same-key replay/new checkout queue, disconnected request dropped, non-idempotent rejected, tenant B uninterrupted, exact records/outbox/report and scope');
 // Failure contracts do not run real lifecycle calls: hold rather than start another writer or blindly rollback.
 const fail=createOneWriterAdmission({a:a2.api});let forbiddenStart=false;
 await assert.rejects(fail.handoff('a',{preflight:async()=>true,stopOld:async()=>false,startNew:async()=>{forbiddenStart=true;return a2.api},verifyReady:async()=>true}),/exit not verified/);
 assert.equal(forbiddenStart,false);assert.equal(fail.state('a').phase,'held');
 const failReady=createOneWriterAdmission({a:a2.api});
 await assert.rejects(failReady.handoff('a',{preflight:async()=>true,stopOld:async()=>true,startNew:async()=>a2.api,verifyReady:async()=>false}),/readiness refused/);
 assert.equal(failReady.state('a').phase,'held');
 console.log('PASS failure: preflight refusal leaves old active; unverified old exit prevents replacement; failed replacement readiness holds admission, no blind rollback');
 const limits=createOneWriterAdmission({b:b.api},{maxQueue:1,waitMs:300});timeoutServer=http.createServer(limits.handler);await listen(timeoutServer);
 const timeoutOrigin='http://127.0.0.1:'+timeoutServer.address().port;
 const waitOrder=()=>fetch(timeoutOrigin+'/tenant/b/orders',{method:'POST',headers:{Authorization:'Bearer '+b.i.token,'X-Customli-Location':b.i.locationId,'Content-Type':'application/json'},body:JSON.stringify(command(pb,sb))});
 let releaseStop;const stopGate=new Promise(r=>{releaseStop=r});const bBefore=snapshot(b);
 const limTransition=limits.handoff('b',{preflight:async()=>true,stopOld:async()=>{await stopGate;return false;},startNew:async()=>{throw Error('must not start')},verifyReady:async()=>true}).catch(e=>e);
 await until(()=>limits.state('b').phase==='draining','limits not draining');
 const waiting=waitOrder();await until(()=>limits.state('b').queued===1,'first queue not occupied');
 assert.equal((await waitOrder()).status,503,'overflow must refuse');
 const timed=await waiting;assert.equal(timed.status,503);assert.equal(timed.headers.get('Retry-After'),'1');
 assert.deepEqual(snapshot(b),bBefore,'queued timeout/overflow cannot write business data');
 releaseStop();assert.match((await limTransition).message,/exit not verified/);assert.equal(limits.state('b').phase,'held');
 assert.equal((await waitOrder()).status,503);
 console.log('PASS bounded queue overload/timeout and held route HTTP503; no financial writes');

 // A stalled preflight must leave the old writer active; a stalled admitted
 // request must hold the affected route without stopping/starting any writer.
 const bounded=createOneWriterAdmission({a:a2.api,b:b.api},{preflightWaitMs:50,drainWaitMs:200,bodyWaitMs:5000});
 const boundedServer=http.createServer(bounded.handler);await listen(boundedServer);
 try{
  const base='http://127.0.0.1:'+boundedServer.address().port;
  const scoped=(key,i,route)=>fetch(base+'/tenant/'+key+route,{headers:{Authorization:'Bearer '+i.token,'X-Customli-Location':i.locationId}});
  let releasePreflight,stopped=false, replacementStarted=false;
  const preflightGate=new Promise(resolve=>{releasePreflight=resolve});
  const callbacks={stopOld:async()=>{stopped=true;return false},startNew:async()=>{replacementStarted=true;return a2.api},verifyReady:async()=>true};
  await assert.rejects(bounded.handoff('a',{...callbacks,preflight:()=>preflightGate}),/preflight deadline/);
  releasePreflight(true);
  assert.equal(bounded.state('a').phase,'active');assert.equal(stopped,false);
  assert.equal((await scoped('a',a.i,'/shift')).status,200);
  const before=snapshot(a2), drainCommand=command(pa,sa), bytes=JSON.stringify(drainCommand);
  let stalled;const finished=new Promise((resolve,reject)=>{stalled=http.request(base+'/tenant/a/orders',{method:'POST',headers:{Authorization:'Bearer '+a.i.token,'X-Customli-Location':a.i.locationId,'Content-Type':'application/json','Content-Length':Buffer.byteLength(bytes)}},res=>{let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,data:JSON.parse(raw)}));});stalled.on('error',reject);stalled.write(bytes.slice(0,-1));});
  await until(()=>bounded.state('a').active===1,'stalled body not admitted');
  await assert.rejects(bounded.handoff('a',{...callbacks,preflight:async()=>true}),/drain deadline/);
  assert.equal(bounded.state('a').phase,'held');assert.equal(stopped,false);assert.equal(replacementStarted,false);assert.deepEqual(snapshot(a2),before);
  assert.equal((await scoped('a',a.i,'/shift')).status,503);assert.equal((await scoped('b',b.i,'/shift')).status,200);
  stalled.end(bytes.slice(-1));ok(await finished,201);
  assert.equal(snapshot(a2).orders.length,before.orders.length+1);assert.equal(bounded.state('a').phase,'held');
  await assert.rejects(bounded.handoff('a',{...callbacks,preflight:async()=>true}),/not available/);
  assert.equal(stopped,false);assert.equal(replacementStarted,false);
  console.log('PASS preflight deadline restores old admission; drain deadline holds only affected tenant, no lifecycle calls, already-admitted payment completes exactly once');
 }finally{boundedServer.closeAllConnections();await new Promise(r=>boundedServer.close(r));}
}finally{await Promise.all(children.map(stop));if(routerServer){routerServer.closeAllConnections();await new Promise(r=>routerServer.close(r));}if(timeoutServer){timeoutServer.closeAllConnections();await new Promise(r=>timeoutServer.close(r));}await new Promise(r=>auth.close(r));rmSync(root,{recursive:true,force:true})}
