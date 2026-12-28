import {randomUUID} from 'node:crypto';
import {configuredClosureQueue,migrateIntelligenceClosureQueue,discoverIntelligenceClosures,claimIntelligenceClosure,finishIntelligenceClosure,failIntelligenceClosure,readIntelligenceClosureState,readIntelligenceClosureCoverage} from './intelligence-closure-queue.mjs';

const PERIODS=new Set(['latest-shift','today','yesterday','7d','month','lastMonth','custom']);
const INPUT_FIELDS=new Set(['period','fromTime','toTime','shiftId','locale']);
const MINUTE=60_000,DAY=86_400_000,MAX_RANGE=366*DAY;
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
function timestamp(v){
 if(typeof v!=='string'||!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/.test(v))fail(400,'Use a date and time with an explicit timezone.');
 const y=Number(v.slice(0,4)),m=Number(v.slice(5,7)),d=Number(v.slice(8,10)),h=Number(v.slice(11,13)),min=Number(v.slice(14,16)),sec=Number(v.slice(17,19)),n=Date.parse(v);
 if(y<1900||m<1||m>12||d<1||d>new Date(Date.UTC(y,m,0)).getUTCDate()||h>23||min>59||sec>59||!Number.isFinite(n))fail(400,'Invalid date or time.');
 return new Date(n).toISOString();
}
export function parseIntelligenceRequest({url,method,body}){
 let input,question;
 if(method==='GET'){
  input=Object.fromEntries(url.searchParams);
  for(const [key] of url.searchParams)if(url.searchParams.getAll(key).length!==1)fail(400,'Duplicate request parameter.');
 }else{
  if(!body||typeof body!=='object'||Array.isArray(body))fail(400,'Invalid request.');
  ({question,...input}=body);
  if(typeof question!=='string'||!question.trim()||question.length>500||/[\u0000-\u001F\u007F]/.test(question.replace(/[\r\n\t]/g,'')))fail(400,'Enter a question of 1 to 500 characters.');
  question=question.trim();
 }
 for(const key of Object.keys(input))if(!INPUT_FIELDS.has(key))fail(400,'Unsupported request parameter.');
 const period=input.period??'latest-shift';
 if(typeof period!=='string'||!PERIODS.has(period))fail(400,'Choose a supported reporting period.');
 const result={period};
 if(input.locale!==undefined){if(typeof input.locale!=='string'||!['en','th'].includes(input.locale))fail(400,'Choose a supported reporting language.');result.locale=input.locale;}
 if(input.shiftId!==undefined){
  if(typeof input.shiftId!=='string'||!/^[A-Za-z0-9._-]{1,128}$/.test(input.shiftId)||period!=='latest-shift')fail(400,'Choose a valid exact shift.');
  result.shiftId=input.shiftId;
 }
 if(period==='custom'){
  const fromTime=timestamp(input.fromTime),toTime=timestamp(input.toTime),length=Date.parse(toTime)-Date.parse(fromTime);
  if(length<=0||length>MAX_RANGE)fail(400,'Choose a date range of up to 366 days.');
  Object.assign(result,{fromTime,toTime});
 }else if(input.fromTime!==undefined||input.toTime!==undefined)fail(400,'Date boundaries require a custom period.');
 return {...result,question};
}

