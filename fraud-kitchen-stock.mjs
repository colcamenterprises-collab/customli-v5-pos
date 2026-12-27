import {createHash} from 'node:crypto';
import {exactShiftStockReview} from './shift-stock-review.mjs';

const table=(db,n)=>!!db?.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(n);
const columns=(db,n)=>new Set(db.prepare('PRAGMA table_info('+n+')').all().map(r=>r.name));
const iso=t=>typeof t==='string'&&Number.isFinite(Date.parse(t))&&new Date(t).toISOString()===t;
const nonempty=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=120;
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const bad=(status,message)=>{throw Object.assign(new Error(message),{status});};
const source=(id,status,detail)=>({id,status,detail});
const idFor=(scope,category,type,id)=>'fraud-'+createHash('sha256').update(JSON.stringify([scope.tenant,scope.location,category,type,id])).digest('hex');
const formatDay=(stamp,timezone)=>{try{const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(stamp));const get=p=>parts.find(x=>x.type===p)?.value;return get('year')+'-'+get('month')+'-'+get('day');}catch{return null;}};
const sameLocation=(db,scope,allowNull)=> {
 // POS is deployed as one tenant/outlet per SQLite database. Never authorize
 // an unscoped row solely because the authenticated user belongs to this tenant.
 // The caller must independently attest dedicated deployment for legacy rows;
 // all explicit conflicting tenant/location identifiers invalidate that attestation.
 for(const n of ['shifts','orders','order_items','order_item_cost_snapshots','food_ingredients']){
  if(!table(db,n))return false;
  const cs=columns(db,n);if(!cs.has('tenant_id'))return false;
  if(db.prepare('SELECT 1 FROM '+n+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(scope.tenant))return false;
  if(!allowNull&&db.prepare('SELECT 1 FROM '+n+' WHERE tenant_id IS NULL LIMIT 1').get())return false;
  if(cs.has('location_id')&&db.prepare('SELECT 1 FROM '+n+' WHERE location_id IS NULL OR location_id<>? LIMIT 1').get(scope.location))return false;
 }
 for(const n of ['stock_settings','stock_counts','stock_movements','stock_item_policies']){
  if(!table(db,n))return false;
  if(db.prepare('SELECT 1 FROM '+n+' WHERE tenant_id IS NULL OR tenant_id<>? OR location_id IS NULL OR location_id<>? LIMIT 1').get(scope.tenant,scope.location))return false;
 }
 // A singleton configured location is an additional check, not proof of runtime ownership.
 const rows=db.prepare('SELECT tenant_id,location_id FROM stock_settings').all();
 return rows.length===1&&rows[0].tenant_id===scope.tenant&&rows[0].location_id===scope.location;
};

export function collectKitchenStockExceptions({db,kds=null,kdsScope=null,scope,from,to,dedicatedScopeVerified=false,legacyScopeVerified=false,asOf=new Date().toISOString()}={}){
 if(!db||!nonempty(scope?.tenant)||!nonempty(scope?.location))bad(403,'Verified tenant and location are required.');
 if(!iso(from)||!iso(to)||!iso(asOf)||from>=to||Date.parse(to)-Date.parse(from)>93*86400000)bad(400,'Choose a valid UTC date range of at most 93 days.');
 const exceptions=[],sources=[],seen=new Set();
 const timezone=table(db,'stock_settings')?db.prepare('SELECT timezone FROM stock_settings WHERE tenant_id=? AND location_id=?').get(scope.tenant,scope.location)?.timezone:null;
 const emit=({category,type,severity,shift=null,timestamp,staffId=null,deviceId=null,kind,id,description,details}={})=>{
  if(!iso(timestamp)||typeof id!=='string'||!id.trim()||id.length>512)return false;
  const stable=idFor(scope,category,type,id);if(seen.has(stable))return true;seen.add(stable);
  exceptions.push({id:stable,category,type,severity,status:'new',timestamp,shiftId:shift?.id??null,operationalDate:formatDay(shift?.opened_at||timestamp,timezone),staffId,deviceId,evidence:{kind,id,...(details?{details}:{})},description});
  return true;
 };
 if(!dedicatedScopeVerified||!sameLocation(db,scope,legacyScopeVerified)){
  return {exceptions,sources:[source('stock','unavailable','Dedicated POS database tenant/outlet ownership is not verified.'),source('kitchen','unavailable','Dedicated POS database tenant/outlet ownership is not verified.')]};
 }
 const owns=alias=>legacyScopeVerified?'('+alias+'.tenant_id=? OR '+alias+'.tenant_id IS NULL)':alias+'.tenant_id=?';
 const selected=db.prepare('SELECT s.id,s.opened_at,s.closed_at FROM shifts s WHERE '+owns('s')+' AND opened_at>=? AND opened_at<? ORDER BY opened_at,s.id LIMIT 1001').all(scope.tenant,from,to);
 if(selected.length>1000)return {exceptions,sources:[source('stock','partial','Shift range exceeds safe review limit.'),source('kitchen','partial','Shift range exceeds safe review limit.')]};
 const shifts=new Map(selected.map(x=>[x.id,x]));
 const repeated=new Map();
 let stockPartial=false,stockCovered=0,stockOpen=0;
 const setting=db.prepare('SELECT model,counts_enabled FROM stock_settings WHERE tenant_id=? AND location_id=?').get(scope.tenant,scope.location);
 if(setting?.model==='disabled'||!setting?.counts_enabled)sources.push(source('stock','unavailable','Stock counts are disabled for this location.'));
 else if(!['stock_count_entries','daily_close_archives'].every(n=>table(db,n)))sources.push(source('stock','unavailable','Required stock snapshot tables are unavailable.'));
 else {
  for(const shift of selected){
   if(!shift.closed_at){stockOpen++;continue;}
   const evidence=db.prepare("SELECT c.id,c.submitted_at FROM stock_counts c WHERE c.tenant_id=? AND c.location_id=? AND c.shift_id=? AND c.status='submitted' AND c.schedule_id IS NULL AND NOT EXISTS(SELECT 1 FROM daily_close_archives a WHERE a.tenant_id=c.tenant_id AND a.location_id=c.location_id AND a.shift_id=c.shift_id)").all(scope.tenant,scope.location,shift.id);
   let result;
   try{result=exactShiftStockReview(db,scope,shift.id,{allowLegacy:legacyScopeVerified});}catch{stockPartial=true;continue;}
   if(!result||result.status!=='available')stockPartial=true;
   if(evidence.length!==1||!iso(evidence[0]?.submitted_at)||!Array.isArray(result?.variance)||!result.variance.length){stockPartial=true;continue;}
   const count=evidence[0];stockCovered++;
   for(const row of result.variance){
    // No attribution of discrepancy to cashier or count taker. Count source
    // proves an observation, not which person caused the stock movement.
    const policy=db.prepare('SELECT tolerance_base FROM stock_item_policies WHERE tenant_id=? AND location_id=? AND item_id=?').get(scope.tenant,scope.location,row.itemId);
    if(row.status==='incomplete'||!policy||!finite(policy.tolerance_base)||policy.tolerance_base<0||row.tolerance!==policy.tolerance_base||!finite(row.expected)||!finite(row.closing)||!finite(row.difference)){stockPartial=true;continue;}
    if(row.status!=='outside_tolerance')continue;
    const sign=row.difference<0?'shortage':'surplus';
    const details={countId:count.id,itemId:row.itemId,name:row.name,unit:row.unit,opening:row.opening,received:row.received,adjustments:row.adjustments,used:row.used,wastage:row.wastage,expected:row.expected,closing:row.closing,difference:row.difference,tolerance:row.tolerance};
    const key=count.id+':'+row.itemId;
    emit({category:'stock',type:'ingredient_variance',severity:'warning',shift,timestamp:count.submitted_at,kind:'stock_count_item',id:key,description:'Recorded physical count differs from expected stock beyond the configured tolerance ('+sign+').',details});
    if(row.difference<0){const group=JSON.stringify([row.itemId,row.unit]);const prior=repeated.get(group)||[];prior.push({shift,count,details,key});repeated.set(group,prior);}
   }
  }
  for(const rows of repeated.values())if(rows.length>=2){
   const last=rows.at(-1),itemId=last.details.itemId;
   emit({category:'stock',type:'repeated_stock_shortage',severity:'high',shift:last.shift,timestamp:last.count.submitted_at,kind:'stock_count_item',id:last.key,description:'Stock shortages exceed the configured tolerance across multiple reviewed shifts.',details:{itemId,countId:last.count.id,unit:last.details.unit,observations:rows.map(r=>({shiftId:r.shift.id,countId:r.count.id,difference:r.details.difference,unit:r.details.unit}))}});
  }
  sources.push(source('stock',stockPartial||stockOpen?'partial':'available',stockCovered+' closed shift(s) with submitted count; '+stockOpen+' open shift(s) not yet reconcilable. Missing or ambiguous counts, incomplete recipe snapshots, unmapped stock identities and missing policies are not treated as zero discrepancies.'));
 }
 // Source order IDs are meaningful only inside the same trusted database/outlet.
 const orders=new Map();
 const outboxAvailable=table(db,'kitchen_outbox');
 const deviceLinks=table(db,'device_order_links');
 let kitchenPartial=false;
 if(!outboxAvailable)kitchenPartial=true;
 for(const shift of selected){
  const rows=db.prepare('SELECT o.id,o.shift_id,o.created_at,o.status,o.receipt_number FROM orders o WHERE o.shift_id=? AND '+owns('o')+' ORDER BY o.id LIMIT 10001').all(shift.id,scope.tenant);
  if(rows.length>10000){kitchenPartial=true;continue;}
  for(const o of rows){
   orders.set(o.id,o);
   if(!outboxAvailable)continue;
   const events=db.prepare('SELECT id,revision,event_type,status,created_at,delivered_at FROM kitchen_outbox WHERE order_id=? ORDER BY revision,id').all(o.id);
   for(const row of events){
    if(row.status==='failed')emit({category:'kitchen',type:'kitchen_delivery_failed',severity:'warning',shift,timestamp:row.created_at,deviceId:deviceLinks?db.prepare('SELECT device_id FROM device_order_links WHERE order_id=?').get(o.id)?.device_id??null:null,kind:'kitchen_outbox',id:row.id,description:'A recorded order has a failed kitchen delivery.',details:{orderId:o.id}});
    else if(row.status==='pending'&&iso(row.created_at)&&Date.parse(asOf)-Date.parse(row.created_at)>=120000)emit({category:'kitchen',type:'kitchen_delivery_pending',severity:'warning',shift,timestamp:row.created_at,kind:'kitchen_outbox',id:row.id,description:'A recorded order remains queued for kitchen delivery.',details:{orderId:o.id}});
   }
  }
 }
 if(table(db,'print_jobs')&&table(db,'print_events')){
  for(const order of orders.values()){
   const jobs=db.prepare("SELECT id,parent_id,purpose,created_at FROM print_jobs WHERE location_id=? AND order_id=? AND parent_id IS NOT NULL AND purpose IN ('kitchen','kitchen_ticket')").all(scope.location,order.id);
   for(const job of jobs)emit({category:'kitchen',type:'kitchen_ticket_reissued',severity:'info',shift:shifts.get(order.shift_id),timestamp:job.created_at,kind:'print_job',id:job.id,description:'An additional kitchen print job was created; this may be a legitimate reprint or backup.',details:{orderId:order.id,parentJobId:job.parent_id}});
  }
 }else kitchenPartial=true;
 if(!kds||!kdsScope||kdsScope.tenant!==scope.tenant||kdsScope.location!==scope.location||!nonempty(kdsScope.operationalTenant)||!['orders','events','ingest_revisions'].every(n=>table(kds,n))){
  sources.push(source('kitchen','partial','POS outbox evaluated where available; independently verified KDS tenant/outlet data unavailable.'));
  return {exceptions,sources};
 }
 const alias=kdsScope.operationalTenant, matched=new Map();
 const ingest=kds.prepare('SELECT id,source_order_id,receipt_id,placed_at,received_at,accepted_at,ready_at,cleared_at,status,source_revision FROM orders WHERE tenant_id=? AND source_order_id=? LIMIT 101');
 for(const order of orders.values()){
  const rows=ingest.all(alias,order.id);
  if(rows.length>100){kitchenPartial=true;continue;}
  for(const row of rows)matched.set(row.id,row);
  if(outboxAvailable&&db.prepare("SELECT 1 FROM kitchen_outbox WHERE order_id=? AND status='delivered'").get(order.id)&&!rows.length){
   emit({category:'kitchen',type:'delivered_kitchen_record_missing',severity:'high',shift:shifts.get(order.shift_id),timestamp:order.created_at,kind:'pos_order',id:order.id,description:'The POS outbox records delivery but the matching kitchen order cannot be found.',details:{orderId:order.id}});
  }
  if(rows.length>1){
   for(const row of rows.slice(1))emit({category:'kitchen',type:'duplicate_kitchen_order',severity:'high',shift:shifts.get(order.shift_id),timestamp:row.received_at,kind:'kds_order',id:row.id,description:'Multiple kitchen order records reference the same POS order ID.',details:{orderId:order.id,kitchenOrderId:row.id}});
  }
 }
 const orphans=kds.prepare('SELECT id,source_order_id,receipt_id,placed_at,received_at,accepted_at,ready_at,cleared_at,status,source_revision FROM orders WHERE tenant_id=? AND placed_at>=? AND placed_at<? ORDER BY placed_at,id LIMIT 10001').all(alias,from,to);
 if(orphans.length>10000)kitchenPartial=true;else for(const r of orphans)if(!matched.has(r.id)){
  // Do not label an order from another reporting period orphaned.
  const existing=db.prepare('SELECT o.id FROM orders o WHERE o.id=? AND '+owns('o')).get(r.source_order_id,scope.tenant);
  if(!existing)matched.set(r.id,r);
 }
 const preparedTypes=new Set(['PREPARATION_STARTED','COMPONENT_COMPLETED','STATION_COMPLETE','READY','CLEARED']);
 for(const row of matched.values()){
  const o=orders.get(row.source_order_id),shift=o?shifts.get(o.shift_id):null;
  const events=kds.prepare('SELECT id,event_type,actor_id,device_id,occurred_at FROM events WHERE tenant_id=? AND order_id=? ORDER BY seq LIMIT 5001').all(alias,row.id);
  if(events.length>5000){kitchenPartial=true;continue;}
  const prep=events.find(e=>preparedTypes.has(e.event_type));
  const prepared=Boolean(prep||row.ready_at||row.cleared_at);
  const timestamp=prep?.occurred_at||row.ready_at||row.cleared_at||row.received_at;
  const fields={category:'kitchen',shift,timestamp,deviceId:prep?.device_id??null,kind:'kds_order',id:row.id,details:{kitchenOrderId:row.id,sourceOrderId:row.source_order_id,eventId:prep?.id??null}};
  if(!o){emit({...fields,type:prepared?'prepared_without_pos_sale':'kitchen_order_unlinked',severity:prepared?'high':'warning',description:prepared?'Preparation evidence exists without a matching POS sale; verify whether an independently authorised external order exists.':'Kitchen order has no matching POS sale; verify its external order authority.'});kitchenPartial=true;continue;}
  if(String(o.receipt_number)!==row.receipt_id)emit({...fields,type:'kitchen_receipt_mismatch',severity:'high',description:'Kitchen receipt reference differs from the linked POS receipt.'});
  if(!['paid','refunded'].includes(o.status)&&prepared)emit({...fields,type:'prepared_without_finalized_sale',severity:'high',description:'Kitchen preparation exists but the linked POS sale is not recorded as paid or refunded.'});
  if(row.status==='CANCELLED'&&prepared)emit({...fields,type:'prepared_then_cancelled',severity:'high',description:'Kitchen preparation evidence exists for a cancelled kitchen order.'});
  if(prepared&&iso(timestamp)&&iso(o.created_at)&&timestamp<o.created_at)emit({...fields,type:'kitchen_prepared_before_sale',severity:'warning',description:'Kitchen preparation timestamp precedes the recorded POS transaction; verify payment and clock timing.'});
  const rev=kds.prepare('SELECT order_id FROM ingest_revisions WHERE tenant_id=? AND source_order_id=? AND revision=?').get(alias,row.source_order_id,row.source_revision);
  if(!rev||rev.order_id!==row.id)emit({...fields,type:'kitchen_ingest_evidence_missing',severity:'warning',description:'Kitchen record lacks its matching ingest revision evidence.'});
 }
 sources.push(source('kitchen',kitchenPartial?'partial':'available','Scoped POS outbox and independently mapped KDS order/event records reviewed. Manual verbal kitchen work, independent external-order authority, physical production and actual printing are not proven by these records.'));
 return {exceptions,sources};
}
