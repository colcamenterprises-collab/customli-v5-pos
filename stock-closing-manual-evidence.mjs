import {createHash} from 'node:crypto';
// Closing purchases are an independent, non-posting staff declaration.
// Never add them to movements or claim a variance when receipt duplication/identity is unresolved.
const exists=(db,t)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
const parse=v=>{try{return JSON.parse(v)}catch{return null}};
const units=new Set(['each','g','ml']);
const valid=v=>typeof v==='string'&&v.trim().length>0&&v.length<=200;
const time=v=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const positive=v=>Number.isFinite(v)&&v>0;
const review=(reason,{entries=[],allItems=true,unassignedCount=null}={})=>({status:'review_required',reason,entries,allItems,unassignedCount,ledgerPosting:'not_posted'});
export function closingManualPurchaseEvidence(db,s,shiftId,countId){
 if(!exists(db,'stock_closing_purchase_declarations'))return {status:'not_recorded',entries:[],allItems:false,unassignedCount:null};
 const rows=db.prepare('SELECT * FROM stock_closing_purchase_declarations WHERE tenant_id=? AND location_id=? AND shift_id=?').all(s.tenant,s.location,shiftId);
 if(!rows.length)return {status:'not_recorded',entries:[],allItems:false,unassignedCount:null};
 if(rows.length!==1)return review('Ambiguous closing purchase declaration.');
 const d=rows[0],entries=parse(d.entries_json),receipts=parse(d.receipts_json);
 if(d.status!=='finalized'||d.count_id!==countId||!Number.isSafeInteger(d.revision)||d.revision<1||!time(d.confirmed_at)||!time(d.finalized_at)||Date.parse(d.finalized_at)<Date.parse(d.confirmed_at)||!['none','additional'].includes(d.decision)||!Array.isArray(entries)||entries.length>100||!Array.isArray(receipts)||!Number.isSafeInteger(d.unassigned_count)||d.unassigned_count<0||typeof d.receipt_fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(d.receipt_fingerprint))return review('Closing purchase declaration is incomplete or does not match the submitted count.');
 const seenReceipts=new Set();for(const r of receipts){if(!r||!valid(r.receiptId)||seenReceipts.has(r.receiptId)||!valid(r.itemId)||!units.has(r.baseUnit)||!positive(r.quantityBase)||r.unitBasis!=='recorded')return review('Closing purchase receipt evidence is incomplete.');seenReceipts.add(r.receiptId);}
 if(d.unassigned_count===0&&createHash('sha256').update(JSON.stringify({receipts,unassigned:[]})).digest('hex')!==d.receipt_fingerprint)return review('Closing purchase receipt fingerprint cannot be verified.');
 const seen=new Set(),safe=[];let invalid=false;
 for(const e of entries){
  if(!e||!valid(e.itemId)||!valid(e.name)||seen.has(e.itemId)||!units.has(e.baseUnit)||!positive(e.quantityBase)||e.baseUnit==='each'&&!Number.isSafeInteger(e.quantityBase)||!positive(e.quantity)||!valid(e.unit)){invalid=true;continue}
  seen.add(e.itemId);safe.push({itemId:e.itemId,name:e.name,quantity:e.quantity,unit:e.unit,quantityBase:e.quantityBase,baseUnit:e.baseUnit});
 }
 if(d.decision==='none'&&entries.length||d.decision==='additional'&&!entries.length||invalid)return review('Closing purchase item evidence is incomplete.',{entries:safe,unassignedCount:d.unassigned_count});
 const audits=exists(db,'stock_audit')?db.prepare("SELECT previous_json,next_json FROM stock_audit WHERE tenant_id=? AND location_id=? AND entity='closing_purchase_declaration' AND entity_id=? AND action='finalized'").all(s.tenant,s.location,shiftId):[];
 const before=parse(audits[0]?.previous_json),after=parse(audits[0]?.next_json);
 if(audits.length!==1||before?.revision!==d.revision||after?.countId!==countId||after?.fingerprint!==d.receipt_fingerprint)return review('Closing purchase finalization evidence cannot be verified.',{entries:safe,unassignedCount:d.unassigned_count});
 if(d.unassigned_count>0)return review('Unassigned receipts and staff declarations require owner review; receipt duplication is unverified.',{entries:safe,unassignedCount:d.unassigned_count});
 if(safe.length)return review('Additional purchases declared by staff are not posted to the stock ledger; reconcile with actual receipts before balancing.',{entries:safe,allItems:false,unassignedCount:0});
 return {status:'none',entries:[],allItems:false,unassignedCount:0};
}
export function manualPurchaseReviewFor(evidence,itemId){
 if(evidence?.status!=='review_required')return null;
 const entries=evidence.entries.filter(e=>e.itemId===itemId);
 return evidence.allItems||entries.length?{status:'review_required',reason:evidence.reason,entries,unassignedCount:evidence.unassignedCount,ledgerPosting:'not_posted'}:null;
}
export function guardManualPurchaseVariance(result,evidence,itemId){
 const review=manualPurchaseReviewFor(evidence,itemId);return review?{...result,status:'calculation_incomplete',expected:null,difference:null,manualPurchaseEvidence:review,reason:review.reason}:result;
}
