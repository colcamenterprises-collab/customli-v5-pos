import assert from 'node:assert/strict';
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
 const child=spawn(process.execPath,['server.mjs'],{cwd:runtime,env:{PATH:process.env.PATH,HOME:root,PORT:String(port),V5_DATA_DIR:dir,V5_API_PREFIX:'/v5-test/api',V5_DEMO_SEED:'1',PLATFORM_AUTH_INTROSPECT_URL:url,PLATFORM_AUTH_SERVICE_SECRET:secret,PLATFORM_TENANT_ID:i.tenantId,PLATFORM_LOCATION_ID:i.locationId,V5_KDS_ROUTING_ENABLED:'0',V5_PRINT_KDS_DB:''},stdio:['ignore','ignore','pipe']});
 const service={child,dir,i,api:'http://127.0.0.1:'+port+'/v5-test/api',log:''};children.push(service);child.stderr.on('data',d=>service.log+=d);
 for(let n=0;n<160;n++){if(child.exitCode!==null)throw Error(service.log);try{const r=await fetch(service.api+'/readyz');if(r.ok)return service}catch{}await sleep(50)}
 throw Error('readiness failed '+service.log);
}
async function stop(s){if(s.child.exitCode===null&&s.child.signalCode===null){const x=new Promise(r=>s.child.once('exit',r));s.child.kill();await x;}}
async function req(s,route,method='GET',body,identity=s.i,loc=identity.locationId){
 const r=await fetch(s.api+route,{method,headers:{Authorization:'Bearer '+identity.token,'X-Customli-Location':loc,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});return {status:r.status,retryAfter:r.headers.get('Retry-After'),data:await r.json()};
}
const ok=(r,status)=>{assert.equal(r.status,status,JSON.stringify(r));return r.data;};
function snapshot(s){const d=new DatabaseSync(path.join(s.dir,'pos.sqlite'),{readOnly:true});try{return {orders:d.prepare('SELECT id,tenant_id,shift_id,total,receipt_number FROM orders ORDER BY id').all(),outbox:d.prepare('SELECT * FROM kitchen_outbox ORDER BY rowid').all(),open:d.prepare('SELECT id FROM shifts WHERE closed_at IS NULL').all(),integrity:d.prepare('PRAGMA integrity_check').get().integrity_check}}finally{d.close()}}
try{
 const [a,b]=await Promise.all(identities.map(i=>start(oldRuntime,i)));
 const [pa,pb]=await Promise.all([a,b].map(async s=>ok(await req(s,'/products'),200)[0]));
 const [sa,sb]=await Promise.all([a,b].map(async s=>ok(await req(s,'/shift/open','POST',{openingCash:0}),201).shift));
 const key=randomUUID(),command=(product,shift,k=key)=>({idempotencyKey:k,expectedShiftId:shift.id,expectedTotalMinor:product.price,items:[{productId:product.id,quantity:1}],paymentMethod:'QR'});
 const ca=command(pa,sa),cb=command(pb,sb);
 const [oa,ob]=await Promise.all([req(a,'/orders','POST',ca),req(b,'/orders','POST',cb)]);ok(oa,201);ok(ob,201);
 assert.notEqual(oa.data.id,ob.data.id);
 assert.equal((await req(a,'/orders/'+oa.data.id,'GET',undefined,b.i,a.i.locationId)).status,401);
 assert.equal((await req(b,'/orders/'+oa.data.id)).status,404);
 assert.equal((await req(a,'/orders/'+oa.data.id,'GET',undefined,a.i,b.i.locationId)).status,401);
 const before=snapshot(a),other=snapshot(b);
 assert.equal(before.orders.length,1);assert.equal(other.orders.length,1);assert.equal(before.outbox.length,1);assert.equal(other.outbox.length,1);
 console.log('PASS two independently scoped active shifts: same idempotency key gives separate paid receipts, cross-tenant token and location denied, cross-DB order denied');
 // Reopen an isolated same-location DB with second actual process; old remains active.
 const a2=await start(newRuntime,a.i);
 assert.equal(ok(await req(a2,'/shift'),200).shift.id,sa.id);
 assert.equal(ok(await req(a2,'/orders','POST',ca),200).id,oa.data.id);
 assert.deepEqual(snapshot(a2),before);
 console.log('PASS persisted lost-response replay against new process: shift, receipt, and outbox unchanged');
 const fresh=command(pa,sa,randomUUID());
 const attempts=await Promise.all([req(a,'/orders','POST',fresh),req(a2,'/orders','POST',fresh)]);
 console.log('OVERLAP same key result',attempts.map(x=>({status:x.status,message:x.data.message}))); console.log('OVERLAP server errors',[a.log,a2.log].flatMap(log=>log.split('\n').filter(x=>x.startsWith('API:'))));
 // Never claim first-attempt availability if shared DB concurrent writes fail.
 assert(attempts.some(x=>x.status===201),'one new paid order must commit');
 const after=snapshot(a2);
 assert.equal(after.orders.length,2);assert.equal(after.outbox.length,2);assert.equal(after.open[0].id,sa.id);assert.equal(after.integrity,'ok');
 const receipts=attempts.filter(x=>x.status===200||x.status===201).map(x=>x.data.id);assert(receipts.every(x=>x===receipts[0]));
 // Retire old isolated process only; independent tenant remains open.
 await stop(a);
 assert.equal(ok(await req(a2,'/orders','POST',fresh),200).id,receipts[0]);
 assert.deepEqual(snapshot(b),other);
 assert.equal(ok(await req(b,'/shift'),200).shift.id,sb.id);
 assert.deepEqual(snapshot(a2),after);
 for(const [svc,shift,expected] of [[a2,sa,after.orders],[b,sb,other.orders]]){const rows=ok(await req(svc,'/reports?type=transactions&shiftId='+shift.id),200).data;assert.deepEqual(rows.map(x=>x.id).sort(),expected.map(x=>x.id).sort());}
 assert.equal((await req(b,'/reports?type=transactions&shiftId='+sa.id)).data?.data?.length??0,0);
 console.log('PASS exact per-shift transaction reports, including denial/empty of foreign shift');
 const blocked=command(pa,sa,randomUUID()),lock=new DatabaseSync(path.join(a2.dir,'pos.sqlite'));
 try{lock.exec('BEGIN IMMEDIATE');const busy=await req(a2,'/orders','POST',blocked);assert.equal(busy.status,503,JSON.stringify(busy));assert.equal(busy.retryAfter,'1');assert.deepEqual(snapshot(a2),after);lock.exec('ROLLBACK');}
 finally{lock.close()}
 const recovered=ok(await req(a2,'/orders','POST',blocked),201);assert.equal(ok(await req(a2,'/orders','POST',blocked),200).id,recovered.id);assert.equal(snapshot(a2).orders.length,3);assert.equal(snapshot(a2).outbox.length,3);
 console.log('PASS explicit lock held > busy timeout: HTTP503 no financial change; same-key retry commits exactly once');
 console.log('PASS replay after old process retirement: no duplicate records/outbox, both shifts remain active, other tenant unchanged');
 if(attempts.some(x=>x.status!==200&&x.status!==201)){console.log('BLOCKER overlap first-attempt availability: retryable error observed; do not assert zero disruption');assert.equal(process.env.QA_AUDIT_ONLY,'1','Rolling acceptance failed: overlapping checkout had non-success HTTP response');}
 else console.log('OBSERVATION overlap two same-key requests passed once; not sufficient for general rolling safety');
}finally{await Promise.all(children.map(stop));await new Promise(r=>auth.close(r));rmSync(root,{recursive:true,force:true})}