// Additive migration: no order, shift, stock or financial record is changed.
export function migrateIntelligence(db){
 db.exec(`CREATE TABLE IF NOT EXISTS intelligence_request_audit(
  id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,actor_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('briefing','ask')),period_key TEXT NOT NULL,
  started_at INTEGER NOT NULL,completed_at INTEGER,outcome TEXT NOT NULL CHECK(outcome IN ('started','available','partial','missing','unsupported','error')),
  http_status INTEGER,provider TEXT NOT NULL,paid_cost_minor INTEGER NOT NULL CHECK(paid_cost_minor=0)
 );CREATE INDEX IF NOT EXISTS intelligence_audit_scope_time ON intelligence_request_audit(tenant_id,location_id,started_at);
 CREATE TABLE IF NOT EXISTS intelligence_shift_briefings(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('running','ready','error')),
  attempts INTEGER NOT NULL CHECK(attempts BETWEEN 1 AND 3),
  attempted_at INTEGER NOT NULL,generated_at INTEGER,payload_json TEXT,
  PRIMARY KEY(tenant_id,location_id,shift_id)
 );CREATE TABLE IF NOT EXISTS intelligence_feature_settings(
  tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,requested_enabled INTEGER NOT NULL CHECK(requested_enabled IN (0,1)),
  updated_at INTEGER NOT NULL,actor_id TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id)
 );CREATE TABLE IF NOT EXISTS intelligence_feature_audit(
  id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,actor_id TEXT NOT NULL,
  requested_enabled INTEGER NOT NULL CHECK(requested_enabled IN (0,1)),changed_at INTEGER NOT NULL
 );`);
}
function reserve(db,scope,action,period,now,{perMinute,perDay}){
 db.exec('BEGIN IMMEDIATE');
 try{
  const count=since=>db.prepare('SELECT count(*) AS n FROM intelligence_request_audit WHERE tenant_id=? AND location_id=? AND started_at>=?').get(scope.tenantId,scope.locationId,since).n;
  if(count(now-MINUTE)>=perMinute||count(now-DAY)>=perDay)fail(429,'Intelligence usage limit reached. Try again later.');
  const id=randomUUID();
  db.prepare(`INSERT INTO intelligence_request_audit(id,tenant_id,location_id,actor_id,action,period_key,started_at,outcome,provider,paid_cost_minor) VALUES(?,?,?,?,?,?,?,'started','deterministic',0)`).run(id,scope.tenantId,scope.locationId,scope.actorId,action,period,now);
  db.exec('COMMIT');return id;
 }catch(e){db.exec('ROLLBACK');throw e;}
}
function finish(db,scope,id,status,outcome,now){
 db.prepare('UPDATE intelligence_request_audit SET completed_at=?,http_status=?,outcome=? WHERE id=? AND tenant_id=? AND location_id=?').run(now,status,outcome,id,scope.tenantId,scope.locationId);
}
// Model-independent provider contract. Only zero-cost deterministic execution
// is registered. Adding a paid provider requires actual approved spend limits.
export function deterministicProvider({buildBriefing,answerQuestion}){
 if(typeof buildBriefing!=='function'||typeof answerQuestion!=='function')throw new Error('Intelligence engine is unavailable.');
 return Object.freeze({id:'deterministic',paidCostMinor:0,briefing:(s,locale)=>buildBriefing(s,locale),ask:(s,q,locale)=>answerQuestion(s,q,locale)});
}
async function loadModules(){
 const [data,insights]=await Promise.all([import('./intelligence-data.mjs'),import('./intelligence-insights.mjs')]);
 return {buildIntelligenceSnapshot:data.buildIntelligenceSnapshot,resolveIntelligencePeriod:data.resolveIntelligencePeriod,listIntelligenceShifts:data.listIntelligenceShifts,proveScope:data.proveIntelligenceScope,provider:deterministicProvider(insights)};
}
function snapshotStatus(snapshot){
 if(!snapshot||typeof snapshot!=='object'||!snapshot.period||typeof snapshot.currency!=='string'||!Array.isArray(snapshot.metrics)||!Array.isArray(snapshot.sources)||!Array.isArray(snapshot.missing))throw new Error('Invalid intelligence snapshot.');
 let any=false,all=true;
 for(const m of snapshot.metrics){
  if(!m||typeof m.id!=='string'||!['available','partial','missing'].includes(m.status)||m.value!==null&&!(typeof m.value==='number'&&Number.isFinite(m.value)))throw new Error('Invalid intelligence metric.');
  if(m.value!==null&&m.status!=='missing')any=true;
  if(m.status!=='available'||m.value===null)all=false;
 }
 return !any?'missing':all&&!snapshot.missing.length?'available':'partial';
}
function permittedScope(user,tenantId,locationId){
 // Scope comes from service config and auth introspection, NEVER client input.
 if(!tenantId||!locationId||!user?.id||user.role!=='Owner'||user.device||user.tenantId!==tenantId||user.intelligenceLocationVerified!==true)fail(403,'Intelligence requires owner access to this restaurant location.');
 return {tenantId,locationId,actorId:user.id};
}
// Entitlement is operator-controlled per dedicated service. Owner preference
// cannot grant, purchase or renew a paid feature. Missing/invalid config is off.
export function configuredIntelligenceEntitlement(){
 const e=process.env.V5_INTELLIGENCE_ENTITLEMENT;
 return e==='trial'||e==='active'?e:'none';
}
function featureState(db,scope,entitlement,emergency=false){
 const configured=entitlement(),state=configured==='trial'||configured==='active'?configured:'none';
 const row=db.prepare('SELECT requested_enabled FROM intelligence_feature_settings WHERE tenant_id=? AND location_id=?').get(scope.tenantId,scope.locationId);
 const requestedEnabled=row?row.requested_enabled===1:state!=='none';
 const canManage=state!=='none'&&!emergency;
 return {entitlement:state,enabled:canManage&&requestedEnabled,requestedEnabled,canManage};
}
function setFeaturePreference(db,scope,enabled,entitlement,disabled,now){
 db.exec('BEGIN IMMEDIATE');
 try{
  const current=featureState(db,scope,entitlement,disabled());
  if(!current.canManage)fail(403,'Intelligence is not enabled for this restaurant subscription.');
  if(current.requestedEnabled!==enabled){
   db.prepare(`INSERT INTO intelligence_feature_settings(tenant_id,location_id,requested_enabled,updated_at,actor_id) VALUES(?,?,?,?,?)
    ON CONFLICT(tenant_id,location_id) DO UPDATE SET requested_enabled=excluded.requested_enabled,updated_at=excluded.updated_at,actor_id=excluded.actor_id`).run(scope.tenantId,scope.locationId,Number(enabled),now,scope.actorId);
   db.prepare('INSERT INTO intelligence_feature_audit(id,tenant_id,location_id,actor_id,requested_enabled,changed_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),scope.tenantId,scope.locationId,scope.actorId,Number(enabled),now);
  }
  const result=featureState(db,scope,entitlement,disabled());
  db.exec('COMMIT');return result;
 }catch(e){db.exec('ROLLBACK');throw e;}
}
function requireEnabled(db,scope,entitlement,disabled){
 if(disabled())fail(503,'Intelligence is temporarily disabled.');
 if(!featureState(db,scope,entitlement).enabled)fail(403,'Kitchen Intelligence is disabled for this restaurant.');
}
function shiftListParams(url){
 for(const [key] of url.searchParams)if(!['limit','before'].includes(key)||url.searchParams.getAll(key).length!==1)fail(400,'Invalid shift list parameter.');
 const raw=url.searchParams.get('limit'),before=url.searchParams.get('before');
 if(raw!==null&&(!/^(?:[1-9]|[1-9][0-9]|100)$/.test(raw)))fail(400,'Choose up to 100 shifts.');
 if(before!==null&&!/^[A-Za-z0-9._-]{1,128}$/.test(before))fail(400,'Invalid shift page cursor.');
 return {limit:raw===null?100:Number(raw),...(before===null?{}:{before})};
}
function verifyProvider(provider){
 if(provider?.id!=='deterministic'||provider.paidCostMinor!==0)throw new Error('Provider not approved.');
}
function verifyBriefing(result){
 if(typeof result?.summary!=='string'||!Array.isArray(result.alerts)||!Array.isArray(result.recommendations))throw new Error('Invalid briefing.');
 return result;
}
function readClosureProjection({db,scope,period,started,disabled,env}){
 let closureBriefing=null,closureCoverage=null;
 try{if(period.shiftId&&period.status==='closed')closureBriefing=readIntelligenceClosureState({db,scope,shiftId:period.shiftId});closureCoverage=readIntelligenceClosureCoverage({db,scope});}catch{closureCoverage={coverage:'unavailable',checkedAt:null};}
 const queueConfig=configuredClosureQueue(scope,env,started);
 const activeQueue=queueConfig.state==='enabled'&&env.V5_INTELLIGENCE_AUTO_BRIEFING==='1'&&!disabled();
 if(closureCoverage){const checked=Date.parse(closureCoverage.checkedAt),fresh=Number.isFinite(checked)&&checked<=started&&started-checked<=3*MINUTE,mismatch=activeQueue&&closureCoverage.activationFrom!==queueConfig.from;closureCoverage={...closureCoverage,...(mismatch?{coverage:'unavailable'}:{}),monitorState:mismatch?'configuration_mismatch':activeQueue?(fresh?'checked':'stale'):'not_enabled'};}
 else if(queueConfig.state!=='unconfigured')closureCoverage={coverage:'unavailable',checkedAt:null,monitorState:activeQueue?'not_checked':'not_enabled'};
 const closureState=closureBriefing||(period.shiftId&&period.status==='closed'&&queueConfig.state!=='unconfigured'?{status:queueConfig.state==='enabled'&&Date.parse(period.toTime)>=Date.parse(queueConfig.from)?'not_discovered':'unavailable',coverage:queueConfig.state==='enabled'&&Date.parse(period.toTime)>=Date.parse(queueConfig.from)?'pending':'unavailable',businessDate:period.businessDate??null,generatedAt:null}:null);
 return {closureBriefing:closureState,closureQueueCoverage:closureCoverage};
}
function closureStatusParams(url){
 const keys=[...url.searchParams.keys()],id=url.searchParams.get('shiftId');
 if(keys.length!==1||keys[0]!=='shiftId'||typeof id!=='string'||!/^[A-Za-z0-9._-]{1,128}$/.test(id))fail(400,'Choose exactly one verified closed shift.');
 return id;
}
function closedMetadataPeriod(period,shiftId){
 if(period?.shiftId!==shiftId||period.status!=='closed'||period.timezone!=='Asia/Bangkok')fail(404,'Closed shift not found.');
 let fromTime,toTime;
 try{fromTime=timestamp(period.fromTime);toTime=timestamp(period.toTime);}catch{fail(409,'Shift timing could not be verified.');}
 if(Date.parse(toTime)<Date.parse(fromTime)||period.businessDate!==new Date(Date.parse(fromTime)+7*60*60*1000).toISOString().slice(0,10))fail(409,'Shift timing could not be verified.');
 return {key:'shift',shiftId,status:'closed',fromTime,toTime,businessDate:period.businessDate,timezone:'Asia/Bangkok'};
}
export function createIntelligenceHandler({db,tenantId,locationId,send,settlementReader,load=loadModules,now=Date.now,disabled=()=>process.env.V5_INTELLIGENCE_DISABLED==='1',entitlement=configuredIntelligenceEntitlement,limits={perMinute:20,perDay:200},closureQueueEnvironment=()=>process.env}){
 if(!Number.isInteger(limits.perMinute)||limits.perMinute<1||limits.perMinute>60||!Number.isInteger(limits.perDay)||limits.perDay<1||limits.perDay>1000)throw new Error('Invalid intelligence quota.');
 let loaded,metadataReads=[];
 return async function handleIntelligence({p,url,method,b,user,res}){
  let scope,id;
  try{
   if(!['/intelligence/briefing','/intelligence/ask','/intelligence/feature','/intelligence/shifts','/intelligence/closure-status'].includes(p))return send(res,404,{message:'Not found.'});
   scope=permittedScope(user,tenantId,locationId);
   if(p==='/intelligence/feature'){
    if(!['GET','POST'].includes(method))return send(res,405,{message:'This action uses a different request method.'});
    if(url.searchParams.size)fail(400,'Unsupported request parameter.');
    if(method==='GET')return send(res,200,featureState(db,scope,entitlement,disabled()));
    if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).length!==1||typeof b.enabled!=='boolean')fail(400,'Choose whether Kitchen Intelligence is enabled.');
    return send(res,200,setFeaturePreference(db,scope,b.enabled,entitlement,disabled,now()));
   }
   const action=p.endsWith('/ask')?'ask':'briefing';
   if(method!==(action==='ask'?'POST':'GET'))return send(res,405,{message:'This action uses a different request method.'});
   requireEnabled(db,scope,entitlement,disabled);
   if(p==='/intelligence/closure-status'){
    const shiftId=closureStatusParams(url),started=now();
    if(!Number.isSafeInteger(started)||started<0)throw new Error('Invalid metadata time.');
    // Metadata-only reads neither reserve nor spend the report/question quota.
    // A separate constant-memory service limit bounds aggregate payload checks.
    metadataReads=metadataReads.filter(time=>time>started-MINUTE);
    if(metadataReads.length>=12)fail(429,'Closure status is being checked too frequently. Try again later.');
    metadataReads.push(started);
    const {resolveIntelligencePeriod}=await (loaded??=Promise.resolve().then(load).catch(e=>{loaded=undefined;throw e;}));
    requireEnabled(db,scope,entitlement,disabled);
    if(typeof resolveIntelligencePeriod!=='function')throw new Error('Closure scope unavailable.');
    const selected=await resolveIntelligencePeriod({db,user,tenantId,locationId,period:'latest-shift',shiftId,closedOnly:true,now:new Date(started)});
    requireEnabled(db,scope,entitlement,disabled);
    const period=closedMetadataPeriod(selected,shiftId);
    const projection=readClosureProjection({db,scope,period,started,disabled,env:closureQueueEnvironment()});
    requireEnabled(db,scope,entitlement,disabled);
    return send(res,200,{period,...projection,mode:'deterministic',cost:{currency:'USD',paidUsageMinor:0,paidEnabled:false}});
   }
   if(p==='/intelligence/shifts'){
    const params=shiftListParams(url);
    const {listIntelligenceShifts}=await (loaded??=Promise.resolve().then(load).catch(e=>{loaded=undefined;throw e;}));
    requireEnabled(db,scope,entitlement,disabled);
    if(typeof listIntelligenceShifts!=='function')throw new Error('Shift list unavailable.');
    const result=await listIntelligenceShifts({db,user,tenantId,locationId,...params});
    requireEnabled(db,scope,entitlement,disabled);
    return send(res,200,result);
   }
   if(action==='ask'&&url.searchParams.size)fail(400,'Send question parameters in the request body.');
   const request=parseIntelligenceRequest({url,method,body:b}),started=now();
   id=reserve(db,scope,action,request.period,started,limits);
   const {buildIntelligenceSnapshot,provider}=await (loaded??=Promise.resolve().then(load).catch(e=>{loaded=undefined;throw e;}));
   requireEnabled(db,scope,entitlement,disabled);
   verifyProvider(provider);
   const {question,locale,...params}=request;
   const snapshot={...await buildIntelligenceSnapshot({db,user,tenantId,locationId,...params,settlementReader,now:new Date(started)}),tenantId,locationId};
   requireEnabled(db,scope,entitlement,disabled);
   const status=snapshotStatus(snapshot);
   const {period,currency,deliveryFeeMinor,deliveryFeeRefundMinor,metrics,comparisons=[],channels=[],paymentVariances=[],menu=[],stock=[],purchasing=[],missing,sources}=snapshot;
   const initial=period.shiftId?db.prepare('SELECT generated_at,outcome FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=?').get(tenantId,locationId,period.shiftId):null;
   // Response allowlist; never echo question, identity or raw business rows.
   const {closureBriefing:closureState,closureQueueCoverage:closureCoverage}=readClosureProjection({db,scope,period,started,disabled,env:closureQueueEnvironment()});
   const base={period,currency,sources,mode:provider.id,status,initialBriefing:initial?{status:initial.outcome,generatedAt:initial.generated_at?new Date(initial.generated_at).toISOString():null}:null,closureBriefing:closureState,closureQueueCoverage:closureCoverage,cost:{currency:'USD',paidUsageMinor:0,paidEnabled:false},requestId:id};
   let response,outcome=status;
   if(action==='briefing'){
    const result=verifyBriefing(await provider.briefing(snapshot,locale));
    response={...base,deliveryFeeMinor:Number.isSafeInteger(deliveryFeeMinor)?deliveryFeeMinor:null,deliveryFeeRefundMinor:Number.isSafeInteger(deliveryFeeRefundMinor)?deliveryFeeRefundMinor:null,metrics,comparisons,channels,paymentVariances,menu,stock,purchasing,missing,summary:result.summary,alerts:result.alerts,recommendations:result.recommendations};
   }else{
    const result=await provider.ask(snapshot,question,locale);
    if(typeof result?.answer!=='string'||!Array.isArray(result.evidence))throw new Error('Invalid answer.');
    const unsupported=result.unsupported===true;
    if(unsupported)outcome='unsupported';
    response={...base,answer:result.answer,evidence:result.evidence,unsupported};
   }
   requireEnabled(db,scope,entitlement,disabled);
   finish(db,scope,id,200,outcome,now());
   return send(res,200,response);
  }catch(e){
   const code=[400,403,404,405,409,422,429,503].includes(e?.status)?e.status:503;
   if(id)try{finish(db,scope,id,code,'error',now());}catch{}
   return send(res,code,{message:code===503?'Intelligence could not be loaded. Try again later.':code===409?'Restaurant data scope is not verified. Intelligence is unavailable for this location.':code===422?'This ledger currency or timezone is not yet supported.':e.message});
  }
 };
}

