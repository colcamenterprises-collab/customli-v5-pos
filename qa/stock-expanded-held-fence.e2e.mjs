import assert from 'node:assert/strict';
import http from 'node:http';import net from 'node:net';
import {spawn} from 'node:child_process';import {once} from 'node:events';
import {mkdtempSync,rmSync,existsSync,mkdirSync,readFileSync,writeFileSync,statSync,chmodSync,realpathSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import {randomUUID,createHash} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {schemaFingerprint} from '../gateway/durable-writer-fence.mjs';
import {createOneWriterAdmission} from '../gateway/one-writer-admission.mjs';
import {requireFixtureWriterProof} from '../gateway/protected-test-preflight.mjs';
const old=process.env.QA_OLD_RUNTIME,newRuntime=process.env.QA_NEW_RUNTIME;
assert(old&&newRuntime);const root=mkdtempSync(path.join(tmpdir(),'v5-protected-test-fixture-')),children=[],candidate='a'.repeat(40);
const ids=['A','B','P'].map(label=>({label,id:randomUUID(),tenantId:randomUUID(),locationId:randomUUID(),token:randomUUID()+randomUUID()}));
const secret=randomUUID(),auth=http.createServer(async(req,res)=>{let raw='';for await(const c of req)raw+=c;let b={};try{b=JSON.parse(raw)}catch{}const i=ids.find(x=>x.token===b.token);const good=i&&req.url==='/introspect'&&req.headers['x-platform-auth-secret']===secret;res.writeHead(good?200:401,{'Content-Type':'application/json'});res.end(JSON.stringify(good?{id:i.id,email:i.label+'@qa.example.test',displayName:i.label,memberships:[{tenantId:i.tenantId,role:'Owner'}],locations:[{id:i.locationId,tenantId:i.tenantId}]}:{}))});
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));await listen(auth);const authUrl='http://127.0.0.1:'+auth.address().port+'/introspect';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const until=async(fn,label)=>{for(let i=0;i<150;i++){if(fn())return;await sleep(100)}throw Error(label)};
const source=path.join(root,'fixture-kds.sqlite'),kd=new DatabaseSync(source);
kd.exec('CREATE TABLE events(seq INTEGER PRIMARY KEY,id TEXT,tenant_id TEXT,order_id TEXT,event_type TEXT,actor_id TEXT,device_id TEXT,occurred_at TEXT,data TEXT); CREATE TABLE orders(id TEXT PRIMARY KEY,source_order_id TEXT); CREATE TABLE components(id TEXT PRIMARY KEY,order_id TEXT,source_component_id TEXT,completed_qty INTEGER,quantity INTEGER,packed_qty INTEGER)');
const kdsCfg=i=>({V5_PRINT_KDS_DB:source,V5_PRINT_KDS_TENANT:i.tenantId});
function cursor(x){const d=new DatabaseSync(path.join(x.dir,'pos.sqlite'),{readOnly:true});try{return d.prepare('SELECT seq FROM print_kds_cursor WHERE location_id=?').get(d.prepare('SELECT id FROM print_location').get().id)?.seq}catch{return undefined}finally{d.close()}}
function event(i,orderId,seq){kd.prepare('INSERT INTO orders VALUES(?,?)').run('kds-'+seq,orderId);kd.prepare('INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?)').run(seq,'event-'+seq,i.tenantId,'kds-'+seq,'READY','fixture-actor','fixture-device','2026-01-01T00:00:00Z','{}')}
const config=i=>({V5_DATA_DIR:path.join(root,i.label),PLATFORM_TENANT_ID:i.tenantId,PLATFORM_LOCATION_ID:i.locationId});
async function launch(runtime,i,extra={},ready=true){
 const probe=net.createServer();await listen(probe);const port=probe.address().port;await new Promise(r=>probe.close(r));
 const env={PATH:process.env.PATH,HOME:root,PORT:String(port),...config(i),V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:authUrl,PLATFORM_AUTH_SERVICE_SECRET:secret,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1',...extra};
 if(!existsSync(env.V5_DATA_DIR))mkdirSync(env.V5_DATA_DIR,{mode:0o700});
 const child=spawn(process.execPath,['server.mjs'],{cwd:runtime,env,stdio:['ignore','pipe','pipe']});
 const x={child,i,dir:env.V5_DATA_DIR,api:'http://127.0.0.1:'+port+'/v5-test/api',log:''};children.push(x);child.stderr.on('data',d=>x.log+=d);child.stdout.on('data',d=>x.log+=d);
 if(!ready){const [code]=await once(child,'exit');assert.notEqual(code,0);return x}
 for(let n=0;n<300;n++){if(child.exitCode!==null||child.signalCode!==null)throw Error(x.log);try{const r=await fetch(x.api+'/readyz',{signal:AbortSignal.timeout(1000)});if(r.ok)return x;}catch{}await sleep(50)}
 throw Error('Runtime readiness timed out '+x.log);
}
async function stop(s){if(s.child.exitCode===null&&s.child.signalCode===null){const exited=once(s.child,'exit');s.child.kill('SIGTERM');await exited}}
async function req(s,route,method='GET',body,i=s.i){const r=await fetch(s.api+route,{method,headers:{Authorization:'Bearer '+i.token,'X-Customli-Location':i.locationId,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json(),retryAfter:r.headers.get('Retry-After')}}
const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data};
function snap(x){const db=new DatabaseSync(path.join(x.dir,'pos.sqlite'),{readOnly:true});try{return {schema:schemaFingerprint(path.join(x.dir,'pos.sqlite')),orders:db.prepare('SELECT id,shift_id,total,receipt_number FROM orders ORDER BY id').all(),outbox:db.prepare('SELECT * FROM kitchen_outbox ORDER BY rowid').all(),shifts:db.prepare('SELECT id,closed_at FROM shifts ORDER BY id').all(),integrity:db.prepare('PRAGMA integrity_check').get().integrity_check}}finally{db.close()}}
const fenced=(credential)=>({V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(credential.epoch),V5_WRITER_TOKEN:credential.token,V5_WRITER_CANDIDATE:candidate,V5_DEMO_SEED:'0'});

// NON-AUTHORIZING root-owned synthetic registry in a disposable workspace only.
// Lexical test-only registry/evidence discriminator relocation is confined to disposable source; production never accepts synthetic evidence.
assert.equal(process.getuid(),0,'Root-owned synthetic evidence fixture needs isolated root test environment');
const sandbox=path.join(root,'isolated-root-evidence');mkdirSync(sandbox,{mode:0o700});const evidenceDir=path.join(sandbox,'stock-expand-v1-evidence');mkdirSync(evidenceDir,{mode:0o700});
const registryFile=path.join(sandbox,'stock-expand-v1-approvals.json');
function relocate(src,from,to){assert.equal(src.split(from).length,2,'exact single source relocation');return src.replace(from,to)}
let mod=readFileSync(new URL('../gateway/stock-expand-v1.mjs',import.meta.url),'utf8');
mod=relocate(mod,"'/etc/customli-v5-release/stock-expand-v1-approvals.json'",JSON.stringify(registryFile));
// The deployed source rejects testOnly evidence; this isolated fixture deliberately requires it.
mod=relocate(mod,'e.testOnly!==false','e.testOnly!==true');
for(const name of ['schema-fingerprint.mjs','daily-form-visibility.mjs','native-purchasing-shortlist.mjs'])mod=relocate(mod,"'../"+name+"'",JSON.stringify(pathToFileURL(path.join(newRuntime,name)).href));
const modulePath=path.join(sandbox,'stock-expand-v1.mjs');writeFileSync(modulePath,mod,{mode:0o600});
let fenceSource=readFileSync(new URL('../gateway/durable-writer-fence.mjs',import.meta.url),'utf8');
for(const name of ['schema-fingerprint.mjs','daily-close-owner.mjs'])fenceSource=relocate(fenceSource,"'../"+name+"'",JSON.stringify(pathToFileURL(path.join(newRuntime,name)).href));
const fencePath=path.join(sandbox,'durable-writer-fence.mjs');writeFileSync(fencePath,fenceSource,{mode:0o600});
writeFileSync(path.join(sandbox,'protected-test-preflight.mjs'),readFileSync(new URL('../gateway/protected-test-preflight.mjs',import.meta.url),'utf8'),{mode:0o600});
const {openWriterFence,identity}=await import(pathToFileURL(fencePath).href);
const {STOCK_EXPAND_V1:spec}=await import(pathToFileURL(modulePath).href);
let approvalEntries=[];
function writeEvidence(e){const raw=JSON.stringify(e);const digest=createHash('sha256').update(raw).digest('hex'),file=path.join(evidenceDir,digest+'.json');writeFileSync(file,raw,{mode:0o600});return {digest,file,raw}}
function actorFence(x){const database=path.join(x.dir,'pos.sqlite'),metadata=database+'.writer-fence.sqlite';const params={root:x.dir,database,metadata,tenant:createHash('sha256').update(JSON.stringify([x.i.tenantId,x.i.locationId])).digest('hex').slice(0,40)};return {params,f:openWriterFence(params)}}
async function trackedOld(x,whileHeld=async()=>{},foreignActor=null,foreignTenant=null){
 const {params,f}=actorFence(x);f.acquire();chmodSync(params.database,0o600);
 const actor=identity(x.child.pid),port=Number(new URL(x.api).port);
 const request={tenantId:x.i.tenantId,location:x.i.locationId,actor,port,expectedCwd:old};
 if(foreignActor){assert.throws(()=>f.beginLegacyStockAdoptionV1({...request,actor:foreignActor}),/not proven|identity|mismatch/);assert.equal(f.snapshot().epoch,0);}
 if(foreignTenant){const db=new DatabaseSync(params.database),row=db.prepare('SELECT id FROM shifts LIMIT 1').get();db.prepare('UPDATE shifts SET tenant_id=? WHERE id=?').run(foreignTenant,row.id);db.close();assert.throws(()=>f.beginLegacyStockAdoptionV1(request),/Foreign tenant rows/);const restore=new DatabaseSync(params.database);restore.prepare('UPDATE shifts SET tenant_id=? WHERE id=?').run(x.i.tenantId,row.id);restore.close();assert.equal(f.snapshot().epoch,0);}
 const begin=f.beginLegacyStockAdoptionV1(request);assert.equal(begin.epoch,1);
 assert.equal(begin.actor.pid,x.child.pid);assert.equal(f.snapshot().phase,'draining');
 assert.throws(()=>f.beginLegacyStockAdoptionV1(request),/held phase|fresh/);
 assert.throws(()=>f.confirmStopped({epoch:1}),/exclusive exit proof/);
 assert.throws(()=>f.confirmLegacyStockAdoptionStoppedV1({epoch:1}),/actually exited/);
 assert.throws(()=>f.installStockExpansionV1({tenantId:x.i.tenantId,location:x.i.locationId}),/held phase/);
 // The old process is deliberately uninstrumented. Only the fixture's external
 // ingress/stop cooperation can stop it; no DB migration while it remains live.
 await whileHeld();
 await stop(x);
 const externalReader=new DatabaseSync(params.database,{readOnly:true});try{assert.throws(()=>f.confirmLegacyStockAdoptionStoppedV1({epoch:1}),/Quiescent/);assert.equal(f.snapshot().legacyAdoption.state,'recorded');}finally{externalReader.close();}
 f.confirmLegacyStockAdoptionStoppedV1({epoch:1});
 assert.equal(f.snapshot().legacyAdoption.state,'exited');
 assert.throws(()=>f.confirmLegacyStockAdoptionStoppedV1({epoch:1}),/draining phase/);
 assert.throws(()=>f.reserve({candidate:spec.old,expectedSchema:spec.before}),/completed protected stock expansion/);
 const st=statSync(params.database,{bigint:true}),snap=f.snapshot();
 const scope={tenant:x.i.tenantId,location:x.i.locationId,scopeKey:params.tenant,databaseId:String(st.dev)+':'+String(st.ino),epoch:snap.epoch,old:spec.old,candidate:spec.candidate,fallback:spec.fallback,before:spec.before,after:spec.after};
 return {f,params,scope,snapshot:snap};
}
function approve(t){
 const common={version:1,issuer:'customli-protected-release-controller-v1',scope:t.scope,observedAt:new Date().toISOString(),testOnly:true};
 const prot=writeEvidence({...common,kind:'protected-package',runId:1,jobId:1,conclusion:'success',exactPackageVerified:true,artifactSha256:'a'.repeat(64)});
 const route=writeEvidence({...common,kind:'route-fence',legacyIngressClosed:true,oldConfigurationWritersFenced:true,oldWorkerIngressFenced:true,newFeatureScopesDisabled:true,registryRevision:1});
 const exit=writeEvidence({...common,kind:'writer-exit',verifiedExited:true,actor:t.snapshot.actor});
 const fallbackProof=writeEvidence({...common,kind:'rollback',actualRuntimeVerified:true,fixedPathVerified:true,preservedHistory:true,noLostOrDuplicateOrders:true,compatibleFallback:spec.fallback,legacyConfigWritesDenied:true});
 approvalEntries.push({...t.scope,status:'approved',protectedEvidenceSha256:prot.digest,routeFenceEvidenceSha256:route.digest,writerExitEvidenceSha256:exit.digest,rollbackEvidenceSha256:fallbackProof.digest,oldConfigurationWritersFenced:true,oldWorkerIngressFenced:true,newFeatureScopesDisabled:true,approvalConsumed:false,expiresAt:new Date(Date.now()+120000).toISOString()});
 writeFileSync(registryFile,JSON.stringify({version:1,approvals:approvalEntries}),{mode:0o600});return {prot,route,exit,fallbackProof};
}
let tf,tb,crashed,routerServer;
try{
 const [a,b]=await Promise.all([launch(old,ids[0],kdsCfg(ids[0])),launch(old,ids[1],kdsCfg(ids[1]))]);
 const pa=ok(await req(a,'/products'),200)[0],pb=ok(await req(b,'/products'),200)[0];
 const sa=ok(await req(a,'/shift/open','POST',{openingCash:0}),201).shift,sb=ok(await req(b,'/shift/open','POST',{openingCash:0}),201).shift;
 const order=(p,shift,k=randomUUID())=>({idempotencyKey:k,expectedShiftId:shift.id,expectedTotalMinor:p.price,items:[{productId:p.id,quantity:1}],paymentMethod:'QR'});
 const original=order(pa,sa);const paid=ok(await req(a,'/orders','POST',original),201);ok(await req(b,'/orders','POST',order(pb,sb)),201);
 await until(()=>cursor(a)===0&&cursor(b)===0,'Legacy KDS cursor not initialized');
 const before=snap(a);assert.equal(before.schema,spec.before);
 const router=createOneWriterAdmission({a:a.api,b:b.api},{maxQueue:8,waitMs:7000});routerServer=http.createServer(router.handler);await listen(routerServer);
 const routeBase='http://127.0.0.1:'+routerServer.address().port;
 async function through(key,i,route,method='GET',body){const r=await fetch(routeBase+'/tenant/'+key+route,{method,headers:{Authorization:'Bearer '+i.token,'X-Customli-Location':i.locationId,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()};}
 let a2;
 await router.handoff('a',{
  preflight:async()=>true, // Separate exact package/schema proof is tested below.
  stopOld:async()=>{
   tf=await trackedOld(a,async()=>{assert.equal((await through('a',a.i,'/shift')).status,503);ok(await through('b',b.i,'/orders','POST',order(pb,sb)),201);assert.equal(ok(await through('b',b.i,'/shift'),200).shift.id,sb.id);},identity(b.child.pid),b.i.tenantId);
   return true;
  },
  startNew:async()=>{
 console.log('PASS actual uninstrumented fcdd writer adopted once, live exit and generic bypass refused; B trades while A held');
 assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId}));assert.equal(tf.f.snapshot().stockExpansion,undefined);assert.deepEqual(snap(a),before);
 const proof=approve(tf);writeFileSync(proof.prot.file,'tampered',{mode:0o600});
 assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId}),/digest mismatch/);assert.equal(tf.f.snapshot().stockExpansion,undefined);assert.deepEqual(snap(a),before);
 writeFileSync(proof.prot.file,proof.prot.raw,{mode:0o600});assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:'wrong'}),/scope key/);
 let foreign=new DatabaseSync(tf.params.database);foreign.prepare('UPDATE shifts SET tenant_id=? WHERE id=?').run(b.i.tenantId,sa.id);foreign.close();assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId}),/Foreign tenant rows/);assert.equal(tf.f.snapshot().stockExpansion,undefined);foreign=new DatabaseSync(tf.params.database);foreign.prepare('UPDATE shifts SET tenant_id=? WHERE id=?').run(a.i.tenantId,sa.id);foreign.close();
 assert.deepEqual(snap(a),before);
 const foreignLocation=new DatabaseSync(tf.params.database);foreignLocation.prepare('INSERT INTO stock_settings(tenant_id,location_id,updated_at) VALUES(?,?,?)').run(a.i.tenantId,'synthetic-foreign-location',new Date().toISOString());foreignLocation.close();assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId}),/Foreign location rows/);const removeLocation=new DatabaseSync(tf.params.database);removeLocation.prepare('DELETE FROM stock_settings WHERE tenant_id=? AND location_id=?').run(a.i.tenantId,'synthetic-foreign-location');removeLocation.close();
 const localDb=new DatabaseSync(tf.params.database);const printId=localDb.prepare('SELECT id FROM print_location').get().id;localDb.prepare('UPDATE print_location SET id=?').run('foreign-local-print');localDb.close();assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId}),/Foreign local print location rows/);const restorePrint=new DatabaseSync(tf.params.database);restorePrint.prepare('UPDATE print_location SET id=?').run(printId);restorePrint.close();assert.equal(tf.f.snapshot().stockExpansion,undefined);assert.deepEqual(snap(a),before);
 const applied=tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId});assert.equal(applied.after,spec.after);
 assert.equal(tf.f.snapshot().stockExpansion.state,'complete');assert.deepEqual({...snap(a),schema:before.schema},before);
 assert.throws(()=>tf.f.installStockExpansionV1({tenantId:a.i.tenantId,location:a.i.locationId}),/consumed/);
 assert.throws(()=>tf.f.reserve({candidate:spec.old,expectedSchema:spec.after}),/compatible fallback/);
 const cred=tf.f.reserve({candidate:spec.fallback,expectedSchema:spec.after});
 a2=await launch(newRuntime,ids[0],{V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(cred.epoch),V5_WRITER_TOKEN:cred.token,V5_WRITER_CANDIDATE:spec.fallback,V5_DEMO_SEED:'0',...kdsCfg(ids[0])});
 assert.equal((await req(a2,'/shift')).status,503);
 const exe=realpathSync(process.execPath);requireFixtureWriterProof({root:a2.dir,databasePath:'pos.sqlite',port:Number(new URL(a2.api).port),actor:identity(a2.child.pid),serviceUid:process.getuid(),serviceGid:process.getgid(),expectedNode:exe,expectedNodeSha256:createHash('sha256').update(readFileSync(exe)).digest('hex'),expectedCwd:newRuntime});tf.f.activate(cred);
   return a2.api;
  },
  verifyReady:async target=>{const response=await fetch(target+'/readyz');return response.ok&&(await response.json()).ready===true;}
 });
 assert.equal(router.state('a').phase,'active');assert.equal(ok(await through('a',a.i,'/shift'),200).shift.id,sa.id);
 assert.equal(ok(await through('a',a.i,'/orders','POST',original),200).id,paid.id);const fresh=order(pa,sa),newPaid=ok(await through('a',a.i,'/orders','POST',fresh),201);assert.equal(ok(await through('a',a.i,'/orders','POST',fresh),200).id,newPaid.id);
 assert.equal(snap(a2).orders.length,2);assert.equal(snap(a2).outbox.length,2);assert.deepEqual(snap(a2).shifts,before.shifts);
 ok(await req(b,'/orders','POST',order(pb,sb)),201);assert.equal(snap(b).orders.length,3);assert.equal(ok(await req(b,'/shift'),200).shift.id,sb.id);
 console.log('PASS integrated actual held fence consumes root evidence once, exact descriptor, no duplicate financial state; compatible fallback and unrelated B trade');
 // Separate test-only fault injection after durable prepared metadata commit, before SQLite write.
 const bBefore=snap(b);tb=await trackedOld(b);approve(tb);
 const crashPath=path.join(sandbox,'durable-crash.mjs');const crashSrc=relocate(fenceSource,'   return tx(s=>{\n    quiescent(s);\n    if(s.stockExpansion?.state', '   throw Error("QA injected crash after durable prepared intent");\n   return tx(s=>{\n    quiescent(s);\n    if(s.stockExpansion?.state');
 writeFileSync(crashPath,crashSrc,{mode:0o600});const crashModule=await import(pathToFileURL(crashPath).href);crashed=crashModule.openWriterFence(tb.params);
 assert.throws(()=>crashed.installStockExpansionV1({tenantId:b.i.tenantId,location:b.i.locationId}),/QA injected crash/);
 assert.equal(tb.f.snapshot().stockExpansion.state,'prepared');assert.deepEqual(snap(b),bBefore);
 assert.throws(()=>tb.f.installStockExpansionV1({tenantId:b.i.tenantId,location:b.i.locationId}),/consumed or recovery held/);
 assert.throws(()=>tb.f.reserve({candidate:spec.fallback,expectedSchema:spec.before}),/recovery required/);
 console.log('PASS prepared intent survives injected interruption, migration and writer activation held; no rerun or data mutation');
}finally{await Promise.all(children.map(stop));crashed?.close();tf?.f.close();tb?.f.close();kd.close();if(routerServer){routerServer.closeAllConnections();await new Promise(r=>routerServer.close(r));}await new Promise(r=>auth.close(r));rmSync(root,{recursive:true,force:true})}
