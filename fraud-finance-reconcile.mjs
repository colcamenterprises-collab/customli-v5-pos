import {createHash} from 'node:crypto';
import {reconcileGrabSettlement} from './grab-settlement.mjs';
import {validateGrabSettlementEnvelope} from './grab-settlement-source.mjs';
// Read-only Grab reconciliation projection over exact attributable POS receipts
// and an already authorized normalized settlement source. No provider client.
const grabDayOf=v=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Bangkok'}).format(new Date(v));
const grabDayStart=d=>new Date(d+'T00:00:00+07:00').toISOString();
const grabNextDay=d=>new Date(Date.parse(grabDayStart(d))+86400000).toISOString();
const shortLike=v=>typeof v==='string'&&/^GF[- ]?\d+[A-Z]?$/i.test(v);
export const normalizeGrabReference=v=>shortLike(v)?v.toUpperCase().replace(/[- ]/g,''):v;
export const grabChannel=v=>typeof v==='string'&&/^grab(food)?$/i.test(v.replace(/\s/g,''));
const grabPaid=o=>['paid','refunded'].includes(o.status);
const grabSortId=(a,b)=>String(a.id).localeCompare(String(b.id));
export function grabReviewDays(from,to){const days=new Set(),first=Date.parse(grabDayStart(grabDayOf(from))),last=Date.parse(grabDayStart(grabDayOf(new Date(Date.parse(to)-1).toISOString())));if(last-first>366*86400000)throw TypeError('Financial interval exceeds 366 days');for(let t=first;t<=last;t+=86400000)days.add(grabDayOf(new Date(t).toISOString()));return days;}
export function readScopedGrabSettlement(reader,scope,from,to,days){
 if(typeof reader!=='function'||scope.currency!=='THB')return {status:'unavailable',financeRows:[]};
 try{
  const source=reader({...scope,postingFrom:grabDayOf(from),postingTo:grabDayOf(new Date(Date.parse(to)-1).toISOString())});
  if(source?.status!=='ready'||!Array.isArray(source.financeRows)||source.financeRows.length>20000)return {status:'unavailable',financeRows:[]};
  // Provider file should already be validated; reject malformed scoped evidence
  // again for an injected adapter. Never include other tenants/locations.
  const scoped=source.financeRows.filter(r=>r?.tenantId===scope.tenantId&&r?.locationId===scope.locationId);
  const rows=validateGrabSettlementEnvelope({...scope,schemaVersion:1,provider:'grab',rows:scoped},scope);
  return {status:'ready',financeRows:rows.filter(r=>r.type!=='order'||days.has(r.serviceDate)).sort(grabSortId)};
 }catch{return {status:'unavailable',financeRows:[]};}
}
export function projectGrabReview({db,scope,from,to,days=grabReviewDays(from,to),settlementReader}){
 const ordered=[...days].sort();
 if(!ordered.length)return {candidateOrders:[],source:{status:'unavailable',financeRows:[]},matches:null};
 // Match all attributable receipts on each operational date, even when UI
 // asks for one shift. This prevents short-ref ambiguity in sibling shifts
 // becoming an apparently unique match. Caller limits displayed POS rows.
 const rows=db.prepare("SELECT o.*,c.name AS channel_name,a.staff_id,a.device_id,s.opened_at AS shift_opened_at FROM orders o JOIN shifts s ON s.id=o.shift_id AND s.tenant_id=o.tenant_id JOIN fraud_sale_attribution a ON a.order_id=o.id AND a.shift_id=o.shift_id AND a.tenant_id=? AND a.location_id=? JOIN sales_channels c ON c.id=o.channel_id WHERE o.tenant_id=? AND s.opened_at>=? AND s.opened_at<? ORDER BY o.created_at,o.id").all(scope.tenantId,scope.locationId,scope.tenantId,grabDayStart(ordered[0]),grabNextDay(ordered.at(-1)));
 const candidateOrders=rows.filter(o=>grabChannel(o.channel_name)&&grabPaid(o)&&days.has(grabDayOf(o.shift_opened_at)));
 const source=readScopedGrabSettlement(settlementReader,scope,from,to,days);
 if(source.status!=='ready')return {candidateOrders,source,matches:null};
 const financeRows=source.financeRows.map(r=>r.type==='order'&&(r.referenceKind==='short'||shortLike(r.reference))?{...r,referenceKind:'short',reference:normalizeGrabReference(r.reference)}:r);
 const matches=reconcileGrabSettlement({...scope,orders:candidateOrders.map(o=>({...scope,id:o.id,reference:shortLike(o.partner_reference)?null:o.partner_reference,shortReference:normalizeGrabReference(o.partner_reference),serviceDate:grabDayOf(o.shift_opened_at),grossMinor:o.total,netMinor:o.total-o.discount_total-o.refund_total})),financeRows});
 return {candidateOrders,source,matches};
}
export function grabReceiptEvidence(projection,orderId){
 const unknown={statementStatus:'unavailable',bankSettlementStatus:'unverified',statementCoverage:'unverified'};
 if(!projection?.matches)return unknown;
 const match=projection.matches.orders.find(r=>r.orderId===orderId);
 if(!match||match.status!=='reconciled')return {...unknown,statementStatus:'unreconciled'};
 const statement=projection.source.financeRows.find(r=>r.type==='order'&&r.id===match.statement.id);
 if(!statement)return unknown;
 return {...unknown,statementStatus:'reconciled',matchBasis:shortLike(statement.reference)||statement.referenceKind==='short'?'short_reference_operational_date_and_gross':'exact_reference_review',
  statementId:statement.id,statementServiceDate:statement.serviceDate,providerGrossMinor:statement.grossMinor,merchantDiscountMinor:statement.merchantDiscountMinor,refundMinor:statement.refundMinor,partnerCreditMinor:statement.partnerCreditMinor,feesMinor:statement.feesMinor,feeTaxMinor:statement.feeTaxMinor,providerNetMinor:statement.netMinor,posGrossMinor:match.posGrossMinor,posNetMinor:match.posNetMinor,grossDifferenceMinor:match.grossDifferenceMinor,preFeeDifferenceMinor:match.preFeeDifferenceMinor,netDifferenceMinor:match.netDifferenceMinor};
}

