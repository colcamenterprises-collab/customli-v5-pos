// NON-AUTHORIZING test: exact additive compatibility and strict fenced handoff.
import {installFixedStockExpansionV1,validateStockExpandApproval,readStockExpandApproval,STOCK_EXPAND_V1} from '../gateway/stock-expand-v1.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';import net from 'node:net';
import {spawn} from 'node:child_process';import {once} from 'node:events';
import {mkdtempSync,rmSync,existsSync,mkdirSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';import {DatabaseSync} from 'node:sqlite';
import {openWriterFence,schemaFingerprint} from '../gateway/durable-writer-fence.mjs';
import {writerFenceConfig,sealRuntimeSchema} from '../runtime-writer-admission.mjs';
const old=process.env.QA_OLD_RUNTIME,newRuntime=process.env.QA_NEW_RUNTIME;
assert(old&&newRuntime);const root=mkdtempSync(path.join(tmpdir(),'v5-fenced-runtime-')),children=[],candidate='a'.repeat(40);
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
let f;
try{
 const sealed=new DatabaseSync(':memory:');sealed.exec('CREATE TABLE preservation(id INTEGER)');sealRuntimeSchema(sealed);for(const sql of ['CREATE TABLE forbidden(id INTEGER)','ALTER TABLE preservation ADD COLUMN bad TEXT','DROP TABLE preservation','PRAGMA writable_schema=ON',"ATTACH DATABASE \'\:memory:\' AS other"])assert.throws(()=>sealed.exec(sql),/not authorized|authorization denied/i);sealed.exec('INSERT INTO preservation VALUES(1)');assert.equal(sealed.prepare('SELECT id FROM preservation').get().id,1);sealed.close();console.log('PASS SQLite authorizer blocks DDL, attachment and writable_schema but allows normal records');
 const [a,b,p]=await Promise.all([launch(old,ids[0],kdsCfg(ids[0])),launch(old,ids[1]),launch(newRuntime,ids[2],kdsCfg(ids[2]))]);
 const product=ok(await req(a,'/products'),200)[0],pb=ok(await req(b,'/products'),200)[0];
 const shift=ok(await req(a,'/shift/open','POST',{openingCash:0}),201).shift,sb=ok(await req(b,'/shift/open','POST',{openingCash:0}),201).shift;
 const order=(product,shift,k=randomUUID())=>({idempotencyKey:k,expectedShiftId:shift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
 const original=order(product,shift);const receipt=ok(await req(a,'/orders','POST',original),201);ok(await req(b,'/orders','POST',order(pb,sb)),201);
 ok(await req(p,'/products'),200);await until(()=>cursor(a)===0&&cursor(p)===0,'Default workers initialize exact cursor');let before=snap(a);const preflight=snap(p);// This is an isolated, non-authorizing QA expansion, never a live migration.
 const cat=(s)=>{const db=new DatabaseSync(path.join(s.dir,'pos.sqlite'),{readOnly:true});try{return db.prepare('SELECT * FROM purchasing_categories ORDER BY id').all()}finally{db.close()}};
 assert(cat(a).length>0,'Legacy fresh tenant seeds default categories');assert.equal(cat(p).length,0,'New fresh tenant must have no defaults');
 const held={phase:'held',reason:'tracked writer exited; explicit reserve required',epoch:1,token:null,actor:{pid:1},owner:{pid:2}};
 const request={tenant:a.i.tenantId,location:a.i.locationId,databaseId:'1:2',scopeKey:'a'.repeat(40),epoch:1,...STOCK_EXPAND_V1};
 const approved={...request,status:'approved',protectedEvidenceSha256:'1'.repeat(64),routeFenceEvidenceSha256:'2'.repeat(64),writerExitEvidenceSha256:'3'.repeat(64),rollbackEvidenceSha256:'4'.repeat(64),oldConfigurationWritersFenced:true,oldWorkerIngressFenced:true,newFeatureScopesDisabled:true,approvalConsumed:false,expiresAt:'2099-01-01T00:00:00Z'};
 const registry={version:1,approvals:[approved]};assert.equal(validateStockExpandApproval(registry,request,held).plan,STOCK_EXPAND_V1.id);
 for(const alter of [{oldConfigurationWritersFenced:false},{oldWorkerIngressFenced:false},{newFeatureScopesDisabled:false},{approvalConsumed:true},{fallback:STOCK_EXPAND_V1.old},{protectedEvidenceSha256:'fake'},{expiresAt:'2000-01-01T00:00:00Z'}])assert.throws(()=>validateStockExpandApproval({version:1,approvals:[{...approved,...alter}]},request,held));
 assert.throws(()=>validateStockExpandApproval({version:1,approvals:[]},request,held));assert.throws(()=>validateStockExpandApproval(registry,{...request,tenant:b.i.tenantId},held));assert.throws(()=>validateStockExpandApproval(registry,request,{...held,phase:'active'}));assert.throws(()=>validateStockExpandApproval(registry,{...request,tenant:undefined},held));assert.throws(()=>readStockExpandApproval(request,held),/Current supervisor identity/);console.log('PASS isolated scope denial cases; no real registry installed');
 const oldProjection=before;const oldCats=cat(a);
 const expando=new DatabaseSync(path.join(a.dir,'pos.sqlite'));
 try{const outcome=installFixedStockExpansionV1(expando);assert.equal(outcome.after,STOCK_EXPAND_V1.after);assert.throws(()=>installFixedStockExpansionV1(expando),/before-schema/);}finally{expando.close()}
 const expanded=snap(a);assert.deepEqual({...expanded,schema:oldProjection.schema},oldProjection,'expand preserves exact prior ledger, shift, outbox');
 assert.deepEqual(cat(a).map(({tenant_id,...entry})=>entry).map(JSON.stringify),oldCats.map(JSON.stringify),'old category IDs and data unchanged');
 assert.equal(expanded.schema,preflight.schema,'exact candidate schema after additive expand');
 assert.equal(ok(await req(a,'/orders','POST',original),200).id,receipt.id,'old legacy replay after expand');assert.deepEqual(snap(a),expanded,'replay did not duplicate');assert.equal(ok(await req(b,'/shift'),200).shift.id,sb.id);
 const oldCat=ok(await req(a,'/purchasing/categories','POST',{name:'Synthetic legacy category'}),200).record;
 assert.equal(oldCat.tenant_id,null,'Legacy category write does not set tenant');
 const newCat=ok(await req(p,'/purchasing/categories','POST',{name:'Synthetic V5 category'}),200).record;assert.equal(newCat.tenant_id,p.i.tenantId,'New category write is scoped');
 assert.deepEqual(snap(a),expanded,'category operations cannot change financial records');
 before=expanded;
 console.log('PASS isolated exact schema expansion; legacy category semantics require guard; new tenant default-free and scoped; old replay exact, independent B ongoing');assert.equal(preflight.schema,before.schema,'Candidate default startup schema must match');await stop(p);
 const missing=await launch(newRuntime,ids[2],fenced({epoch:1,token:randomUUID()}),false);assert.match(missing.log,/No existing writer reservation/);assert.equal(existsSync(path.join(p.dir,'pos.sqlite.writer-fence.sqlite')),false);
 // Legacy process is explicitly stopped and verified before creating new admission; it never enforced the fence.
 await stop(a);assert(a.child.exitCode!==null||a.child.signalCode!==null);
 // Disposable prior submitted form fixture seeded while no writer is active.
 // Do not install the explicit owner audit migration: strict fenced requests must
 // fail closed and must not create schema or modify form/stock/audit/history.
 const closedId=randomUUID(),reconId=randomUUID(),revision='2026-01-01T03:00:00Z';
 const seed=new DatabaseSync(path.join(a.dir,'pos.sqlite'));
 seed.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash,tenant_id) VALUES(?,?,?,?,?,?)').run(closedId,'2026-01-01T00:00:00Z',revision,0,0,a.i.tenantId);
 seed.prepare("INSERT INTO shift_reconciliations(id,tenant_id,location_id,shift_id,status,actor_id,payload_json,created_at,updated_at,submitted_at) VALUES(?,?,?,?,'submitted',?,?,?,?,?)").run(reconId,a.i.tenantId,a.i.locationId,closedId,a.i.id,JSON.stringify({bankMinor:100,sources:{cash:{minor:100,count:1}}}),revision,revision,revision);
 seed.close();before=snap(a);
 const ownerState=()=>{const d=new DatabaseSync(path.join(a.dir,'pos.sqlite'),{readOnly:true});try{return {guards:d.prepare("SELECT name,sql FROM sqlite_master WHERE name LIKE 'daily_close_owner_audit_%' ORDER BY name").all(),records:d.prepare("SELECT * FROM shift_reconciliations WHERE id=?").all(reconId),audit:d.prepare("SELECT * FROM shift_reconciliation_audit WHERE reconciliation_id=?").all(reconId),archives:d.prepare("SELECT * FROM daily_close_archives WHERE shift_id=?").all(closedId)}}finally{d.close()}};
 const priorOwner=ownerState();assert.equal(priorOwner.guards.length,0);
 const c=writerFenceConfig(config(ids[0]));f=openWriterFence(c);f.acquire();
 assert.throws(()=>f.reserve({candidate,expectedSchema:'0'.repeat(64)}),/schema incompatible/);
 const cred=f.reserve({candidate,expectedSchema:preflight.schema});
 const wrong=await launch(newRuntime,ids[0],fenced({...cred,token:randomUUID()}),false);assert.match(wrong.log,/Invalid or already claimed writer admission/);assert.deepEqual(snap(a),before);assert.equal(f.snapshot().actor,null);
 const forbidden=await launch(newRuntime,ids[0],{...fenced(cred),V5_INTELLIGENCE_AUTO_BRIEFING:'1'},false);assert.match(forbidden.log,/asynchronous intelligence worker/);assert.equal(f.snapshot().actor,null);
 const a2=await launch(newRuntime,ids[0],{...fenced(cred),...kdsCfg(ids[0])});
 assert.equal(f.snapshot().phase,'ready');assert.equal(f.snapshot().actor.pid,a2.child.pid);
 assert.deepEqual(snap(a2),before,'No schema or data write during fenced startup');
 assert.equal((await req(a2,'/shift')).status,503);assert.equal((await req(a2,'/orders','POST',original)).status,503);assert.deepEqual(snap(a2),before);
 const duplicate=await launch(newRuntime,ids[0],fenced(cred),false);assert.match(duplicate.log,/Expected starting phase/);
 event(ids[0],receipt.id,1);await sleep(2300);assert.equal(cursor(a2),0,'ready-only worker must not consume');f.activate(cred);assert.equal(f.canAdmit(cred),true);await until(()=>cursor(a2)===1,'Active worker failed to consume KDS fixture');
 assert.equal(ok(await req(a2,'/shift'),200).shift.id,shift.id);
 const deniedOwner=await req(a2,'/shift-reconciliation/'+closedId+'/manage','PATCH',{expectedUpdatedAt:revision,reason:'Fixture owner review',bankMinor:80});
 assert.equal(deniedOwner.status,503,JSON.stringify(deniedOwner));assert.match(deniedOwner.data.message,/audit protection is unavailable/i);
 const deniedArchive=await req(a2,'/shift-reconciliation/'+closedId+'/manage/archive','POST',{expectedUpdatedAt:revision,reason:'Fixture owner archive'});
 assert.equal(deniedArchive.status,503,JSON.stringify(deniedArchive));assert.match(deniedArchive.data.message,/audit protection is unavailable/i);
 assert.deepEqual(ownerState(),priorOwner);assert.equal(snap(a2).schema,before.schema);
 console.log('PASS strict fenced owner correction/archive without explicit guard migration returns 503; no lazy schema, audit, archive or form mutation');
 assert.equal(ok(await req(a2,'/orders','POST',original),200).id,receipt.id);
 const newOrder=order(product,shift);const receipt2=ok(await req(a2,'/orders','POST',newOrder),201);
 assert.notEqual(receipt.id,receipt2.id);assert.equal(snap(a2).orders.length,2);assert.equal(snap(a2).outbox.length,2);assert.equal(snap(a2).schema,before.schema);
 assert.equal((await req(a2,'/shift','GET',undefined,ids[1])).status,401);
 ok(await req(b,'/orders','POST',order(pb,sb)),201);
 f.beginDrain(cred);event(ids[0],receipt2.id,2);await sleep(2300);assert.equal(cursor(a2),1,'Draining worker must not consume');let denied=await req(a2,'/orders','POST',order(product,shift));assert.equal(denied.status,503);assert.equal(denied.retryAfter,'1');
 assert.throws(()=>f.confirmStopped(cred),/exit not verified/);assert.equal(snap(a2).orders.length,2);
 await stop(a2);f.confirmStopped(cred);const cred2=f.reserve({candidate,expectedSchema:preflight.schema});assert.equal(cred2.epoch,cred.epoch+1);
 const late=await launch(newRuntime,ids[0],fenced(cred),false);assert.match(late.log,/Invalid or already claimed writer admission/);
 const a3=await launch(newRuntime,ids[0],{...fenced(cred2),...kdsCfg(ids[0])});assert.equal((await req(a3,'/shift')).status,503);f.activate(cred2);await until(()=>cursor(a3)===2,'New worker failed to resume durable KDS cursor');
 assert.equal(ok(await req(a3,'/orders','POST',newOrder),200).id,receipt2.id);
 const receipt3=ok(await req(a3,'/orders','POST',order(product,shift)),201);assert.notEqual(receipt3.id,receipt2.id);
 const final=snap(a3);assert.equal(final.orders.length,3);assert.equal(final.outbox.length,3);assert.equal(final.integrity,'ok');assert.equal(final.schema,before.schema);assert.deepEqual(final.shifts,before.shifts);assert.deepEqual(ownerState(),priorOwner);
 const report=ok(await req(a3,'/reports?type=transactions&shiftId='+shift.id),200).data;assert.deepEqual(report.map(r=>r.id).sort(),final.orders.map(r=>r.id).sort());assert.equal(ok(await req(b,'/shift'),200).shift.id,sb.id);assert.equal(snap(b).orders.length,2);
 console.log('PASS actual legacy→fenced→fenced V5 startup with active shifts, exact candidate schema, no startup data mutation, invalid reservation/duplicate/async-worker denied, ready-only admission, stop-before-start, one idempotent replay/new order, exact outbox/report, fenced real KDS cursor continuation and tenant isolation');
}finally{await Promise.all(children.map(stop));f?.close();kd.close();await new Promise(r=>auth.close(r));rmSync(root,{recursive:true,force:true})}
