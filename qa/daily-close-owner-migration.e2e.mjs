import assert from 'node:assert/strict';
import http from 'node:http';import net from 'node:net';import {spawn} from 'node:child_process';import {once} from 'node:events';
import {mkdtempSync,rmSync,mkdirSync,existsSync} from 'node:fs';import {tmpdir} from 'node:os';import path from 'node:path';import {randomUUID} from 'node:crypto';import {DatabaseSync,backup} from 'node:sqlite';
import {openWriterFence,schemaFingerprint} from '../gateway/durable-writer-fence.mjs';
import {writerFenceConfig} from '../runtime-writer-admission.mjs';
import {installDailyCloseOwnerAuditGuards} from '../daily-close-owner.mjs';
const old=process.env.QA_OLD_RUNTIME,newRuntime=process.env.QA_NEW_RUNTIME;assert(old&&newRuntime);
const root=mkdtempSync(path.join(tmpdir(),'v5-owner-migration-')),children=[],oldPin='a'.repeat(40),newPin='b'.repeat(40),prefix='/v5-test/api';
const ids=['source','other'].map(label=>({label,id:randomUUID(),tenantId:randomUUID(),locationId:randomUUID(),token:randomUUID()+randomUUID()}));
const [ia,ib]=ids,copy={...ia,label:'copy'},secret=randomUUID(),auth=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;let b={};try{b=JSON.parse(raw)}catch{}const i=ids.find(x=>x.token===b.token);const good=i&&req.url==='/introspect'&&req.headers['x-platform-auth-secret']===secret;res.writeHead(good?200:401,{'Content-Type':'application/json'});res.end(JSON.stringify(good?{id:i.id,email:i.label+'@fixture.example.test',displayName:i.label,memberships:[{tenantId:i.tenantId,role:'Owner'}],locations:[{id:i.locationId,tenantId:i.tenantId}]}:{}))});
const listen=s=>new Promise(r=>s.listen(0,'127.0.0.1',r));await listen(auth);const url='http://127.0.0.1:'+auth.address().port+'/introspect';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const until=async(fn,label)=>{for(let i=0;i<300;i++){if(await fn())return;await sleep(30)}throw Error(label)};
const config=i=>({V5_DATA_DIR:path.join(root,i.label),PLATFORM_TENANT_ID:i.tenantId,PLATFORM_LOCATION_ID:i.locationId});
async function launch(runtime,i,extra={}){
 const probe=net.createServer();await listen(probe);const port=probe.address().port;await new Promise(r=>probe.close(r));
 const env={PATH:process.env.PATH,HOME:root,PORT:String(port),...config(i),V5_API_PREFIX:prefix,V5_DEMO_SEED:'0',PLATFORM_AUTH_INTROSPECT_URL:url,PLATFORM_AUTH_SERVICE_SECRET:secret,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:'',V5_INTELLIGENCE_AUTO_BRIEFING:'0',V5_GRACEFUL_DRAIN:'1',...extra};
 if(!existsSync(env.V5_DATA_DIR))mkdirSync(env.V5_DATA_DIR,{mode:0o700});const child=spawn(process.execPath,['server.mjs'],{cwd:runtime,env,stdio:['ignore','pipe','pipe']});const x={child,i,dir:env.V5_DATA_DIR,api:'http://127.0.0.1:'+port+prefix,log:''};children.push(x);child.stdout.on('data',d=>x.log+=d);child.stderr.on('data',d=>x.log+=d);
 await until(async()=>{if(child.exitCode!==null||child.signalCode!==null)throw Error(x.log);try{return (await fetch(x.api+'/readyz',{signal:AbortSignal.timeout(1000)})).ok}catch{return false}},'Runtime readiness failed '+x.log);return x;
}
async function stop(s){if(s.child.exitCode===null&&s.child.signalCode===null){const e=once(s.child,'exit');s.child.kill('SIGTERM');await e;}}
async function req(s,route,method='GET',body){const r=await fetch(s.api+route,{method,headers:{Authorization:'Bearer '+s.i.token,'X-Customli-Location':s.i.locationId,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,data:await r.json()}}
const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data};
const command=(p,s,k=randomUUID())=>({idempotencyKey:k,expectedShiftId:s.id,expectedTotalMinor:p.price,items:[{productId:p.id,quantity:1}],paymentMethod:'QR'});
const fenceEnv=(cred,pin)=>({V5_WRITER_FENCE:'1',V5_WRITER_EPOCH:String(cred.epoch),V5_WRITER_TOKEN:cred.token,V5_WRITER_CANDIDATE:pin,V5_DEMO_SEED:'0'});
const business=i=>path.join(config(i).V5_DATA_DIR,'pos.sqlite');
const openRead=file=>new DatabaseSync(file,{readOnly:true});
function snapshot(file){const d=openRead(file);try{return {schema:schemaFingerprint(file),orders:d.prepare('SELECT * FROM orders ORDER BY id').all(),items:d.prepare('SELECT * FROM order_items ORDER BY id').all(),shifts:d.prepare('SELECT * FROM shifts ORDER BY id').all(),outbox:d.prepare('SELECT * FROM kitchen_outbox ORDER BY rowid').all(),forms:d.prepare('SELECT * FROM shift_reconciliations ORDER BY id').all(),audit:d.prepare('SELECT * FROM shift_reconciliation_audit ORDER BY id').all(),archives:d.prepare('SELECT * FROM daily_close_archives ORDER BY shift_id').all(),guards:d.prepare("SELECT name,sql FROM sqlite_master WHERE name LIKE 'daily_close_owner_audit_%' ORDER BY name").all(),integrity:d.prepare('PRAGMA integrity_check').get().integrity_check}}finally{d.close()}}
const withoutSchema=s=>{const {schema,guards,...rows}=s;return rows};
async function clone(source,destination){const d=openRead(source);try{await backup(d,destination)}finally{d.close()}}
let f,failedFence;
try{
 const [source,other]=await Promise.all([launch(old,ia),launch(old,ib)]);
 // Establish each empty controlled restaurant through the real owner onboarding
 // path before sales. The migrated copy inherits verified location ownership.
 for(const s of [source,other]){
  ok(await req(s,'/onboarding/apply','POST',{organization:{id:s.i.tenantId,name:s.i.label+' QA'},locations:[{id:s.i.locationId,name:s.i.label+' QA',timezone:'Asia/Bangkok',currency:'THB'}]}),200);
  ok(await req(s,'/stock-control/settings','PUT',{model:'basic',salesEnabled:true,cleaningEnabled:false,countsEnabled:false,requisitionsEnabled:false,approvalRequired:false,receivingRequired:true,timezone:'Asia/Bangkok',requiredStages:['sales']}),200);
  ok(await req(s,'/categories','POST',{name:'QA Menu'}),201);
  ok(await req(s,'/products','POST',{name:'QA Menu Item',category:'QA Menu',price:100}),201);
 }
 const p=ok(await req(source,'/products'),200)[0],pb=ok(await req(other,'/products'),200)[0];
 const shift=ok(await req(source,'/shift/open','POST',{openingCash:0}),201).shift,sb=ok(await req(other,'/shift/open','POST',{openingCash:0}),201).shift;
 const original=command(p,shift),originalReceipt=ok(await req(source,'/orders','POST',original),201);ok(await req(other,'/orders','POST',command(pb,sb)),201);
 await stop(source);const sourceBefore=snapshot(business(ia));mkdirSync(config(copy).V5_DATA_DIR,{mode:0o700});await clone(business(ia),business(copy));assert.deepEqual(snapshot(business(copy)),sourceBefore);
 const rev='2026-01-01T03:00:00Z',forms=['correct-archive','old-append','staff-submit'].map(label=>({label,id:randomUUID(),shiftId:randomUUID()}));
 const d=new DatabaseSync(business(copy));try{d.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');for(const x of forms){
  d.prepare('INSERT INTO shifts(id,opened_at,closed_at,opening_cash,closing_cash,tenant_id) VALUES(?,?,?,?,?,?)').run(x.shiftId,'2026-01-01T00:00:00Z',rev,0,0,ia.tenantId);
  if(x.label!=='staff-submit')d.prepare("INSERT INTO shift_reconciliations(id,tenant_id,location_id,shift_id,status,actor_id,payload_json,created_at,updated_at,submitted_at) VALUES(?,?,?,?,'submitted',?,?,?,?,?)").run(x.id,ia.tenantId,ia.locationId,x.shiftId,ia.id,JSON.stringify({bankMinor:100,sources:{cash:{minor:100,count:1}}}),rev,rev,rev);
 }d.exec('COMMIT')}catch(e){d.exec('ROLLBACK');throw e}finally{d.close()}
 const before=snapshot(business(copy));assert.equal(before.guards.length,0);
 const preflight=path.join(root,'preflight.sqlite'),badCopy=path.join(root,'wrong-after.sqlite');await clone(business(copy),preflight);await clone(business(copy),badCopy);
 let rehearsal=new DatabaseSync(preflight);try{assert.equal(installDailyCloseOwnerAuditGuards(rehearsal).installed,true)}finally{rehearsal.close()}
 const expectedBefore=before.schema,expectedAfter=schemaFingerprint(preflight);assert.notEqual(expectedBefore,expectedAfter);assert.deepEqual(withoutSchema(snapshot(preflight)),withoutSchema(before));
 rehearsal=new DatabaseSync(badCopy);try{assert.throws(()=>installDailyCloseOwnerAuditGuards(rehearsal,{expectedBefore,expectedAfter:'0'.repeat(64)}),/after-schema mismatch/)}finally{rehearsal.close()}assert.deepEqual(snapshot(badCopy),before);
 // A bad but syntactically valid after pin in the protected caller leaves a durable held intent.
 const failure={...ia,label:'failed-copy'};mkdirSync(config(failure).V5_DATA_DIR,{mode:0o700});await clone(business(copy),business(failure));failedFence=openWriterFence(writerFenceConfig(config(failure)));failedFence.acquire();
 const badEpoch=failedFence.reserve({candidate:oldPin,expectedSchema:expectedBefore}),badWriter=await launch(old,failure,fenceEnv(badEpoch,oldPin));failedFence.activate(badEpoch);failedFence.beginDrain(badEpoch);await stop(badWriter);failedFence.confirmStopped(badEpoch);
 assert.throws(()=>failedFence.installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter:'0'.repeat(64)}),/after-schema mismatch/);assert.equal(failedFence.snapshot().migration.state,'prepared');assert.equal(failedFence.snapshot().phase,'held');assert.deepEqual(snapshot(business(failure)),before);assert.throws(()=>failedFence.reserve({candidate:newPin,expectedSchema:expectedBefore}),/migration recovery required/i);assert.throws(()=>failedFence.installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter}),/Different migration intent/);
 console.log('PASS failed protected migration preserves old schema/rows and durably blocks writer restart/change-of-plan');
 f=openWriterFence(writerFenceConfig(config(copy)));f.acquire();assert.throws(()=>f.installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter}),/verified writer exit/);
 const c0=f.reserve({candidate:oldPin,expectedSchema:expectedBefore}),a0=await launch(old,copy,fenceEnv(c0,oldPin));f.activate(c0);
 assert.equal(ok(await req(a0,'/shift'),200).shift.id,shift.id);assert.equal(ok(await req(a0,'/orders','POST',original),200).id,originalReceipt.id);
 assert.throws(()=>f.installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter}),/Expected held/);
 // Initial old fenced actor must drain and exit before migration; no concurrent writer.
 f.beginDrain(c0);assert.throws(()=>f.confirmStopped(c0),/exit not verified/);await stop(a0);f.confirmStopped(c0);
 const quiesced=snapshot(business(copy));assert.deepEqual(quiesced,before);
 assert.throws(()=>f.installDailyCloseOwnerAuditMigration({expectedBefore:'1'.repeat(64),expectedAfter}),/Before-schema pin mismatch/);assert.deepEqual(snapshot(business(copy)),quiesced);
 const result=f.installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter});assert.equal(result.installed,true);assert.equal(result.schema,expectedAfter);assert.equal(f.snapshot().migration.state,'complete');assert.equal(f.snapshot().phase,'held');
 assert.equal(f.installDailyCloseOwnerAuditMigration({expectedBefore,expectedAfter}).installed,false);
 const migrated=snapshot(business(copy));assert.equal(migrated.guards.length,3);assert.equal(migrated.schema,expectedAfter);assert.deepEqual(withoutSchema(migrated),withoutSchema(quiesced));assert.deepEqual(snapshot(business(ia)),sourceBefore);
 console.log('PASS WAL-safe disposable SQLite copy, isolated before/after rehearsal, wrong after transaction rollback, live/unverified writer refusal, exact guarded migration and replay preserve all rows');
 const c1=f.reserve({candidate:newPin,expectedSchema:expectedAfter}),a1=await launch(newRuntime,copy,fenceEnv(c1,newPin));f.activate(c1);assert.deepEqual(snapshot(business(copy)),migrated);
 const [first,second,third]=forms;const corrected=ok(await req(a1,'/shift-reconciliation/'+first.shiftId+'/manage','PATCH',{expectedUpdatedAt:rev,reason:'Fixture verified correction',bankMinor:80}),200);
 assert.equal(ok(await req(a1,'/shift-reconciliation/'+first.shiftId+'/report'),200).staff.bankMinor,80);
 assert.equal((await req(a1,'/shift-reconciliation/'+first.shiftId+'/manage','PATCH',{expectedUpdatedAt:rev,reason:'Stale',bankMinor:70})).status,409);
 ok(await req(a1,'/shift-reconciliation/'+first.shiftId+'/manage/archive','POST',{expectedUpdatedAt:corrected.updatedAt,reason:'Fixture archive'}),200);
 assert.equal((await req(a1,'/shift-reconciliation/'+first.shiftId)).status,404);const newAudit=snapshot(business(copy));assert.equal(newAudit.audit.length,2);assert.equal(newAudit.archives.length,1);
 assert.deepEqual([...newAudit.audit.map(r=>r.action)].sort(),['owner_archived','owner_corrected']);
 assert.equal(ok(await req(a1,'/orders','POST',original),200).id,originalReceipt.id);const next=command(p,shift),receipt2=ok(await req(a1,'/orders','POST',next),201);
 ok(await req(other,'/orders','POST',command(pb,sb)),201);assert.equal(ok(await req(other,'/shift'),200).shift.id,sb.id);
 const beforeRollback=snapshot(business(copy));assert.equal(beforeRollback.schema,expectedAfter);
 f.beginDrain(c1);await stop(a1);f.confirmStopped(c1);
 const c2=f.reserve({candidate:oldPin,expectedSchema:expectedAfter}),rollback=await launch(old,copy,fenceEnv(c2,oldPin));f.activate(c2);assert.deepEqual(snapshot(business(copy)),beforeRollback);
 const history=ok(await req(rollback,'/shift-reconciliation'),200).reconciliations;assert.equal(history.find(r=>r.shift_id===first.shiftId).status,'archived');assert.equal((await req(rollback,'/shift-reconciliation/'+first.shiftId)).status,404);
 // Old writer can append a fresh audit record and normal staff-style draft/submit; old
 // owner writes are structurally compatible, not authorized in a production rollback.
 ok(await req(rollback,'/shift-reconciliation/'+second.shiftId+'/manage','PATCH',{expectedUpdatedAt:rev,reason:'Old rollback compatibility only',bankMinor:60}),200);
 const available=ok(await req(rollback,'/shift-reconciliation/'+third.shiftId),200).available;
 const sources=Object.fromEntries(available.revenueSources.map(({id})=>[id,{minor:0,count:0}]));const draft={sources,formVersion:2,bankMinor:0,reportedRefunds:[]};
 ok(await req(rollback,'/shift-reconciliation/'+third.shiftId,'PUT',draft),200);ok(await req(rollback,'/shift-reconciliation/'+third.shiftId+'/submit','POST',draft),200);
 assert.equal(ok(await req(rollback,'/orders','POST',next),200).id,receipt2.id);ok(await req(rollback,'/orders','POST',command(p,shift)),201);
 const final=snapshot(business(copy));assert.equal(final.schema,expectedAfter);assert.equal(final.guards.length,3);assert.equal(final.orders.length,3);assert.equal(final.outbox.length,3);assert.equal(final.shifts.filter(s=>s.closed_at===null)[0].id,shift.id);assert.equal(final.integrity,'ok');
 assert.deepEqual(final.audit.filter(r=>newAudit.audit.some(x=>x.id===r.id)),newAudit.audit);assert.deepEqual(final.archives,newAudit.archives);assert.equal(final.audit.length,5);assert.deepEqual(snapshot(business(ia)),sourceBefore);
 assert.equal(snapshot(business(ib)).orders.length,2);assert.equal(ok(await req(other,'/shift'),200).shift.id,sb.id);
 f.beginDrain(c2);await stop(rollback);f.confirmStopped(c2);
 // Demonstrate persistence-level guard on stopped disposable DB even under old code rollback.
 const q=new DatabaseSync(business(copy));try{for(const sql of ["UPDATE shift_reconciliation_audit SET action='tampered' WHERE action='owner_corrected'","DELETE FROM shift_reconciliation_audit WHERE action='owner_archived'","INSERT OR REPLACE INTO shift_reconciliation_audit SELECT id,tenant_id,location_id,reconciliation_id,actor_id,'tampered',previous_json,next_json,created_at FROM shift_reconciliation_audit WHERE action='owner_corrected' LIMIT 1"])assert.throws(()=>q.exec(sql),/immutable/)}finally{q.close()}
 assert.deepEqual(snapshot(business(copy)),final);
 console.log('PASS actual old→migrated→new guarded owner correction/archive→old fenced rollback history and legitimate append, prior immutable evidence, active sales/outbox/replay and separate tenant preserved');
}finally{await Promise.all(children.map(stop));f?.close();failedFence?.close();await new Promise(r=>auth.close(r));rmSync(root,{recursive:true,force:true})}
