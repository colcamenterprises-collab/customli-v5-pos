import {randomUUID} from 'node:crypto';

const PERIODS=new Set(['latest-shift','today','yesterday','7d','month','lastMonth','custom']);
const INPUT_FIELDS=new Set(['period','fromTime','toTime','shiftId']);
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
 return Object.freeze({id:'deterministic',paidCostMinor:0,briefing:s=>buildBriefing(s),ask:(s,q)=>answerQuestion(s,q)});
}
async function loadModules(){
 const [data,insights]=await Promise.all([import('./intelligence-data.mjs'),import('./intelligence-insights.mjs')]);
 return {buildIntelligenceSnapshot:data.buildIntelligenceSnapshot,resolveIntelligencePeriod:data.resolveIntelligencePeriod,provider:deterministicProvider(insights)};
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
function verifyProvider(provider){
 if(provider?.id!=='deterministic'||provider.paidCostMinor!==0)throw new Error('Provider not approved.');
}
function verifyBriefing(result){
 if(typeof result?.summary!=='string'||!Array.isArray(result.alerts)||!Array.isArray(result.recommendations))throw new Error('Invalid briefing.');
 return result;
}
export function createIntelligenceHandler({db,tenantId,locationId,send,settlementReader,load=loadModules,now=Date.now,disabled=()=>process.env.V5_INTELLIGENCE_DISABLED==='1',limits={perMinute:20,perDay:200}}){
 if(!Number.isInteger(limits.perMinute)||limits.perMinute<1||limits.perMinute>60||!Number.isInteger(limits.perDay)||limits.perDay<1||limits.perDay>1000)throw new Error('Invalid intelligence quota.');
 let loaded;
 return async function handleIntelligence({p,url,method,b,user,res}){
  let scope,id;
  try{
   if(!['/intelligence/briefing','/intelligence/ask'].includes(p))return send(res,404,{message:'Not found.'});
   const action=p.endsWith('/ask')?'ask':'briefing';
   if(method!==(action==='ask'?'POST':'GET'))return send(res,405,{message:'This action uses a different request method.'});
   scope=permittedScope(user,tenantId,locationId);
   if(disabled())fail(503,'Intelligence is temporarily disabled.');
   if(action==='ask'&&url.searchParams.size)fail(400,'Send question parameters in the request body.');
   const request=parseIntelligenceRequest({url,method,body:b}),started=now();
   id=reserve(db,scope,action,request.period,started,limits);
   const {buildIntelligenceSnapshot,provider}=await (loaded??=Promise.resolve().then(load).catch(e=>{loaded=undefined;throw e;}));
   verifyProvider(provider);
   const {question,...params}=request;
   const snapshot={...await buildIntelligenceSnapshot({db,user,tenantId,locationId,...params,settlementReader,now:new Date(started)}),tenantId,locationId};
   const status=snapshotStatus(snapshot);
   const {period,currency,metrics,comparisons=[],channels=[],paymentVariances=[],menu=[],stock=[],purchasing=[],missing,sources}=snapshot;
   const initial=period.shiftId?db.prepare('SELECT generated_at,outcome FROM intelligence_shift_briefings WHERE tenant_id=? AND location_id=? AND shift_id=?').get(tenantId,locationId,period.shiftId):null;
   // Response allowlist; never echo question, identity or raw business rows.
   const base={period,currency,sources,mode:provider.id,status,initialBriefing:initial?{status:initial.outcome,generatedAt:initial.generated_at?new Date(initial.generated_at).toISOString():null}:null,cost:{currency:'USD',paidUsageMinor:0,paidEnabled:false},requestId:id};
   let response,outcome=status;
   if(action==='briefing'){
    const result=verifyBriefing(await provider.briefing(snapshot));
    response={...base,metrics,comparisons,channels,paymentVariances,menu,stock,purchasing,missing,summary:result.summary,alerts:result.alerts,recommendations:result.recommendations};
   }else{
    const result=await provider.ask(snapshot,question);
    if(typeof result?.answer!=='string'||!Array.isArray(result.evidence))throw new Error('Invalid answer.');
    const unsupported=result.unsupported===true;
    if(unsupported)outcome='unsupported';
    response={...base,answer:result.answer,evidence:result.evidence,unsupported};
   }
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
export function createIntelligenceClosureWorker({db,tenantId,locationId,settlementReader,load=loadModules,hasOpenShift=()=>true,closureMarker=()=>undefined,now=Date.now,disabled=()=>process.env.V5_INTELLIGENCE_DISABLED==='1'||process.env.V5_INTELLIGENCE_AUTO_BRIEFING!=='1'}){
 let busy=false,loaded,lastMarker,finishedMarker,preClaimFailures=0,retryAfter=0;
 const serviceUser=Object.freeze({id:'intelligence-system',tenantId,role:'Owner',intelligenceLocationVerified:true});
 const run=async()=>{
  if(busy||!tenantId||!locationId||disabled())return {status:'skipped'};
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
   if(typeof modules.resolveIntelligencePeriod!=='function')return {status:'unavailable'};
   started=now();
   const base={db,user:serviceUser,tenantId,locationId,period:'latest-shift',settlementReader,now:new Date(started)};
   const period=await modules.resolveIntelligencePeriod(base);
   shiftId=period?.shiftId;
   if(!shiftId||hasOpenShift())return {status:'skipped'};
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
   if(snapshot?.period?.shiftId!==shiftId)throw new Error('Briefing shift mismatch.');
   const status=snapshotStatus(snapshot),briefing=verifyBriefing(await modules.provider.briefing(snapshot));
   const payload=JSON.stringify({period:snapshot.period,currency:snapshot.currency,status,metrics:snapshot.metrics,summary:briefing.summary,alerts:briefing.alerts,recommendations:briefing.recommendations,missing:snapshot.missing,sources:snapshot.sources,mode:'deterministic'});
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