// Opt-in post-close worker. Scoped, idempotent, bounded, no paid calls or
// changes to business records. Initial briefing persisted once per closed
// shift; owner endpoints always calculate fresh data for later amendments.
function createLegacyIntelligenceClosureWorker({db,tenantId,locationId,settlementReader,load=loadModules,hasOpenShift=()=>true,closureMarker=()=>undefined,now=Date.now,disabled=()=>process.env.V5_INTELLIGENCE_DISABLED==='1'||process.env.V5_INTELLIGENCE_AUTO_BRIEFING!=='1',entitlement=configuredIntelligenceEntitlement}){
 let busy=false,loaded,lastMarker,finishedMarker,preClaimFailures=0,retryAfter=0;
 const serviceUser=Object.freeze({id:'intelligence-system',tenantId,role:'Owner',intelligenceLocationVerified:true});
 const scope={tenantId,locationId};
 const enabled=()=>{try{return !!tenantId&&!!locationId&&!disabled()&&featureState(db,scope,entitlement).enabled;}catch{return false;}};
 const run=async()=>{
  if(busy||!enabled())return {status:'skipped'};
  busy=true;
  let shiftId,started,claimed=false,marker;
  try{
   if(hasOpenShift())return {status:'skipped'};
   // A trigger marker is never returned or used as report data. It avoids
   // rescanning every source table on an unchanged closed-shift heartbeat.
   marker=closureMarker();
   if(marker===null)return {status:'skipped'};
   if(marker!==lastMarker){lastMarker=marker;preClaimFailures=0;retryAfter=0;}
   if(marker!==undefined&&marker===finishedMarker)return {status:'unchanged'};
   if(preClaimFailures>=3||now()<retryAfter)return {status:'skipped'};
   const modules=await (loaded??=Promise.resolve().then(load).catch(e=>{loaded=undefined;throw e;}));
   if(!enabled())return {status:'skipped'};
   if(typeof modules.resolveIntelligencePeriod!=='function')return {status:'unavailable'};
   started=now();
   // This worker is exclusively post-close even though the owner report can read open shifts.
   const base={db,user:serviceUser,tenantId,locationId,period:'latest-shift',closedOnly:true,settlementReader,now:new Date(started)};
   const period=await modules.resolveIntelligencePeriod(base);
   shiftId=period?.shiftId;
   if(!shiftId||hasOpenShift()||!enabled())return {status:'skipped'};
   // A retained ready row may have an immutable queue witness. Do not attempt
   // a redundant upsert against it; exact legacy replay remains unchanged.
   const ready=db.prepare("SELECT 1 FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='ready'").get(tenantId,locationId,shiftId);
   if(ready){if(marker!==undefined)finishedMarker=marker;return {status:'unchanged'};}
   const result=db.prepare(`INSERT INTO intelligence_shift_briefings(tenant_id,location_id,shift_id,outcome,attempts,attempted_at) VALUES(?,?,?,'running',1,?)
    ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET outcome='running',attempts=attempts+1,attempted_at=excluded.attempted_at
    WHERE intelligence_shift_briefings.outcome!='ready' AND intelligence_shift_briefings.attempts<3 AND intelligence_shift_briefings.attempted_at<=?`).run(tenantId,locationId,shiftId,started,started-5*MINUTE);
   if(!result.changes){
    const existing=db.prepare('SELECT outcome,attempts FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=?').get(tenantId,locationId,shiftId);
    if(marker!==undefined&&(existing?.outcome==='ready'||existing?.attempts>=3))finishedMarker=marker;
    return {status:'unchanged'};
   }
   claimed=true;
   verifyProvider(modules.provider);
   const snapshot={...await modules.buildIntelligenceSnapshot({...base,shiftId}),tenantId,locationId};
   if(!enabled())throw new Error('Intelligence was disabled during generation.');
   if(snapshot?.period?.shiftId!==shiftId)throw new Error('Briefing shift mismatch.');
   const status=snapshotStatus(snapshot),briefing=verifyBriefing(await modules.provider.briefing(snapshot));
   if(!enabled())throw new Error('Intelligence was disabled during generation.');
   const payload=JSON.stringify({period:snapshot.period,currency:snapshot.currency,deliveryFeeMinor:Number.isSafeInteger(snapshot.deliveryFeeMinor)?snapshot.deliveryFeeMinor:null,deliveryFeeRefundMinor:Number.isSafeInteger(snapshot.deliveryFeeRefundMinor)?snapshot.deliveryFeeRefundMinor:null,status,metrics:snapshot.metrics,summary:briefing.summary,alerts:briefing.alerts,recommendations:briefing.recommendations,missing:snapshot.missing,sources:snapshot.sources,mode:'deterministic'});
   db.prepare(`UPDATE intelligence_shift_briefings SET outcome='ready',generated_at=?,payload_json=? WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='running' AND attempted_at=?`).run(now(),payload,tenantId,locationId,shiftId,started);
   if(marker!==undefined)finishedMarker=marker;
   preClaimFailures=0;retryAfter=0;
   return {status:'ready',shiftId};
  }catch{
   if(claimed)try{db.prepare(`UPDATE intelligence_shift_briefings SET outcome='error' WHERE tenant_id=? AND location_id=? AND shift_id=? AND outcome='running' AND attempted_at=?`).run(tenantId,locationId,shiftId,started);}catch{}
   else{preClaimFailures++;retryAfter=now()+5*MINUTE;}
   return {status:'error'};
  }finally{busy=false;}
 };
 return Object.freeze({run});
}

