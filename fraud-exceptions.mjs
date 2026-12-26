// Owner-only consolidated exception projection. This is not a financial ledger.
import {createHash} from 'node:crypto';
import {fraudAuditScope,readFraudAudit,appendFraudAudit,verifyFraudAudit} from './fraud-audit.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const categorySet=new Set(['financial','pos','cash_drawer','kitchen','stock']);
const severitySet=new Set(['info','warning','high','critical']);
const statusSet=new Set(['new','under_review','explained','resolved']);
const availability=new Set(['available','partial','unavailable']);
const severityRank={info:0,warning:1,high:2,critical:3};
const identifier=/^[a-zA-Z0-9_.:-]{1,128}$/;
const opaqueReference=/^[^\x00-\x20\x7f]{1,300}$/;
const evidenceReference=/^[^\x00-\x1f\x7f]{1,512}$/;
const utc=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const maxRows=5000, maxDays=93;
const cleanText=(str,max=240)=>typeof str==='string'?str.trim().slice(0,max):'';
const validTime=t=>typeof t==='string'&&utc.test(t)&&Number.isFinite(Date.parse(t))&&new Date(t).toISOString()===t;
const supportedProviders=Object.freeze(['cash','payments','grab','qr','cash_drawer','kitchen','stock']);
const auditTypes=Object.freeze({
 'ticket.cleared':['pos','warning','Unpaid ticket cleared','Review ticket contents and surrounding sales.'],
 'ticket.item_removed':['pos','info','Ticket item removed','Ordinary correction may be legitimate; compare ticket history.'],
 'ticket.quantity_reduced':['pos','info','Ticket quantity reduced','Ordinary correction may be legitimate; compare ticket history.'],
 'ticket.payment_cancelled':['pos','warning','Payment cancelled','Review ticket and payment evidence.'],
 'ticket.exit_attempted':['pos','warning','POS exit with unpaid ticket','Review ticket history.'],
 'ticket.abandoned':['pos','warning','Unpaid ticket abandoned','Review ticket recovery and shift records.'],
 'ticket.late_sync':['pos','warning','Ticket synchronized after closure','Review the late client checkpoint; it does not reopen a paid ticket.'],
 'ticket.unpaid_at_shift_close':['pos','high','Unpaid ticket at shift closure','Review the ticket and kitchen evidence.'],
 'ticket.order_cancelled':['pos','warning','Order cancelled','Review original and cancelled values.'],
 'payment.corrected':['financial','info','Payment method corrected','Review original and revised payment method.'],
 'cash.movement':['financial','info','Cash movement recorded','Review authorisation, receipt and drawer evidence.'],
 'drawer.authorization.unavailable':['cash_drawer','warning','Drawer authorization unavailable','Review the registered POS device and related transaction. Physical drawer movement is unknown.'],
 'drawer.command.denied':['cash_drawer','warning','Drawer command denied','Review the blocked attempt and registered device. No physical movement is confirmed.'],
 'discount.applied':['financial','info','Discount applied','Review value and authorisation.'],
 'refund.recorded':['financial','warning','Refund recorded','Review authorisation and original receipt.'],
 'price.overridden':['financial','warning','Price overridden','Review value and authorisation.'],
 'order.cancelled':['pos','warning','Order cancelled','Review order and kitchen evidence.'],
 'cash.variance':['financial','warning','Cash count discrepancy','Review opening cash, recorded movements and counted cash.'],
 'audit.integrity_failed':['pos','critical','Audit integrity check failed','Preserve evidence and investigate integrity before correction.']
});
const owner=(user,env)=>{if(user?.role!=='Owner'||user?.device)fail(403,'Owner Dashboard access is required.');return fraudAuditScope(user,env);};
const optionalId=(x,name)=>{if(x==null||x==='')return null;if(typeof x!=='string'||!opaqueReference.test(x))fail(400,'Invalid '+name+'.');return x;};
export function parseExceptionFilters(q){
 const input=q instanceof URLSearchParams?q:new URLSearchParams(q||{});
 const permitted=new Set(['from','to','shiftId','staffId','deviceId','type','severity','category','status']);
 for(const k of input.keys())if(!permitted.has(k)||input.getAll(k).length!==1)fail(400,'Invalid filter.');
 const from=input.get('from'),to=input.get('to');
 if(!validTime(from)||!validTime(to)||Date.parse(to)<=Date.parse(from)||Date.parse(to)-Date.parse(from)>maxDays*86400000)fail(400,'Choose an exact date range of up to 93 days.');
 const result={from,to,shiftId:optionalId(input.get('shiftId'),'shift'),staffId:optionalId(input.get('staffId'),'staff'),deviceId:optionalId(input.get('deviceId'),'device'),type:optionalId(input.get('type'),'type')};
 for(const [k,allowed] of [['severity',severitySet],['category',categorySet],['status',statusSet]]){
  const v=input.get(k); if(v&&!allowed.has(v))fail(400,'Invalid '+k+'.');result[k]=v||null;
 }
 return result;
}
function readAuditWindow(db,user,filters,env){
 let beforeSequence,rows=[];
 do{
  const out=readFraudAudit(db,user,{from:filters.from,to:new Date(Date.parse(filters.to)-1).toISOString(),basis:'shift_opened',shiftId:filters.shiftId||undefined,beforeSequence,limit:Math.min(200,maxRows-rows.length)},env);
  if(!Array.isArray(out?.rows))throw new Error('Audit source response is invalid.');
  rows.push(...out.rows);
  beforeSequence=out.nextBeforeSequence??null;
 }while(beforeSequence!=null&&rows.length<maxRows);
 return {rows,truncated:beforeSequence!=null};
}
function auditProjection(row){
 if(row.type==='shift.closed'){
  const variance=row.revised?.varianceMinor,currency=row.revised?.currency;
  if(!Number.isSafeInteger(variance)||variance===0)return null;
  return {id:'audit:'+row.id,category:'financial',type:'cash.variance',severity:'warning',description:'Cash count discrepancy',recommendedAction:'Review opening cash, recorded movements and counted cash.',timestamp:row.serverTimestamp,shiftId:row.shiftId||null,staffId:row.actorId||null,staffName:row.actorName||null,deviceId:row.deviceId||null,financialExposureMinor:/^[A-Z]{3}$/.test(currency||'')?Math.abs(variance):null,currency:/^[A-Z]{3}$/.test(currency||'')?currency:null,evidence:{kind:'audit_event',id:row.id}};
 }
 let rule=auditTypes[row.type];
 if(!rule&&['denied','failed','rejected'].includes(row.outcome)){
  if(row.type.startsWith('ticket.')||row.type.startsWith('order.'))rule=['pos','warning','POS action was blocked or failed','Review the recorded reason and operation.'];
  else if(row.type.startsWith('payment.')||row.type.startsWith('cash.')||row.type.startsWith('discount.')||row.type.startsWith('refund.'))rule=['financial','warning','Financial action was blocked or failed','Review the recorded reason and operation.'];
 }
 if(!rule)return null;
 const [category,severity,description,recommendedAction]=rule;
 // Unpaid cart value, ordinary corrections, discounts, payment reclassification and cash movements are NOT proven loss.
 return {id:'audit:'+row.id,category,type:row.type,severity,description,recommendedAction,timestamp:row.serverTimestamp,shiftId:row.shiftId||null,staffId:row.actorId||null,staffName:row.actorName||null,deviceId:row.deviceId||null,financialExposureMinor:null,currency:null,evidence:{kind:'audit_event',id:row.id}};
}
function computedDetails(kind,value){
 if(!['stock_count_item','kds_order','kds_event','kitchen_outbox','print_job','pos_order'].includes(kind)||!value||typeof value!=='object'||Array.isArray(value))return null;
 const allowed=new Set(['countId','itemId','name','unit','opening','received','adjustments','used','wastage','expected','closing','difference','tolerance','orderId','parentJobId','kitchenOrderId','sourceOrderId','eventId','shiftId']);
 const safe=Object.fromEntries(Object.entries(value).filter(([key,v])=>allowed.has(key)&&(v===null||typeof v==='string'&&v.length<=512||Number.isFinite(v))));
 if(Array.isArray(value.observations)){
  safe.observations=value.observations.slice(0,1000).map(o=>Object.fromEntries(Object.entries(o||{}).filter(([key,v])=>['shiftId','countId','difference','unit'].includes(key)&&(v===null||typeof v==='string'&&v.length<=512||Number.isFinite(v)))));
  if(value.observations.length>1000)safe.observationsTruncated=true;
 }
 return safe;
}
function normalizeProjection(raw){
 if(!raw||!identifier.test(raw.id||'')||!categorySet.has(raw.category)||!identifier.test(raw.type||'')||!severitySet.has(raw.severity)||!validTime(raw.timestamp)||!identifier.test(raw.evidence?.kind||'')||!evidenceReference.test(raw.evidence?.id||''))throw new Error('Invalid exception projection.');
 const description=cleanText(raw.description),recommendedAction=cleanText(raw.recommendedAction)||'Review the supporting evidence.';
 if(!description)throw new Error('Exception description required.');
 const money=raw.financialExposureMinor;
 if(money!=null&&(!Number.isSafeInteger(money)||money<0||!(/^[A-Z]{3}$/).test(raw.currency||'')))throw new Error('Invalid financial exposure.');
 // No HTML, arbitrary URL, provider free-form payload, secrets or screenshots are accepted.
 const details=computedDetails(raw.evidence.kind,raw.evidence.details);
 return {id:raw.id,category:raw.category,type:raw.type,severity:raw.severity,timestamp:raw.timestamp,operationalDate:/^\d{4}-\d{2}-\d{2}$/.test(raw.operationalDate||'')?raw.operationalDate:null,shiftId:optionalId(raw.shiftId,'shift'),staffId:optionalId(raw.staffId,'staff'),staffName:cleanText(raw.staffName,100)||null,deviceId:optionalId(raw.deviceId,'device'),description,recommendedAction,financialExposureMinor:money??null,currency:money==null?null:raw.currency,evidence:{kind:raw.evidence.kind,id:raw.evidence.id,...(details?{details}:{})}};
}
function normalizeSources(raw,id){
 if(!Array.isArray(raw)||!raw.length)throw new Error('Provider source coverage is required.');
 return raw.map(s=>{
  if(!identifier.test(s.id||'')||!availability.has(s.status))throw new Error('Invalid provider coverage.');
  return {provider:id,id:s.id,status:s.status,detail:cleanText(s.detail,240)};
 });
}
function latestReviews(db,user,id,env,limit=50,beforeSequence){
 return readFraudAudit(db,user,{type:'exception.reviewed',referenceId:id,limit,beforeSequence},env);
}
function stateOf(out){
 const row=out?.rows?.[0];
 if(!row)return {status:'new',reviewSequence:null};
 if(!statusSet.has(row.revised?.status))throw new Error('Invalid review history.');
 return {status:row.revised.status,reviewSequence:row.sequence};
}
function readLegacyClears(db,scope,filters){
 const has=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cleared_ticket_audit'").get();
 if(!has)return {rows:[],legacyCoverage:'unavailable'};
 const cols=db.prepare('PRAGMA table_info(shifts)').all().map(c=>c.name);
 const location=cols.includes('location_id')?" AND s.location_id=c.location_id":"";
 const basis=cols.includes('tenant_id')&&cols.includes('opened_at')?"COALESCE((SELECT strftime('%Y-%m-%dT%H:%M:%fZ',s.opened_at) FROM shifts s WHERE s.id=c.shift_id AND s.tenant_id=c.tenant_id"+location+"),c.created_at)":"c.created_at";
 const rows=db.prepare("SELECT c.id,c.ticket_id,c.actor_id,c.actor_name,c.device_id,c.shift_id,c.created_at FROM cleared_ticket_audit c WHERE c.tenant_id=? AND c.location_id=? AND "+basis+">=? AND "+basis+"<?"+(filters.shiftId?' AND c.shift_id=?':'')+" AND NOT EXISTS(SELECT 1 FROM fraud_audit_events a WHERE a.tenant_id=c.tenant_id AND a.location_id=c.location_id AND a.actor_id=c.actor_id AND a.request_id=c.request_id AND a.event_type='ticket.cleared') ORDER BY c.created_at DESC,c.id DESC LIMIT ?").all(scope.tenantId,scope.locationId,filters.from,filters.to,...(filters.shiftId?[filters.shiftId]:[]),2001);
 return {rows:rows.slice(0,2000),legacyCoverage:'partial',truncated:rows.length>2000};
}
function legacyEvidence(db,scope,id){
 const row=db.prepare('SELECT id,ticket_id,actor_id,actor_name,device_id,client_device_id,shift_id,created_at,snapshot,total_minor FROM cleared_ticket_audit WHERE id=? AND tenant_id=? AND location_id=?').get(id,scope.tenantId,scope.locationId);
 if(!row)fail(404,'Legacy ticket evidence not found.');
 return {kind:'legacy_cleared_ticket',id:row.id,ticketId:row.ticket_id,staffId:row.actor_id,staffName:row.actor_name,deviceId:row.device_id,clientDeviceReference:row.client_device_id,shiftId:row.shift_id,timestamp:row.created_at,observedTicketValueMinor:row.total_minor,snapshot:JSON.parse(row.snapshot),detail:'Legacy client-observed ticket snapshot; not independently verified.'};
}
function snapshotBasis(db,scope,row){
 if(!row.shiftId)return row.timestamp;
 try{
  const columns=db.prepare('PRAGMA table_info(shifts)').all().map(c=>c.name);
  if(!columns.includes('tenant_id')||!columns.includes('opened_at'))return row.timestamp;
  const loc=columns.includes('location_id');
  const found=db.prepare('SELECT opened_at FROM shifts WHERE id=? AND tenant_id=?'+(loc?' AND location_id=?':'')).get(row.shiftId,scope.tenantId,...(loc?[scope.locationId]:[]));
  if(found?.opened_at&&Number.isFinite(Date.parse(found.opened_at)))return new Date(found.opened_at).toISOString();
 }catch{}
 return row.timestamp;
}
function readReviewSnapshots(db,user,env,filters){
 let cursor,seen=new Set(),remaining=maxRows,items=[];
 do{
  const r=readFraudAudit(db,user,{type:'exception.reviewed',beforeSequence:cursor,limit:Math.min(200,remaining)},env);
  for(const event of r.rows){
   if(seen.has(event.referenceId))continue;seen.add(event.referenceId);
   const snapshot=event.revised?.exceptionSnapshot;
   if(!snapshot||!validTime(snapshot.basisTimestamp)||snapshot.basisTimestamp<filters.from||snapshot.basisTimestamp>=filters.to)continue;
   try{const row=normalizeProjection(snapshot.row);if(row.id!==event.referenceId)continue;items.push({row,source:identifier.test(snapshot.source||'')?snapshot.source:'audit'});}catch{}
  }
  cursor=r.nextBeforeSequence;remaining-=r.rows.length;
 }while(cursor!=null&&remaining>0);
 return {items,truncated:cursor!=null};
}
function matching(row,f){return (!f.shiftId||row.shiftId===f.shiftId)&&(!f.staffId||row.staffId===f.staffId)&&(!f.deviceId||row.deviceId===f.deviceId)&&(!f.type||row.type===f.type)&&(!f.severity||row.severity===f.severity)&&(!f.category||row.category===f.category);}
function sortRows(a,b){return b.timestamp.localeCompare(a.timestamp)||severityRank[b.severity]-severityRank[a.severity]||a.id.localeCompare(b.id);}
export function createFraudExceptionService({db,env=process.env,providers=[],now=()=>new Date().toISOString()}){
 const providerMap=new Map(),covered=new Set();
 for(const provider of providers){
  if(!identifier.test(provider.id||'')||providerMap.has(provider.id)||typeof provider.collect!=='function')throw new Error('Invalid exception source registration.');
  const domains=provider.covers??(supportedProviders.includes(provider.id)?[provider.id]:[]);
  if(!Array.isArray(domains)||domains.some(id=>!supportedProviders.includes(id)||covered.has(id))||new Set(domains).size!==domains.length)throw new Error('Invalid exception source domain registration.');
  for(const id of domains)covered.add(id);providerMap.set(provider.id,{...provider,covers:domains});
 }
 async function collect(user,filters){
  const scope=owner(user,env),asOf=now();
  const events=new Map(),projections=new Map(),integrity=verifyFraudAudit(db,user,env),sources=[];
  if(!integrity.valid){
   const failure=integrity.firstFailure||{},key=createHash('sha256').update(JSON.stringify([scope.tenantId,scope.locationId,failure.sequence??null,failure.id??null])).digest('hex');
   const row=normalizeProjection({id:'integrity:'+key,category:'pos',type:'audit.integrity_failed',severity:'critical',description:'Audit integrity check failed',recommendedAction:'Preserve evidence and investigate integrity before correction.',timestamp:asOf,evidence:{kind:'audit_integrity',id:key}});
   projections.set(row.id,{row,provider:null,integrity});
   sources.push({provider:'audit',id:'audit',status:'unavailable',detail:'Audit integrity check failed.'});
  }else{
   const {rows,truncated}=readAuditWindow(db,user,filters,env);
   for(const event of rows){const raw=auditProjection(event);if(!raw)continue;const item=normalizeProjection(raw);events.set(item.id,event);projections.set(item.id,{row:item,provider:null});}
   sources.push({provider:'audit',id:'audit',status:truncated?'partial':'available',detail:truncated?'Audit result limit reached. Narrow the date range.':'Recorded events only. Earlier events may not be captured.'});
   try{
    const legacy=readLegacyClears(db,scope,filters);
    for(const r of legacy.rows){
     const item=normalizeProjection({id:'legacy-clear:'+r.id,category:'pos',type:'ticket.cleared',severity:'warning',description:'Legacy unpaid ticket cleared',recommendedAction:'Review the client-observed ticket; cart value is not a confirmed loss.',timestamp:r.created_at,shiftId:r.shift_id,staffId:r.actor_id,staffName:r.actor_name,deviceId:r.device_id,evidence:{kind:'legacy_cleared_ticket',id:r.id}});
     projections.set(item.id,{row:item,provider:null,source:'legacy_cleared_tickets'});
    }
    sources.push({provider:'audit',id:'legacy_cleared_tickets',status:legacy.legacyCoverage,detail:legacy.truncated?'Legacy ticket result limit reached. Narrow the date range.':legacy.legacyCoverage==='unavailable'?'Legacy ticket audit is not connected.':'Legacy client-observed records have no central audit hash chain.'});
   }catch{sources.push({provider:'audit',id:'legacy_cleared_tickets',status:'unavailable',detail:'Legacy ticket audit could not be verified.'});}
  }
  for(const id of supportedProviders)if(!covered.has(id))sources.push({provider:id,id,status:'unavailable',detail:'Source is not connected.'});
  for(const [id,provider] of providerMap){
   try{
    const result=await provider.collect({db,user,scope,from:filters.from,to:filters.to,asOf,shiftId:filters.shiftId});
    const coverage=normalizeSources(result.sources,id);
    if(!Array.isArray(result.exceptions)||result.exceptions.length>maxRows)throw new Error('Source result limit exceeded.');
    const pending=new Map();
    for(const raw of result.exceptions){const row=normalizeProjection(raw);if(projections.has(row.id)||pending.has(row.id))throw new Error('Duplicate exception ID.');pending.set(row.id,{row,provider});}
    for(const [id,value] of pending)projections.set(id,value);
    sources.push(...coverage);
   }catch{
    for(const domain of provider.covers.length?provider.covers:[id])sources.push({provider:id,id:domain,status:'unavailable',detail:'Source could not be verified.'});
   }
  }
  // Reviewed exceptions remain inspectable after a derived discrepancy stops matching.
  // Persisted observation is only written by the explicit owner review POST, never a GET.
  if(integrity.valid){
   const history=readReviewSnapshots(db,user,env,filters);
   if(history.truncated)sources.push({provider:'audit',id:'review_history',status:'partial',detail:'Review history result limit reached.'});
   for(const item of history.items)if(!projections.has(item.row.id))projections.set(item.row.id,{row:item.row,provider:providerMap.get(item.source)||null,archived:true,source:item.source});
  }
  const all=Array.from(projections.values()).filter(({row})=>matching(row,filters));
  if(all.length>maxRows)fail(422,'Narrow the date range to review all matching exceptions.');
  const visible=all.map(({row,provider,archived,source})=>({...row,...(integrity.valid?stateOf(latestReviews(db,user,row.id,env,1)):{status:'new',reviewSequence:null,reviewDisabled:true}),source:source||provider?.id||'audit',archived:archived===true})).filter(row=>!filters.status||row.status===filters.status).sort(sortRows);
  return {asOf,filters,exceptions:visible,sources,events,projections,integrityValid:integrity.valid};
 }
 async function list(user,q){const {events,projections,...publicResult}=await collect(user,parseExceptionFilters(q));return publicResult;}
 async function locate(user,q,id){
  id=optionalId(id,'exception');if(!id)fail(404,'Exception not found.');
  // Locate against the same scoped date+shift window; presentation filters may no longer match after a review.
  const f=parseExceptionFilters(q);
  const result=await collect(user,{...f,staffId:null,deviceId:null,type:null,severity:null,category:null,status:null});
  const matched=result.projections.get(id);
  if(!matched||!matching(matched.row,{shiftId:f.shiftId}))fail(404,'Exception not found.');
  let event=result.events.get(id);
  if(!event&&matched.archived&&matched.row.evidence.kind==='audit_event')event=readFraudAudit(db,user,{id:matched.row.evidence.id,limit:1},env).rows[0];
  return {...matched,event,scope:owner(user,env),filters:f,integrityValid:result.integrityValid};
 }
 async function evidence(user,q,id,beforeSequence){
  const found=await locate(user,q,id);
  const before=beforeSequence==null?undefined:Number(beforeSequence);
  if(beforeSequence!=null&&(!Number.isSafeInteger(before)||before<=0))fail(400,'Invalid review page.');
  const review=found.integrityValid?latestReviews(db,user,id,env,50,before):{rows:[],nextBeforeSequence:null},latest=found.integrityValid?stateOf(latestReviews(db,user,id,env,1)):{status:'new',reviewSequence:null,reviewDisabled:true};
  let record;
  if(found.integrity){record={...found.row.evidence,check:found.integrity};}
  else if(found.event){const e=found.event;record={kind:'audit_event',id:e.id,type:e.type,timestamp:e.serverTimestamp,deviceTimestamp:e.deviceTimestamp,actorId:e.actorId,actorName:e.actorName,deviceId:e.deviceId,shiftId:e.shiftId,referenceId:e.referenceId,original:e.original,revised:e.revised,reason:e.reason,authorizedBy:e.authorizedBy,outcome:e.outcome};}
  else if(found.row.evidence.kind==='legacy_cleared_ticket'){
   try{record=legacyEvidence(db,found.scope,found.row.evidence.id);}
   catch{record={...found.row.evidence,detail:'Legacy ticket audit could not be verified.'};}
  }
  else if(found.row.evidence.kind==='fraud_audit'){
   const e=readFraudAudit(db,user,{id:found.row.evidence.id,limit:1},env).rows[0];
   if(e&&found.integrityValid)record={kind:'fraud_audit',id:e.id,type:e.type,timestamp:e.serverTimestamp,actorId:e.actorId,actorName:e.actorName,deviceId:e.deviceId,shiftId:e.shiftId,referenceId:e.referenceId,original:e.original,revised:e.revised,reason:e.reason,authorizedBy:e.authorizedBy,outcome:e.outcome};
   else record={...found.row.evidence,detail:'Source evidence could not be verified.'};
  }
  else if(typeof found.provider?.evidence==='function'){
   try{record=await found.provider.evidence({db,user,scope:found.scope,row:found.row,from:found.filters.from,to:found.filters.to});}
   catch{record={...found.row.evidence,detail:'Source evidence could not be verified.'};}
  }
  else record={...found.row.evidence,detail:found.row.evidence.details?'Scoped computed evidence and underlying source references; direct source reader is not connected.':'Source reference only. Full evidence reader is not connected.'};
  return {exception:{...found.row,...latest,archived:found.archived===true},record,reviewHistory:review.rows.map(e=>({sequence:e.sequence,status:e.revised.status,previousStatus:e.original?.status,reason:e.reason,authorId:e.actorId,authorName:e.actorName,timestamp:e.serverTimestamp})),nextBeforeSequence:review.nextBeforeSequence??null};
 }
 async function review(user,q,id,b){
  const found=await locate(user,q,id);
  if(!found.integrityValid)fail(409,'Audit integrity must be restored before recording reviews.');
  if(!b||Object.keys(b).some(k=>!['status','reason','requestId','expectedReviewSequence'].includes(k))||!statusSet.has(b.status)||typeof b.reason!=='string'||!b.reason.trim()||b.reason.length>500||typeof b.requestId!=='string'||!(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i).test(b.requestId)||!(b.expectedReviewSequence===null||(Number.isSafeInteger(b.expectedReviewSequence)&&b.expectedReviewSequence>0)))fail(400,'Review status, reason and request reference are required.');
  db.exec('SAVEPOINT fraud_exception_review');
  try{
   let prior, cursor;
   // Exact scope + reference. Recover an identical previously accepted request even after a later review.
   // A bounded history walk avoids silent replay of an existing request if an unusually large review history exists.
   for(let pages=0;pages<20;pages++){
    const result=latestReviews(db,user,id,env,200,cursor);
    prior=result.rows.find(e=>e.requestId===b.requestId);
    if(prior||result.nextBeforeSequence==null)break;
    if(pages===19)fail(409,'Review history is too large; contact support.');
    cursor=result.nextBeforeSequence;
   }
   const state=stateOf(latestReviews(db,user,id,env,1)),reason=b.reason.trim();
   if(prior){
    if(prior.actorId!==user.id||prior.revised?.status!==b.status||prior.reason!==reason||(prior.original?.reviewSequence??null)!==b.expectedReviewSequence)fail(409,'Review request was already used with different details.');
    db.exec('RELEASE fraud_exception_review');return {...state,replayed:true};
   }
   if(state.reviewSequence!==b.expectedReviewSequence)fail(409,'This exception review changed. Refresh before saving.');
   const exceptionSnapshot={row:found.row,source:found.source||found.provider?.id||'audit',basisTimestamp:snapshotBasis(db,found.scope,found.row)};
   appendFraudAudit(db,user,{type:'exception.reviewed',requestId:b.requestId,referenceId:found.row.id,original:state,revised:{status:b.status,exceptionSnapshot},reason,outcome:'recorded',authorizedBy:user.id},env);
   const updated=stateOf(latestReviews(db,user,id,env,1));
   if(updated.status!==b.status||updated.reviewSequence===state.reviewSequence)fail(409,'Review was not recorded.');
   db.exec('RELEASE fraud_exception_review');return {...updated,replayed:false};
  }catch(e){db.exec('ROLLBACK TO fraud_exception_review');db.exec('RELEASE fraud_exception_review');throw e;}
 }
 function context(user){const scope=owner(user,env);let timezone=null;
  try{const row=db.prepare('SELECT timezone FROM stock_settings WHERE tenant_id=? AND location_id=?').get(scope.tenantId,scope.locationId);if(row?.timezone){new Intl.DateTimeFormat('en',{timeZone:row.timezone});timezone=row.timezone;}}catch{}
  return {timezone:timezone||'UTC',timezoneVerified:timezone!==null};}
 return {list,evidence,review,context};
}
export function createFraudExceptionHandler(opts){
 const service=createFraudExceptionService(opts);
 return async ({p,method,url,b,user,res,send})=>{
  if(p==='/anti-theft/exceptions/context'&&method==='GET'){if([...url.searchParams].length)fail(400,'Invalid context filter.');return send(res,200,service.context(user));}
  if(p==='/anti-theft/exceptions'&&method==='GET')return send(res,200,await service.list(user,url.searchParams));
  const match=/^\/anti-theft\/exceptions\/([a-zA-Z0-9_.:-]{1,128})\/(evidence|reviews)$/.exec(p);
  if(!match)fail(404,'Exception route not found.');
  if(match[2]==='evidence'&&method==='GET'){
   const q=new URLSearchParams(url.searchParams),before=q.get('beforeReviewSequence');
   if(q.getAll('beforeReviewSequence').length>1)fail(400,'Invalid review page.');
   q.delete('beforeReviewSequence');return send(res,200,await service.evidence(user,q,match[1],before));
  }
  if(match[2]==='reviews'&&method==='POST')return send(res,200,await service.review(user,url.searchParams,match[1],b));
  fail(405,'Method not allowed.');
 };
}
