import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {migrateIntelligence,createIntelligenceClosureWorker,createIntelligenceHandler,deterministicProvider} from '../intelligence-api.mjs';
import {proveIntelligenceScope,resolveIntelligencePeriod} from '../intelligence-data.mjs';
import {buildBriefing,answerQuestion} from '../intelligence-insights.mjs';
import {configuredClosureQueue,migrateIntelligenceClosureQueue,discoverIntelligenceClosures,claimIntelligenceClosure,finishIntelligenceClosure,readIntelligenceClosureState,readIntelligenceClosureCoverage} from '../intelligence-closure-queue.mjs';
const scope={tenantId:'tenant-a',locationId:'outlet-a'},owner={id:'owner-a',...scope,role:'Owner',intelligenceLocationVerified:true};
const from='2026-01-10T00:00:00.000Z',initialNow=Date.parse('2026-01-11T12:00:00.000Z'),minute=60000;
const config=()=>({state:'enabled',from});
const open1='2026-01-10T11:00:00.000Z',close1='2026-01-10T20:10:00.123Z';
const first='first',second='second',active='active';
function dbFixture(){const db=new DatabaseSync(':memory:');db.exec("CREATE TABLE stock_settings(tenant_id,location_id,timezone,model,sales_enabled,counts_enabled,requisitions_enabled);INSERT INTO stock_settings VALUES('tenant-a','outlet-a','Asia/Bangkok','smart',1,1,1);CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,opened_at TEXT,closed_at TEXT);CREATE TABLE business_records(id TEXT PRIMARY KEY);INSERT INTO business_records VALUES('untouched');");migrateIntelligence(db);return db;}
function shift(db,id,opened,closed,t=scope.tenantId,l=scope.locationId){db.prepare('INSERT INTO shifts VALUES(?,?,?,?,?)').run(id,t,l,opened,closed);}
function sourceRows(db){return JSON.stringify([db.prepare('SELECT * FROM shifts ORDER BY id').all(),db.prepare('SELECT * FROM business_records').all()])}
const metric=(id,value,unit='minor')=>({id,value,unit,status:'available',source:'orders'});
function snapshot(input,{partial=false}={}){const period=resolveIntelligencePeriod(input);return {period,currency:'THB',metrics:[metric('revenueMinor',20500),metric('grossRevenueMinor',22500),metric('orders',2,'count'),metric('avgOrderMinor',10250),metric('grossProfitMinor',13500),metric('netProfitMinor',10000)],sources:[{id:'orders',label:'Recorded receipts'}],missing:partial?[{id:'stock',label:'Missing stock evidence',source:'orders'}]:[],comparisons:[{id:'revenueMinor',previousValue:19000,currentValue:20500,deltaValue:1500,status:'available',source:'orders'}],paymentVariances:[],stock:[],menu:[],purchasing:[],deliveryFeeMinor:0,deliveryFeeRefundMinor:0};}
const provider=deterministicProvider({buildBriefing,answerQuestion});
function modules(build=snapshot,selectedProvider=provider){return {proveScope:proveIntelligenceScope,resolveIntelligencePeriod,buildIntelligenceSnapshot:build,provider:selectedProvider};}
function make(db,clock,opts={}){return createIntelligenceClosureWorker({db,...scope,now:clock,disabled:()=>false,entitlement:()=> 'trial',closureQueueConfig:config,load:()=>modules(),...opts})}
const readRows=db=>db.prepare('SELECT * FROM intelligence_closure_queue ORDER BY closed_at,shift_id').all();
const readBriefs=db=>db.prepare('SELECT * FROM intelligence_shift_briefings ORDER BY shift_id').all();
const claimOpts=(db,now)=>({db,scope,from,now,prove:proveIntelligenceScope});
function initialPayload(db,id){const p=snapshot({db,user:owner,...scope,period:'latest-shift',shiftId:id,closedOnly:true,now:new Date(initialNow)}),brief=buildBriefing({...p,...scope});return {period:p.period,currency:'THB',status:'available',metrics:p.metrics,summary:brief.summary,alerts:brief.alerts,recommendations:brief.recommendations,missing:[],sources:p.sources,mode:'deterministic'};}
test('exact scope and explicit activation required; default unconfigured and future denied',()=>{const env={PLATFORM_TENANT_ID:scope.tenantId,PLATFORM_LOCATION_ID:scope.locationId,V5_INTELLIGENCE_CLOSURE_QUEUE_SCOPE:scope.tenantId+'/'+scope.locationId,V5_INTELLIGENCE_CLOSURE_QUEUE_FROM:from};assert.equal(configuredClosureQueue(scope,{},initialNow).state,'unconfigured');for(const patch of [{V5_INTELLIGENCE_CLOSURE_QUEUE_SCOPE:'foreign/outlet-a'},{PLATFORM_TENANT_ID:'foreign'},{V5_INTELLIGENCE_CLOSURE_QUEUE_FROM:'2026-01-15T00:00:00.000Z'},{V5_INTELLIGENCE_CLOSURE_QUEUE_FROM:'invalid'},{V5_INTELLIGENCE_CLOSURE_QUEUE_FROM:'2026-02-30T00:00:00Z'}])assert.equal(configuredClosureQueue(scope,{...env,...patch},initialNow).state,'unavailable');assert.deepEqual(configuredClosureQueue(scope,env,initialNow),{state:'enabled',from});});
test('backfill committed closures oldest eligible, exact overnight opening date, active shift never suppresses earlier work, restart dedup',async()=>{const db=dbFixture();shift(db,'before','2026-01-09T12:00:00Z','2026-01-09T20:00:00Z');shift(db,first,open1,close1,null,null);shift(db,second,'2026-01-11T00:15:00.000Z','2026-01-11T02:00:00.000Z');shift(db,active,'2026-01-11T11:00:00.000Z',null);const before=sourceRows(db);let now=initialNow,called=[];const load=()=>modules(input=>{called.push(input.shiftId);return snapshot(input,{partial:input.shiftId===first})});let worker=make(db,()=>now,{load,hasOpenShift:()=>true});const a=await worker.run();assert.equal(a.status,'ready');assert.equal(a.shiftId,first);assert.equal(a.coverage,'partial');assert.equal(readRows(db).find(r=>r.shift_id===first).business_date,'2026-01-10');shift(db,'late-discovered','2026-01-10T21:00:00.000Z','2026-01-10T22:00:00.000Z');now+=minute;assert.equal((await worker.run()).shiftId,'late-discovered');now+=minute;worker=make(db,()=>now,{load,hasOpenShift:()=>true});assert.equal((await worker.run()).shiftId,second);const prior=readBriefs(db);now+=minute;assert.equal((await worker.run()).status,'unchanged');assert.deepEqual(readBriefs(db),prior);assert.deepEqual(called,[first,'late-discovered',second]);assert(!readRows(db).some(r=>[active,'before'].includes(r.shift_id)));assert.equal(db.prepare('SELECT count(*) AS n FROM business_records').get().n,1);assert.notEqual(sourceRows(db),before,'only fixture deliberately inserted late shift');const p=JSON.parse(prior.find(r=>r.shift_id===first).payload_json);assert.equal(p.period.shiftId,first);assert.equal(p.period.businessDate,'2026-01-10');assert.equal(p.period.toTime,close1);assert.equal(p.comparisons[0].previousValue,19000);assert.equal(p.mode,'deterministic');assert.equal(p.status,'partial');assert(!('latestShift'in p.period));db.close();});
test('failed earlier closure cannot starve later closure; attempts survive restart, bounded three with explicit unavailable',async()=>{const db=dbFixture();shift(db,first,open1,close1);shift(db,second,'2026-01-11T00:15:00.000Z','2026-01-11T02:00:00.000Z');let now=initialNow,called=[];const load=()=>modules(input=>{called.push(input.shiftId);if(input.shiftId===first)throw Error('private failure');return snapshot(input);});const original=sourceRows(db);let worker=make(db,()=>now,{load});assert.equal((await worker.run()).status,'retrying');assert.equal(readIntelligenceClosureState({db,scope,shiftId:first}).status,'retrying');now+=minute;assert.equal((await worker.run()).shiftId,second);now+=4*minute;assert.equal((await make(db,()=>now,{load}).run()).status,'retrying');now+=5*minute;assert.equal((await make(db,()=>now,{load}).run()).status,'unavailable');now+=10*minute;assert.equal((await worker.run()).status,'unchanged');assert.deepEqual(called,[first,second,first,first]);assert.equal(readRows(db).find(r=>r.shift_id===first).attempts,3);assert.equal(readIntelligenceClosureState({db,scope,shiftId:first}).coverage,'unavailable');assert.equal(readIntelligenceClosureCoverage({db,scope}).unavailable,1);assert.equal(readIntelligenceClosureCoverage({db,scope}).coverage,'partial');assert.equal(sourceRows(db),original);assert.equal(readBriefs(db).length,1);db.close();});
test('expired lease can be reclaimed, stale claim cannot persist duplicate summary; initial state immutable',()=>{const db=dbFixture();shift(db,first,open1,close1);migrateIntelligenceClosureQueue(db);discoverIntelligenceClosures(claimOpts(db,initialNow));const a=claimIntelligenceClosure(claimOpts(db,initialNow));assert.equal(a.status,'claimed');assert.equal(claimIntelligenceClosure(claimOpts(db,initialNow+minute)),null);const b=claimIntelligenceClosure(claimOpts(db,initialNow+5*minute));assert.equal(b.attempt,2);assert.notEqual(a.claimId,b.claimId);const p=initialPayload(db,first);assert.equal(finishIntelligenceClosure({...claimOpts(db,initialNow+5*minute),job:a,payload:p}).status,'lost_claim');assert.equal(finishIntelligenceClosure({...claimOpts(db,initialNow+5*minute),job:b,payload:p}).status,'ready');assert.equal(readBriefs(db).length,1);assert.throws(()=>db.exec("UPDATE intelligence_closure_queue SET coverage='partial' WHERE shift_id='first'"),/immutable/i);assert.throws(()=>db.exec("DELETE FROM intelligence_closure_queue"),/retention/i);db.close();});
test('prior verified immutable legacy briefing is reused without querying finance again',async()=>{const db=dbFixture();shift(db,first,open1,close1);const payload=initialPayload(db,first),json=JSON.stringify(payload);db.prepare("INSERT INTO intelligence_shift_briefings VALUES(?,?,?,'ready',1,?,?,?)").run(scope.tenantId,scope.locationId,first,initialNow-1000,initialNow-1000,json);let built=0;const worker=make(db,()=>initialNow,{load:()=>modules(input=>{built++;return snapshot(input)})});const r=await worker.run();assert.equal(r.status,'unchanged');assert.equal(r.discovery.reused,1);assert.equal(built,0);assert.equal(readBriefs(db)[0].payload_json,json);assert.equal(readIntelligenceClosureState({db,scope,shiftId:first}).coverage,'available');db.close();});
test('activation boundary cannot move and malformed/foreign evidence cannot silently reset retained queue',async()=>{const db=dbFixture();shift(db,first,open1,close1);await make(db,()=>initialNow).run();const prior=readRows(db);const worker=make(db,()=>initialNow,{closureQueueConfig:()=>({state:'enabled',from:'2026-01-09T00:00:00.000Z'})});assert.equal((await worker.run()).status,'unavailable');assert.deepEqual(readRows(db),prior);assert.throws(()=>db.exec("UPDATE intelligence_closure_activation SET from_time='different'"),/immutable/i);db.close();});
test('ambiguous database denied before migration, unrelated valid scope rows cannot be projected',async()=>{const db=dbFixture();shift(db,first,open1,close1);shift(db,'foreign',open1,close1,'other-tenant','other-outlet');const result=await make(db,()=>initialNow).run();assert.equal(result.status,'unavailable');assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='intelligence_closure_queue'").get().n,0);assert.equal(readBriefs(db).length,0);db.close();});
test('malformed closure remains explicit partial coverage and does not starve valid shift',async()=>{const db=dbFixture();shift(db,'bad','invalid',close1);shift(db,'unknown',open1,'invalid');shift(db,second,'2026-01-11T00:15:00.000Z','2026-01-11T02:00:00.000Z');const x=await make(db,()=>initialNow).run();assert.equal(x.shiftId,second);assert.equal(x.status,'ready');assert.equal(x.discovery.coverage,'partial');assert.equal(readIntelligenceClosureState({db,scope,shiftId:'bad'}).status,'unavailable');assert.equal(readIntelligenceClosureCoverage({db,scope}).coverage,'partial');db.close();});
test('paid provider and revoked feature cannot persist initial result; default opt-in does not migrate',async()=>{const db=dbFixture();shift(db,first,open1,close1);assert.equal((await make(db,()=>initialNow,{disabled:()=>true}).run()).status,'skipped');assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='intelligence_closure_queue'").get().n,0);let called=false;const result=await make(db,()=>initialNow,{load:()=>modules(input=>{called=true;return snapshot(input)},{id:'paid',paidCostMinor:1})}).run();assert.equal(result.status,'retrying');assert.equal(called,false);let enabled=true;const revoked=await make(db,()=>initialNow+5*minute,{disabled:()=>!enabled,load:()=>modules(input=>{enabled=false;return snapshot(input)})}).run();assert.equal(revoked.status,'retrying');assert.equal(readBriefs(db).length,0);db.close();});
test('exact owner-only HTTP handler exposes queue coverage without raw private errors or another scope',async()=>{const db=dbFixture();shift(db,first,open1,close1);await make(db,()=>initialNow).run();let captured;const h=createIntelligenceHandler({db,...scope,now:()=>initialNow,entitlement:()=> 'trial',disabled:()=>false,load:()=>modules(),send:(_,status,data)=>{captured={status,data};}});const query=new URL('http://fixture/intelligence/briefing?period=latest-shift&shiftId='+first);const get=async user=>{captured=null;await h({p:'/intelligence/briefing',url:query,method:'GET',user,res:{}});return captured;};for(const user of [{...owner,role:'Manager'},{...owner,tenantId:'foreign'},{...owner,device:{id:'pos'}},{...owner,intelligenceLocationVerified:false}])assert.equal((await get(user)).status,403);const r=await get(owner);assert.equal(r.status,200);assert.equal(r.data.period.shiftId,first);assert.equal(r.data.closureBriefing.status,'ready');assert.equal(r.data.closureBriefing.businessDate,'2026-01-10');assert.equal(r.data.closureQueueCoverage.ready,1);assert.equal(r.data.cost.paidEnabled,false);assert.equal(readIntelligenceClosureState({db,scope:{tenantId:'foreign',locationId:scope.locationId},shiftId:first}),null);db.close();});
test('actual worker rejects mismatched opening date/shift, and closure mutation after claim cannot be accepted',async()=>{const db=dbFixture();shift(db,first,open1,close1);let now=initialNow;const result=await make(db,()=>now,{load:()=>modules(input=>{const r=snapshot(input);r.period.businessDate='2026-01-11';return r;})}).run();assert.equal(result.status,'retrying');assert.equal(readBriefs(db).length,0);now+=5*minute;const job=claimIntelligenceClosure(claimOpts(db,now));assert.equal(job.status,'claimed');db.prepare('UPDATE shifts SET closed_at=? WHERE id=?').run('2026-01-10T20:03:00.000Z',first);assert.throws(()=>finishIntelligenceClosure({...claimOpts(db,now),job,payload:initialPayload(db,first)}),/closure identity changed/i);assert.equal(readBriefs(db).length,0);db.close();});

test('lost or damaged initial briefing is not represented as verified ready; retained queue is not rewritten',async()=>{const db=dbFixture();shift(db,first,open1,close1);await make(db,()=>initialNow).run();const prior=readRows(db),brief=readBriefs(db);db.exec('PRAGMA recursive_triggers=OFF');
 assert.throws(()=>db.prepare("UPDATE intelligence_shift_briefings SET payload_json='{}' WHERE shift_id=?").run(first),/immutable/i);
 assert.throws(()=>db.prepare('DELETE FROM intelligence_shift_briefings WHERE shift_id=?').run(first),/immutable/i);
 const row=brief[0],cols=Object.keys(row),marks=cols.map(()=>'?').join(','),values=cols.map(k=>k==='payload_json'?'{}':row[k]);
 assert.throws(()=>db.prepare('INSERT OR REPLACE INTO intelligence_shift_briefings VALUES('+marks+')').run(...values),/immutable/i);
 assert.throws(()=>db.prepare('INSERT INTO intelligence_shift_briefings VALUES('+marks+') ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET payload_json=excluded.payload_json').run(...values),/immutable/i);
 assert.deepEqual(readBriefs(db),brief);
 // Deliberate external database tampering only in a disposable test fixture.
 db.exec('DROP TRIGGER intelligence_closure_briefing_no_update; DROP TRIGGER intelligence_closure_briefing_no_delete');
 db.prepare("UPDATE intelligence_shift_briefings SET payload_json='{}' WHERE shift_id=?").run(first);assert.equal(readIntelligenceClosureState({db,scope,shiftId:first}).coverage,'unavailable');
 const corrupt=readBriefs(db);const stillCorrupt=readIntelligenceClosureCoverage({db,scope});assert.equal(stillCorrupt.coverage,'partial');assert.equal(stillCorrupt.ready,0);assert.equal(stillCorrupt.unavailable,1);assert.equal(stillCorrupt.unverifiedReady,0);assert.deepEqual(readBriefs(db),corrupt,'coverage read retains corrupt non-null payload');assert.deepEqual(readRows(db),prior);
 db.prepare('DELETE FROM intelligence_shift_briefings WHERE shift_id=?').run(first);
 assert.throws(()=>db.prepare('INSERT INTO intelligence_shift_briefings VALUES('+marks+')').run(...Object.values(row)),/immutable/i);
 const c=readIntelligenceClosureCoverage({db,scope});assert.equal(c.coverage,'partial');assert.equal(c.ready,0);assert.equal(c.unavailable,1);assert.deepEqual(readRows(db),prior);db.close()});

test('bounded discovery drains a backlog over multiple scans without skipping earlier rows or duplicating work',()=>{const db=dbFixture();for(let i=0;i<45;i++){const start=Date.parse('2026-01-10T11:00:00.000Z')+i*minute;shift(db,'backlog-'+String(i).padStart(2,'0'),new Date(start).toISOString(),new Date(start+minute).toISOString())}migrateIntelligenceClosureQueue(db);const a=discoverIntelligenceClosures(claimOpts(db,initialNow));assert.equal(a.scheduled,40);assert.equal(a.batchFull,true);const b=discoverIntelligenceClosures(claimOpts(db,initialNow));assert.equal(b.scheduled,5);assert.equal(b.batchFull,false);assert.equal(discoverIntelligenceClosures(claimOpts(db,initialNow)).scheduled,0);assert.equal(readRows(db).length,45);const job=claimIntelligenceClosure(claimOpts(db,initialNow));assert.equal(job.id,'backlog-00');assert.equal(readIntelligenceClosureCoverage({db,scope}).pending,45);db.close()});
test('three crashed leases expire as unavailable and cannot be reclaimed a fourth time',()=>{const db=dbFixture();shift(db,first,open1,close1);migrateIntelligenceClosureQueue(db);discoverIntelligenceClosures(claimOpts(db,initialNow));for(let n=0;n<3;n++)assert.equal(claimIntelligenceClosure(claimOpts(db,initialNow+n*5*minute)).attempt,n+1);assert.equal(claimIntelligenceClosure(claimOpts(db,initialNow+15*minute)),null);assert.equal(readIntelligenceClosureState({db,scope,shiftId:first}).status,'unavailable');assert.equal(readBriefs(db).length,0);db.close()});

test('retained activation and all queue identities reject replace/upsert and retain legitimate discovery, claim and scan progress',()=>{const db=dbFixture();shift(db,first,open1,close1);migrateIntelligenceClosureQueue(db);discoverIntelligenceClosures(claimOpts(db,initialNow));db.exec('PRAGMA recursive_triggers=OFF');
 const activation=db.prepare('SELECT * FROM intelligence_closure_activation').get(),queue=readRows(db)[0];
 for(const [table,row,keys,field,value] of [
  ['intelligence_closure_activation',activation,'tenant_id,location_id','from_time','bad'],
  ['intelligence_closure_queue',queue,'tenant_id,location_id,shift_id','opened_at','2026-01-09T00:00:00.000Z']]){
   const cols=Object.keys(row),values=cols.map(k=>k===field?value:row[k]),marks=cols.map(()=>'?').join(',');
   assert.throws(()=>db.prepare('INSERT OR REPLACE INTO '+table+' VALUES('+marks+')').run(...values),/immutable|retention/i);
   assert.throws(()=>db.prepare('INSERT INTO '+table+' VALUES('+marks+') ON CONFLICT('+keys+') DO UPDATE SET '+field+'=excluded.'+field).run(...values),/immutable|retention/i);
   assert.deepEqual(db.prepare('SELECT * FROM '+table).get(),row);
 }
 assert.throws(()=>db.exec("UPDATE intelligence_closure_queue SET opened_at='changed'"),/identity is immutable/i);
 assert.throws(()=>db.exec("DELETE FROM intelligence_closure_scan"),/retention/i);
 assert.equal(discoverIntelligenceClosures(claimOpts(db,initialNow+minute)).scheduled,0);
 assert.equal(db.prepare('SELECT checked_at FROM intelligence_closure_scan').get().checked_at,initialNow+minute);
 const job=claimIntelligenceClosure(claimOpts(db,initialNow+minute));assert.equal(job.status,'claimed');
 assert.equal(finishIntelligenceClosure({...claimOpts(db,initialNow+minute),job,payload:initialPayload(db,first)}).status,'ready');
 assert.equal(readRows(db)[0].attempts,1);assert.equal(readBriefs(db).length,1);db.close();
});
test('adopted legacy ready briefing remains immutable and unconfigured legacy replay never replaces it',async()=>{const db=dbFixture();shift(db,first,open1,close1);const json=JSON.stringify(initialPayload(db,first));db.prepare("INSERT INTO intelligence_shift_briefings VALUES(?,?,?,'ready',1,?,?,?)").run(scope.tenantId,scope.locationId,first,initialNow-1000,initialNow-1000,json);
 await make(db,()=>initialNow).run();const before=readBriefs(db);const legacy=createIntelligenceClosureWorker({db,...scope,now:()=>initialNow+minute,closureQueueConfig:()=>({state:'unconfigured'}),disabled:()=>false,hasOpenShift:()=>false,entitlement:()=> 'trial',load:()=>modules()});assert.equal((await legacy.run()).status,'unchanged');assert.deepEqual(readBriefs(db),before);db.close();
});

test('aggregate validates exact retained JSON and incomplete evidence, without mutation or alerts',async()=>{
 const db=dbFixture();shift(db,first,open1,close1);shift(db,second,'2026-01-11T00:15:00.000Z','2026-01-11T02:00:00.000Z');
 const worker=make(db,()=>initialNow,{load:()=>modules(input=>snapshot(input,{partial:input.shiftId===second}))});
 await worker.run();await worker.run();
 const valid=readIntelligenceClosureCoverage({db,scope});assert.equal(valid.ready,2);assert.equal(valid.readyWithIncompleteEvidence,1);assert.equal(valid.coverage,'partial');
 const original=readBriefs(db),queues=readRows(db);
 db.exec('DROP TRIGGER intelligence_closure_briefing_no_update');
 for(const bad of ['{broken',JSON.stringify({...JSON.parse(original.find(r=>r.shift_id===first).payload_json),period:{shiftId:'wrong'}}),'x'.repeat(1048577)]){
  db.prepare('UPDATE intelligence_shift_briefings SET payload_json=? WHERE shift_id=?').run(bad,first);
  const retained=readBriefs(db);const status=readIntelligenceClosureCoverage({db,scope});
  assert.equal(status.coverage,'partial');assert.equal(status.ready,1);assert.equal(status.unavailable,1);assert.equal(status.unverifiedReady,0);assert.equal(status.readyWithIncompleteEvidence,1);assert.deepEqual(readBriefs(db),retained);assert.deepEqual(readRows(db),queues);
 }
 db.close();
});
function seedVerified(db,n,{large=false}={}){
 for(let i=0;i<n;i++){
  const id='retained-'+String(i).padStart(3,'0'),start=Date.parse('2026-01-10T11:00:00.000Z')+i*minute;
  shift(db,id,new Date(start).toISOString(),new Date(start+minute).toISOString());
  const payload=initialPayload(db,id);if(large)payload.summary='x'.repeat(1030000);
  const raw=JSON.stringify(payload);assert(Buffer.byteLength(raw)<=1048576);
  db.prepare("INSERT INTO intelligence_shift_briefings VALUES(?,?,?,'ready',1,?,?,?)").run(scope.tenantId,scope.locationId,id,initialNow-1000,initialNow-1000,raw);
 }
 migrateIntelligenceClosureQueue(db);let result;do{result=discoverIntelligenceClosures(claimOpts(db,initialNow));}while(result.batchFull);
}
test('bounded aggregate reports uninspected retained rows separately, never as inferred ready or unavailable',()=>{
 const db=dbFixture();seedVerified(db,129);const before=readRows(db),briefs=readBriefs(db);
 const result=readIntelligenceClosureCoverage({db,scope});assert.equal(result.ready,128);assert.equal(result.unverifiedReady,1);assert.equal(result.unavailable,0);assert.equal(result.coverage,'partial');assert.equal(result.verificationLimited,true);
 assert.deepEqual(readRows(db),before);assert.deepEqual(readBriefs(db),briefs);assert.deepEqual(readIntelligenceClosureCoverage({db,scope}),result);db.close();
});
test('aggregate stops at total payload byte budget and retains every immutable briefing',()=>{
 const db=dbFixture();db.exec('PRAGMA temp_store=MEMORY');seedVerified(db,9,{large:true});const before=readRows(db),briefs=readBriefs(db);
 const result=readIntelligenceClosureCoverage({db,scope});assert.equal(result.ready,8);assert.equal(result.unverifiedReady,1);assert.equal(result.unavailable,0);assert.equal(result.coverage,'partial');assert.equal(result.verificationLimited,true);
 assert.deepEqual(readRows(db),before);assert.deepEqual(readBriefs(db),briefs);assert.deepEqual(readIntelligenceClosureCoverage({db,scope}),result);db.close();
});

test('metadata-only route checks owner and exact closed shift, never consumes briefing quota or sends findings',async()=>{
 const db=dbFixture();shift(db,first,open1,close1);shift(db,active,'2026-01-11T11:00:00.000Z',null);
 await make(db,()=>initialNow).run();
 let now=initialNow,captured,builds=0,enabled=true;const env={PLATFORM_TENANT_ID:scope.tenantId,PLATFORM_LOCATION_ID:scope.locationId,V5_INTELLIGENCE_CLOSURE_QUEUE_SCOPE:scope.tenantId+'/'+scope.locationId,V5_INTELLIGENCE_CLOSURE_QUEUE_FROM:from,V5_INTELLIGENCE_AUTO_BRIEFING:'1'};
 const handler=createIntelligenceHandler({db,...scope,now:()=>now,disabled:()=>!enabled,entitlement:()=> 'trial',
  closureQueueEnvironment:()=>env,limits:{perMinute:1,perDay:1},
  load:()=>modules(input=>{builds++;return snapshot(input)}),send:(_,status,data)=>{captured={status,data};}});
 const get=async(path='/intelligence/closure-status',query='shiftId='+first,user=owner,method='GET')=>{
  captured=null;await handler({p:path,url:new URL('http://fixture'+path+'?'+query),method,user,res:{}});return captured;
 };
 for(const user of [{...owner,role:'Manager'},{...owner,role:'Staff'},{...owner,tenantId:'foreign'},{...owner,device:{id:'pos'}},{...owner,intelligenceLocationVerified:false}])
  assert.equal((await get(undefined,undefined,user)).status,403);
 for(const query of ['shiftId=','shiftId='+first+'&shiftId='+first,'shiftId='+first+'&tenantId=other','period=latest-shift','shiftId=%2Fetc%2Fpasswd'])
  assert.equal((await get(undefined,query)).status,400);
 assert.equal((await get(undefined,undefined,owner,'POST')).status,405);
 assert.equal((await get(undefined,'shiftId='+active)).status,404);
 assert.equal((await get(undefined,'shiftId=absent')).status,404);
 assert.equal(builds,0);
 const b=await get('/intelligence/briefing','period=latest-shift&shiftId='+first);assert.equal(b.status,200);assert.equal(builds,1);
 assert.equal((await get('/intelligence/briefing','period=latest-shift&shiftId='+first)).status,429);
 const retained=readBriefs(db),queue=readRows(db),business=sourceRows(db);
 for(let i=0;i<201;i++){
  now+=minute;const r=await get();assert.equal(r.status,200);assert.equal(r.data.period.shiftId,first);
  assert.equal(r.data.period.fromTime,open1);assert.equal(r.data.period.toTime,close1);assert.equal(r.data.period.businessDate,'2026-01-10');
  assert.equal(r.data.closureBriefing.status,'ready');assert.equal(r.data.cost.paidEnabled,false);
  for(const k of ['metrics','alerts','recommendations','summary','requestId','sources'])assert(!(k in r.data),'no dynamic payload '+k);
 }
 assert.equal(builds,1,'metadata performs no provider or snapshot work');
 assert.equal(db.prepare('SELECT count(*) AS n FROM intelligence_request_audit').get().n,1,'metadata leaves persistent briefing quota untouched');
 assert.equal((await get()).data.closureQueueCoverage.monitorState,'stale');
 assert.deepEqual(readBriefs(db),retained);assert.deepEqual(readRows(db),queue);assert.equal(sourceRows(db),business);
 now+=minute;
 for(let i=0;i<12;i++)assert.equal((await get()).status,200);
 assert.equal((await get()).status,429,'separate service metadata limiter');
 now+=minute;assert.equal((await get()).status,200);
 enabled=false;assert.equal((await get()).status,503);db.close();
});
test('closure metadata does not migrate disabled/unconfigured queue or infer a legacy ready state',async()=>{
 const db=dbFixture();shift(db,first,open1,close1);let captured;
 const h=createIntelligenceHandler({db,...scope,now:()=>initialNow,entitlement:()=> 'trial',disabled:()=>false,closureQueueEnvironment:()=>({}),
  load:()=>modules(()=>{throw Error('no snapshot expected')}),send:(_,status,data)=>{captured={status,data};}});
 await h({p:'/intelligence/closure-status',url:new URL('http://fixture/intelligence/closure-status?shiftId='+first),method:'GET',user:owner,res:{}});
 assert.equal(captured.status,200);assert.equal(captured.data.closureBriefing,null);assert.equal(captured.data.closureQueueCoverage,null);
 assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='intelligence_closure_queue'").get().n,0);
 assert.equal(db.prepare('SELECT count(*) n FROM intelligence_request_audit').get().n,0);db.close();
});