// Explicit opt-in queue. Same scheduled service tick, no notification or
// business close-transaction coupling. Its persisted activation boundary
// prevents a changed environment from silently skipping retained work.
export function createIntelligenceClosureWorker(options={}){
 const {tenantId,locationId}=options,scope={tenantId,locationId};
 const clock=options.now||Date.now,config=options.closureQueueConfig||(()=>configuredClosureQueue(scope,process.env,clock()));
 const initial=config();
 if(initial.state==='unconfigured')return createLegacyIntelligenceClosureWorker(options);
 return createQueuedIntelligenceClosureWorker({...options,closureQueueConfig:config});
}
function createQueuedIntelligenceClosureWorker({db,tenantId,locationId,settlementReader,load=loadModules,now=Date.now,disabled=()=>process.env.V5_INTELLIGENCE_DISABLED==='1'||process.env.V5_INTELLIGENCE_AUTO_BRIEFING!=='1',entitlement=configuredIntelligenceEntitlement,closureQueueConfig}){
 const scope={tenantId,locationId};
 const serviceUser=Object.freeze({id:'intelligence-system',tenantId,role:'Owner',intelligenceLocationVerified:true});
 let busy=false,loaded,retryAfter=0,sourceFailures=0;
 const enabled=()=>{try{return !!tenantId&&!!locationId&&!disabled()&&featureState(db,scope,entitlement).enabled;}catch{return false;}};
 const run=async()=>{
  if(busy||!enabled())return {status:'skipped'};
  const config=closureQueueConfig();if(config.state!=='enabled')return {status:'unavailable',coverage:'unavailable'};
  if(now()<retryAfter)return {status:'unavailable',coverage:'unavailable'};
  busy=true;let job,discovered;
  try{
   const modules=await (loaded??=Promise.resolve().then(load).catch(e=>{loaded=undefined;throw e;}));
   if(!enabled()||closureQueueConfig().from!==config.from)return {status:'skipped'};
   if(typeof modules.proveScope!=='function'||typeof modules.buildIntelligenceSnapshot!=='function')throw new Error('Dedicated data source unavailable.');
   const prove=input=>modules.proveScope(input)===true;
   if(!prove({db,...scope}))throw new Error('Dedicated data source unavailable.');
   migrateIntelligenceClosureQueue(db);
   discovered=discoverIntelligenceClosures({db,scope,from:config.from,now:now(),prove});
   sourceFailures=0;retryAfter=0;
   job=claimIntelligenceClosure({db,scope,from:config.from,now:now(),prove});
   if(!job)return {status:'unchanged',discovery:discovered};
   if(job.status!=='claimed')return {...job,discovery:discovered};
   verifyProvider(modules.provider);
   const snapshot={...await modules.buildIntelligenceSnapshot({db,user:serviceUser,...scope,period:'latest-shift',shiftId:job.id,closedOnly:true,settlementReader,now:new Date(job.attemptedAt)}),...scope};
   if(!enabled()||closureQueueConfig().from!==config.from)throw new Error('Closure queue disabled during generation.');
   const p=snapshot?.period;
   if(p?.shiftId!==job.id||p.status!=='closed'||p.businessDate!==job.businessDate||Date.parse(p.fromTime)!==Date.parse(job.openedAt)||Date.parse(p.toTime)!==Date.parse(job.closedAt)||p.timezone!=='Asia/Bangkok')throw new Error('Exact closure scope mismatch.');
   const status=snapshotStatus(snapshot),briefing=verifyBriefing(await modules.provider.briefing(snapshot));
   if(!enabled()||closureQueueConfig().from!==config.from)throw new Error('Closure queue disabled during generation.');
   const period={key:'shift',shiftId:job.id,fromTime:job.openedAt,toTime:job.closedAt,timezone:'Asia/Bangkok',businessDate:job.businessDate,status:'closed',empty:false,basis:'shift-opening-date',shiftCount:1,closedShiftCount:1,openShiftCount:0};
   const payload={period,currency:snapshot.currency,deliveryFeeMinor:Number.isSafeInteger(snapshot.deliveryFeeMinor)?snapshot.deliveryFeeMinor:null,deliveryFeeRefundMinor:Number.isSafeInteger(snapshot.deliveryFeeRefundMinor)?snapshot.deliveryFeeRefundMinor:null,status,metrics:snapshot.metrics,comparisons:Array.isArray(snapshot.comparisons)?snapshot.comparisons:[],summary:briefing.summary,alerts:briefing.alerts,recommendations:briefing.recommendations,missing:snapshot.missing,sources:snapshot.sources,mode:'deterministic'};
   return {...finishIntelligenceClosure({db,scope,from:config.from,job,payload,now:now(),prove}),discovery:discovered};
  }catch{
   if(job?.status==='claimed'){try{return {...failIntelligenceClosure({db,scope,job,now:now()}),discovery:discovered};}catch{return {status:'unavailable',coverage:'unavailable'};}}
   sourceFailures=Math.min(3,sourceFailures+1);retryAfter=now()+sourceFailures*5*MINUTE;
   return {status:'unavailable',coverage:'unavailable'};
  }finally{busy=false;}
 };
 return Object.freeze({run});
}
