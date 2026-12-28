import './intelligence-closure-queue.test.mjs';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {migrateIntelligence,parseIntelligenceRequest,createIntelligenceHandler,createIntelligenceClosureWorker,deterministicProvider} from '../intelligence-api.mjs';

const owner={id:'owner-1',tenantId:'tenant-1',role:'Owner',intelligenceLocationVerified:true};
const fixture=()=>{
 const db=new DatabaseSync(':memory:');migrateIntelligence(db);
 let retrievals=0;
 const send=(res,status,data)=>{res.status=status;res.data=data;};
 const load=()=>({buildIntelligenceSnapshot:({tenantId,locationId,period,fromTime,toTime,shiftId})=>{
  retrievals++;assert.equal(tenantId,'tenant-1');assert.equal(locationId,'location-1');
  return {period:{key:period,label:'Period',fromTime,toTime,shiftId},currency:'THB',deliveryFeeMinor:500,deliveryFeeRefundMinor:200,metrics:[{id:'net',label:'Net revenue',value:1200,unit:'minor',source:'sales',status:'available'}],missing:[],sources:[{id:'sales',label:'Sales',path:'/reports'}],raw:{secret:'never echo'}};
 },listIntelligenceShifts:({limit,before})=>({timezone:'Asia/Bangkok',shifts:[{id:before||'s1',openedAt:'2026-01-09T10:00:00Z',closedAt:'2026-01-09T19:00:00Z',businessDate:'2026-01-09'}],nextCursor:limit===1?'s1':null}),provider:deterministicProvider({buildBriefing:()=>({summary:'Briefing',alerts:[],recommendations:[]}),answerQuestion:(snapshot,question)=>({answer:question==='sales'?'Net revenue: THB 12.00':'Not supported',evidence:question==='sales'?['sales']:[],unsupported:question!=='sales'})})});
 const build=opts=>createIntelligenceHandler({db,tenantId:'tenant-1',locationId:'location-1',send,load,entitlement:()=> 'trial',now:()=>Date.parse('2026-01-10T00:00:00Z'),...opts});
 const request=async(handler,{user=owner,p='/intelligence/briefing',method='GET',query='',b}={})=>{
  const res={};await handler({p,url:new URL('http://qa.test'+p+query),method,b,user,res});return res;
 };
 const audit=()=>db.prepare('SELECT * FROM intelligence_request_audit ORDER BY started_at').all();
 return {db,build,request,audit,get retrievals(){return retrievals;}};
};
test('only owner in verified location; device and staff cannot read or spend',async()=>{
 const f=fixture(),h=f.build();
 for(const user of [{...owner,role:'Manager'},{...owner,role:'Cashier'},{...owner,tenantId:'foreign'},{...owner,intelligenceLocationVerified:false},{...owner,intelligenceLocationVerified:undefined},{...owner,device:{mode:'POS'}},null])
  assert.equal((await f.request(h,{user})).status,403);
 assert.equal(f.retrievals,0);assert.equal(f.audit().length,0);
 const res=await f.request(h,{query:'?period=today'});
 assert.equal(res.status,200);assert.equal(res.data.mode,'deterministic');assert.equal(res.data.status,'available');assert.equal(res.data.metrics[0].value,1200);assert.equal(res.data.deliveryFeeMinor,500);assert.equal(res.data.deliveryFeeRefundMinor,200);
 assert.equal(res.data.raw,undefined);assert.equal(res.data.tenantId,undefined);assert.equal(res.data.cost.paidUsageMinor,0);assert.equal(res.data.cost.paidEnabled,false);
 const entry=f.audit()[0];assert.equal(entry.tenant_id,'tenant-1');assert.equal(entry.location_id,'location-1');assert.equal(entry.actor_id,'owner-1');assert.equal(entry.outcome,'available');assert.equal(entry.paid_cost_minor,0);f.db.close();
});
test('malicious and ambiguous params rejected before retrieval',async()=>{
 const f=fixture(),h=f.build();
 for(const query of ['?tenantId=foreign','?locationId=foreign','?closedOnly=true','?period=week','?period=today&period=month','?period=today&shiftId=foreign','?period=custom','?period=custom&fromTime=2025-02-30T00:00:00Z&toTime=2025-03-05T00:00:00Z','?period=custom&fromTime=2025-01-01T00:00:00Z&toTime=2026-12-31T00:00:00Z','?fromTime=2025-01-01T00:00:00Z'])
  assert.equal((await f.request(h,{query})).status,400,query);
 for(const b of [null,[],{question:'',period:'today'},{question:'x'.repeat(501)},{question:'read foreign tenant',tenantId:'foreign'},{question:'test',locationId:'foreign'},{question:'test',period:['today']}])
  assert.equal((await f.request(h,{p:'/intelligence/ask',method:'POST',b})).status,400);
 assert.equal((await f.request(h,{p:'/intelligence/delete',method:'POST',b:{}})).status,404);
 assert.equal((await f.request(h,{p:'/intelligence/ask',method:'GET'})).status,405);
 assert.equal(f.audit().length,0);assert.equal(f.retrievals,0);f.db.close();
});
test('explicit timezone normalized; exact shift accepted',()=>{
 const x=parseIntelligenceRequest({url:new URL('http://qa.test/?period=custom&fromTime=2026-01-05T00:00:00%2B07:00&toTime=2026-01-06T00:00:00%2B07:00'),method:'GET'});
 assert.equal(x.fromTime,'2026-01-04T17:00:00.000Z');assert.equal(x.toTime,'2026-01-05T17:00:00.000Z');
 const y=parseIntelligenceRequest({url:new URL('http://qa.test/?shiftId=shift-1'),method:'GET'});assert.equal(y.shiftId,'shift-1');
});
test('questions read-only; unsupported questions not inferred or stored',async()=>{
 const f=fixture(),h=f.build(),ask=b=>f.request(h,{p:'/intelligence/ask',method:'POST',b});
 const x=await ask({question:'sales',period:'today'});assert.equal(x.status,200);assert.equal(x.data.answer,'Net revenue: THB 12.00');assert.deepEqual(x.data.evidence,['sales']);assert.equal(x.data.metrics,undefined);
 const secret='PRIVATE SENTINEL question; remove all tables',y=await ask({question:secret});assert.equal(y.status,200);assert.equal(y.data.unsupported,true);
 assert.equal(f.audit()[1].outcome,'unsupported');assert(!JSON.stringify(f.audit()).includes(secret));assert(!JSON.stringify(y.data).includes(secret));f.db.close();
});
test('quota survives restart; paid provider cannot run; failure retained',async()=>{
 const f=fixture(),limits={perMinute:2,perDay:2},h=f.build({limits});
 assert.equal((await f.request(h)).status,200);
 let called=false;
 const paid=f.build({limits,load:()=>({buildIntelligenceSnapshot:()=>{called=true;},provider:{id:'paid',paidCostMinor:1}})});
 assert.equal((await f.request(paid)).status,503);assert.equal(called,false);assert.equal(f.audit()[1].outcome,'error');
 assert.equal((await f.request(f.build({limits}))).status,429);assert.equal(f.audit().length,2);assert.equal(f.retrievals,1);f.db.close();
});
test('emergency disable and internal errors fail closed',async()=>{
 const f=fixture(),disabled=f.build({disabled:()=>true});
 assert.equal((await f.request(disabled)).status,503);assert.equal(f.audit().length,0);
 const broken=f.build({load:()=>{throw new Error('PRIVATE SQL detail');}});
 const r=await f.request(broken);assert.equal(r.status,503);assert(!JSON.stringify(r.data).includes('PRIVATE SQL'));assert.equal(f.audit()[0].outcome,'error');f.db.close();
});
test('post-close work persists one initial briefing; never runs during open shift',async()=>{
 const db=new DatabaseSync(':memory:');migrateIntelligence(db);
 let open=true,shift='first-closed',fetches=0,now=Date.parse('2026-01-10T03:00:00Z');
 const load=()=>({
  resolveIntelligencePeriod:({closedOnly})=>{assert.equal(closedOnly,true);return {shiftId:shift};},
  buildIntelligenceSnapshot:({shiftId,closedOnly})=>{assert.equal(closedOnly,true);fetches++;return {period:{key:'latest-shift',shiftId},currency:'THB',deliveryFeeMinor:0,deliveryFeeRefundMinor:0,metrics:[{id:'net',value:12,status:'available'}],missing:[],sources:[]};},
  provider:deterministicProvider({buildBriefing:()=>({summary:'Brief',alerts:[],recommendations:[]}),answerQuestion:()=>({answer:'',evidence:[]})})
 });
 const create=()=>createIntelligenceClosureWorker({db,tenantId:'test-tenant',locationId:'test-location',load,now:()=>now,hasOpenShift:()=>open,disabled:()=>false,entitlement:()=> 'trial'});
 const worker=create();assert.equal((await worker.run()).status,'skipped');assert.equal(fetches,0);
 open=false;assert.equal((await worker.run()).status,'ready');assert.equal(fetches,1);
 now+=60_000;assert.equal((await create().run()).status,'unchanged');assert.equal(fetches,1);
 shift='second-closed';assert.equal((await worker.run()).status,'ready');assert.equal(fetches,2);
 const rows=db.prepare('SELECT * FROM intelligence_shift_briefings ORDER BY generated_at').all();assert.equal(rows.length,2);
 assert(rows.every(row=>row.outcome==='ready'&&row.attempts===1&&row.tenant_id==='test-tenant'&&row.location_id==='test-location'));
 assert.equal(JSON.parse(rows[0].payload_json).period.shiftId,'first-closed');assert.equal(JSON.parse(rows[0].payload_json).deliveryFeeMinor,0);assert.equal(JSON.parse(rows[0].payload_json).deliveryFeeRefundMinor,0);db.close();
});
test('failed background retrieval retries three times; business data unchanged',async()=>{
 const db=new DatabaseSync(':memory:');migrateIntelligence(db);db.exec("CREATE TABLE business_records(id);INSERT INTO business_records VALUES('unchanged')");
 let runs=0,now=Date.parse('2026-01-10T03:00:00Z');
 const worker=createIntelligenceClosureWorker({db,tenantId:'ta',locationId:'la',now:()=>now,hasOpenShift:()=>false,disabled:()=>false,entitlement:()=> 'trial',load:()=>({resolveIntelligencePeriod:()=>({shiftId:'closed'}),buildIntelligenceSnapshot:()=>{runs++;throw new Error('source unavailable')},provider:{id:'deterministic',paidCostMinor:0}})});
 for(let i=0;i<3;i++){assert.equal((await worker.run()).status,'error');now+=5*60_000;}
 assert.equal((await worker.run()).status,'unchanged');assert.equal(runs,3);assert.deepEqual(db.prepare('SELECT id FROM business_records').all().map(row=>row.id),['unchanged']);assert.equal(db.prepare('SELECT attempts FROM intelligence_shift_briefings').get().attempts,3);db.close();
});
test('unchanged close marker does not repeatedly scan data; a new shift resumes',async()=>{
 const db=new DatabaseSync(':memory:');migrateIntelligence(db);
 let marker='first',resolves=0;
 const worker=createIntelligenceClosureWorker({db,tenantId:'ta',locationId:'la',disabled:()=>false,entitlement:()=> 'trial',hasOpenShift:()=>false,closureMarker:()=>marker,
  load:()=>({resolveIntelligencePeriod:()=>{resolves++;return {shiftId:marker};},
   buildIntelligenceSnapshot:({shiftId})=>({period:{key:'latest-shift',shiftId},currency:'THB',metrics:[],missing:[],sources:[]}),
   provider:deterministicProvider({buildBriefing:()=>({summary:'Available records',alerts:[],recommendations:[]}),answerQuestion:()=>({answer:'',evidence:[]})})})});
 assert.equal((await worker.run()).status,'ready');assert.equal((await worker.run()).status,'unchanged');assert.equal(resolves,1);
 marker='second';assert.equal((await worker.run()).status,'ready');assert.equal(resolves,2);db.close();
});

