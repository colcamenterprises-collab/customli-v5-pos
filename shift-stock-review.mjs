import {closingManualPurchaseEvidence,manualPurchaseReviewFor} from './stock-closing-manual-evidence.mjs';
import { consumptionFromSnapshots, variance } from './stock-math.mjs';
const valid=n=>Number.isFinite(n)&&n>=0;
const time=t=>typeof t==='string'&&Number.isFinite(Date.parse(t));
const units=new Set(['each','g','ml']);
const round=n=>Math.round(n*1e6)/1e6;
const incomplete=(row,reason)=>({...row,status:'incomplete',reason});
const active="(c.schedule_id IS NULL AND NOT EXISTS (SELECT 1 FROM daily_close_archives a WHERE a.tenant_id=c.tenant_id AND a.location_id=c.location_id AND a.shift_id=c.shift_id))";
function recordedUnits(count){
 try{
  const values=JSON.parse(count.nightly_snapshot_json??'null');
  if(!Array.isArray(values))return new Map();
  const pairs=values.filter(v=>v&&typeof v.id==='string'&&units.has(v.base_unit));
  if(new Set(pairs.map(x=>x.id)).size!==pairs.length)return new Map();
  return new Map(pairs.map(x=>[x.id,x]));
 }catch{return new Map();}
}
const closedCount=(db,s,id)=>db.prepare(`SELECT c.* FROM stock_counts c WHERE c.tenant_id=? AND c.location_id=? AND c.shift_id=? AND c.status='submitted' AND ${active}`).all(s.tenant,s.location,id);
const entries=(db,id)=>db.prepare('SELECT e.item_id,e.quantity_base,i.name FROM stock_count_entries e JOIN food_ingredients i ON i.id=e.item_id WHERE e.count_id=? ORDER BY i.name,e.item_id').all(id);

