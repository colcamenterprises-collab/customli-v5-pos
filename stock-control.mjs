import {localizedStockItems} from './menu-translations.mjs';
import {movementActionItems,receiptActionItem,canProjectReceiptItems} from './stock-action-items.mjs';
import {exactShiftStockReview} from './shift-stock-review.mjs';
import {migrateNativePurchasingShortlistAudit,nativePurchasingShortlist,handleNativePurchasingShortlist} from './native-purchasing-shortlist.mjs';
import {migrateDailyFormVisibility,effectiveDailyFormVisibility,dailyFormItemVisible,handleDailyFormVisibility} from './daily-form-visibility.mjs';
import {closingManualPurchaseEvidence,guardManualPurchaseVariance} from './stock-closing-manual-evidence.mjs';
import {migrateDailyCloseArchives} from './daily-close-owner.mjs';
import {randomUUID,createHash} from 'node:crypto';
import {toBase,purchasePackBase,variance,suggestPurchase,consumptionFromSnapshots} from './stock-math.mjs';

const now=()=>new Date().toISOString();
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const text=(value,max=500)=>String(value??'').trim().slice(0,max);
const quantity=(v,nullable=false)=>{if(nullable&&(v===null||v===''))return null;const n=Number(v);if(v===undefined||v===null||v===''||!Number.isFinite(n)||n<0||n>1e9)fail(400,'Enter a valid non-negative quantity.');return n};
const yes=v=>v===true||v===1?1:0;
const respond=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data))};
const audit=(db,scope,user,entity,id,action,previous,next)=>db.prepare('INSERT INTO stock_audit(id,tenant_id,location_id,entity,entity_id,actor_id,action,previous_json,next_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),scope.tenant,scope.location,entity,id,user.id,action,JSON.stringify(previous??null),JSON.stringify(next??null),now());
const transaction=(db,fn)=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}};
const scopeFor=user=>{const tenant=user.tenantId||process.env.PLATFORM_TENANT_ID,location=user.device?.locationId||process.env.PLATFORM_LOCATION_ID;if(!tenant||!location||process.env.PLATFORM_TENANT_ID&&tenant!==process.env.PLATFORM_TENANT_ID||process.env.PLATFORM_LOCATION_ID&&location!==process.env.PLATFORM_LOCATION_ID)fail(403,'A restaurant location is required.');return {tenant,location}};
const allowed=(user,permission)=>user.permissions?user.permissions.has(permission):user.role==='Owner'||user.role==='Manager';
const requirePermission=(user,permission)=>{if(!allowed(user,permission))fail(403,'This stock action is not assigned to your account.')};
const catalogueScope=(db,s,alias='')=>{
 const hasTenant=db.prepare('PRAGMA table_info(food_ingredients)').all().some(column=>column.name==='tenant_id');
 // Pre-tenant schemas can only occur on a dedicated database. Rows with legacy NULL ownership
 // belong only to the restaurant configured for this process, never to another record's tenant.
 if(!hasTenant)return {sql:'1=1',args:[]};
 const field=alias+'tenant_id',ownsLegacy=process.env.PLATFORM_TENANT_ID===s.tenant;
 return {sql:ownsLegacy?'('+field+'=? OR '+field+' IS NULL)':field+'=?',args:[s.tenant]};
};
const item=(db,s,id)=>{const scope=catalogueScope(db,s),row=db.prepare('SELECT * FROM food_ingredients WHERE id=? AND active=1 AND '+scope.sql).get(id,...scope.args);if(!row)fail(404,'Purchasing item not found.');return row};
const shift=(db,id)=>{const row=db.prepare('SELECT * FROM shifts WHERE id=?').get(id);if(!row)fail(404,'Shift not found.');return row};
// Older shifts may be unattributed only on a dedicated exact process database.
const closingShift=(db,s,id)=>{const row=shift(db,id);if(row.tenant_id!=null&&row.tenant_id!==s.tenant)fail(404,'Shift not found.');
 if(Object.hasOwn(row,'tenant_id')&&row.tenant_id==null){if(process.env.PLATFORM_TENANT_ID!==s.tenant||process.env.PLATFORM_LOCATION_ID!==s.location)fail(404,'Shift not found.');
  if(db.prepare('SELECT 1 FROM shifts WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant)||db.prepare('SELECT 1 FROM stock_settings WHERE tenant_id<>? OR location_id<>? LIMIT 1').get(s.tenant,s.location))fail(404,'Shift not found.');}
 return row};
const atOrAfter=(value,boundary)=>typeof value==='string'&&typeof boundary==='string'&&Number.isFinite(Date.parse(value))&&Number.isFinite(Date.parse(boundary))&&Date.parse(value)>=Date.parse(boundary);
const policy=(db,s,id)=>db.prepare('SELECT * FROM stock_item_policies WHERE tenant_id=? AND location_id=? AND item_id=?').get(s.tenant,s.location,id);
const entriesForCount=(db,count)=>db.prepare('SELECT * FROM stock_count_entries WHERE count_id=? ORDER BY rowid').all(count.id);
const requiredForCount=count=>count.nightly_snapshot_json===null||count.nightly_snapshot_json===undefined?null:JSON.parse(count.nightly_snapshot_json);
const factorRound=n=>Math.round(n*1e6)/1e6;

// Purchases This Shift declaration is independent of stock receiving. No new stock movement is generated.
const exactClosingPurchaseScope=s=>{if(process.env.PLATFORM_TENANT_ID!==s.tenant||process.env.PLATFORM_LOCATION_ID!==s.location)fail(503,'Closing purchase scope is unavailable.')};
const closingPurchaseAllowed=(user,permission)=>user.role==='Owner'?allowed(user,permission):user.permissions?.has(permission)===true;
const requireClosingPurchasePermission=(user,permission)=>{if(!closingPurchaseAllowed(user,permission))fail(403,'This closing purchase action is not assigned to your account.')};
const closingPurchasePolicy=(db,s)=>db.prepare('SELECT enabled,revision FROM stock_closing_purchase_policies WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)||{enabled:0,revision:0};
const closingPurchaseRow=(db,s,shiftId)=>db.prepare('SELECT * FROM stock_closing_purchase_declarations WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,shiftId)||null;
const closingArchived=(db,s,id)=>!!db.prepare('SELECT 1 FROM daily_close_archives WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,id);
function closingPurchaseView(row){
 if(!row)return null;
 return {shiftId:row.shift_id,status:row.status,revision:row.revision,decision:row.decision,entries:JSON.parse(row.entries_json),receipts:JSON.parse(row.receipts_json),fingerprint:row.receipt_fingerprint,unassignedCount:row.unassigned_count,actorId:row.actor_id,confirmedAt:row.confirmed_at,finalizedAt:row.finalized_at,countId:row.count_id};
}
function closingReceiptProjection(db,s,record){
 if(!atOrAfter(record.closed_at,record.opened_at))fail(409,'Close this shift before confirming purchases.');
 const scope=catalogueScope(db,s,'i.');
 const rows=db.prepare(`SELECT m.id movement_id,m.item_id,m.quantity_base,r.id receipt_id,r.line_id,r.usable_base,r.rejected_base,l.item_id linked_item_id,p.id purchase_id,i.name,i.base_unit,a.next_json receipt_proof_json
  FROM stock_movements m
  LEFT JOIN stock_receipts r ON m.source_ref='receipt:'||r.id AND r.tenant_id=m.tenant_id AND r.location_id=m.location_id
  LEFT JOIN stock_purchase_lines l ON l.id=r.line_id AND l.purchase_id=r.purchase_id
  LEFT JOIN stock_purchases p ON p.id=r.purchase_id AND p.tenant_id=m.tenant_id AND p.location_id=m.location_id
  LEFT JOIN food_ingredients i ON i.id=m.item_id AND ${scope.sql}
  LEFT JOIN stock_audit a ON a.tenant_id=m.tenant_id AND a.location_id=m.location_id AND a.entity='receipt' AND a.entity_id=r.id AND a.action='confirmed'
  WHERE m.tenant_id=? AND m.location_id=? AND m.shift_id=? AND m.kind='receipt' ORDER BY r.id,m.id`).all(...scope.args,s.tenant,s.location,record.id);
 const seen=new Set(),receipts=[],needsReview=[];
 for(const r of rows){
  if(!r.receipt_id||!r.purchase_id||r.item_id!==r.linked_item_id||typeof r.name!=='string'||!['each','g','ml'].includes(r.base_unit)||!Number.isFinite(r.quantity_base)||r.quantity_base<=0||r.quantity_base!==r.usable_base||seen.has(r.receipt_id))return {projectionStatus:'unavailable',receipts:[],fingerprint:null,unassignedCount:null,needsReview:[{reason:'receipt_link_unverified'}]};seen.add(r.receipt_id);
  let proof=null;try{if(r.receipt_proof_json)proof=JSON.parse(r.receipt_proof_json)}catch{needsReview.push({receiptId:r.receipt_id,itemId:r.item_id,reason:'receipt_proof_invalid'});continue}
  if(!proof||!['each','g','ml'].includes(proof.receiptBaseUnit)||typeof proof.receiptItemName!=='string'||!proof.receiptItemName.trim()){needsReview.push({receiptId:r.receipt_id,itemId:r.item_id,reason:'legacy_unit_unverified'});continue}
  if(proof.lineId!==r.line_id||proof.usable!==r.usable_base||proof.rejected!==r.rejected_base||proof.shiftId!==record.id){needsReview.push({receiptId:r.receipt_id,itemId:r.item_id,reason:'receipt_proof_conflict'});continue}
  if(proof.receiptBaseUnit!==r.base_unit){needsReview.push({receiptId:r.receipt_id,itemId:r.item_id,reason:'catalogue_unit_changed'});continue}
  receipts.push({receiptId:r.receipt_id,itemId:r.item_id,name:proof.receiptItemName,quantityBase:r.quantity_base,baseUnit:proof.receiptBaseUnit,unitBasis:'recorded'});
 }
 // These are unassigned receipt records created during the shift's time window, not evidence they belong to this shift.
 const unassigned=db.prepare(`SELECT r.id FROM stock_receipts r JOIN stock_purchase_lines l ON l.id=r.line_id AND l.purchase_id=r.purchase_id JOIN stock_purchases p ON p.id=r.purchase_id AND p.tenant_id=r.tenant_id AND p.location_id=r.location_id
 WHERE r.tenant_id=? AND r.location_id=? AND r.usable_base>0 AND r.received_at>=? AND r.received_at<=? AND NOT EXISTS(SELECT 1 FROM stock_movements m WHERE m.tenant_id=r.tenant_id AND m.location_id=r.location_id AND m.item_id=l.item_id AND m.kind='receipt' AND m.source_ref='receipt:'||r.id AND m.shift_id IS NOT NULL) ORDER BY r.id`).all(s.tenant,s.location,record.opened_at,record.closed_at).map(r=>r.id);
 if(needsReview.length)return {projectionStatus:'unavailable',receipts,fingerprint:null,unassignedCount:unassigned.length,needsReview};
 return {projectionStatus:'available',receipts,fingerprint:digest({receipts,unassigned}),unassignedCount:unassigned.length,needsReview:[]};
}
function confirmClosingPurchases(db,s,user,record,b){
 if(!Number.isSafeInteger(b.expectedRevision)||b.expectedRevision<0||!['none','additional'].includes(b.decision)||!Array.isArray(b.entries)||b.entries.length>100||b.decision==='none'&&b.entries.length||b.decision==='additional'&&!b.entries.length)fail(400,'Confirm whether additional purchases occurred and complete the entries.');
 return transaction(db,()=>{
  if(!closingPurchasePolicy(db,s).enabled)fail(409,'Purchase declarations are no longer enabled.');
  if(closingArchived(db,s,record.id)||db.prepare("SELECT 1 FROM stock_counts WHERE tenant_id=? AND location_id=? AND shift_id=? AND schedule_id IS NULL AND status='submitted'").get(s.tenant,s.location,record.id))fail(409,'This closing record is already submitted or archived.');
  const projection=closingReceiptProjection(db,s,record);if(projection.projectionStatus!=='available'||projection.fingerprint!==b.fingerprint)fail(409,'Received purchases changed. Review the latest purchases and confirm again.');
  const visibility=effectiveDailyFormVisibility(db,s,record),seen=new Set(),entries=b.entries.map(e=>{if(!e||typeof e.itemId!=='string'||seen.has(e.itemId))fail(400,'Choose each additional purchase item once.');seen.add(e.itemId);if(!dailyFormItemVisible(visibility,e.itemId))fail(409,'This item is not selected for the saved daily form. Ask the owner if additional purchase evidence needs review.');const product=item(db,s,e.itemId),unit=String(e.unit||''),input=quantity(e.quantity),base=toBase(product,input,unit);if(!['each','g','ml'].includes(product.base_unit)||!base||product.base_unit==='each'&&!Number.isSafeInteger(base))fail(400,'Enter a valid actual purchase quantity.');return {itemId:product.id,name:product.name,quantity:input,unit,quantityBase:base,baseUnit:product.base_unit}});
  const entryJson=JSON.stringify(entries),receiptJson=JSON.stringify(projection.receipts),prior=closingPurchaseRow(db,s,record.id);
  if(prior?.status==='finalized')fail(409,'This purchase declaration has already been submitted.');
  if((prior?.revision||0)!==b.expectedRevision){if(prior?.decision===b.decision&&prior.entries_json===entryJson&&prior.receipt_fingerprint===projection.fingerprint)return closingPurchaseView(prior);fail(409,'Another staff member confirmed purchases. Review the latest declaration.')}
  const revision=(prior?.revision||0)+1,at=now();
  db.prepare(`INSERT INTO stock_closing_purchase_declarations(tenant_id,location_id,shift_id,status,revision,decision,entries_json,receipts_json,receipt_fingerprint,unassigned_count,actor_id,confirmed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET revision=excluded.revision,decision=excluded.decision,entries_json=excluded.entries_json,receipts_json=excluded.receipts_json,receipt_fingerprint=excluded.receipt_fingerprint,unassigned_count=excluded.unassigned_count,actor_id=excluded.actor_id,confirmed_at=excluded.confirmed_at`).run(s.tenant,s.location,record.id,'draft',revision,b.decision,entryJson,receiptJson,projection.fingerprint,projection.unassignedCount,user.id,at);
  audit(db,s,user,'closing_purchase_declaration',record.id,'confirmed',prior?{revision:prior.revision}:null,{revision,decision:b.decision,fingerprint:projection.fingerprint});
  return closingPurchaseView(closingPurchaseRow(db,s,record.id));
 });
}
function finalizeClosingPurchases(db,s,user,count){
 if(count.schedule_id)return;
 const policy=closingPurchasePolicy(db,s),draft=closingPurchaseRow(db,s,count.shift_id);
 if(!policy.enabled){if(draft?.status==='draft')fail(409,'Closing purchase policy changed. Ask the owner to review this declaration.');return;}
 exactClosingPurchaseScope(s);requireClosingPurchasePermission(user,'operations.stock.count');
 const record=closingShift(db,s,count.shift_id);
 if(!draft||draft.status!=='draft'||closingArchived(db,s,count.shift_id))fail(409,'Confirm purchases this shift before submitting the stock count.');
 const projection=closingReceiptProjection(db,s,record);
 if(projection.projectionStatus!=='available'||projection.fingerprint!==draft.receipt_fingerprint||JSON.stringify(projection.receipts)!==draft.receipts_json)fail(409,'Received purchases changed. Review the latest purchases and confirm again.');
 const updated=db.prepare("UPDATE stock_closing_purchase_declarations SET status='finalized',count_id=?,finalized_at=? WHERE tenant_id=? AND location_id=? AND shift_id=? AND status='draft' AND revision=?").run(count.id,now(),s.tenant,s.location,count.shift_id,draft.revision);
 if(updated.changes!==1)fail(409,'Purchase declaration changed. Review the latest declaration.');
 audit(db,s,user,'closing_purchase_declaration',count.shift_id,'finalized',{revision:draft.revision},{countId:count.id,fingerprint:draft.receipt_fingerprint});
}


/* POS last-chance wastage: explicit independent confirmation, no expected stock values. */
export function shiftCloseWasteEnabled(env=process.env){
 const tenant=env.PLATFORM_TENANT_ID,location=env.PLATFORM_LOCATION_ID,configured=env.V5_SHIFT_CLOSE_WASTE_SCOPE;
 if(!configured)return false;
 if(!tenant||!location||configured!==tenant+'/'+location||env.V5_FRAUD_FINANCE_SCOPE!==configured||env.V5_FRAUD_FINANCE_CURRENCY!=='THB')fail(503,'Shift-close wastage requires its exact compatible financial scope.');
 return true;
}
function wasteCloseScope(user,env=process.env){
 const tenant=env.PLATFORM_TENANT_ID,location=env.PLATFORM_LOCATION_ID,d=user?.device;
 if(!tenant||!location||user?.tenantId!==tenant||!user.id||d?.tenantId!==tenant||d?.locationId!==location||d?.mode!=='POS'||!d.id||!['Owner','Manager','Cashier'].includes(user.role))fail(403,'Use an authorised POS at this restaurant.');
 if(user.permissions? !['applications.pos','pos.shift.close','operations.stock.waste'].every(p=>user.permissions.has(p)):user.role!=='Owner')fail(403,'Shift-close wastage is not assigned to your account.');
 return {tenant,location};
}
function liveWasteShift(db,s,id){
 if(typeof id!=='string'||!id)fail(400,'Original active shift is required.');
 const record=closingShift(db,s,id);
 if(record.tenant_id!==s.tenant||record.closed_at||db.prepare('SELECT COUNT(*) n FROM shifts WHERE closed_at IS NULL').get().n!==1)fail(409,'Original scoped shift is no longer open.');
 return record;
}
function wasteCloseProjection(db,s,record){
 const cfg=db.prepare('SELECT model FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location);
 if(!cfg||cfg.model==='disabled')fail(409,'Ask the owner to enable stock control before closing with wastage.');
 const sc=catalogueScope(db,s,'i.');
 const items=db.prepare('SELECT i.id itemId,i.name,i.base_unit baseUnit FROM food_ingredients i WHERE i.active=1 AND i.base_unit IN (\'each\',\'g\',\'ml\') AND '+sc.sql+' ORDER BY i.id').all(...sc.args);
 const raw=db.prepare(`SELECT m.id,m.item_id,m.quantity_base,m.reason,m.created_at,i.name,a.id proof_id,a.next_json proof_json
  FROM stock_movements m LEFT JOIN food_ingredients i ON i.id=m.item_id AND ${sc.sql}
  LEFT JOIN stock_audit a ON a.tenant_id=m.tenant_id AND a.location_id=m.location_id AND a.entity='movement' AND a.entity_id=m.id AND a.action='recorded'
  WHERE m.tenant_id=? AND m.location_id=? AND m.shift_id=? AND m.kind='waste' ORDER BY m.id,a.id`).all(...sc.args,s.tenant,s.location,record.id);
 const seen=new Set(),recorded=[];
 for(const r of raw){if(!r.name||seen.has(r.id))fail(409,'Existing wastage requires owner review.');seen.add(r.id);
  let proof=null;try{if(r.proof_json)proof=JSON.parse(r.proof_json)}catch{fail(409,'Existing wastage requires owner review.')}
  const known=proof&&proof.kind==='waste'&&proof.base===r.quantity_base&&['each','g','ml'].includes(proof.baseUnit)&&typeof proof.itemName==='string'&&proof.itemName.trim();
  recorded.push({movementId:r.id,itemId:r.item_id,name:known?proof.itemName:r.name,nameBasis:known?'recorded':'current',quantityBase:r.quantity_base,baseUnit:known?proof.baseUnit:null,unitBasis:known?'recorded':'unverified',reason:r.reason,recordedAt:r.created_at});
 }
 return {enabled:true,shiftId:record.id,items,recorded,fingerprint:digest({items,recorded})};
}
export function readShiftClosingWaste(db,user,shiftId,env=process.env){
 if(!shiftCloseWasteEnabled(env))return {enabled:false};
 const s=wasteCloseScope(user,env);return wasteCloseProjection(db,s,liveWasteShift(db,s,shiftId));
}
function wasteClosePayload(b){
 if(!b||typeof b!=='object'||typeof b.fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(b.fingerprint)||!['none','additional'].includes(b.decision)||!Array.isArray(b.entries)||b.entries.length>100||b.decision==='none'&&b.entries.length||b.decision==='additional'&&!b.entries.length)fail(400,'Confirm whether additional wastage occurred.');
 const entries=b.entries.map(e=>{
  if(!e||typeof e.itemId!=='string'||!e.itemId||e.itemId.length>200||typeof e.quantity!=='number'||!Number.isFinite(e.quantity)||e.quantity<=0||e.quantity>1e9||!['each','g','ml'].includes(e.unit)||typeof e.reason!=='string'||!e.reason.trim()||e.reason.trim().length>500)fail(400,'Enter the actual wasted item, quantity, unit and reason.');
  return {itemId:e.itemId,quantity:e.quantity,unit:e.unit,reason:e.reason.trim()};
 });
 return {fingerprint:b.fingerprint,decision:b.decision,entries};
}
/* Called only within the existing shift-close BEGIN IMMEDIATE transaction. */
export function recordShiftClosingWaste(db,user,record,b,env=process.env){
 if(!shiftCloseWasteEnabled(env)){if(Object.hasOwn(b,'closingWaste'))fail(409,'Shift-close wastage is no longer enabled; refresh the shift report.');return null;}
 if(!db.isTransaction)throw Error('Shift-close wastage requires the shift-close transaction.');
 const s=wasteCloseScope(user,env),shift=liveWasteShift(db,s,record.id),requestId=b.requestId;
 if(b.shiftId!==shift.id||typeof requestId!=='string'||!/^[A-Za-z0-9_.:-]{8,100}$/.test(requestId))fail(409,'Original shift close request is required.');
 const payload=wasteClosePayload(b.closingWaste),view=wasteCloseProjection(db,s,shift);
 if(payload.fingerprint!==view.fingerprint)fail(409,'Recorded wastage has changed. Review the latest wastage and confirm again.');
 const seen=new Set(),lines=payload.entries.map(e=>{
  const product=item(db,s,e.itemId),base=e.quantity;
  if(product.base_unit!==e.unit||e.unit==='each'&&!Number.isSafeInteger(base)||e.unit!=='each'&&factorRound(base)!==base)fail(400,'Use the current recorded base unit and a valid quantity.');
  const token=JSON.stringify([e.itemId,base,e.reason.toLowerCase()]);if(seen.has(token)||view.recorded.some(r=>r.itemId===e.itemId&&r.quantityBase===base&&r.reason.trim().toLowerCase()===e.reason.toLowerCase()))fail(409,'This wastage is already listed; enter only missed events with a distinct reason.');seen.add(token);
  return {...e,name:product.name,quantityBase:base,baseUnit:e.unit};
 });
 const at=now(),recordedLines=[];
 for(const [index,line] of lines.entries()){const id=randomUUID(),ref='pos-close-waste:'+requestId+':'+index;
  db.prepare('INSERT INTO stock_movements(id,tenant_id,location_id,shift_id,item_id,kind,quantity_base,source_ref,actor_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,shift.id,line.itemId,'waste',line.quantityBase,ref,user.id,line.reason,at);
  audit(db,s,user,'movement',id,'recorded',null,{kind:'waste',base:line.quantityBase,ref,reason:line.reason,baseUnit:line.baseUnit,itemName:line.name,shiftId:shift.id,deviceId:user.device.id});
  recordedLines.push({...line,movementId:id});
 }
 db.prepare('INSERT INTO stock_shift_waste_closures(tenant_id,location_id,shift_id,request_id,actor_id,device_id,payload_hash,recorded_fingerprint,decision,previous_entries_json,added_entries_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(s.tenant,s.location,shift.id,requestId,user.id,user.device.id,digest(payload),payload.fingerprint,payload.decision,JSON.stringify(view.recorded),JSON.stringify(recordedLines),at);
 audit(db,s,user,'shift_waste_closure',shift.id,'confirmed',null,{decision:payload.decision,requestId,fingerprint:payload.fingerprint,deviceId:user.device.id,movementIds:recordedLines.map(r=>r.movementId)});
 return {decision:payload.decision,recorded:recordedLines};
}
/* Called for a verified finance-close replay, even if the feature has since been disabled. */
export function verifyShiftClosingWasteReplay(db,user,record,b,env=process.env){
 const tenant=env.PLATFORM_TENANT_ID,location=env.PLATFORM_LOCATION_ID;
 const row=tenant&&location?db.prepare('SELECT * FROM stock_shift_waste_closures WHERE tenant_id=? AND location_id=? AND shift_id=?').get(tenant,location,record.id):null;
 if(!row){if(Object.hasOwn(b,'closingWaste'))fail(409,'Original shift-close wastage confirmation is unavailable.');return;}
 wasteCloseScope(user,env);
 if(row.actor_id!==user.id||row.device_id!==user.device.id||row.request_id!==b.requestId||row.payload_hash!==digest(wasteClosePayload(b.closingWaste)))fail(409,'Shift close request already used with different wastage.');
}

function nightlySnapshot(db,s,record,selectedItemIds=null){
 const scope=catalogueScope(db,s,'i.');
 const rows=db.prepare('SELECT i.*,p.count_enabled,p.count_unit,h.placeholder AS count_placeholder FROM food_ingredients i LEFT JOIN stock_item_policies p ON p.item_id=i.id AND p.tenant_id=? AND p.location_id=? LEFT JOIN stock_count_hints h ON h.tenant_id=p.tenant_id AND h.location_id=p.location_id AND h.item_id=p.item_id WHERE i.active=1 AND '+scope.sql+' ORDER BY COALESCE(p.sort_order,999999),i.name COLLATE NOCASE,i.id').all(s.tenant,s.location,...scope.args);
 const visibility=effectiveDailyFormVisibility(db,s,record);
 let selected;
 if(selectedItemIds===null)selected=rows.filter(row=>row.count_enabled===1&&row.stock_count_eligible!==0&&dailyFormItemVisible(visibility,row.id));
 else{
  if(!Array.isArray(selectedItemIds)||selectedItemIds.length>500||selectedItemIds.some(id=>typeof id!=='string'||!id)||new Set(selectedItemIds).size!==selectedItemIds.length)fail(400,'Choose each stock count item once.');
  const byId=new Map(rows.map(row=>[row.id,row]));
  if(selectedItemIds.some(id=>!byId.has(id)))fail(409,'A selected stock item is no longer active. Review the purchasing list.');
  if(selectedItemIds.some(id=>byId.get(id).stock_count_eligible===0))fail(409,'A selected item is not eligible for stock counts. Review the purchasing list.');
  selected=selectedItemIds.map(id=>byId.get(id));
 }
 return selected.map(row=>{const countUnit=row.count_unit||row.base_unit,factor=toBase(row,1,countUnit);if(!(factor>0))fail(409,'Set a valid count unit for '+row.name+'.');const perEach=row.each_unit&&row.each_unit!=='each'?row.each_quantity+' '+row.each_unit:'';
 const isPack=countUnit==='purchase'||['pack','box','carton','case'].includes(countUnit);
 const label=isPack?(row.pack_type||'Purchase pack')+' ('+row.pack_quantity+' '+row.pack_unit+(row.pack_unit==='each'&&perEach?' × '+perEach:'')+')':countUnit==='each'&&perEach?'each ('+perEach+')':countUnit;
 return {id:row.id,name:row.name,count_unit:countUnit,unit_label:label,base_unit:row.base_unit,factor,count_placeholder:row.count_placeholder??''}});
}
function countDetails(db,count){
 const requiredItems=requiredForCount(count),byId=new Map((requiredItems||[]).map(r=>[r.id,r]));
 const entries=entriesForCount(db,count).map(row=>{
  const spec=byId.get(row.item_id);
  return {...row,item_name:spec?.name??null,display_quantity:row.quantity_base===null?null:spec?factorRound(row.quantity_base/spec.factor):row.quantity_base,display_unit:spec?.unit_label??spec?.count_unit??'base units (legacy)',historical_unit:spec?'recorded':'legacy'};
 });
 return {count,entries,requiredItems};
}
function packSnapshot(db,row){
 const fields=['name','brand','supplier_id','supplier_sku','supplier_product_name','supplier_url','pack_cost_minor','currency','pack_unit','pack_quantity','pack_type','units_per_pack','each_unit','each_quantity','base_unit'];
 return {...Object.fromEntries(fields.map(field=>[field,row[field]??null])),supplier:row.supplier_id?db.prepare('SELECT name FROM purchasing_suppliers WHERE id=?').get(row.supplier_id)?.name??null:null,pack_factor:purchasePackBase(row)};
}
// Existing submitted history stays untouched. A pending draft cannot silently reuse a
// superseded unit/price/supplier pack under the current reviewed shortlist.
function sameApprovedDraftPack(db,row,pack){if(!pack)return false;const live=packSnapshot(db,row);return ['brand','supplier_id','supplier_sku','supplier','pack_cost_minor','currency','pack_unit','pack_quantity','pack_type','units_per_pack','each_unit','each_quantity','base_unit','pack_factor'].every(field=>(pack[field]??null)===(live[field]??null));}
function requisitionDailyVisibility(db,s,req){if(req.count_id){const count=db.prepare('SELECT schedule_id FROM stock_counts WHERE id=? AND tenant_id=? AND location_id=?').get(req.count_id,s.tenant,s.location);if(!count||count.schedule_id)return null;}return effectiveDailyFormVisibility(db,s,shift(db,req.shift_id));}
function requestDetail(db,s,req,privileged=true){
 const scope=catalogueScope(db,s,'i.');
 return db.prepare(`SELECT r.*,i.name AS item_name,
  COALESCE((SELECT SUM(l.purchased_base-l.rejected_base) FROM stock_purchase_lines l JOIN stock_purchases p ON p.id=l.purchase_id
   WHERE p.requisition_id=r.requisition_id AND p.status!='cancelled' AND l.item_id=r.item_id),0) AS already_purchased_base
  FROM stock_requisition_items r JOIN food_ingredients i ON i.id=r.item_id WHERE r.requisition_id=? AND ${scope.sql} ORDER BY i.name`).all(req.id,...scope.args).map(({pack_snapshot_json,item_name,...row})=>{
  const safeRow=privileged?row:(({suggested_base,...rest})=>rest)(row);
  if(!pack_snapshot_json)return {...safeRow,name:item_name,historical_pack:'legacy',requested_packs:null};
  const pack=JSON.parse(pack_snapshot_json);
  return {...safeRow,...pack,historical_pack:'recorded',requested_packs:pack.requested_packs??factorRound(row.requested_base/pack.pack_factor),remaining_packs:factorRound(Math.max(0,row.requested_base-row.already_purchased_base)/pack.pack_factor)};
 });
}
function refreshRequisition(db,id){
 const rows=db.prepare(`SELECT r.requested_base,COALESCE(SUM(l.purchased_base-l.rejected_base),0) purchased,COALESCE(SUM(l.received_base),0) received
 FROM stock_requisition_items r LEFT JOIN stock_purchases p ON p.requisition_id=r.requisition_id AND p.status!='cancelled'
 LEFT JOIN stock_purchase_lines l ON l.purchase_id=p.id AND l.item_id=r.item_id
 WHERE r.requisition_id=? GROUP BY r.item_id`).all(id);
 if(!rows.length)return;
 const purchased=rows.some(r=>r.purchased>0),received=rows.some(r=>r.received>0),allPurchased=rows.every(r=>r.purchased>=r.requested_base-1e-6),allReceived=rows.every(r=>r.received>=r.requested_base-1e-6);
 const approved=db.prepare("SELECT 1 FROM stock_audit WHERE entity='requisition' AND entity_id=? AND action='approved' LIMIT 1").get(id);
 const status=allReceived?'completed':received?'partially_received':allPurchased?'purchased':purchased?'partially_purchased':approved?'approved':'submitted';
 db.prepare('UPDATE stock_requisitions SET status=? WHERE id=?').run(status,id);
}

// Scheduled stock counts are independent and are never removed by archiving a Daily Sales & Stock form.
const countStillActive="(c.schedule_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM daily_close_archives a WHERE a.tenant_id=c.tenant_id AND a.location_id=c.location_id AND a.shift_id=c.shift_id))";
export function migrateStockControl(db){migrateDailyCloseArchives(db);
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='food_ingredients'").get()){
  const fiCols=new Set(db.prepare('PRAGMA table_info(food_ingredients)').all().map(r=>r.name));
  if(!fiCols.has('show_on_requisition'))db.exec('ALTER TABLE food_ingredients ADD COLUMN show_on_requisition INTEGER NOT NULL DEFAULT 1');
  if(!fiCols.has('stock_count_eligible'))db.exec('ALTER TABLE food_ingredients ADD COLUMN stock_count_eligible INTEGER NOT NULL DEFAULT 1');
 }
 db.exec(`CREATE TABLE IF NOT EXISTS stock_settings(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,model TEXT NOT NULL DEFAULT 'basic' CHECK(model IN ('disabled','basic','smart')),sales_enabled INTEGER NOT NULL DEFAULT 0,cleaning_enabled INTEGER NOT NULL DEFAULT 0,counts_enabled INTEGER NOT NULL DEFAULT 1,requisitions_enabled INTEGER NOT NULL DEFAULT 1,approval_required INTEGER NOT NULL DEFAULT 0,receiving_required INTEGER NOT NULL DEFAULT 1,timezone TEXT NOT NULL DEFAULT 'Asia/Bangkok',updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id));
 CREATE TABLE IF NOT EXISTS stock_item_policies(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,item_id TEXT NOT NULL REFERENCES food_ingredients(id),count_enabled INTEGER NOT NULL DEFAULT 0,requisition_enabled INTEGER NOT NULL DEFAULT 1,frequency TEXT NOT NULL DEFAULT 'ad_hoc' CHECK(frequency IN ('shift','daily','weekly','monthly','custom','ad_hoc','never')),count_unit TEXT NOT NULL,par_base REAL,min_base REAL,tolerance_base REAL NOT NULL DEFAULT 0,sort_order INTEGER NOT NULL DEFAULT 0,storage TEXT NOT NULL DEFAULT '',updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_count_hints(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,item_id TEXT NOT NULL REFERENCES food_ingredients(id),placeholder TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_schedules(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,name TEXT NOT NULL,frequency TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,name));
 CREATE TABLE IF NOT EXISTS stock_schedule_items(schedule_id TEXT NOT NULL REFERENCES stock_schedules(id),item_id TEXT NOT NULL REFERENCES food_ingredients(id),sort_order INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(schedule_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_counts(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),schedule_id TEXT REFERENCES stock_schedules(id),status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted')),actor_id TEXT NOT NULL,created_at TEXT NOT NULL,submitted_at TEXT,schedule_snapshot_json TEXT,revision INTEGER NOT NULL DEFAULT 0,UNIQUE(tenant_id,location_id,shift_id,schedule_id));
 CREATE TABLE IF NOT EXISTS stock_count_entries(count_id TEXT NOT NULL REFERENCES stock_counts(id),item_id TEXT NOT NULL REFERENCES food_ingredients(id),quantity_base REAL,count_unit TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',recorded_at TEXT NOT NULL,actor_id TEXT NOT NULL,PRIMARY KEY(count_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_movements(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT REFERENCES shifts(id),item_id TEXT NOT NULL REFERENCES food_ingredients(id),kind TEXT NOT NULL CHECK(kind IN ('receipt','waste','addition','reduction')),quantity_base REAL NOT NULL CHECK(quantity_base>0),source_ref TEXT NOT NULL,actor_id TEXT NOT NULL,reason TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,source_ref,item_id,kind));
 CREATE TABLE IF NOT EXISTS stock_requisitions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),count_id TEXT REFERENCES stock_counts(id),status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','approved','rejected','partially_purchased','purchased','partially_received','completed','cancelled')),actor_id TEXT NOT NULL,created_at TEXT NOT NULL,submitted_at TEXT,request_key TEXT,UNIQUE(tenant_id,location_id,count_id));
 CREATE TABLE IF NOT EXISTS stock_requisition_items(requisition_id TEXT NOT NULL REFERENCES stock_requisitions(id),item_id TEXT NOT NULL REFERENCES food_ingredients(id),suggested_base REAL,requested_base REAL NOT NULL CHECK(requested_base>=0),urgent INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '',PRIMARY KEY(requisition_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_purchases(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,requisition_id TEXT REFERENCES stock_requisitions(id),status TEXT NOT NULL DEFAULT 'purchased' CHECK(status IN ('purchased','partially_received','completed','cancelled')),request_key TEXT NOT NULL,request_hash TEXT NOT NULL,actor_id TEXT NOT NULL,purchased_at TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',UNIQUE(tenant_id,location_id,request_key));
 CREATE TABLE IF NOT EXISTS stock_purchase_lines(id TEXT PRIMARY KEY,purchase_id TEXT NOT NULL REFERENCES stock_purchases(id),item_id TEXT NOT NULL REFERENCES food_ingredients(id),requested_base REAL NOT NULL CHECK(requested_base>=0),purchased_base REAL NOT NULL CHECK(purchased_base>0),received_base REAL NOT NULL DEFAULT 0 CHECK(received_base>=0),rejected_base REAL NOT NULL DEFAULT 0 CHECK(rejected_base>=0),total_price_minor INTEGER NOT NULL CHECK(total_price_minor>=0),supplier_id TEXT REFERENCES purchasing_suppliers(id),UNIQUE(purchase_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_receipts(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,purchase_id TEXT NOT NULL REFERENCES stock_purchases(id),line_id TEXT NOT NULL REFERENCES stock_purchase_lines(id),usable_base REAL NOT NULL CHECK(usable_base>=0),rejected_base REAL NOT NULL CHECK(rejected_base>=0),request_key TEXT NOT NULL,actor_id TEXT NOT NULL,received_at TEXT NOT NULL,notes TEXT NOT NULL DEFAULT '',UNIQUE(tenant_id,location_id,request_key));
 CREATE TABLE IF NOT EXISTS stock_variance_snapshots(
  count_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  calculation_json TEXT NOT NULL,
  PRIMARY KEY(count_id,item_id),
  FOREIGN KEY(count_id,item_id) REFERENCES stock_count_entries(count_id,item_id)
 );
 CREATE TABLE IF NOT EXISTS stock_variance_reviews(count_id TEXT NOT NULL REFERENCES stock_counts(id),item_id TEXT NOT NULL REFERENCES food_ingredients(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('reviewed','action_required')),reason TEXT NOT NULL,actor_id TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(count_id,item_id));
 CREATE TABLE IF NOT EXISTS stock_audit(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,entity TEXT NOT NULL,entity_id TEXT NOT NULL,actor_id TEXT NOT NULL,action TEXT NOT NULL,previous_json TEXT NOT NULL,next_json TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS stock_counts_scope ON stock_counts(tenant_id,location_id,submitted_at);
 CREATE UNIQUE INDEX IF NOT EXISTS stock_one_ad_hoc_count_per_shift ON stock_counts(tenant_id,location_id,shift_id) WHERE schedule_id IS NULL;
 CREATE INDEX IF NOT EXISTS stock_movements_scope ON stock_movements(tenant_id,location_id,item_id,created_at);
 CREATE INDEX IF NOT EXISTS stock_requisitions_scope ON stock_requisitions(tenant_id,location_id,status,created_at);`);
 if(!db.prepare('PRAGMA table_info(stock_settings)').all().some(column=>column.name==='required_stages_json'))db.exec('ALTER TABLE stock_settings ADD COLUMN required_stages_json TEXT');
 if(!db.prepare('PRAGMA table_info(stock_counts)').all().some(column=>column.name==='schedule_snapshot_json'))db.exec('ALTER TABLE stock_counts ADD COLUMN schedule_snapshot_json TEXT');
 if(!db.prepare('PRAGMA table_info(stock_counts)').all().some(column=>column.name==='revision'))db.exec('ALTER TABLE stock_counts ADD COLUMN revision INTEGER NOT NULL DEFAULT 0');
 if(!db.prepare('PRAGMA table_info(stock_requisitions)').all().some(column=>column.name==='request_key'))db.exec('ALTER TABLE stock_requisitions ADD COLUMN request_key TEXT');
 if(!db.prepare('PRAGMA table_info(stock_counts)').all().some(column=>column.name==='nightly_snapshot_json'))db.exec('ALTER TABLE stock_counts ADD COLUMN nightly_snapshot_json TEXT');
 if(!db.prepare('PRAGMA table_info(stock_requisition_items)').all().some(column=>column.name==='pack_snapshot_json'))db.exec('ALTER TABLE stock_requisition_items ADD COLUMN pack_snapshot_json TEXT');
 db.exec('CREATE UNIQUE INDEX IF NOT EXISTS stock_requisitions_request_key ON stock_requisitions(tenant_id,location_id,request_key) WHERE request_key IS NOT NULL');
 db.exec(`CREATE TABLE IF NOT EXISTS stock_shift_waste_closures(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),request_id TEXT NOT NULL,actor_id TEXT NOT NULL,device_id TEXT NOT NULL,payload_hash TEXT NOT NULL,recorded_fingerprint TEXT NOT NULL,decision TEXT NOT NULL CHECK(decision IN('none','additional')),previous_entries_json TEXT NOT NULL,added_entries_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,shift_id),UNIQUE(tenant_id,location_id,request_id));
 CREATE TRIGGER IF NOT EXISTS stock_shift_waste_closure_no_update BEFORE UPDATE ON stock_shift_waste_closures BEGIN SELECT RAISE(ABORT,'Immutable shift wastage confirmation'); END;
 CREATE TRIGGER IF NOT EXISTS stock_shift_waste_closure_no_delete BEFORE DELETE ON stock_shift_waste_closures BEGIN SELECT RAISE(ABORT,'Immutable shift wastage confirmation'); END;
 CREATE TRIGGER IF NOT EXISTS stock_shift_waste_closure_no_replace BEFORE INSERT ON stock_shift_waste_closures WHEN EXISTS (SELECT 1 FROM stock_shift_waste_closures WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND (shift_id=NEW.shift_id OR request_id=NEW.request_id)) BEGIN SELECT RAISE(ABORT,'Immutable shift wastage confirmation'); END;
 CREATE TABLE IF NOT EXISTS stock_closing_purchase_policies(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,enabled INTEGER NOT NULL CHECK(enabled IN(0,1)),revision INTEGER NOT NULL,actor_id TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id));
 CREATE TABLE IF NOT EXISTS stock_closing_purchase_declarations(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),status TEXT NOT NULL CHECK(status IN('draft','finalized')),revision INTEGER NOT NULL,decision TEXT NOT NULL CHECK(decision IN('none','additional')),entries_json TEXT NOT NULL,receipts_json TEXT NOT NULL,receipt_fingerprint TEXT NOT NULL,unassigned_count INTEGER NOT NULL,actor_id TEXT NOT NULL,confirmed_at TEXT NOT NULL,count_id TEXT REFERENCES stock_counts(id),finalized_at TEXT,PRIMARY KEY(tenant_id,location_id,shift_id));
 CREATE TRIGGER IF NOT EXISTS stock_closing_purchase_finalized_immutable BEFORE UPDATE ON stock_closing_purchase_declarations WHEN OLD.status='finalized' BEGIN SELECT RAISE(ABORT,'Finalized closing purchase declaration is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS stock_closing_purchase_finalized_retain BEFORE DELETE ON stock_closing_purchase_declarations WHEN OLD.status='finalized' BEGIN SELECT RAISE(ABORT,'Finalized closing purchase declaration must be retained'); END;
 CREATE TRIGGER IF NOT EXISTS stock_closing_purchase_finalized_no_replace BEFORE INSERT ON stock_closing_purchase_declarations WHEN EXISTS (SELECT 1 FROM stock_closing_purchase_declarations WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND shift_id=NEW.shift_id AND status='finalized') BEGIN SELECT RAISE(ABORT,'Finalized closing purchase declaration is immutable'); END;`);
 migrateNativePurchasingShortlistAudit(db);migrateDailyFormVisibility(db);
}

export function stockVariance(db,s,countId,itemId){
 const closing=db.prepare(`SELECT e.quantity_base,c.submitted_at,c.shift_id FROM stock_counts c JOIN stock_count_entries e ON e.count_id=c.id WHERE c.id=? AND c.tenant_id=? AND c.location_id=? AND c.status='submitted' AND e.item_id=? AND ${countStillActive}`).get(countId,s.tenant,s.location,itemId);
 if(!closing)fail(404,'Submitted stock count not found.');
 const manualEvidence=closingManualPurchaseEvidence(db,s,closing.shift_id,countId);
 const snapshot=db.prepare('SELECT calculation_json FROM stock_variance_snapshots WHERE count_id=? AND item_id=?').get(countId,itemId);
 if(snapshot)return guardManualPurchaseVariance(JSON.parse(snapshot.calculation_json),manualEvidence,itemId);

 const opening=db.prepare(`SELECT e.quantity_base,c.submitted_at FROM stock_counts c JOIN stock_count_entries e ON e.count_id=c.id WHERE c.tenant_id=? AND c.location_id=? AND c.status='submitted' AND ${countStillActive} AND c.submitted_at<? AND e.item_id=? AND e.quantity_base IS NOT NULL ORDER BY c.submitted_at DESC LIMIT 1`).get(s.tenant,s.location,closing.submitted_at,itemId);
 const from=opening?.submitted_at;
 const movements=from?db.prepare('SELECT kind,quantity_base,source_ref,created_at FROM stock_movements WHERE tenant_id=? AND location_id=? AND item_id=? AND created_at>? AND created_at<=? ORDER BY created_at').all(s.tenant,s.location,itemId,from,closing.submitted_at):[];
 const totals=Object.fromEntries(['receipt','waste','addition','reduction'].map(k=>[k,movements.filter(m=>m.kind===k).reduce((n,m)=>n+m.quantity_base,0)]));
 const sales=from?db.prepare(`SELECT s.order_item_id,s.quantity,s.complete,s.reason,s.components_json FROM order_item_cost_snapshots s JOIN order_items i ON i.id=s.order_item_id JOIN orders o ON o.id=i.order_id WHERE o.created_at>? AND o.created_at<=? AND o.status IN ('paid','refunded') ORDER BY o.created_at`).all(from,closing.submitted_at):[];
 const consumption=from?consumptionFromSnapshots(sales,itemId):{quantity:null,knownQuantity:0,missing:[]};
 // A missing snapshot is incomplete too; never silently assume zero sales.
 const missingSnapshot=from?db.prepare(`SELECT COUNT(*) n FROM order_items i JOIN orders o ON o.id=i.order_id LEFT JOIN order_item_cost_snapshots s ON s.order_item_id=i.id WHERE o.created_at>? AND o.created_at<=? AND o.status IN ('paid','refunded') AND s.order_item_id IS NULL`).get(from,closing.submitted_at).n:0;
 const p=policy(db,s,itemId),result=variance({opening:opening?.quantity_base,received:totals.receipt,additions:totals.addition,consumed:missingSnapshot?null:consumption.quantity,wastage:totals.waste,reductions:totals.reduction,closing:closing.quantity_base,tolerance:p?.tolerance_base||0});
 return guardManualPurchaseVariance({itemId,countId,opening:opening?.quantity_base??null,openingAt:from??null,closing:closing.quantity_base,closingAt:closing.submitted_at,received:totals.receipt,wastage:totals.waste,additions:totals.addition,reductions:totals.reduction,consumption:consumption.quantity,missingSnapshots:missingSnapshot,missing:consumption.missing,movements,toleranceBase:p?.tolerance_base??0,...result},manualEvidence,itemId);
}

export function handleStockControl(url,method,res,db,user,body,{shortlistEnv=process.env,readShortlistSource,visibilityEnv=process.env,visibilityClock}={}){
 const path=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');if(!path.startsWith('/stock-control'))return false;
 try{
  const s=scopeFor(user),p=path.slice('/stock-control'.length).split('/').filter(Boolean),b=body||{};
  if(p[0]==='daily-form-visibility'){if(p.length!==1)fail(405,'This daily form visibility action is unavailable.');return respond(res,200,handleDailyFormVisibility(db,user,s,method,b,{env:visibilityEnv,clock:visibilityClock}));}
  if(p[0]==='purchasing-shortlist'){if(p.length!==2)fail(405,'This purchasing shortlist action is unavailable.');return respond(res,200,handleNativePurchasingShortlist(db,user,s,p[1],method,b,{env:shortlistEnv,readSource:readShortlistSource}));}
  const shortlist=()=>nativePurchasingShortlist(db,s);
  const config=db.prepare('SELECT model,counts_enabled,requisitions_enabled FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location);
  if(method!=='GET'&&p[0]==='counts'&&config&&(config.model==='disabled'||!config.counts_enabled))fail(409,'Stock counts are disabled for this location.');
  if(method!=='GET'&&p[0]==='requisitions'&&config&&(config.model==='disabled'||!config.requisitions_enabled))fail(409,'Requisitions are disabled for this location.');
  if(method!=='GET'&&p[0]==='movements'&&config?.model==='disabled')fail(409,'Stock movements are disabled for this location.');
  const own=(table,id)=>{const row=db.prepare(`SELECT * FROM ${table} WHERE id=? AND tenant_id=? AND location_id=?`).get(id,s.tenant,s.location);if(!row)fail(404,'Record not found.');return row};
   if(p[0]==='shift'&&method==='GET'&&p[1]){if(!process.env.PLATFORM_TENANT_ID||!process.env.PLATFORM_LOCATION_ID)fail(503,'Restaurant shift scope is unavailable.');requirePermission(user,'operations.closing.checklist');const record=closingShift(db,s,p[1]);const settings=db.prepare('SELECT model,sales_enabled,cleaning_enabled,counts_enabled,requisitions_enabled,required_stages_json FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)||{model:'disabled',sales_enabled:0,cleaning_enabled:0,counts_enabled:0,requisitions_enabled:0};
    const sales=db.prepare("SELECT r.status,r.submitted_at,r.actor_id FROM shift_reconciliations r WHERE r.tenant_id=? AND r.location_id=? AND r.shift_id=? AND NOT EXISTS(SELECT 1 FROM daily_close_archives a WHERE a.tenant_id=r.tenant_id AND a.location_id=r.location_id AND a.shift_id=r.shift_id)").get(s.tenant,s.location,record.id);
    const counts=db.prepare(`SELECT c.id,c.schedule_id,c.actor_id,c.submitted_at FROM stock_counts c WHERE c.tenant_id=? AND c.location_id=? AND c.shift_id=? AND c.status='submitted' AND c.schedule_id IS NULL AND ${countStillActive}`).all(s.tenant,s.location,record.id);
    const countEnabled=settings.model!=='disabled'&&!!settings.counts_enabled,requestEnabled=settings.model!=='disabled'&&!!settings.requisitions_enabled;
    const nightly=countEnabled&&counts.length===1&&atOrAfter(counts[0].submitted_at,record.closed_at)?counts[0]:null;
    const eligible=db.prepare("SELECT r.id,r.count_id,r.status,r.actor_id,r.submitted_at FROM stock_requisitions r WHERE r.tenant_id=? AND r.location_id=? AND r.shift_id=? AND r.status NOT IN ('draft','cancelled','rejected') AND NOT EXISTS(SELECT 1 FROM daily_close_archives a WHERE a.tenant_id=r.tenant_id AND a.location_id=r.location_id AND a.shift_id=r.shift_id)").all(s.tenant,s.location,record.id);
    const requisitions=requestEnabled?eligible.filter(r=>countEnabled?nightly&&r.count_id===nightly.id&&atOrAfter(r.submitted_at,nightly.submitted_at):r.count_id==null&&atOrAfter(r.submitted_at,record.closed_at)):[];
    return respond(res,200,{shift:{id:record.id,openedAt:record.opened_at,closedAt:record.closed_at,tenantId:s.tenant,locationId:s.location},requirements:{...settings,requiredStages:JSON.parse(settings.required_stages_json||'null')},stages:{sales:{complete:sales?.status==='submitted',actorId:sales?.actor_id||null,submittedAt:sales?.submitted_at||null},stock:{complete:!!nightly,counts},requisition:{complete:requisitions.length>0,requisitions}}})}
  if(p[0]==='closing-purchases'){
   exactClosingPurchaseScope(s);
   if(p[1]==='settings'&&p.length===2){
    if(user.role!=='Owner')fail(403,'Owner access is required.');requireClosingPurchasePermission(user,'operations.stock.configure');
    if(method==='GET')return respond(res,200,closingPurchasePolicy(db,s));
    if(method==='PUT'){
     if(typeof b.enabled!=='boolean'||!Number.isSafeInteger(b.expectedRevision)||b.expectedRevision<0)fail(400,'Choose the setting and reload its current revision.');
     const result=transaction(db,()=>{
      const prior=closingPurchasePolicy(db,s);if(prior.revision!==b.expectedRevision)fail(409,'This setting changed. Reload before saving.');
      if(b.enabled){
       const settings=db.prepare('SELECT model,counts_enabled FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location),scope=catalogueScope(db,s,'i.');
       if(!settings||settings.model==='disabled'||!settings.counts_enabled||!db.prepare('SELECT 1 FROM stock_item_policies p JOIN food_ingredients i ON i.id=p.item_id WHERE p.tenant_id=? AND p.location_id=? AND p.count_enabled=1 AND i.active=1 AND '+scope.sql+' LIMIT 1').get(s.tenant,s.location,...scope.args))fail(409,'Enable an exact scoped nightly stock count before purchase declarations.');
      }
      const next={enabled:yes(b.enabled),revision:prior.revision+1};
      db.prepare('INSERT INTO stock_closing_purchase_policies(tenant_id,location_id,enabled,revision,actor_id,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET enabled=excluded.enabled,revision=excluded.revision,actor_id=excluded.actor_id,updated_at=excluded.updated_at').run(s.tenant,s.location,next.enabled,next.revision,user.id,now());audit(db,s,user,'closing_purchase_policy',s.location,'updated',prior,next);return next;
     });return respond(res,200,result);
    }
   }
   if(p[1]&&p.length===3&&p[2]==='history'&&method==='GET'){
    if(!closingPurchaseAllowed(user,'operations.stock.history')&&!closingPurchaseAllowed(user,'operations.closing.financial'))fail(403,'Closing history access is required.');
    closingShift(db,s,p[1]);const row=closingPurchaseRow(db,s,p[1]);return respond(res,200,{declaration:row?.status==='finalized'?closingPurchaseView(row):null});
   }
   if(p[1]&&p.length===2&&(method==='GET'||method==='PUT')){
    requireClosingPurchasePermission(user,'operations.stock.count');const policy=closingPurchasePolicy(db,s);if(!policy.enabled)return respond(res,200,{enabled:false});
    const record=closingShift(db,s,p[1]);if(closingArchived(db,s,record.id))fail(404,'This closing record has been archived.');
    if(method==='PUT')return respond(res,200,{enabled:true,declaration:confirmClosingPurchases(db,s,user,record,b)});
    const row=closingPurchaseRow(db,s,record.id);
    if(row?.status==='finalized'){if(row.actor_id!==user.id&&!closingPurchaseAllowed(user,'operations.stock.history')&&!closingPurchaseAllowed(user,'operations.closing.financial'))fail(403,'Closing history access is required.');return respond(res,200,{enabled:true,projectionStatus:'recorded',receipts:JSON.parse(row.receipts_json),fingerprint:row.receipt_fingerprint,unassignedCount:row.unassigned_count,declaration:closingPurchaseView(row)})}
    return respond(res,200,{enabled:true,...closingReceiptProjection(db,s,record),declaration:closingPurchaseView(row)});
   }
   fail(405,'This closing purchase action is unavailable.');
  }
  if(p[0]==='settings'){
   if(method==='GET'){if(!allowed(user,'operations.stock.count')&&!allowed(user,'operations.stock.configure'))fail(403,'Stock settings access is required.');return respond(res,200,{settings:db.prepare('SELECT * FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)||null})}
   if(method==='PUT'){requirePermission(user,'operations.stock.configure');if(!['disabled','basic','smart'].includes(b.model))fail(400,'Choose a stock model.');const stageNames=['sales','cleaning','stock','requisition'];
    if(b.requiredStages!==undefined&&(!Array.isArray(b.requiredStages)||b.requiredStages.some(stage=>!stageNames.includes(stage))))fail(400,'Choose valid required closing stages.');
    const next={requiredStages:b.requiredStages,model:b.model,sales:yes(b.salesEnabled),cleaning:yes(b.cleaningEnabled),counts:yes(b.countsEnabled),requisitions:yes(b.requisitionsEnabled),approval:yes(b.approvalRequired),receiving:yes(b.receivingRequired),timezone:text(b.timezone,80)};if(!next.timezone||!Intl.supportedValuesOf('timeZone').includes(next.timezone))fail(400,'Choose a valid timezone.');transaction(db,()=>{const before=db.prepare('SELECT * FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location);db.prepare(`INSERT INTO stock_settings(tenant_id,location_id,model,sales_enabled,cleaning_enabled,counts_enabled,requisitions_enabled,approval_required,receiving_required,timezone,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET model=excluded.model,sales_enabled=excluded.sales_enabled,cleaning_enabled=excluded.cleaning_enabled,counts_enabled=excluded.counts_enabled,requisitions_enabled=excluded.requisitions_enabled,approval_required=excluded.approval_required,receiving_required=excluded.receiving_required,timezone=excluded.timezone,updated_at=excluded.updated_at`).run(s.tenant,s.location,next.model,next.sales,next.cleaning,next.counts,next.requisitions,next.approval,next.receiving,next.timezone,now());if(next.requiredStages!==undefined)db.prepare('UPDATE stock_settings SET required_stages_json=? WHERE tenant_id=? AND location_id=?').run(JSON.stringify([...new Set(next.requiredStages)]),s.tenant,s.location);audit(db,s,user,'settings',s.location,'updated',before,next)});return respond(res,200,{ok:true})}
  }
  if(p[0]==='movement-items'){
   if(path!=='/stock-control/movement-items'||method!=='GET')fail(405,'This stock item action is read-only.');
   if([...url.searchParams.keys()].length)fail(400,'Stock movement items do not accept filters.');
   return respond(res,200,{items:localizedStockItems(db,user,movementActionItems(db,user,s))});
  }
  if(p[0]==='items'){
   if(method==='GET'){if(!['operations.stock.count','operations.stock.requisition','operations.stock.configure','operations.stock.history','operations.stock.variance'].some(permission=>allowed(user,permission)))fail(403,'Purchasing access is required.');const scope=catalogueScope(db,s,'i.');const rows=db.prepare('SELECT i.id,i.name,i.base_unit,i.pack_unit,i.pack_quantity,i.pack_type,i.units_per_pack,i.each_unit,i.each_quantity,i.brand,i.supplier_sku,i.show_on_requisition,i.stock_count_eligible,s.name AS supplier,c.name AS category,h.placeholder AS count_placeholder,p.* FROM food_ingredients i LEFT JOIN purchasing_categories c ON c.id=i.category_id AND c.active=1 LEFT JOIN purchasing_suppliers s ON s.id=i.supplier_id LEFT JOIN stock_item_policies p ON p.item_id=i.id AND p.tenant_id=? AND p.location_id=? LEFT JOIN stock_count_hints h ON h.tenant_id=p.tenant_id AND h.location_id=p.location_id AND h.item_id=p.item_id WHERE i.active=1 AND '+scope.sql+' ORDER BY COALESCE(p.sort_order,999999),i.name COLLATE NOCASE').all(s.tenant,s.location,...scope.args);const privileged=allowed(user,'operations.stock.configure')||allowed(user,'operations.stock.variance');const selection=shortlist(),projected=selection.active?rows.map(row=>({...row,requisition_enabled:selection.eligible.has(row.id)&&row.requisition_enabled!==0&&row.show_on_requisition!==0?1:0,requisition_category:selection.eligible.get(row.id)?.group??null,requisition_category_id:selection.eligible.get(row.id)?.groupId??null,requisition_category_sort_order:selection.eligible.get(row.id)?.sortOrder??null})):rows;const selectedShift=url.searchParams.get('shiftId'),visibility=selectedShift?effectiveDailyFormVisibility(db,s,closingShift(db,s,selectedShift)):null,formRows=visibility?projected.map(row=>({...row,daily_form_visible:dailyFormItemVisible(visibility,row.id)})):projected;return respond(res,200,{items:localizedStockItems(db,user,privileged?formRows:formRows.map(({par_base,min_base,tolerance_base,...row})=>row)),...(visibility?{dailyFormVisibility:{revision:visibility.revision,appliesAt:visibility.effectiveAt}}:{})})}
   if(method==='PATCH'&&p[1]&&p[2]==='nightly'){
    requirePermission(user,'operations.stock.configure');const row=item(db,s,p[1]),hint=b.countPlaceholder;
    if(hint!==undefined&&(typeof hint!=='string'||hint.length>48||/[\r\n]/.test(hint)))fail(400,'Use a count placeholder of up to 48 characters on one line.');
    if(typeof b.countEnabled!=='boolean')fail(400,'Choose whether to count this item.');
    transaction(db,()=>{const before=policy(db,s,row.id),at=now();
     const unit=b.countEnabled?text(b.countUnit,30):before?.count_unit||row.base_unit;
     if(b.countEnabled)toBase(row,1,unit);
     const getHint=()=>db.prepare('SELECT placeholder FROM stock_count_hints WHERE tenant_id=? AND location_id=? AND item_id=?').get(s.tenant,s.location,row.id)?.placeholder??'';
     const oldHint=getHint();
     db.prepare(`INSERT INTO stock_item_policies(tenant_id,location_id,item_id,count_enabled,frequency,count_unit,updated_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(tenant_id,location_id,item_id) DO UPDATE SET count_enabled=excluded.count_enabled,frequency=CASE WHEN excluded.count_enabled=1 THEN 'daily' ELSE stock_item_policies.frequency END,count_unit=excluded.count_unit,updated_at=excluded.updated_at`)
      .run(s.tenant,s.location,row.id,yes(b.countEnabled),b.countEnabled?'daily':'ad_hoc',unit,at);
     if(b.countEnabled&&hint!==undefined)db.prepare('INSERT INTO stock_count_hints(tenant_id,location_id,item_id,placeholder) VALUES(?,?,?,?) ON CONFLICT(tenant_id,location_id,item_id) DO UPDATE SET placeholder=excluded.placeholder').run(s.tenant,s.location,row.id,hint.trim());
     audit(db,s,user,'item_policy',row.id,'nightly_updated',before?{...before,count_placeholder:oldHint}:null,{...policy(db,s,row.id),count_placeholder:getHint()});});
    return respond(res,200,{ok:true});
   }
   if(method==='PUT'&&p[1]){requirePermission(user,'operations.stock.configure');const row=item(db,s,p[1]),countUnit=text(b.countUnit,30);toBase(row,1,countUnit);const par=b.par==null?null:toBase(row,quantity(b.par),countUnit),min=b.minimum==null?null:toBase(row,quantity(b.minimum),countUnit),tol=toBase(row,quantity(b.tolerance??0),countUnit),frequencies=['shift','daily','weekly','monthly','custom','ad_hoc','never'];if(!frequencies.includes(b.frequency))fail(400,'Choose a count frequency.');const before=policy(db,s,row.id);transaction(db,()=>{db.prepare(`INSERT INTO stock_item_policies(tenant_id,location_id,item_id,count_enabled,requisition_enabled,frequency,count_unit,par_base,min_base,tolerance_base,sort_order,storage,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id,item_id) DO UPDATE SET count_enabled=excluded.count_enabled,requisition_enabled=excluded.requisition_enabled,frequency=excluded.frequency,count_unit=excluded.count_unit,par_base=excluded.par_base,min_base=excluded.min_base,tolerance_base=excluded.tolerance_base,sort_order=excluded.sort_order,storage=excluded.storage,updated_at=excluded.updated_at`).run(s.tenant,s.location,row.id,yes(b.countEnabled),yes(b.requisitionEnabled),b.frequency,countUnit,par,min,tol,Number.isSafeInteger(b.sortOrder)?b.sortOrder:0,text(b.storage,120),now());audit(db,s,user,'item_policy',row.id,'updated',before,b)});return respond(res,200,{ok:true})}
  }
  if(p[0]==='counts'){
   if(method==='GET'&&!allowed(user,'operations.stock.count')&&!allowed(user,'operations.stock.history')&&!allowed(user,'operations.stock.variance'))fail(403,'Stock count history access is required.');
   if(method!=='GET')requirePermission(user,'operations.stock.count');
   if(method==='GET'&&!p[1]&&url.searchParams.has('shiftId')){
    const id=url.searchParams.get('shiftId');shift(db,id);
    const history=allowed(user,'operations.stock.history')||allowed(user,'operations.stock.variance');
    const counts=db.prepare(`SELECT c.* FROM stock_counts c WHERE c.tenant_id=? AND c.location_id=? AND c.shift_id=? AND ${countStillActive} AND (?=1 OR c.status='draft' OR c.actor_id=?) ORDER BY c.created_at DESC LIMIT 30`).all(s.tenant,s.location,id,history?1:0,user.id);
    return respond(res,200,{counts});
   }
   if(method==='GET'&&!p[1]){const history=allowed(user,'operations.stock.history')||allowed(user,'operations.stock.variance');return respond(res,200,{counts:history?db.prepare(`SELECT c.* FROM stock_counts c WHERE c.tenant_id=? AND c.location_id=? AND ${countStillActive} ORDER BY c.created_at DESC LIMIT 200`).all(s.tenant,s.location):db.prepare("SELECT c.* FROM stock_counts c JOIN shifts sh ON sh.id=c.shift_id WHERE c.tenant_id=? AND c.location_id=? AND (c.status='draft' OR c.actor_id=?) AND sh.closed_at IS NULL ORDER BY c.created_at DESC LIMIT 30").all(s.tenant,s.location,user.id)})}
   if(method==='POST'&&!p[1]){shift(db,b.shiftId);if(b.scheduleId&&!db.prepare('SELECT 1 FROM stock_schedules WHERE id=? AND tenant_id=? AND location_id=? AND active=1').get(b.scheduleId,s.tenant,s.location))fail(404,'Schedule not found.');if(Object.hasOwn(b,'itemIds')&&(!Array.isArray(b.itemIds)||b.itemIds.length>500))fail(400,'Choose up to 500 items for this shift.');const prior=db.prepare('SELECT * FROM stock_counts WHERE tenant_id=? AND location_id=? AND shift_id=? AND schedule_id IS ?').get(s.tenant,s.location,b.shiftId,b.scheduleId||null);if(prior)return respond(res,200,{id:prior.id,count:prior,requiredItems:requiredForCount(prior)});const id=randomUUID(),snapshot=b.scheduleId?JSON.stringify(db.prepare('SELECT item_id FROM stock_schedule_items WHERE schedule_id=? ORDER BY sort_order').all(b.scheduleId).map(row=>row.item_id)):null,created=transaction(db,()=>{const nightly=b.scheduleId?null:nightlySnapshot(db,s,shift(db,b.shiftId),Object.hasOwn(b,'itemIds')?b.itemIds:null);if(nightly&&!nightly.length)fail(409,'Select at least one purchasing item to count this shift.');const result=db.prepare('INSERT OR IGNORE INTO stock_counts(id,tenant_id,location_id,shift_id,schedule_id,status,actor_id,created_at,submitted_at,schedule_snapshot_json,nightly_snapshot_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,b.shiftId,b.scheduleId||null,'draft',user.id,now(),null,snapshot,nightly?JSON.stringify(nightly):null);if(result.changes)audit(db,s,user,'count',id,'created',null,{...b,...(!b.scheduleId?{dailyFormVisibilityRevision:effectiveDailyFormVisibility(db,s,shift(db,b.shiftId)).revision}: {})});return result.changes});const current=db.prepare('SELECT * FROM stock_counts WHERE tenant_id=? AND location_id=? AND shift_id=? AND schedule_id IS ?').get(s.tenant,s.location,b.shiftId,b.scheduleId||null);return respond(res,created?201:200,{id:current.id,count:current,requiredItems:requiredForCount(current)})}
   if(p[1]){const count=own('stock_counts',p[1]);if(!count.schedule_id&&db.prepare('SELECT 1 FROM daily_close_archives WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,count.shift_id))fail(404,'This nightly count has been archived.');if(method==='GET'&&!p[2]){if(!allowed(user,'operations.stock.history')&&!allowed(user,'operations.stock.variance')&&((count.status!=='draft'&&count.actor_id!==user.id)||(shift(db,count.shift_id).closed_at&&url.searchParams.get('shiftId')!==count.shift_id)))fail(403,'Stock count history access is required.');return respond(res,200,countDetails(db,count))}
    if(method==='PUT'&&p[2]==='entries'){if(count.status!=='draft')fail(409,'Submitted counts cannot be changed.');if(!Number.isSafeInteger(b.expectedRevision)||b.expectedRevision<0)fail(400,'Reload this count before saving.');if(!Array.isArray(b.entries)||b.entries.length>500)fail(400,'Enter stock count rows.');const existingSnapshot=requiredForCount(count),upgradeNightly=!count.schedule_id&&!existingSnapshot,required=upgradeNightly?nightlySnapshot(db,s,shift(db,count.shift_id)):existingSnapshot,byId=new Map((required||[]).map(spec=>[spec.id,spec]));
    const seen=new Set(),rows=b.entries.map(e=>{if(!e||typeof e.itemId!=='string')fail(400,'Choose a counted item.');if(seen.has(e.itemId))fail(400,'Count each item once.');seen.add(e.itemId);
     if(required){const spec=byId.get(e.itemId);if(!spec)fail(400,'This item is not on the saved nightly count list.');return {itemId:spec.id,base:e.quantity===null||e.quantity===''?null:factorRound(quantity(e.quantity)*spec.factor),unit:spec.count_unit,notes:text(e.notes,500)};}
     const row=item(db,s,e.itemId),configured=policy(db,s,row.id);if(!configured?.count_enabled)fail(403,'This item is not selected for stock counts.');if(count.schedule_id&&!(count.schedule_snapshot_json?JSON.parse(count.schedule_snapshot_json).includes(row.id):db.prepare('SELECT 1 FROM stock_schedule_items WHERE schedule_id=? AND item_id=?').get(count.schedule_id,row.id)))fail(403,'This item is not on the selected stock schedule.');const unit=configured.count_unit;return {itemId:row.id,base:e.quantity===null||e.quantity===''?null:toBase(row,e.quantity,unit),unit,notes:text(e.notes,500)}});if(upgradeNightly&&(!required.length||rows.length!==required.length||rows.some(row=>row.base===null)))fail(422,'This older draft uses unverified units. Re-enter every nightly count to save it.');const revision=transaction(db,()=>{const current=own('stock_counts',count.id);if(current.status!=='draft')fail(409,'Submitted counts cannot be changed.');if(current.revision!==b.expectedRevision)fail(409,'Another staff member saved this count. Compare the latest values before choosing which count to keep.');const before=db.prepare('SELECT item_id,quantity_base,count_unit,notes FROM stock_count_entries WHERE count_id=?').all(count.id);if(upgradeNightly){db.prepare('UPDATE stock_counts SET nightly_snapshot_json=? WHERE id=?').run(JSON.stringify(required),count.id);db.prepare('DELETE FROM stock_count_entries WHERE count_id=?').run(count.id);}const add=db.prepare('INSERT INTO stock_count_entries(count_id,item_id,quantity_base,count_unit,notes,recorded_at,actor_id) VALUES(?,?,?,?,?,?,?) ON CONFLICT(count_id,item_id) DO UPDATE SET quantity_base=excluded.quantity_base,count_unit=excluded.count_unit,notes=excluded.notes,recorded_at=excluded.recorded_at,actor_id=excluded.actor_id');for(const e of rows)add.run(count.id,e.itemId,e.base,e.unit,e.notes,now(),user.id);db.prepare('UPDATE stock_counts SET revision=revision+1 WHERE id=?').run(count.id);audit(db,s,user,'count',count.id,'draft_saved',before,rows);return current.revision+1});return respond(res,200,{ok:true,revision,requiredItems:required})}
    if(method==='POST'&&p[2]==='submit'){if(count.status==='submitted')return respond(res,200,{count});const entries=entriesForCount(db,count),nightly=requiredForCount(count);
    if(!count.schedule_id&&!nightly)fail(409,'Re-enter the nightly counts before submitting this older draft.');
    if(nightly){const saved=new Map(entries.map(e=>[e.item_id,e]));if(saved.size!==nightly.length||nightly.some(spec=>saved.get(spec.id)?.quantity_base==null||saved.get(spec.id)?.count_unit!==spec.count_unit))fail(409,'Complete every saved nightly item, including actual zero quantities.');}
    if(!entries.length||entries.some(e=>e.quantity_base===null))fail(409,'Complete every count, including actual zero quantities.');if(count.schedule_id){const required=count.schedule_snapshot_json?JSON.parse(count.schedule_snapshot_json):db.prepare('SELECT item_id FROM stock_schedule_items WHERE schedule_id=?').all(count.schedule_id).map(row=>row.item_id);if(required.some(id=>!entries.some(e=>e.item_id===id)))fail(409,'Complete every item in the schedule.')}transaction(db,()=>{const current=own('stock_counts',count.id);if(current.status!=='draft'||current.revision!==count.revision)fail(409,'Another staff member saved this count. Compare the latest values before submitting.');finalizeClosingPurchases(db,s,user,current);for(const e of entries){const duplicate=db.prepare(`SELECT 1 FROM stock_counts c JOIN stock_count_entries ce ON ce.count_id=c.id WHERE c.tenant_id=? AND c.location_id=? AND c.shift_id=? AND c.status='submitted' AND c.id<>? AND ce.item_id=? LIMIT 1`).get(s.tenant,s.location,count.shift_id,count.id,e.item_id);if(duplicate)fail(409,'This item was already counted for the shift.')}db.prepare("UPDATE stock_counts SET status='submitted',submitted_at=?,actor_id=?,revision=revision+1 WHERE id=? AND status='draft'").run(now(),user.id,count.id);if(config?.model==='smart'){
     const saveCalculation=db.prepare('INSERT INTO stock_variance_snapshots(count_id,item_id,calculation_json) VALUES(?,?,?)');
     for(const entry of entries){
      const calculation=stockVariance(db,s,count.id,entry.item_id);
      saveCalculation.run(count.id,entry.item_id,JSON.stringify(calculation));
     }
    }
    audit(db,s,user,'count',count.id,'submitted',null,entries)});return respond(res,200,{count:own('stock_counts',count.id)})}
   }
  }
  if(p[0]==='schedules'){
   if(method==='GET'&&p[1]){if(!allowed(user,'operations.stock.count')&&!allowed(user,'operations.stock.configure'))fail(403,'Stock schedule access is required.');const schedule=own('stock_schedules',p[1]);return respond(res,200,{schedule,items:db.prepare('SELECT i.item_id,i.sort_order FROM stock_schedule_items i WHERE i.schedule_id=? ORDER BY i.sort_order').all(schedule.id)})}
   if(method==='PATCH'&&p[1]){requirePermission(user,'operations.stock.configure');const schedule=own('stock_schedules',p[1]),name=text(b.name,120),frequency=text(b.frequency,30),ids=b.itemIds;if(!name||!['shift','daily','weekly','monthly','custom','ad_hoc'].includes(frequency)||!Array.isArray(ids)||!ids.length||new Set(ids).size!==ids.length)fail(400,'Complete the stock count schedule.');for(const id of ids)item(db,s,id);transaction(db,()=>{const before={...schedule,items:db.prepare('SELECT item_id FROM stock_schedule_items WHERE schedule_id=? ORDER BY sort_order').all(schedule.id)};db.prepare('UPDATE stock_schedules SET name=?,frequency=?,active=? WHERE id=?').run(name,frequency,yes(b.active),schedule.id);db.prepare('DELETE FROM stock_schedule_items WHERE schedule_id=?').run(schedule.id);const add=db.prepare('INSERT INTO stock_schedule_items(schedule_id,item_id,sort_order) VALUES(?,?,?)');for(const [position,id] of ids.entries())add.run(schedule.id,id,position);audit(db,s,user,'schedule',schedule.id,'updated',before,{name,frequency,active:yes(b.active),ids})});return respond(res,200,{schedule:own('stock_schedules',schedule.id)})}
   if(method==='GET'){if(!allowed(user,'operations.stock.count')&&!allowed(user,'operations.stock.configure'))fail(403,'Stock schedule access is required.');return respond(res,200,{schedules:db.prepare('SELECT * FROM stock_schedules WHERE tenant_id=? AND location_id=? ORDER BY name').all(s.tenant,s.location)})}
   if(method==='POST'){requirePermission(user,'operations.stock.configure');const name=text(b.name,120),frequency=text(b.frequency,30);if(!name||!['shift','daily','weekly','monthly','custom','ad_hoc'].includes(frequency)||!Array.isArray(b.itemIds)||!b.itemIds.length)fail(400,'Complete the stock count schedule.');const ids=[...new Set(b.itemIds)];if(ids.length!==b.itemIds.length)fail(400,'Remove duplicate items.');for(const id of ids)item(db,s,id);const id=randomUUID();transaction(db,()=>{db.prepare('INSERT INTO stock_schedules(id,tenant_id,location_id,name,frequency,active,created_at) VALUES(?,?,?,?,?,?,?)').run(id,s.tenant,s.location,name,frequency,1,now());const add=db.prepare('INSERT INTO stock_schedule_items(schedule_id,item_id,sort_order) VALUES(?,?,?)');for(const [position,itemId] of ids.entries())add.run(id,itemId,position);audit(db,s,user,'schedule',id,'created',null,{name,frequency,ids})});return respond(res,201,{id})}
  }
  if(p[0]==='movements'){
   if(method==='GET'){requirePermission(user,'operations.stock.history');return respond(res,200,{movements:db.prepare('SELECT * FROM stock_movements WHERE tenant_id=? AND location_id=? ORDER BY created_at DESC LIMIT 300').all(s.tenant,s.location)})}
   if(method==='POST'){const kind=text(b.kind,20);if(!['waste','addition','reduction'].includes(kind))fail(400,'Choose a stock movement.');requirePermission(user,kind==='waste'?'operations.stock.waste':'operations.stock.adjust');const row=item(db,s,b.itemId),base=toBase(row,b.quantity,b.unit),ref=text(b.idempotencyKey,120),reason=text(b.reason,500);if(!base||!ref||!reason||ref.startsWith('pos-close-waste:'))fail(400,'Enter quantity, reason and a request identifier.');if(b.shiftId)shift(db,b.shiftId);const prior=db.prepare('SELECT * FROM stock_movements WHERE tenant_id=? AND location_id=? AND source_ref=? AND item_id=? AND kind=?').get(s.tenant,s.location,ref,row.id,kind);if(prior){if(prior.quantity_base!==base||prior.reason!==reason||prior.shift_id!==(b.shiftId||null))fail(409,'A different stock movement already uses this request identifier.');return respond(res,200,{movement:prior})}const id=randomUUID(),at=now();transaction(db,()=>{if(kind==='waste'&&b.shiftId&&shiftCloseWasteEnabled())liveWasteShift(db,s,b.shiftId);db.prepare('INSERT INTO stock_movements(id,tenant_id,location_id,shift_id,item_id,kind,quantity_base,source_ref,actor_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,b.shiftId||null,row.id,kind,base,ref,user.id,reason,at);audit(db,s,user,'movement',id,'recorded',null,{kind,base,ref,reason,baseUnit:row.base_unit,itemName:row.name,shiftId:b.shiftId||null})});return respond(res,201,{movement:db.prepare('SELECT * FROM stock_movements WHERE id=?').get(id)})}
  }
  if(p[0]==='requisitions'){
   if(!allowed(user,'operations.stock.requisition')&&!allowed(user,'operations.stock.approve'))fail(403,'Purchasing access is required.');
   if(method==='GET'&&!p[1]){const shiftId=url.searchParams.get('shiftId');if(shiftId)closingShift(db,s,shiftId);return respond(res,200,{requisitions:shiftId?db.prepare('SELECT * FROM stock_requisitions WHERE tenant_id=? AND location_id=? AND shift_id=? ORDER BY created_at DESC LIMIT 30').all(s.tenant,s.location,shiftId):db.prepare('SELECT * FROM stock_requisitions WHERE tenant_id=? AND location_id=? ORDER BY created_at DESC LIMIT 200').all(s.tenant,s.location)});}
   if(method==='POST'&&!p[1]){requirePermission(user,'operations.stock.requisition');closingShift(db,s,b.shiftId);const source=b.countId?own('stock_counts',b.countId):null;if(source&&(source.status!=='submitted'||source.shift_id!==b.shiftId))fail(409,'Submit a stock count from this shift first.');const key=b.idempotencyKey?text(b.idempotencyKey,120):null,byCount=source&&db.prepare('SELECT * FROM stock_requisitions WHERE tenant_id=? AND location_id=? AND count_id=?').get(s.tenant,s.location,source.id),byKey=key&&db.prepare('SELECT * FROM stock_requisitions WHERE tenant_id=? AND location_id=? AND request_key=?').get(s.tenant,s.location,key);if(byCount&&byKey&&byCount.id!==byKey.id)fail(409,'A different requisition uses this request identifier.');const existing=byCount||byKey;if(existing){if(existing.shift_id!==b.shiftId||existing.count_id!==(source?.id||null))fail(409,'A different requisition uses this request identifier.');return respond(res,200,{id:existing.id,requisition:existing})}const id=randomUUID();transaction(db,()=>{db.prepare('INSERT INTO stock_requisitions(id,tenant_id,location_id,shift_id,count_id,status,actor_id,created_at,submitted_at,request_key) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,b.shiftId,source?.id||null,'draft',user.id,now(),null,key);if(source&&b.mode!=='manual'){const selection=shortlist(),visibility=source.schedule_id?null:effectiveDailyFormVisibility(db,s,shift(db,b.shiftId)),rows=db.prepare('SELECT e.item_id,e.quantity_base,p.par_base,i.* FROM stock_count_entries e JOIN stock_item_policies p ON p.item_id=e.item_id AND p.tenant_id=? AND p.location_id=? JOIN food_ingredients i ON i.id=e.item_id WHERE e.count_id=? AND i.active=1 AND p.requisition_enabled=1 AND p.par_base IS NOT NULL AND e.quantity_base IS NOT NULL').all(s.tenant,s.location,source.id);for(const row of rows){if(row.show_on_requisition===0||selection.active&&!selection.eligible.has(row.item_id)||visibility&&!dailyFormItemVisible(visibility,row.item_id))continue;let packBase;try{packBase=purchasePackBase(row)}catch{continue}const inbound=db.prepare("SELECT COALESCE(SUM(l.purchased_base-l.received_base-l.rejected_base),0) quantity FROM stock_purchase_lines l JOIN stock_purchases p ON p.id=l.purchase_id WHERE p.tenant_id=? AND p.location_id=? AND p.status!='cancelled' AND l.item_id=?").get(s.tenant,s.location,row.item_id).quantity;const suggestion=suggestPurchase({onHand:row.quantity_base,target:row.par_base,inbound,packBase});if(suggestion?.quantityBase)db.prepare('INSERT INTO stock_requisition_items(requisition_id,item_id,suggested_base,requested_base,urgent,notes,pack_snapshot_json) VALUES(?,?,?,?,?,?,?)').run(id,row.item_id,suggestion.quantityBase,suggestion.quantityBase,0,'',JSON.stringify(packSnapshot(db,item(db,s,row.item_id))))}}audit(db,s,user,'requisition',id,'created',null,{countId:source?.id})});return respond(res,201,{id})}
   if(p[1]){const req=own('stock_requisitions',p[1]);if(method==='GET'&&!p[2])return respond(res,200,{requisition:req,items:requestDetail(db,s,req,allowed(user,'operations.stock.configure')||allowed(user,'operations.stock.variance'))});
    if(method==='PUT'&&p[2]==='items'){requirePermission(user,'operations.stock.requisition');if(req.status!=='draft')fail(409,'This requisition has already been submitted.');if(!Array.isArray(b.items)||b.items.length>500)fail(400,'Enter purchasing items.');transaction(db,()=>{
     if(own('stock_requisitions',req.id).status!=='draft')fail(409,'This requisition has already been submitted.');
     const before=db.prepare('SELECT * FROM stock_requisition_items WHERE requisition_id=?').all(req.id),priorByItem=new Map(before.map(row=>[row.item_id,row])),seen=new Set(),selection=shortlist(),visibility=requisitionDailyVisibility(db,s,req);
     const rows=b.items.map(e=>{const row=item(db,s,e.itemId),previous=priorByItem.get(row.id);
      if(seen.has(row.id))fail(400,'Remove duplicate items.');seen.add(row.id);if(row.show_on_requisition===0)fail(409,'This item is not enabled for requisition. Review the purchasing list.');if(visibility&&!dailyFormItemVisible(visibility,row.id))fail(409,'This item is not selected for the saved daily form. Ask the owner for review.');if(selection.active&&!selection.eligible.has(row.id))fail(409,'This item is not in the reviewed purchasing shortlist. Remove it or ask the owner to review current terms.');
      if(selection.active&&(e.unit!=='purchase'||!Number.isFinite(Number(e.quantity))||Number(e.quantity)<=0))fail(400,'Enter a positive verified purchase pack quantity.');
      if(selection.active&&previous&&(!previous.pack_snapshot_json||!sameApprovedDraftPack(db,row,JSON.parse(previous.pack_snapshot_json))))fail(409,'This saved draft has older pack terms. Remove the item and add it again after review.');
      const pack=previous?.pack_snapshot_json?JSON.parse(previous.pack_snapshot_json):packSnapshot(db,row);
      const purchaseQuantity=e.unit==='purchase'?quantity(e.quantity):null;
      const base=purchaseQuantity===null?toBase(pack,e.quantity,e.unit):factorRound(purchaseQuantity*pack.pack_factor);
      // Daily requisition eligibility is the separately reviewed purchasing visibility setting.
      return {id:row.id,base,pack:{...pack,requested_packs:purchaseQuantity??factorRound(base/pack.pack_factor)},urgent:yes(e.urgent),notes:text(e.notes,500)};
     });
     db.prepare('DELETE FROM stock_requisition_items WHERE requisition_id=?').run(req.id);
     const add=db.prepare('INSERT INTO stock_requisition_items(requisition_id,item_id,suggested_base,requested_base,urgent,notes,pack_snapshot_json) VALUES(?,?,?,?,?,?,?)');
     for(const r of rows)add.run(req.id,r.id,null,r.base,r.urgent,r.notes,JSON.stringify(r.pack));audit(db,s,user,'requisition',req.id,'items_changed',before,rows);
    });return respond(res,200,{ok:true})}
    if(method==='POST'&&['approve','reject'].includes(p[2])){requirePermission(user,'operations.stock.approve');if(req.status!=='submitted')fail(409,'Only submitted requisitions can be reviewed.');const next=p[2]==='approve'?'approved':'rejected',reason=text(b.reason,500);if(next==='rejected'&&!reason)fail(400,'Enter a rejection reason.');transaction(db,()=>{db.prepare('UPDATE stock_requisitions SET status=? WHERE id=?').run(next,req.id);audit(db,s,user,'requisition',req.id,next,req.status,{status:next,reason})});return respond(res,200,{requisition:own('stock_requisitions',req.id)})}
    if(method==='POST'&&p[2]==='submit'){requirePermission(user,'operations.stock.requisition');if(req.status==='submitted')return respond(res,200,{requisition:req});if(req.status!=='draft')fail(409,'This requisition cannot be submitted.');transaction(db,()=>{const latest=own('stock_requisitions',req.id);if(latest.status==='submitted')return;if(latest.status!=='draft')fail(409,'This requisition cannot be submitted.');const selection=shortlist(),visibility=requisitionDailyVisibility(db,s,latest);for(const row of db.prepare('SELECT item_id,pack_snapshot_json FROM stock_requisition_items WHERE requisition_id=? AND requested_base>0').all(req.id)){const liveItem=item(db,s,row.item_id);if(liveItem.show_on_requisition===0)fail(409,'This requisition contains an item not enabled for requisition. Ask the owner for review.');if(visibility&&!dailyFormItemVisible(visibility,row.item_id))fail(409,'This requisition contains an item outside the saved daily form. Ask the owner for review.');if(selection.active&&!selection.eligible.has(row.item_id))fail(409,'This requisition includes an item outside the reviewed purchasing shortlist. Remove it or ask the owner to review.');if(selection.active&&(!row.pack_snapshot_json||!sameApprovedDraftPack(db,liveItem,JSON.parse(row.pack_snapshot_json))))fail(409,'This saved draft has older pack terms. Remove the item and add it again after review.');}db.prepare("UPDATE stock_requisitions SET status='submitted',submitted_at=? WHERE id=?").run(now(),req.id);audit(db,s,user,'requisition',req.id,'submitted',latest.status,'submitted')});return respond(res,200,{requisition:own('stock_requisitions',req.id)})}
   }
  }
  if(p[0]==='purchases'){
   if(method==='GET'&&!p[1]){if(!allowed(user,'operations.stock.purchase')&&!allowed(user,'operations.stock.receive'))fail(403,'Purchasing access is required.');return respond(res,200,{purchases:db.prepare('SELECT * FROM stock_purchases WHERE tenant_id=? AND location_id=? ORDER BY purchased_at DESC LIMIT 200').all(s.tenant,s.location)})}
   if(method==='POST'&&!p[1]){requirePermission(user,'operations.stock.purchase');const key=text(b.idempotencyKey,120),requisition=b.requisitionId?own('stock_requisitions',b.requisitionId):null;if(!key||!Array.isArray(b.lines)||!b.lines.length||b.lines.length>200)fail(400,'Complete the purchase.');const current=key&&db.prepare('SELECT * FROM stock_purchases WHERE tenant_id=? AND location_id=? AND request_key=?').get(s.tenant,s.location,key);if(current){if(current.request_hash!==digest({lines:b.lines,requisitionId:b.requisitionId||null,notes:b.notes||''}))fail(409,'A different purchase already uses this request identifier.');return respond(res,200,{purchase:current})}const settings=db.prepare('SELECT * FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location);if(requisition&&!(settings?.approval_required?['approved','partially_purchased','partially_received'].includes(requisition.status):['submitted','approved','partially_purchased','partially_received'].includes(requisition.status)))fail(409,'The requisition is not ready for purchase.');const seen=new Set(),lines=b.lines.map(entry=>{const product=item(db,s,entry.itemId);if(seen.has(product.id))fail(400,'Combine repeated purchasing items.');seen.add(product.id);const linked=requisition?db.prepare('SELECT requested_base,pack_snapshot_json FROM stock_requisition_items WHERE requisition_id=? AND item_id=?').get(requisition.id,product.id):null;
 const terms=linked?.pack_snapshot_json?JSON.parse(linked.pack_snapshot_json):null;
 if(linked&&!terms&&entry.unit==='purchase')fail(409,'This older request has no recorded pack. Use a verified base quantity.');
 const purchased=entry.unit==='purchase'&&terms?factorRound(quantity(entry.quantity)*terms.pack_factor):toBase(terms||product,entry.quantity,entry.unit),requested=linked?.requested_base??0;if(!purchased)fail(400,'Enter a purchased quantity.');if(requisition){if(!linked)fail(409,'Add this item to the requisition before purchase.');const already=db.prepare("SELECT COALESCE(SUM(l.purchased_base-l.rejected_base),0) n FROM stock_purchase_lines l JOIN stock_purchases p ON p.id=l.purchase_id WHERE p.requisition_id=? AND p.status!='cancelled' AND l.item_id=?").get(requisition.id,product.id).n;if(purchased>linked.requested_base-already+1e-6)fail(409,'Purchased quantity exceeds the remaining requisition. Update the requisition first.')}const price=Number(entry.totalPriceMinor);if(!Number.isSafeInteger(price)||price<0||price>1e11)fail(400,'Enter the actual purchase price.');const supplier=entry.supplierId||(terms?terms.supplier_id:product.supplier_id);if(supplier&&!db.prepare('SELECT 1 FROM purchasing_suppliers WHERE id=?').get(supplier))fail(400,'Choose an existing supplier.');return {product,requested,purchased,price,supplier}});const id=randomUUID();transaction(db,()=>{db.prepare('INSERT INTO stock_purchases(id,tenant_id,location_id,requisition_id,status,request_key,request_hash,actor_id,purchased_at,notes) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,requisition?.id||null,'purchased',key,digest({lines:b.lines,requisitionId:b.requisitionId||null,notes:b.notes||''}),user.id,now(),text(b.notes,500));const add=db.prepare('INSERT INTO stock_purchase_lines(id,purchase_id,item_id,requested_base,purchased_base,received_base,rejected_base,total_price_minor,supplier_id) VALUES(?,?,?,?,?,?,?,?,?)');for(const l of lines)add.run(randomUUID(),id,l.product.id,l.requested,l.purchased,0,0,l.price,l.supplier);if(requisition)refreshRequisition(db,requisition.id);audit(db,s,user,'purchase',id,'recorded',null,lines.map(l=>({itemId:l.product.id,purchased:l.purchased,price:l.price})))});return respond(res,201,{purchase:own('stock_purchases',id)})}
   if(p[1]){const purchase=own('stock_purchases',p[1]);if(method==='GET'&&!p[2]){if(!allowed(user,'operations.stock.purchase')&&!allowed(user,'operations.stock.receive'))fail(403,'Purchasing access is required.');const lines=db.prepare('SELECT * FROM stock_purchase_lines WHERE purchase_id=?').all(purchase.id);const needsReceiptProjection=canProjectReceiptItems(user,s)&&!['operations.stock.count','operations.stock.requisition','operations.stock.configure','operations.stock.history','operations.stock.variance'].some(permission=>allowed(user,permission));const receiptLines=needsReceiptProjection?lines.map(line=>{const projection=receiptActionItem(db,user,s,purchase,line,id=>closingShift(db,s,id));return {...line,receipt_item:projection?localizedStockItems(db,user,[projection])[0]:null}}):lines;return respond(res,200,{purchase,lines:allowed(user,'operations.stock.purchase')?receiptLines:receiptLines.map(({total_price_minor,...line})=>line)})}requirePermission(user,p[2]==='receive'?'operations.stock.receive':'operations.stock.purchase');
    if(method==='POST'&&p[2]==='receive'){
     const result=transaction(db,()=>{
      const current=own('stock_purchases',purchase.id);if(current.status==='cancelled')fail(409,'A cancelled purchase cannot be received.');
      const key=text(b.idempotencyKey,120),line=db.prepare('SELECT * FROM stock_purchase_lines WHERE id=? AND purchase_id=?').get(b.lineId,current.id);
      if(!key||!line)fail(400,'Choose a purchase line and request identifier.');
      const shiftId=b.shiftId||null;if(shiftId)closingShift(db,s,shiftId);
      const unit=String(b.unit||''),usableInput=quantity(b.usableQuantity),rejectedInput=quantity(b.rejectedQuantity??0),notes=text(b.notes,500);
      const requestHash=digest({purchaseId:current.id,lineId:line.id,shiftId,unit,usableInput,rejectedInput,notes});
      let terms=null;
      if(current.requisition_id){
       const parent=db.prepare('SELECT * FROM stock_requisitions WHERE id=? AND tenant_id=? AND location_id=?').get(current.requisition_id,s.tenant,s.location);
       if(!parent)fail(409,'The purchase requisition scope could not be verified.');
       try{closingShift(db,s,parent.shift_id)}catch(e){if(e.status)fail(409,'The purchase requisition shift could not be verified.');throw e}
       const linked=db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items WHERE requisition_id=? AND item_id=?').get(parent.id,line.item_id);
       if(!linked)fail(409,'The purchase requisition item could not be verified.');
       if(linked.pack_snapshot_json)try{terms=JSON.parse(linked.pack_snapshot_json)}catch{fail(409,'The original purchase pack could not be verified.')}
       if(!terms&&unit==='purchase')fail(409,'This older request has no recorded pack. Use a verified base quantity.');
      }
      const prior=db.prepare('SELECT * FROM stock_receipts WHERE tenant_id=? AND location_id=? AND request_key=?').get(s.tenant,s.location,key);
      if(prior){
       if(prior.purchase_id!==current.id||prior.line_id!==line.id)fail(409,'This request identifier belongs to another receipt.');
       const proofs=db.prepare("SELECT next_json FROM stock_audit WHERE tenant_id=? AND location_id=? AND entity='receipt' AND entity_id=? AND action='confirmed'").all(s.tenant,s.location,prior.id);
       if(proofs.length>1)fail(409,'The original receipt evidence is ambiguous.');
       let proof=null;if(proofs.length)try{proof=JSON.parse(proofs[0].next_json)}catch{fail(409,'The original receipt evidence is invalid.')}
       if(proof?.receiptRequestHash!==undefined){
        if(proof.receiptRequestHash!==requestHash||proof.shiftId!==shiftId||proof.lineId!==line.id||proof.usable!==prior.usable_base||proof.rejected!==prior.rejected_base)fail(409,'This request identifier belongs to another receipt.');
        return {status:200,receipt:prior};
       }
       // No historical request hash: use only recorded base quantities and movement shift, never invent a lost shift for rejected-only goods.
       const legacyProduct=terms||item(db,s,line.item_id);
       if(prior.usable_base!==toBase(legacyProduct,usableInput,unit)||prior.rejected_base!==toBase(legacyProduct,rejectedInput,unit)||prior.notes!==notes)fail(409,'This request identifier belongs to another receipt.');
       const movements=db.prepare("SELECT shift_id,quantity_base FROM stock_movements WHERE tenant_id=? AND location_id=? AND source_ref=? AND item_id=? AND kind='receipt'").all(s.tenant,s.location,'receipt:'+prior.id,line.item_id);
       if(prior.usable_base>0?(movements.length!==1||movements[0].shift_id!==shiftId||movements[0].quantity_base!==prior.usable_base):(movements.length!==0||shiftId!==null))fail(409,'The original receipt shift could not be verified.');
       return {status:200,receipt:prior};
      }
      const product=item(db,s,line.item_id),conversion=terms||product;
      if(!['each','g','ml'].includes(conversion.base_unit)||conversion.base_unit!==product.base_unit)fail(409,'The purchased item base unit changed. Review the original purchase before receiving.');
      const usable=toBase(conversion,usableInput,unit),rejected=toBase(conversion,rejectedInput,unit);
      if(!usable&&!rejected)fail(400,'Enter a received or rejected quantity.');
      if(line.received_base+line.rejected_base+usable+rejected>line.purchased_base+1e-6)fail(409,'Receipt exceeds the purchased quantity.');
      const id=randomUUID(),at=now();
      db.prepare('INSERT INTO stock_receipts(id,tenant_id,location_id,purchase_id,line_id,usable_base,rejected_base,request_key,actor_id,received_at,notes) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,current.id,line.id,usable,rejected,key,user.id,at,notes);
      db.prepare('UPDATE stock_purchase_lines SET received_base=received_base+?,rejected_base=rejected_base+? WHERE id=?').run(usable,rejected,line.id);
      if(usable){
       db.prepare('INSERT INTO stock_movements(id,tenant_id,location_id,shift_id,item_id,kind,quantity_base,source_ref,actor_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),s.tenant,s.location,shiftId,line.item_id,'receipt',usable,'receipt:'+id,user.id,'Confirmed usable goods',at);
       if(line.received_base===0&&line.total_price_minor>0){const before=product.pack_cost_minor,after=Math.round(line.total_price_minor/line.purchased_base*purchasePackBase(product));db.prepare('UPDATE food_ingredients SET pack_cost_minor=?,last_updated=?,updated_at=? WHERE id=?').run(after,now().slice(0,10),now(),product.id);if(before!==after)db.prepare('INSERT INTO purchasing_price_history(id,item_id,previous_minor,new_minor,change_minor,change_percent,effective_date,recorded_at,actor_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),product.id,before,after,after-before,before?Math.round((after-before)/before*10000)/100:null,now().slice(0,10),now(),user.id,'confirmed purchase receipt')}
      }
      const pending=db.prepare('SELECT 1 FROM stock_purchase_lines WHERE purchase_id=? AND received_base+rejected_base<purchased_base-0.000001 LIMIT 1').get(current.id);
      db.prepare('UPDATE stock_purchases SET status=? WHERE id=?').run(pending?'partially_received':'completed',current.id);
      if(current.requisition_id)refreshRequisition(db,current.requisition_id);
      audit(db,s,user,'receipt',id,'confirmed',null,{lineId:line.id,usable,rejected,shiftId,receiptRequestHash:requestHash,receiptBaseUnit:conversion.base_unit,receiptItemName:String(terms?.name||product.name)});
      return {status:201,receipt:db.prepare('SELECT * FROM stock_receipts WHERE id=?').get(id)};
     });return respond(res,result.status,{receipt:result.receipt})
    }
   }
  }
  if(p[0]==='variance'){
   requirePermission(user,'operations.stock.variance');
   const reviewFor=(countId,itemId)=>db.prepare('SELECT status,reason,actor_id,updated_at FROM stock_variance_reviews WHERE tenant_id=? AND location_id=? AND count_id=? AND item_id=?').get(s.tenant,s.location,countId,itemId)||null;
   if(method==='GET'&&!p[1]&&url.searchParams.get('review')==='exact'){
    const id=url.searchParams.get('shiftId');
    if(!id)fail(400,'Choose an exact shift.');
    if(!process.env.PLATFORM_TENANT_ID||!process.env.PLATFORM_LOCATION_ID)fail(503,'Restaurant shift scope is unavailable.');
    const payload=exactShiftStockReview(db,s,id,{allowLegacy:process.env.PLATFORM_TENANT_ID===s.tenant});
    if(!payload)fail(404,'Shift not found.');
    return respond(res,200,payload);
   }
   if(method==='GET'&&!p[1]){
    const q=url.searchParams,conditions=["c.tenant_id=?","c.location_id=?","c.status='submitted'",countStillActive],params=[s.tenant,s.location];
    for(const [parameter,column] of [['shiftId','c.shift_id'],['itemId','e.item_id'],['categoryId','i.category_id'],['actorId','c.actor_id']]){const value=q.get(parameter);if(value){conditions.push(column+'=?');params.push(value)}}
    for(const [parameter,operator] of [['from','>='],['to','<']]){const value=q.get(parameter);if(value){if(Number.isNaN(Date.parse(value))||!/^\d{4}-\d\d-\d\dT/.test(value))fail(400,'Choose valid report dates.');conditions.push('c.submitted_at'+operator+'?');params.push(value)}}
    const rows=db.prepare(`SELECT c.id AS count_id,c.shift_id,c.actor_id,c.submitted_at,e.item_id,i.name AS item_name,i.category_id FROM stock_counts c JOIN stock_count_entries e ON e.count_id=c.id JOIN food_ingredients i ON i.id=e.item_id WHERE ${conditions.join(' AND ')} ORDER BY c.submitted_at DESC LIMIT 500`).all(...params);
    const results=rows.map(row=>({...row,...stockVariance(db,s,row.count_id,row.item_id),review:reviewFor(row.count_id,row.item_id)}));return respond(res,200,{variance:q.get('status')?results.filter(row=>row.status===q.get('status')):results});
   }
   const count=own('stock_counts',p[1]);
   if(method==='GET'&&!p[2]){const entries=db.prepare('SELECT item_id FROM stock_count_entries WHERE count_id=?').all(count.id);return respond(res,200,{variance:entries.map(e=>({...stockVariance(db,s,count.id,e.item_id),review:reviewFor(count.id,e.item_id)}))})}
   if(method==='POST'&&p[3]==='review'){const itemId=p[2],entry=db.prepare('SELECT 1 FROM stock_count_entries WHERE count_id=? AND item_id=?').get(count.id,itemId);if(count.status!=='submitted'||!entry)fail(404,'Submitted count item not found.');const status=text(b.status,30),reason=text(b.reason,500);if(!['reviewed','action_required'].includes(status)||!reason)fail(400,'Choose a review status and enter an explanation.');transaction(db,()=>{const before=reviewFor(count.id,itemId);db.prepare('INSERT INTO stock_variance_reviews(count_id,item_id,tenant_id,location_id,status,reason,actor_id,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(count_id,item_id) DO UPDATE SET status=excluded.status,reason=excluded.reason,actor_id=excluded.actor_id,updated_at=excluded.updated_at').run(count.id,itemId,s.tenant,s.location,status,reason,user.id,now());audit(db,s,user,'variance_review',count.id+':'+itemId,'updated',before,{status,reason})});return respond(res,200,{review:reviewFor(count.id,itemId)})}
  }
  fail(405,'This stock action is unavailable.');
 }catch(e){const conflict=e.code?.startsWith('SQLITE_CONSTRAINT')||/\b(?:UNIQUE|FOREIGN KEY|CHECK) constraint failed\b/i.test(e.message);respond(res,e.status||(conflict?409:500),{message:e.status?e.message:conflict?'This stock record conflicts with an existing entry.':'Stock control could not complete this request.'})}return true;
}