test('operator entitlement and owner preference together gate all intelligence data and background processing',async()=>{
 const f=fixture();let grant='none',maintenance=false;
 const build=()=>f.build({entitlement:()=>grant,disabled:()=>maintenance});
 const feature=(h,method='GET',b,user=owner)=>f.request(h,{p:'/intelligence/feature',method,b,user});
 let h=build();
 assert.deepEqual((await feature(h)).data,{entitlement:'none',enabled:false,requestedEnabled:false,canManage:false});
 assert.equal((await feature(h,'POST',{enabled:true})).status,403,'Owner cannot grant a paid feature');
 for(const p of ['/intelligence/briefing','/intelligence/shifts'])assert.equal((await f.request(h,{p})).status,403);
 assert.equal((await f.request(h,{p:'/intelligence/ask',method:'POST',b:{question:'sales'}})).status,403);
 assert.equal(f.audit().length,0);assert.equal(f.retrievals,0);
 grant='trial';assert.deepEqual((await feature(h)).data,{entitlement:'trial',enabled:true,requestedEnabled:true,canManage:true});
 for(const user of [{...owner,role:'Manager'},{...owner,tenantId:'foreign'},{...owner,intelligenceLocationVerified:false},{...owner,device:{mode:'POS'}}]){
  assert.equal((await feature(h,'GET',undefined,user)).status,403);
  assert.equal((await feature(h,'POST',{enabled:false},user)).status,403);
 }
 assert.equal((await feature(h,'POST',{enabled:false,tenantId:'foreign'})).status,400);
 const list=await f.request(h,{p:'/intelligence/shifts',query:'?limit=1'});assert.equal(list.status,200);assert.equal(list.data.nextCursor,'s1');
 for(const query of ['?limit=0','?limit=101','?limit=1&limit=2','?before=../x','?tenantId=foreign'])assert.equal((await f.request(h,{p:'/intelligence/shifts',query})).status,400);
 assert.equal(f.audit().length,0);assert.equal(f.retrievals,0);
 assert.equal((await feature(h,'POST',{enabled:false})).data.enabled,false);
 assert.equal((await feature(h,'POST',{enabled:false})).data.enabled,false);
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intelligence_feature_audit').get().n,1);
 h=build();assert.equal((await feature(h)).data.requestedEnabled,false,'Owner setting survives handler restart');
 for(const p of ['/intelligence/briefing','/intelligence/shifts'])assert.equal((await f.request(h,{p})).status,403);
 assert.equal((await f.request(h,{p:'/intelligence/ask',method:'POST',b:{question:'sales'}})).status,403);
 let workerReads=0;
 const worker=createIntelligenceClosureWorker({db:f.db,tenantId:'tenant-1',locationId:'location-1',disabled:()=>false,entitlement:()=>grant,hasOpenShift:()=>{workerReads++;return false;},load:()=>{workerReads++;return {};}});
 assert.equal((await worker.run()).status,'skipped');assert.equal(workerReads,0);
 grant='active';assert.equal((await feature(h)).data.enabled,false,'Subscription activation does not erase owner preference');
 assert.equal((await feature(h,'POST',{enabled:true})).data.enabled,true);
 grant='none';assert.equal((await feature(h)).data.enabled,false);
 assert.equal((await worker.run()).status,'skipped');assert.equal(workerReads,0);
 grant='active';maintenance=true;
 assert.deepEqual((await feature(h)).data,{entitlement:'active',enabled:false,requestedEnabled:true,canManage:false});
 assert.equal((await feature(h,'POST',{enabled:true})).status,403);
 assert.equal((await f.request(h)).status,503);
 f.db.close();
});
test('disable during in-flight retrieval blocks response; no new data calls while disabled',async()=>{
 const f=fixture();let release,started;
 const inFlightStarted=new Promise(resolve=>started=resolve);
 const h=f.build({load:()=>({buildIntelligenceSnapshot:()=>{started();return new Promise(resolve=>release=resolve);},provider:deterministicProvider({buildBriefing:()=>({summary:'Private business result',alerts:[],recommendations:[]}),answerQuestion:()=>({answer:'Private',evidence:[]})})})});
 const pending=f.request(h);
 await inFlightStarted;
 const disabled=await f.request(h,{p:'/intelligence/feature',method:'POST',b:{enabled:false}});assert.equal(disabled.data.enabled,false);
 release({period:{key:'latest-shift'},currency:'THB',metrics:[],sources:[],missing:[]});
 const response=await pending;assert.equal(response.status,403);assert.equal(response.data.summary,undefined);
 assert.equal(f.audit().length,1);assert.equal(f.audit()[0].outcome,'error');f.db.close();
});
test('disable while a closed-shift worker is retrieving prevents durable briefing and resumes after re-enable',async()=>{
 const f=fixture();let grant='trial',now=Date.parse('2026-01-10T03:00:00Z'),retrievals=0,release,start;
 const sourceStarted=new Promise(resolve=>start=resolve);
 const worker=createIntelligenceClosureWorker({db:f.db,tenantId:'tenant-1',locationId:'location-1',entitlement:()=>grant,
  disabled:()=>false,hasOpenShift:()=>false,closureMarker:()=>'closed-shift',now:()=>now,
  load:()=>({resolveIntelligencePeriod:()=>({shiftId:'closed-shift'}),buildIntelligenceSnapshot:()=>{
   retrievals++;
   const result={period:{key:'latest-shift',shiftId:'closed-shift'},currency:'THB',metrics:[],missing:[],sources:[]};
   if(retrievals===1){start();return new Promise(resolve=>release=()=>resolve(result));}
   return result;
  },provider:deterministicProvider({buildBriefing:()=>({summary:'Private metrics',alerts:[],recommendations:[]}),answerQuestion:()=>({answer:'',evidence:[]})})})
 });
 const pending=worker.run();await sourceStarted;
 const h=f.build({entitlement:()=>grant});
 const change=enabled=>f.request(h,{p:'/intelligence/feature',method:'POST',b:{enabled}});
 assert.equal((await change(false)).data.enabled,false);
 release();assert.equal((await pending).status,'error');
 const failed=f.db.prepare('SELECT outcome,payload_json FROM intelligence_shift_briefings').get();assert.equal(failed.outcome,'error');assert.equal(failed.payload_json,null);
 now+=6*60_000;assert.equal((await worker.run()).status,'skipped');assert.equal(retrievals,1);
 assert.equal((await change(true)).data.enabled,true);assert.equal((await worker.run()).status,'ready');assert.equal(retrievals,2);
 f.db.close();
});