export function exactShiftStockReview(db,s,shiftId,{allowLegacy=false}={}){
 const basis='previous_verified_close_plus_recorded_movements_and_current_shift_sales';
 const owns=(alias)=>allowLegacy?`(${alias}.tenant_id=? OR ${alias}.tenant_id IS NULL)`:`${alias}.tenant_id=?`;
 const shift=db.prepare(`SELECT s.* FROM shifts s WHERE s.id=? AND ${owns('s')}`).get(shiftId,s.tenant);
 if(!shift)return null;
 const result=(status,variance=[])=>({status,variance,basis,shiftId});
 if(!shift.closed_at)return result('shift_open');
 const end=closedCount(db,s,shiftId);
 if(end.length!==1)return result(end.length?'ambiguous_closing_counts':'missing_closing_count');
 const closing=end[0],currentUnits=recordedUnits(closing),manualEvidence=closingManualPurchaseEvidence(db,s,shiftId,closing.id);
 const rows=entries(db,closing.id).map(e=>({manualPurchaseEvidence:manualPurchaseReviewFor(manualEvidence,e.item_id),itemId:e.item_id,name:currentUnits.get(e.item_id)?.name||e.name,unit:currentUnits.get(e.item_id)?.base_unit??null,closing:valid(e.quantity_base)?e.quantity_base:null,opening:null,used:null,received:null,wastage:null,adjustments:null,expected:null,difference:null}));
 const stop=reason=>({...result('incomplete',rows.map(r=>incomplete(r,reason))),manualPurchaseEvidence:manualEvidence});
 if(!rows.length)return result('missing_closing_count');
 if(![shift.opened_at,shift.closed_at,closing.submitted_at].every(time)||Date.parse(closing.submitted_at)<Date.parse(shift.closed_at))return stop('Closing count was not recorded after shift close');
 const prior=db.prepare(`SELECT s.* FROM shifts s WHERE s.opened_at<? AND ${owns('s')} ORDER BY s.opened_at DESC,s.id LIMIT 1`).get(shift.opened_at,s.tenant);
 if(!time(prior?.closed_at))return stop('No previous closed shift can supply an opening baseline');
 const start=closedCount(db,s,prior.id);
 if(start.length!==1)return stop('No unique submitted count for the previous shift');
 const baseline=start[0],startUnits=recordedUnits(baseline);
 if(!time(baseline.submitted_at)||Date.parse(baseline.submitted_at)<Date.parse(prior.closed_at)||Date.parse(baseline.submitted_at)>Date.parse(shift.opened_at))return stop('Previous count was not recorded between shifts');
 const from=baseline.submitted_at,to=closing.submitted_at;
 const outOfWindow=db.prepare(`SELECT 1 FROM orders o WHERE o.status IN ('paid','refunded') AND ${owns('o')} AND ((o.shift_id=? AND (o.created_at IS NULL OR o.created_at<=? OR o.created_at>?)) OR (o.created_at>? AND o.created_at<=? AND o.shift_id IS NOT ?)) LIMIT 1`).get(s.tenant,shiftId,from,to,from,to,shiftId);
 if(outOfWindow)return stop('Sales overlap another count window');
 const missingOrder=db.prepare(`SELECT 1 FROM orders o WHERE o.shift_id=? AND o.status IN ('paid','refunded') AND ${owns('o')} AND NOT EXISTS(SELECT 1 FROM order_items i WHERE i.order_id=o.id) LIMIT 1`).get(shiftId,s.tenant);
 if(missingOrder)return stop('Some paid orders have no recorded items.');
 const sales=db.prepare(`SELECT i.id order_item_id,i.quantity sold_quantity,c.quantity,c.complete,c.components_json FROM order_items i JOIN orders o ON o.id=i.order_id LEFT JOIN order_item_cost_snapshots c ON c.order_item_id=i.id WHERE o.shift_id=? AND o.status IN ('paid','refunded') AND ${owns('o')}`).all(shiftId,s.tenant).map(row=>{
  if(!row.complete||row.quantity!==row.sold_quantity||!Number.isSafeInteger(row.quantity)||row.quantity<=0)return {...row,complete:0};
  try{
   const parts=JSON.parse(row.components_json);
   if(!Array.isArray(parts)||!parts.some(x=>x?.line_type==='ingredient')||parts.some(x=>!x||x.line_type==='ingredient'&&!x.ingredient_id||(x.line_type==='ingredient'||x.line_type==='modifier')&&(!x.ingredient_id||!units.has(x.stock_unit)||!Number.isFinite(x.stock_base_per_item))))return {...row,complete:0};
   return {...row,components:parts};
  }catch{return {...row,complete:0}}
 });
 const before=new Map(entries(db,baseline.id).map(x=>[x.item_id,x.quantity_base]));
 const movements=db.prepare('SELECT item_id,kind,quantity_base FROM stock_movements WHERE tenant_id=? AND location_id=? AND created_at>? AND created_at<=?').all(s.tenant,s.location,from,to);
 const policies=new Map(db.prepare('SELECT item_id,tolerance_base FROM stock_item_policies WHERE tenant_id=? AND location_id=?').all(s.tenant,s.location).map(r=>[r.item_id,r.tolerance_base]));
 const records=rows.map(row=>{
  const opening=before.get(row.itemId);
  if(!row.unit||startUnits.get(row.itemId)?.base_unit!==row.unit||!valid(opening)||row.closing==null)return incomplete(row,'Opening and closing need the same verified stock item and unit');
  row={...row,opening,openingAt:from,closingAt:to};
  const target=sales.flatMap(sale=>sale.components?.filter(c=>c.ingredient_id===row.itemId)||[]);
  if(sales.some(sale=>!sale.complete))return incomplete(row,'Some sales lack complete ingredient records');
  if(sales.length&&(!target.length||target.some(c=>c.stock_unit!==row.unit)))return incomplete(row,'No matching recipe stock record in the count unit');
  const usage=consumptionFromSnapshots(sales,row.itemId);
  if(usage.quantity==null)return incomplete(row,'Recipe quantities cannot be verified');
  const changes={receipt:0,addition:0,waste:0,reduction:0};
  for(const m of movements.filter(m=>m.item_id===row.itemId)){
   if(!Object.hasOwn(changes,m.kind)||!valid(m.quantity_base))return incomplete(row,'Recorded stock movement needs review');
   changes[m.kind]+=m.quantity_base;
  }
  const tolerance=policies.get(row.itemId)||0;
  const {expected,difference,status}=variance({opening,closing:row.closing,consumed:usage.quantity,received:changes.receipt,additions:changes.addition,wastage:changes.waste,reductions:changes.reduction,tolerance});
  if(!valid(expected))return incomplete(row,'Recorded use exceeds opening stock and recorded additions');
  const record={...row,expected,difference,status,used:usage.quantity,received:changes.receipt,wastage:changes.waste,adjustments:round(changes.addition-changes.reduction),tolerance,reason:null};
  const manual=manualPurchaseReviewFor(manualEvidence,row.itemId);return manual?{...record,status:'incomplete',expected:null,difference:null,manualPurchaseEvidence:manual,reason:manual.reason}:record;
 });
 return {...result(records.some(r=>r.status==='incomplete')||manualEvidence.status==='review_required'?'partial':'available',records),manualPurchaseEvidence:manualEvidence};
}
