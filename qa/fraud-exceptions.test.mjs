import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {migrateFraudAudit,appendFraudAudit,readFraudAudit,verifyFraudAudit} from '../fraud-audit.mjs';
import {createFraudExceptionService,parseExceptionFilters} from '../fraud-exceptions.mjs';
const T='tenant-fixture',L='loc-fixture',env={PLATFORM_TENANT_ID:T,PLATFORM_LOCATION_ID:L};
const owner={id:'owner',username:'Owner fixture',role:'Owner',tenantId:T,printLocationVerified:true};
const staff={id:'staff',username:'Staff fixture',role:'Cashier',tenantId:T,device:{id:'device-fixture',mode:'POS',tenantId:T,locationId:L}};
const otherEnv={PLATFORM_TENANT_ID:'other',PLATFORM_LOCATION_ID:'other-loc'},foreign={...owner,id:'foreign',tenantId:'other'};
const q=(extra={})=>new URLSearchParams({from:'2026-12-01T00:00:00.000Z',to:'2027-02-01T00:00:00.000Z',...extra});
function setup(){
 const db=new DatabaseSync(':memory:');
 db.exec("CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,opened_at TEXT,closed_at TEXT); INSERT INTO shifts VALUES('overnight','tenant-fixture','loc-fixture','2026-12-01T23:59:00.000Z','2026-12-02T03:00:00.000Z'); CREATE TABLE stock_settings(tenant_id TEXT,location_id TEXT,timezone TEXT); INSERT INTO stock_settings VALUES('tenant-fixture','loc-fixture','Asia/Bangkok');");
 migrateFraudAudit(db);
 const first=appendFraudAudit(db,staff,{type:'ticket.cleared',requestId:'clear-1',shiftId:'overnight',referenceId:'cart-fixture',original:{items:[{name:'Synthetic item',priceMinor:1000}],totalMinor:1000},revised:null},env);
 appendFraudAudit(db,staff,{type:'ticket.item_removed',requestId:'remove-1',shiftId:'overnight',referenceId:'cart-fixture',original:{quantity:2},revised:{quantity:1}},env);
 appendFraudAudit(db,staff,{type:'ticket.opened',requestId:'open-1',shiftId:'overnight',referenceId:'cart-fixture'},env);
 appendFraudAudit(db,foreign,{type:'ticket.cleared',requestId:'foreign-1',referenceId:'foreign-sensitive-reference'},otherEnv);
 const provider={id:'stock',collect:({scope,from,to})=>{assert.equal(scope.tenantId,T);return {exceptions:[{id:'stock-synthetic-id',category:'stock',type:'stock.variance',severity:'high',timestamp:'2026-12-02T03:00:00.000Z',shiftId:'overnight',description:'Fixture stock discrepancy',financialExposureMinor:200,currency:'THB',evidence:{kind:'stock_count',id:'stock-count-fixture'}}],sources:[{id:'stock',status:'partial',detail:'Synthetic example only.'}]}},evidence:()=>({kind:'stock_count',id:'stock-count-fixture',detail:'Synthetic stock evidence'})};
 const service=createFraudExceptionService({db,env,providers:[provider],now:()=>new Date().toISOString()});
 return {db,service,first};
}
test('scope, owner-only, actual opening-date basis, coverage, filters and safe exposure',async()=>{
 const {db,service,first}=setup();try{
  const result=await service.list(owner,q({from:'2026-12-01T00:00:00.000Z',to:'2026-12-02T00:00:00.000Z'}));
  assert.equal(result.exceptions.length,3);assert.equal(result.exceptions.find(x=>x.id==='audit:'+first.id).financialExposureMinor,null);assert.equal(result.exceptions.some(x=>x.type==='ticket.opened'),false);assert.equal(result.sources.find(x=>x.id==='qr').status,'unavailable');assert.equal(result.sources.find(x=>x.id==='stock').status,'partial');assert.ok(!JSON.stringify(result).includes('foreign-sensitive-reference'));assert.equal((await service.list(owner,q({staffId:'staff',severity:'warning'}))).exceptions.length,1);
  assert.equal((await service.list(owner,q({shiftId:'other-shift'}))).exceptions.length,0);assert.deepEqual(service.context(owner),{timezone:'Asia/Bangkok',timezoneVerified:true});
  await assert.rejects(service.list(staff,q()),{status:403});await assert.rejects(service.list(foreign,q()),{status:403});await assert.rejects(service.list({...owner,printLocationVerified:false},q()),{status:403});await assert.rejects(service.list({...owner,device:staff.device},q()),{status:403});
 }finally{db.close();}
});
test('evidence linked, append only reviews, CAS conflict, exact replay and no business changes',async()=>{
 const {db,service,first}=setup();try{
  const id='audit:'+first.id,e=await service.evidence(owner,q(),id);assert.equal(e.record.original.items[0].priceMinor,1000);assert.deepEqual(e.reviewHistory,[]);
  const req={status:'under_review',reason:'Checking fixture',requestId:randomUUID(),expectedReviewSequence:null};
  const r=await service.review(owner,q(),id,req);assert.equal(r.status,'under_review');assert.equal(r.replayed,false);
  const replay=await service.review(owner,q(),id,req);assert.equal(replay.replayed,true);assert.equal(replay.reviewSequence,r.reviewSequence);
  await assert.rejects(service.review(owner,q(),id,{...req,reason:'Different'}),{status:409});
  await assert.rejects(service.review(owner,q(),id,{...req,requestId:randomUUID(),status:'resolved'}),{status:409});
  await assert.rejects(service.review(staff,q(),id,req),{status:403});
  const newer=await service.review(owner,q(),id,{status:'explained',reason:'Verified correction',requestId:randomUUID(),expectedReviewSequence:r.reviewSequence});
  assert.equal(newer.status,'explained');assert.equal((await service.review(owner,q(),id,req)).status,'explained');
  const detail=await service.evidence(owner,q(),id);assert.equal(detail.reviewHistory.length,2);assert.equal(detail.reviewHistory[1].reason,'Checking fixture');
  assert.equal((await service.list(owner,q({status:'explained'}))).exceptions.length,1);
  assert.throws(()=>db.prepare("UPDATE fraud_audit_events SET reason='changed' WHERE event_type='exception.reviewed'").run());
  assert.throws(()=>db.prepare("DELETE FROM fraud_audit_events WHERE event_type='exception.reviewed'").run());
  assert.equal(verifyFraudAudit(db,owner,env).valid,true);
  assert.equal(readFraudAudit(db,owner,{type:'ticket.cleared'},env).rows.length,1);
 }finally{db.close();}
});
test('source failure, bad provider record, missing full source evidence explicit, tamper denies review',async()=>{
 const {db,service,first}=setup();try{
  const badService=createFraudExceptionService({db,env,providers:[{id:'qr',collect:()=>({exceptions:[{id:'bad'}],sources:[{id:'bank',status:'available'}]})},{id:'cash',collect:()=>{throw Error('private raw exception');}}]});
  const r=await badService.list(owner,q());assert.equal(r.sources.find(x=>x.id==='qr').status,'unavailable');assert.equal(r.sources.find(x=>x.id==='cash').status,'unavailable');assert.ok(!JSON.stringify(r).includes('private raw exception'));
  const missing=await service.evidence(owner,q(),'stock-synthetic-id');assert.equal(missing.record.id,'stock-count-fixture');
  await assert.rejects(service.evidence(owner,q(),'foreign-guessed'),{status:404});
  db.exec('DROP TRIGGER fraud_audit_no_update');db.prepare('UPDATE fraud_audit_events SET reason=? WHERE id=?').run('tamper',first.id);
  const damaged=await service.list(owner,q());assert.equal(damaged.sources.find(x=>x.id==='audit').status,'unavailable');assert.equal(damaged.exceptions.some(x=>x.type==='ticket.cleared'),false);
  const integrity=damaged.exceptions.find(x=>x.type==='audit.integrity_failed');assert.ok(integrity?.reviewDisabled);assert.equal((await service.evidence(owner,q(),integrity.id)).record.check.valid,false);
  await assert.rejects(service.review(owner,q(),integrity.id,{status:'resolved',reason:'no',requestId:randomUUID(),expectedReviewSequence:null}),{status:409});
 }finally{db.close();}
});
test('strict query and review boundaries deny unsupported scope, date, body',async()=>{
 const {db,service,first}=setup();try{
  for(const query of [q({tenantId:'other'}),q({from:'bad'}),q({from:'2026-01-01T00:00:00.000Z'}),q({severity:'invented'}),new URLSearchParams(q().toString()+'&from=2026-12-01T00%3A00%3A00.000Z')])assert.throws(()=>parseExceptionFilters(query),{status:400});
  await assert.rejects(service.review(owner,q(),'audit:'+first.id,{status:'resolved',reason:'',requestId:randomUUID(),expectedReviewSequence:null}),{status:400});
  await assert.rejects(service.review(owner,q(),'audit:'+first.id,{status:'resolved',reason:'test',requestId:randomUUID(),expectedReviewSequence:null,tenantId:'other'}),{status:400});
 }finally{db.close();}
});
test('reviewed derived case retained when a discrepancy is no longer reported',async()=>{
 const {db}=setup();let issue=true;
 const evidence={kind:'stock_count',id:'historic-count'};
 const provider={id:'inventory',covers:['stock'],collect:()=>({exceptions:issue?[{id:'derived-case',category:'stock',type:'stock.variance',severity:'high',timestamp:'2026-12-02T01:00:00.000Z',shiftId:'overnight',description:'Review fixture count',evidence}]:[],sources:[{id:'stock',status:'available'}]}),evidence:()=>({kind:evidence.kind,id:evidence.id,detail:'Original source reference'})};
 const service=createFraudExceptionService({db,env,providers:[provider]});
 try{
  const range=q({from:'2026-12-01T00:00:00.000Z',to:'2026-12-02T00:00:00.000Z'});
  const first=await service.review(owner,range,'derived-case',{status:'under_review',reason:'Check',requestId:randomUUID(),expectedReviewSequence:null});
  issue=false;const rows=await service.list(owner,range);const derived=rows.exceptions.find(x=>x.id==='derived-case');
  assert.equal(derived.archived,true);assert.equal(derived.status,'under_review');assert.equal(rows.sources.filter(x=>x.id==='stock').length,1);
  const source=await service.evidence(owner,range,'derived-case');assert.equal(source.record.id,'historic-count');assert.equal(source.exception.archived,true);
  await service.review(owner,range,'derived-case',{status:'resolved',reason:'Original record reconciled',requestId:randomUUID(),expectedReviewSequence:first.reviewSequence});
  assert.equal((await service.evidence(owner,range,'derived-case')).reviewHistory.length,2);
 }finally{db.close();}
});
test('legacy PR141 cleared ticket reads exact tenant/location and deduplicates central audit replay',async()=>{
 const {db,service}=setup();try{
  db.exec('CREATE TABLE cleared_ticket_audit(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT,request_id TEXT,ticket_id TEXT,actor_id TEXT,actor_name TEXT,device_id TEXT,client_device_id TEXT,shift_id TEXT,created_at TEXT,snapshot TEXT,total_minor INTEGER)');
  const add=db.prepare('INSERT INTO cleared_ticket_audit VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for(const [row,tenant,loc,request] of [['legacy-only',T,L,'legacy-clear'],['dup',T,L,'clear-1'],['foreign','other','other-loc','other-clear']])add.run(row,tenant,loc,request,'cart-fixture','staff','Synthetic Staff','device-fixture','client-fixture',null,'2026-12-02T01:00:00.000Z',JSON.stringify({items:[{name:'Original cart item',quantity:1,unitPriceMinor:55}]}),55);
  const list=await service.list(owner,q());assert.equal(list.exceptions.some(x=>x.id==='legacy-clear:legacy-only'),true);assert.equal(list.exceptions.some(x=>x.id==='legacy-clear:dup'),false);assert.equal(list.exceptions.some(x=>x.id==='legacy-clear:foreign'),false);
  const detail=await service.evidence(owner,q(),'legacy-clear:legacy-only');assert.equal(detail.record.snapshot.items[0].name,'Original cart item');assert.equal(detail.exception.financialExposureMinor,null);assert.equal(detail.record.observedTicketValueMinor,55);
 }finally{db.close();}
});
test('cash variance is not invented: only real non-zero closed shift discrepancy with known currency has exposure',async()=>{
 const {db,service}=setup();try{
  for(const [id,cash] of [['v1',{varianceMinor:-725,currency:'THB'}],['v2',{varianceMinor:300}],['v3',{varianceMinor:0,currency:'THB'}]])appendFraudAudit(db,staff,{type:'shift.closed',requestId:id,shiftId:'overnight',revised:cash},env);
  const rows=(await service.list(owner,q({type:'cash.variance'}))).exceptions;
  assert.equal(rows.length,2);assert.equal(rows.find(r=>r.currency==='THB').financialExposureMinor,725);assert.equal(rows.find(r=>r.currency===null).financialExposureMinor,null);
 }finally{db.close();}
});
test('stock and kitchen calculated evidence retains bounded scoped fields, strips arbitrary secret payload',async()=>{
 const {db}=setup();try{
  const service=createFraudExceptionService({db,env,providers:[{id:'stock',collect:()=>({exceptions:[{id:'stock-proof',category:'stock',type:'ingredient_variance',severity:'warning',timestamp:'2026-12-02T01:00:00.000Z',description:'Recorded count mismatch',evidence:{kind:'stock_count_item',id:'count:item',details:{countId:'count',itemId:'item',expected:10,closing:8,difference:-2,privateImage:'no',observations:[{shiftId:'shift',unit:'g',difference:-2,token:'no'}]}}}],sources:[{id:'stock',status:'available'}]})}]});
  const record=(await service.evidence(owner,q(),'stock-proof')).record;
  assert.equal(record.details.expected,10);assert.equal(record.details.closing,8);assert.equal(record.details.observations[0].difference,-2);assert.ok(!JSON.stringify(record).includes('privateImage'));assert.ok(!JSON.stringify(record).includes('token'));assert.ok(record.detail.includes('direct source reader is not connected'));
 }finally{db.close();}
});