const stable=(parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const table=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const ascDate=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const amount=v=>Number.isSafeInteger(v)&&v>=0;
const day=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\d$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const bkk=v=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Bangkok'}).format(new Date(v));
const dayStart=d=>new Date(d+'T00:00:00+07:00').toISOString();
const validId=v=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<241&&!/[\x00-\x1f\x7f]/.test(v);
export function collectFraudFinanceExceptions({db,tenantId,locationId,currency,from,to,shiftId=null,settlementReader=null,bankReader=null}={}){
 if(!db||!validId(tenantId)||!validId(locationId)||!ascDate(from)||!ascDate(to)||from>=to||!/^([A-Z]{3})$/.test(currency||''))throw new TypeError('Exact financial scope and UTC date interval required');
 const exceptions=[],sources=[],scope={tenantId,locationId,currency};
 const add=({type,severity='warning',timestamp,shiftId:shift=null,staffId=null,deviceId=null,kind,id,description,minor=null,extra=undefined})=>{
  if(!ascDate(timestamp)||!validId(id)||!validId(type))return;
  // External evidence IDs may contain provider punctuation. Preserve leading ref
  // in the description only; stable canonical evidence token is scoped.
  const evidenceId=/^[A-Za-z0-9_.:-]{1,128}$/.test(id)?id:stable([kind,id]);
  const row={id:'finance:'+stable([tenantId,locationId,type,kind,id,extra]),category:'financial',type,severity,status:'new',timestamp,shiftId:shift,staffId,deviceId,evidence:{kind,id:evidenceId},description};
  if(amount(minor)){row.financialExposureMinor=minor;row.currency=currency}exceptions.push(row);
 };
 const shifts=db.prepare('SELECT id,opened_at,closed_at FROM shifts WHERE tenant_id=? AND opened_at>=? AND opened_at<?'+(shiftId?' AND id=?':'')+' ORDER BY opened_at,id').all(tenantId,from,to,...(shiftId?[shiftId]:[]));
 const shiftMap=new Map(shifts.map(s=>[s.id,s])),days=new Set(shifts.map(s=>bkk(s.opened_at)));
 if(!shiftId){const first=Date.parse(dayStart(bkk(from))),last=Date.parse(dayStart(bkk(new Date(Date.parse(to)-1).toISOString())));if(last-first>366*86400000)throw new TypeError('Financial interval exceeds 366 days');for(let t=first;t<=last;t+=86400000)days.add(bkk(new Date(t).toISOString()))}
 const legacyCount=db.prepare('SELECT count(*) n FROM shifts WHERE tenant_id IS NULL AND opened_at>=? AND opened_at<?').get(from,to).n;
 if(table(db,'fraud_audit_events')){
  const rows=db.prepare("SELECT f.id,f.actor_id,f.device_id,f.shift_id,f.event_type,f.server_timestamp,f.revised_json,f.original_json FROM fraud_audit_events f JOIN shifts s ON s.id=f.shift_id AND s.tenant_id=f.tenant_id WHERE f.tenant_id=? AND f.location_id=? AND s.opened_at>=? AND s.opened_at<? AND f.event_type IN ('cash.movement','discount.applied','payment.corrected','shift.opened') ORDER BY f.sequence").all(tenantId,locationId,from,to).filter(r=>shiftMap.has(r.shift_id));
  const groups=new Map();
  for(const r of rows){
   let v,original;try{v=JSON.parse(r.revised_json);original=JSON.parse(r.original_json)}catch{continue}
   if(r.event_type==='shift.opened'&&amount(original?.priorRetainedMinor)&&amount(v?.openingCashMinor)&&v.openingCashMinor!==original.priorRetainedMinor){
    add({type:'cash_opening_adjusted',timestamp:r.server_timestamp,shiftId:r.shift_id,staffId:r.actor_id,deviceId:r.device_id,kind:'fraud_audit',id:r.id,description:'Owner-authorized opening amount differs from the prior verified retained cash. Review the recorded reason.',minor:Math.abs(v.openingCashMinor-original.priorRetainedMinor)});continue
   }
   const groupType=r.event_type==='cash.movement'?'cash_movement_'+v?.direction:r.event_type;
   if(!['cash_movement_in','cash_movement_out','discount.applied','payment.corrected'].includes(groupType))continue;
   const k=JSON.stringify([r.shift_id,r.actor_id,groupType]),g=groups.get(k)||[];g.push({...r,minor:v?.amountMinor??v?.discountMinor});groups.set(k,g);
  }
  const policy=table(db,'fraud_finance_policy')?db.prepare('SELECT approval_threshold_minor FROM fraud_finance_policy WHERE tenant_id=? AND location_id=?').get(tenantId,locationId):null;
  const recurring=new Map();
  for(const [k,group] of groups){
   const [sh,staff,type]=JSON.parse(k),money=group.reduce((n,r)=>amount(r.minor)&&amount(n+r.minor)?n+r.minor:NaN,0);
   const isCash=type.startsWith('cash_movement_'),split=isCash&&group.length>=2&&amount(policy?.approval_threshold_minor)&&policy.approval_threshold_minor>0&&money>policy.approval_threshold_minor;
   const threshold=type==='payment.corrected'?2:3;
   if(group.length<threshold&&!split)continue;
   const first=group[0],last=group.at(-1),patternKey=JSON.stringify([staff,type]);recurring.set(patternKey,[...(recurring.get(patternKey)||[]),first]);
   add({type:split?'cash_movement_repeated_above_review_limit':'repeated_'+type.replace('.','_'),severity:'warning',timestamp:last.server_timestamp,shiftId:sh,staffId:staff,deviceId:null,kind:'fraud_audit',id:first.id,extra:k,description:`${group.length} ${type.replace(/[_.]/g,' ')} entries by one staff account in this shift. ${split?'Their combined value exceeds the current single-movement approval threshold; review possible splitting.':'Review the underlying events and reasons.'} This is a review signal, not evidence of theft.`,minor:null});
  }
  for(const [k,examples] of recurring)if(examples.length>=3){
   const [staff,type]=JSON.parse(k),last=examples.at(-1),first=examples[0];
   add({type:'recurring_'+type.replace('.','_'),severity:'warning',timestamp:last.server_timestamp,staffId:staff,kind:'fraud_audit',id:first.id,extra:k,description:`Review-pattern threshold reached on ${examples.length} separate shifts for ${type.replace(/[_.]/g,' ')} under the same staff account. Review context and original events; this is not proof of theft.`});
  }
  const covered=table(db,'fraud_shift_openings')?db.prepare('SELECT shift_id FROM fraud_shift_openings WHERE tenant_id=? AND location_id=?').all(tenantId,locationId):[];
  const coverage=new Set(covered.map(r=>r.shift_id));
  sources.push({id:'finance_audit',status:legacyCount||shifts.some(s=>!coverage.has(s.id))?'partial':'available',detail:'Scoped recorded finance activity only; historical pre-control shifts have incomplete attribution. Pattern thresholds are review indicators.'});
 }else sources.push({id:'finance_audit',status:'unavailable',detail:'Financial audit migration is not installed.'});
 // Only an exact server-scoped order is eligible for reconciliation. Legacy or
 // foreign rows are never counted as if verified. Partner channel identity is
 // explicit from configured Grab channel name; no staff screenshot matching.
 const orders=db.prepare("SELECT o.*,c.name AS channel_name,a.staff_id,a.device_id FROM orders o JOIN shifts s ON s.id=o.shift_id LEFT JOIN sales_channels c ON c.id=o.channel_id LEFT JOIN fraud_sale_attribution a ON a.order_id=o.id AND a.tenant_id=? AND a.location_id=? WHERE o.tenant_id=? AND s.tenant_id=? AND s.opened_at>=? AND s.opened_at<?"+(shiftId?' AND s.id=?':'')).all(tenantId,locationId,tenantId,tenantId,from,to,...(shiftId?[shiftId]:[]));
 const qOrders=orders.filter(o=>o.payment_method==='QR'&&['paid','refunded'].includes(o.status));
 // Exact attributed location only for Grab. Match the entire operational date
 // first; constrain displayed POS rows to the requested shift selection.
 const projection=projectGrabReview({db,scope,from,to,days,settlementReader});
 const gOrders=projection.candidateOrders.filter(o=>shiftMap.has(o.shift_id));
 const selected=new Map(gOrders.map(o=>[o.id,o]));
 const aliases=new Map();
 for(const o of projection.candidateOrders){if(!validId(o.partner_reference))continue;const k=JSON.stringify([normalizeGrabReference(o.partner_reference),bkk(o.shift_opened_at)]),group=aliases.get(k)||[];group.push(o);aliases.set(k,group)}
 for(const [k,group] of aliases)if(group.length>1){
  const x=group.find(o=>selected.has(o.id));if(!x)continue;
  add({type:'grab_possible_duplicate',severity:'high',timestamp:x.created_at,shiftId:x.shift_id,staffId:x.staff_id,deviceId:x.device_id,kind:'pos_order',id:x.id,extra:k,description:`${group.length} attributed POS receipts reuse a normalized Grab reference on the same operational date, including other candidate shifts where applicable. Verify provider stable IDs before concluding duplicate revenue.`});
 }
 for(const o of gOrders)if(!validId(o.partner_reference))add({type:'grab_pos_reference_missing',severity:'warning',timestamp:o.created_at,shiftId:o.shift_id,staffId:o.staff_id,deviceId:o.device_id,kind:'pos_order',id:o.id,description:'Grab-labeled POS receipt lacks a usable external order reference. Review the original receipt; no provider match or loss is inferred.'});
 if(!projection.matches)sources.push({id:'grab_statement',status:'unavailable',detail:'Authorized scoped normalized Grab statement evidence is unavailable or invalid. Only attributable local reference review is available; do not infer missing sales or zero fees.'});
 else{
   const reconciled=projection.matches,byStatement=new Map(projection.source.financeRows.map(r=>[r.id,r]));
   for(const r of reconciled.orders){
    const o=selected.get(r.orderId);if(!o)continue;
    const details=grabReceiptEvidence(projection,o.id);
    if(r.status==='reconciled'&&(r.preFeeDifferenceMinor||r.grossDifferenceMinor))add({type:'grab_amount_mismatch',severity:'high',timestamp:o.created_at,shiftId:o.shift_id,staffId:o.staff_id,deviceId:o.device_id,kind:'pos_order',id:o.id,description:'Matched Grab statement and POS receipt differ before documented fees. Review gross amount, discounts and refunds.',minor:Math.abs(r.preFeeDifferenceMinor||r.grossDifferenceMinor)});
    if(r.status==='reconciled'&&o.payment_method!=='Partner')add({type:'grab_payment_classification',timestamp:o.created_at,shiftId:o.shift_id,staffId:o.staff_id,deviceId:o.device_id,kind:'pos_order',id:o.id,description:'A matched Grab statement order is recorded with a non-partner payment label. Review the original receipt and correction history.',minor:r.posNetMinor});
    if(r.status==='reconciled'&&details.statementServiceDate!==bkk(o.shift_opened_at))add({type:'grab_service_date_review',severity:'warning',timestamp:o.created_at,shiftId:o.shift_id,staffId:o.staff_id,deviceId:o.device_id,kind:'pos_order',id:o.id,description:'Exact external reference matches but provider service date differs from the POS operational opening date. Review shift assignment; no automatic date change.'});
    if(r.status==='unreconciled')add({type:'grab_pos_unmatched_statement',severity:'info',timestamp:o.created_at,shiftId:o.shift_id,staffId:o.staff_id,deviceId:o.device_id,kind:'pos_order',id:o.id,description:'No unambiguous statement match for this attributed POS Grab receipt across candidate shifts. Statement completeness is unverified.'});
   }
   const represented=new Set();
   for(const item of [...reconciled.unmatched,...reconciled.errors]){
    const f=byStatement.get(item.financeId);if(f?.type!=='order'||!day(f.serviceDate)||represented.has(f.id))continue;
    // One service day can span shifts. Unmatched partial source is review-only;
    // do not assign exposure or a missing sale to a particular shift.
    if(shiftId)continue;represented.add(f.id);
    const reason=item.reason==='short_reference_gross_mismatch'?'same-day short reference has a different gross amount; no match inferred':item.reason;
    add({type:'grab_statement_order_unmatched',severity:'warning',timestamp:dayStart(f.serviceDate),kind:'grab_statement',id:f.id,description:'Grab statement service date '+f.serviceDate+' (time unavailable) has no unambiguous attributable POS order match: '+reason+'. Verify the provider order against all relevant shifts. No missing revenue confirmed.'});
   }
   sources.push({id:'grab_statement',status:'partial',detail:'Validated scoped statement order/fee records and exact attributed POS receipts. File completeness, cancellations, item modifiers, historical unattributed receipts and bank-payout links are not independently verified. Unmatched evidence is review-only.'});
 }
 // A trusted bank integration can supply explicit independently verified
 // order references. Do not infer a match by amount, staff report or screenshot.
 let bank;
 if(typeof bankReader==='function')try{bank=bankReader({...scope,from,to,shiftIds:[...shiftMap.keys()]})}catch{}
 if(bank?.status!=='ready'||bank.tenantId!==tenantId||bank.locationId!==locationId||bank.currency!==currency||bank.sourceKind!=='bank_deposit_feed'||!Array.isArray(bank.deposits)||!Array.isArray(bank.completeShiftIds)){
  sources.push({id:'qr_bank',status:'unavailable',detail:'No independent bank-deposit feed configured. QR staff declaration or screenshot is not bank confirmation.'});
 }else{
  // Reject entire malformed feed, duplicates of deposit IDs, and screenshot
  // evidence. A bank adapter is server-only and must verify source separately.
  const ids=new Set(),bad=bank.deposits.some(d=>!validId(d?.id)||ids.has(d.id)||!ids.add(d.id)||d.tenantId!==tenantId||d.locationId!==locationId||d.currency!==currency||d.sourceKind!=='bank_deposit'||!amount(d.amountMinor)||!ascDate(d.postedAt)||(d.orderId!=null&&!validId(d.orderId)));
  if(bad)sources.push({id:'qr_bank',status:'unavailable',detail:'Bank feed failed independent-source validation; no matching attempted.'});
  else{
   const byOrder=new Map(),complete=new Set(bank.completeShiftIds.filter(id=>shiftMap.has(id))),byQr=new Map(qOrders.map(o=>[o.id,o]));
   for(const d of bank.deposits){
    if(!d.orderId||!byQr.has(d.orderId)){
     if(d.postedAt>=from&&d.postedAt<to&&!shiftId)add({type:'qr_bank_deposit_unmatched',timestamp:d.postedAt,kind:'bank_deposit',id:d.id,description:'Independent bank deposit has no explicit matching QR receipt in this scope. Review transaction reference and shift.',minor:d.amountMinor});
     continue
    }
    const group=byOrder.get(d.orderId)||[];group.push(d);byOrder.set(d.orderId,group);
   }
   for(const o of qOrders){
    const matched=byOrder.get(o.id)||[],due=o.total-o.discount_total;
    const base={timestamp:o.created_at,shiftId:o.shift_id,staffId:o.staff_id,deviceId:o.device_id,kind:'pos_order',id:o.id};
    if(matched.length===0&&complete.has(o.shift_id))add({...base,type:'qr_sale_missing_bank_deposit',severity:'high',description:'QR sale has no explicit bank-deposit match in a complete verified shift feed. Review bank transaction before drawing conclusions.',minor:due});
    else if(matched.length>1)add({...base,type:'qr_multiple_bank_deposit_refs',description:'Multiple independent bank deposits reference the same QR receipt. Review duplicate or split payment; no one-to-one match assumed.'});
    else if(matched.length===1&&matched[0].amountMinor!==due)add({...base,type:'qr_amount_mismatch',severity:'high',description:'Bank deposit amount differs from POS QR paid amount.',minor:Math.abs(matched[0].amountMinor-due)});
   }
   sources.push({id:'qr_bank',status:shifts.every(x=>complete.has(x.id))?'available':'partial',detail:'Independent deposit evidence matched by explicit order reference only. Missing deposits flagged only for shifts certified complete by the trusted adapter.'});
  }
 }
 return {exceptions:exceptions.sort((a,b)=>b.timestamp.localeCompare(a.timestamp)||a.id.localeCompare(b.id)),sources};
}

// Server-internal, owner-verified evidence lookup. The caller must use the
// same trusted source readers and scoped date window as collect. No customer
// or raw bank credentials/images are returned.
export function readFraudFinanceEvidence({db,user,tenantId,locationId,currency,kind,id,from,to,settlementReader,bankReader}={}){
 const s={tenantId,locationId,currency};
 if(user?.role!=='Owner'||user.tenantId!==tenantId||!(user.device?user.device.tenantId===tenantId&&user.device.locationId===locationId&&user.device.mode==='POS':user.printLocationVerified===true)||!validId(id)||!ascDate(from)||!ascDate(to)||from>=to)throw Object.assign(Error('Verified owner evidence scope required'),{status:403});
 if(kind==='pos_order'){
  const o=db.prepare('SELECT o.id,o.receipt_number,o.created_at,o.shift_id,o.payment_method,o.total,o.discount_total,o.refund_total,o.partner_reference,c.name channel,a.staff_id,a.device_id,s.opened_at FROM orders o JOIN shifts s ON s.id=o.shift_id AND s.tenant_id=o.tenant_id JOIN fraud_sale_attribution a ON a.order_id=o.id AND a.shift_id=o.shift_id AND a.tenant_id=? AND a.location_id=? LEFT JOIN sales_channels c ON c.id=o.channel_id WHERE o.id=? AND o.tenant_id=? AND s.opened_at>=? AND s.opened_at<?').get(tenantId,locationId,id,tenantId,from,to);
  if(!o)return null;
   const record={id:o.id,receiptNumber:o.receipt_number,date:o.created_at,shiftId:o.shift_id,shiftOpenedAt:o.opened_at,paymentMethod:o.payment_method,amountMinor:o.total-o.discount_total,currency,discountMinor:o.discount_total,refundMinor:o.refund_total,channel:o.channel,externalReference:o.partner_reference,staffId:o.staff_id,deviceId:o.device_id};
   if(grabChannel(o.channel)){const projection=projectGrabReview({db,scope:s,from,to,settlementReader});record.grabSettlement=grabReceiptEvidence(projection,o.id);}
   return {kind,id,record};
 }
 if(kind==='fraud_audit'){
  const r=db.prepare('SELECT f.id,f.event_type,f.shift_id,f.actor_id,f.device_id,f.server_timestamp,f.original_json,f.revised_json,f.reason,f.authorized_by FROM fraud_audit_events f JOIN shifts s ON s.id=f.shift_id AND s.tenant_id=f.tenant_id WHERE f.id=? AND f.tenant_id=? AND f.location_id=? AND s.opened_at>=? AND s.opened_at<?').get(id,tenantId,locationId,from,to);
  return r?{kind,id,record:{id:r.id,type:r.event_type,shiftId:r.shift_id,actorId:r.actor_id,deviceId:r.device_id,timestamp:r.server_timestamp,original:JSON.parse(r.original_json),revised:JSON.parse(r.revised_json),reason:r.reason,authorizedBy:r.authorized_by}}:null;
 }
 const match=row=>row.id===id||stable([kind,row.id])===id;
 if(kind==='grab_statement'&&typeof settlementReader==='function'){
  const source=readScopedGrabSettlement(settlementReader,s,from,to,grabReviewDays(from,to));
  if(source?.status!=='ready'||!Array.isArray(source.financeRows))return null;
  const first=bkk(from),last=bkk(new Date(Date.parse(to)-1).toISOString());
  const row=source.financeRows.find(r=>r.type==='order'&&r.tenantId===tenantId&&r.locationId===locationId&&r.currency===currency&&r.serviceDate>=first&&r.serviceDate<=last&&match(r));
  return row?{kind,id,record:{reference:row.reference,referenceKind:row.referenceKind,serviceDate:row.serviceDate,grossMinor:row.grossMinor,merchantDiscountMinor:row.merchantDiscountMinor,refundMinor:row.refundMinor,partnerCreditMinor:row.partnerCreditMinor,feesMinor:row.feesMinor,feeTaxMinor:row.feeTaxMinor,netMinor:row.netMinor,currency}}:null;
 }
 if(kind==='bank_deposit'&&typeof bankReader==='function'){
  const shiftIds=db.prepare('SELECT id FROM shifts WHERE tenant_id=? AND opened_at>=? AND opened_at<?').all(tenantId,from,to).map(r=>r.id),source=bankReader({...s,from,to,shiftIds});
  if(source?.status!=='ready'||source.sourceKind!=='bank_deposit_feed'||source.tenantId!==tenantId||source.locationId!==locationId||source.currency!==currency||!Array.isArray(source.deposits))return null;
  const rows=source.deposits.filter(r=>r.tenantId===tenantId&&r.locationId===locationId&&r.currency===currency&&r.sourceKind==='bank_deposit'&&amount(r.amountMinor)&&ascDate(r.postedAt)&&r.postedAt>=from&&r.postedAt<to&&match(r));
  const row=rows.length===1?rows[0]:null;return row?{kind,id,record:{id:row.id,amountMinor:row.amountMinor,currency,postedAt:row.postedAt,orderId:row.orderId??null}}:null;
 }
 return null;
}
