// Owner-only, read-only exposure from exact shift evidence. No live catalogue price inference.
import {verifyBusinessReportScope,verifiedBusinessLocale,tableExists} from './business-report-scope.mjs';
import {exactShiftStockReview} from './shift-stock-review.mjs';
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const nonnegative=v=>Number.isFinite(v)&&v>=0;
const minor=v=>Number.isSafeInteger(v)&&v>=0;
const amount=v=>Number.isFinite(v)&&Math.abs(v)<=Number.MAX_SAFE_INTEGER?Math.round(v):null;
const parse=v=>{try{return JSON.parse(v)}catch{return null}};
const statusError=(status,reason)=>({status,reason,rows:[]});
const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const validCost=r=>r.complete===1&&Number.isSafeInteger(r.quantity)&&r.quantity>0&&r.quantity===r.sold_quantity&&minor(r.per_item_cost_minor)&&minor(r.total_cost_minor)&&r.per_item_cost_minor*r.quantity===r.total_cost_minor;
function approvedRevisionEvidence(db,scope,c,chargedAt,cache){
 const e=c?.cost_evidence,id=c?.cost_revision_id;
 if(c?.cost_source!=='approved purchase revision'||!['approved','review_required'].includes(c.cost_revision_status)||!uuid(id)||!scope||!time(chargedAt)||!e||e.source!=='owner_attested_recorded_receipt'||!c.ingredient_id||!['each','g','ml'].includes(e.baseUnit)||e.baseUnit!==c.stock_unit||!Number.isFinite(e.unitCostMinor)||e.unitCostMinor<=0||!time(e.effectiveAt)||!e.receiptId||!e.purchaseId||!e.supplierId||!tableExists(db,'verified_recipe_cost_revisions'))return null;
 if(!cache.has(id))cache.set(id,db.prepare('SELECT id,revision,recipe_id,approved_at,lines_json FROM verified_recipe_cost_revisions WHERE id=? AND tenant_id=? AND location_id=?').get(id,scope.tenantId,scope.locationId)||null);
 const r=cache.get(id),lines=parse(r?.lines_json);
 if(!r||!Number.isSafeInteger(r.revision)||r.revision<1||!time(r.approved_at)||Date.parse(r.approved_at)>Date.parse(chargedAt)||!Array.isArray(lines))return null;
 const matches=lines.filter(l=>l.ingredientId===c.ingredient_id&&l.baseUnit===c.stock_unit&&l.evidence?.source==='owner_attested_recorded_receipt'&&['receiptId','purchaseId','supplierId','baseUnit','unitCostMinor','effectiveAt'].every(k=>l.evidence[k]===e[k]));
 if(!matches.length)return null;
 return {revisionId:id,revision:r.revision,receiptId:e.receiptId,effectiveAt:e.effectiveAt,evidenceSource:'owner_attested_recorded_receipt',revisionStatus:c.cost_revision_status==='review_required'?'review_required':'approved'};
}
function quality(db,scope,chargedAt,lines,cache){
 const components=[],revisionIds=new Set();let estimatedLines=0,unverifiedLines=0,approvedReceiptLines=0,fullyApprovedLines=0,reviewRequiredLines=0,estimated=0,purchased=0,approved=0,stale=0,recorded=0;
 for(const l of lines){
  if(!validCost(l)){unverifiedLines++;continue}
  recorded+=l.total_cost_minor;
  const parts=parse(l.components_json);let hasEstimate=false,unknown=false,approvedParts=0,staleParts=0,held=false;
  if(!Array.isArray(parts)||!parts.length){unverifiedLines++;continue}
  for(const c of parts){
   const raw=Number.isFinite(c?.per_serve_cost_minor)?c.per_serve_cost_minor:(c?.line_type==='modifier'&&Number.isFinite(c.cost_minor)?c.cost_minor:null);
   const evidence=approvedRevisionEvidence(db,scope,c,chargedAt,cache);
   const heldComponent=c?.cost_revision_status==='review_required'&&!evidence;if(heldComponent)held=true;
   const source=evidence?'approved purchase revision':c?.cost_source==='purchasing'&&!heldComponent?'purchasing':['manual estimate','manual override'].includes(c?.cost_source)?c.cost_source:'unverified';
   const value=raw===null?null:raw*l.quantity;
   if(evidence&&value!==null){if(evidence.revisionStatus==='review_required'){stale+=value;staleParts++;}else{approved+=value;approvedParts++;}revisionIds.add(evidence.revisionId)}
   else if(source==='purchasing'&&value!==null)purchased+=value;
   else if(source.startsWith('manual')&&value!==null){estimated+=value;hasEstimate=true}
   else unknown=true;
   components.push({lineId:l.id,ingredientId:c?.ingredient_id??null,name:c?.name??c?.ingredient_name??c?.line_name??null,source,amountMinor:value===null?null:amount(value),...(evidence||c?.cost_revision_status==='review_required'?evidence||{revisionStatus:'review_required'}:{})});
  }
  if(approvedParts)approvedReceiptLines++;if(staleParts||held)reviewRequiredLines++;if(approvedParts===parts.length)fullyApprovedLines++;
  if(hasEstimate)estimatedLines++;if(unknown)unverifiedLines++;
 }
 const purchaseSourcedCogs=amount(purchased),estimatedCogs=amount(estimated),approvedReceiptCogs=amount(approved),reviewRequiredCogs=amount(stale);
 const residual=[purchaseSourcedCogs,estimatedCogs,approvedReceiptCogs,reviewRequiredCogs].some(v=>v===null)?null:amount(recorded-purchaseSourcedCogs-estimatedCogs-approvedReceiptCogs-reviewRequiredCogs);
 const complete=lines.length>0&&lines.every(validCost);
 const allApproved=complete&&fullyApprovedLines===lines.length;
 return {status:!complete?'incomplete':estimatedLines?'contains_estimates':unverifiedLines?'unverified':reviewRequiredLines?'review_required':allApproved?'owner_attested_receipt':approvedReceiptLines?'mixed_sources':residual!==0?'unverified':'purchase_sourced',purchaseSourcedCogs,estimatedCogs,approvedReceiptCogs,reviewRequiredCogs,unclassifiedCogs:residual,estimatedLines,unverifiedLines,approvedReceiptLines,fullyApprovedLines,reviewRequiredLines,revisionIds:[...revisionIds],components};
}
function orderRows(db,where,args,scope){
 const revisionCache=new Map();
 const orders=db.prepare("SELECT id,receipt_number,created_at,shift_id,channel_id,discount_total FROM orders WHERE status IN ('paid','refunded') AND "+where+" ORDER BY created_at,id").all(...args);
 const lines=db.prepare("SELECT i.id,i.order_id,i.product_id,i.name,i.price,i.quantity sold_quantity,i.discount_amount,i.partner_discount,c.quantity,c.complete,c.per_item_cost_minor,c.total_cost_minor,c.components_json,c.reason, (SELECT COUNT(*) FROM order_item_modifiers m WHERE m.order_item_id=i.id) modifiers FROM order_items i JOIN orders o ON o.id=i.order_id LEFT JOIN order_item_cost_snapshots c ON c.order_item_id=i.id WHERE o.status IN ('paid','refunded') AND "+where.replaceAll(/\b(id|shift_id)\b/g,'o.$1')).all(...args);
 const byOrder=new Map(orders.map(o=>[o.id,[]]));for(const l of lines)byOrder.get(l.order_id)?.push(l);
 const rows=orders.map(o=>{
  const ls=byOrder.get(o.id),costed=ls.filter(validCost),sum=costed.reduce((a,l)=>a+l.total_cost_minor,0),known=minor(sum)&&costed.length?sum:null;
  const complete=ls.length>0&&costed.length===ls.length&&known!==null;
  return {orderId:o.id,receiptNumber:o.receipt_number,chargedAt:o.created_at,shiftId:o.shift_id,cogs:complete?known:null,knownCogs:known,costedLines:costed.length,totalLines:ls.length,status:complete?'available':known===null?'unavailable':'partial',costQuality:quality(db,scope,o.created_at,ls,revisionCache),reason:complete?null:'Incomplete or inconsistent sale-time recipe costs; original prepared quantities retained, including refunded food.'};
 });
 return {rows,lines,orders};
}
function portionFor(item,unit,orderData){
 const candidates=[];
 const orders=new Map(orderData.orders.map(o=>[o.id,o]));
 for(const line of orderData.lines){
  const parts=parse(line.components_json);if(!Array.isArray(parts)||line.modifiers!==0||!line.product_id||!minor(line.price)||line.price<=0||line.discount_amount!==0||line.partner_discount!==0)continue;
  // Only a standalone, single-stock-ingredient portion is a retail equivalent.
  // Composite recipes and meal deals contribute to consumption, never to a SKU's retail estimate.
  const ingredients=parts.filter(x=>x?.line_type==='ingredient');
  if(ingredients.length!==1||parts.some(x=>x?.line_type==='modifier'||x?.ingredient_id&&x.ingredient_id!==item))continue;
  const c=ingredients[0],order=orders.get(line.order_id);
  if(order?.discount_total!==0||c.ingredient_id!==item||c.stock_unit!==unit||!nonnegative(c.stock_base_per_item)||c.stock_base_per_item<=0||!order?.channel_id)continue;
  candidates.push({quantity:c.stock_base_per_item,unit,salePrice:line.price,fullPortionCogs:null,recordedPortionCogs:validCost(line)?line.per_item_cost_minor:null,menuItemId:line.product_id,channelId:order.channel_id,source:'recorded_standalone_sale'});
 }
 if(!candidates.length)return null;
 const first=candidates[0];
 // A single identity, portion, channel and recorded price must agree. Never select a highest price.
 if(candidates.some(c=>['quantity','unit','salePrice','menuItemId','channelId'].some(k=>c[k]!==first[k])))return null;
 return {...first,recordedPortionCogs:candidates.every(c=>c.recordedPortionCogs===first.recordedPortionCogs)?first.recordedPortionCogs:null};
}
function receiptCost(db,s,row){
 if(!row.openingAt||!row.closingAt)return null;
 const receipts=db.prepare(`SELECT m.id movement_id,m.quantity_base,r.id receipt_id,r.line_id,r.usable_base,r.rejected_base,l.purchased_base,l.received_base,l.rejected_base line_rejected,l.total_price_minor,p.id purchase_id,a.next_json receipt_proof,pa.next_json purchase_proof
 FROM stock_movements m
 LEFT JOIN stock_receipts r ON m.source_ref='receipt:'||r.id AND r.tenant_id=m.tenant_id AND r.location_id=m.location_id
 LEFT JOIN stock_purchase_lines l ON l.id=r.line_id AND l.purchase_id=r.purchase_id AND l.item_id=m.item_id
 LEFT JOIN stock_purchases p ON p.id=r.purchase_id AND p.tenant_id=m.tenant_id AND p.location_id=m.location_id AND p.status<>'cancelled'
 LEFT JOIN stock_audit a ON a.tenant_id=m.tenant_id AND a.location_id=m.location_id AND a.entity='receipt' AND a.entity_id=r.id AND a.action='confirmed'
 LEFT JOIN stock_audit pa ON pa.tenant_id=m.tenant_id AND pa.location_id=m.location_id AND pa.entity='purchase' AND pa.entity_id=p.id AND pa.action='recorded'
 WHERE m.tenant_id=? AND m.location_id=? AND m.item_id=? AND m.kind='receipt' AND m.created_at>? AND m.created_at<=?`).all(s.tenant,s.location,row.itemId,row.openingAt,row.closingAt);
 if(!receipts.length)return null;
 const seen=new Set(),bases=[];
 for(const r of receipts){
  const proof=parse(r.receipt_proof),purchase=parse(r.purchase_proof);
  const matching=Array.isArray(purchase)?purchase.filter(x=>x?.itemId===row.itemId&&x.purchased===r.purchased_base&&x.price===r.total_price_minor):[];
  if(!r.receipt_id||!r.purchase_id||seen.has(r.receipt_id)||!minor(r.total_price_minor)||r.total_price_minor<=0||!nonnegative(r.purchased_base)||r.purchased_base<=0||r.quantity_base!==r.usable_base||r.purchased_base!==r.received_base||r.line_rejected!==0||r.rejected_base!==0||proof?.receiptBaseUnit!==row.unit||proof.lineId!==r.line_id||proof.usable!==r.usable_base||proof.rejected!==0||matching.length!==1)return null;
  seen.add(r.receipt_id);bases.push({receiptId:r.receipt_id,unitCostMinor:r.total_price_minor/r.purchased_base});
 }
 const first=bases[0];if(bases.some(x=>Math.abs(x.unitCostMinor-first.unitCostMinor)>1e-9))return null;
 return {source:'recorded_purchase_receipt',receiptId:first.receiptId,receiptIds:bases.map(x=>x.receiptId),unitCostMinor:first.unitCostMinor,unit:row.unit};
}
export function valueShortfall({variance,portion,costBasis}){
 if(!Number.isFinite(variance)||variance>=0)return {costLoss:null,retailExposure:null,profitExposure:null,portion:null};
 const missing=-variance,equivalent=portion?.quantity>0?missing/portion.quantity:null;
 return {costLoss:costBasis?amount(missing*costBasis.unitCostMinor):null,retailExposure:equivalent!==null&&minor(portion.salePrice)?amount(equivalent*portion.salePrice):null,profitExposure:equivalent!==null&&minor(portion.salePrice)&&minor(portion.fullPortionCogs)?amount(equivalent*(portion.salePrice-portion.fullPortionCogs)):null,portion:equivalent!==null?{...portion,equivalentPortions:equivalent}:null};
}
function stockRows(db,scope,shiftId,orderData){
 const s={tenant:scope.tenantId,location:scope.locationId};
 if(!['stock_counts','stock_count_entries','stock_movements','stock_purchase_lines','stock_purchases','stock_receipts','stock_audit','food_ingredients','order_item_cost_snapshots'].every(t=>tableExists(db,t)))return statusError('unavailable','Stock evidence is unavailable.');
 // A paid order with no lines is a missing sales record, not zero consumption.
 const ingredientCols=new Set(db.prepare('PRAGMA table_info(food_ingredients)').all().map(c=>c.name));
 if(ingredientCols.has('tenant_id')&&db.prepare("SELECT 1 FROM stock_count_entries e JOIN stock_counts c ON c.id=e.count_id JOIN food_ingredients i ON i.id=e.item_id WHERE c.tenant_id=? AND c.location_id=? AND i.tenant_id IS NOT NULL AND i.tenant_id<>? LIMIT 1").get(s.tenant,s.location,s.tenant))return statusError('unavailable','Mixed ingredient identity requires review.');
 const missingOrder=orderData.rows.some(r=>r.totalLines===0);
 const reviewed=exactShiftStockReview(db,s,shiftId,{allowLegacy:true});
 if(!reviewed?.variance.length)return statusError('unavailable',reviewed?.status||'Stock evidence unavailable.');
 const rows=reviewed.variance.map(r=>{
  const complete=!missingOrder&&['within_tolerance','outside_tolerance'].includes(r.status)&&Number.isFinite(r.difference);
  const short=complete&&r.difference<0;
  const portion=short?portionFor(r.itemId,r.unit,orderData):null;
  const costBasis=short?receiptCost(db,s,r):null;
  return {ingredientId:r.itemId,name:r.name,unit:r.unit,opening:r.opening,purchases:r.received,transfersIn:null,transfersOut:null,adjustments:r.adjustments,usage:r.used,wastage:r.wastage,expected:complete?r.expected:null,actual:r.closing,variance:complete?r.difference:null,status:complete?r.status:'incomplete',reason:missingOrder?'Some paid orders have no recorded items.':r.reason,openingAt:r.openingAt??null,closingAt:r.closingAt??null,tolerance:r.tolerance??null,manualPurchaseEvidence:r.manualPurchaseEvidence??null,costBasis,...valueShortfall({variance:complete?r.difference:null,portion,costBasis})};
 });
 return {status:reviewed.manualPurchaseEvidence?.status==='review_required'||rows.some(r=>r.status==='incomplete'||r.variance<0&&(r.costLoss===null||r.retailExposure===null||r.profitExposure===null))?'partial':'available',manualPurchaseEvidence:reviewed.manualPurchaseEvidence??null,reason:'Missing stock is a discrepancy, not evidence of theft or lost revenue. Retail and gross profit exposure are alternative estimates, never added to stock cost or each other.',rows};
}
export function handleShiftValuation({db,user,url,p,method,res,send,tenantId,locationId}){
 const shiftRoute=p==='/shift-analytics/valuation',orderMatch=p.match(/^\/orders\/([^/]+)\/valuation$/);
 if(!shiftRoute&&!orderMatch)return false;
 try{
  if(method!=='GET')fail(405,'Valuation is read-only.');
  if(user?.role!=='Owner'||user.device)fail(403,'Owner Dashboard access required.');
  const scope=verifyBusinessReportScope({db,user,tenantId,locationId}),locale=verifiedBusinessLocale(db,scope);
  if(!locale)fail(409,'Verified accounting currency and timezone are unavailable.');
  const identity={tenantId:scope.tenantId,locationId:scope.locationId};
  if(shiftRoute){
   if([...url.searchParams.keys()].some(k=>k!=='shiftId')||url.searchParams.getAll('shiftId').length!==1||!uuid(url.searchParams.get('shiftId')))fail(400,'Choose an exact shift.');
   const shiftId=url.searchParams.get('shiftId'),shift=db.prepare('SELECT id,opened_at,closed_at FROM shifts WHERE id=?').get(shiftId);
   if(!shift)fail(404,'Shift not found.');if(!time(shift.closed_at)||!time(shift.opened_at)||Date.parse(shift.closed_at)<Date.parse(shift.opened_at))fail(409,'Closed shift evidence is unavailable.');
   const data=orderRows(db,'shift_id=?',[shiftId],scope),stock=stockRows(db,scope,shiftId,data);
   return send(res,200,{scope:identity,shiftId,currency:locale.currency,timezone:locale.timezone,businessDate:new Date(Date.parse(shift.opened_at)+7*3600000).toISOString().slice(0,10),stock,orders:{status:data.rows.every(r=>r.status==='available')?'available':'partial',rows:data.rows}}),true;
  }
  if(url.search||!uuid(orderMatch[1]))fail(400,'Choose an exact receipt.');
  const data=orderRows(db,'id=?',[orderMatch[1]],scope);if(data.rows.length!==1)fail(404,'Receipt not found.');
  return send(res,200,{scope:identity,currency:locale.currency,...data.rows[0]}),true;
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Valuation evidence could not be verified.'});return true;}
}
