// Detached P0-03 assessment only. This module cannot open/write a database or post ledger entries.
import {createHash} from 'node:crypto';
import {validateHistoricalClose,historicalExpenseRows} from './historical-daily-close.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
const assert=(v,m)=>{if(!v)throw new TypeError(m)};
const id=v=>typeof v==='string'&&v.length>0&&v.length<=256;
const day=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString().slice(0,10)===v;
const cents=v=>{const m=typeof v==='number'||typeof v==='string'?String(v).trim().match(/^(-?)(\d+)(?:\.(\d{1,2}))?$/):null;if(!m||m[2].length>24)return null;const n=BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0'));return n<=BigInt(Number.MAX_SAFE_INTEGER)?Number(m[1]?-n:n):null;};
const add=(m,k,v)=>{const a=m.get(k)||[];a.push(v);m.set(k,a)};
const values=(m,k)=>(m.get(k)||[]).slice().sort();
export function assessHistoricalExpenseReconciliation({archiveBytes,archiveSha256,tenantId,locationId,evidenceLocationId,nativeShifts,nativeCashOut,businessExpenses}){
 assert(Buffer.isBuffer(archiveBytes)&&archiveBytes.length>0&&archiveBytes.length<=8*1024*1024,'Invalid archive bytes');
 assert(/^[a-f0-9]{64}$/.test(archiveSha256)&&sha(archiveBytes)===archiveSha256,'Archive checksum mismatch');
 assert(id(tenantId)&&id(locationId)&&evidenceLocationId===locationId,'Exact tenant/location evidence required');
 const a=validateHistoricalClose(JSON.parse(archiveBytes.toString('utf8')));
 assert(a.manifest.tenantId===tenantId&&a.manifest.locationId===locationId,'Archive scope mismatch');
 assert(/^[a-f0-9]{64}$/.test(a.manifest.sourceSha256),'Original source checksum required');
 const rows=historicalExpenseRows(a), rowMap=new Map(), duplicate=new Map();
 for(const r of rows){add(rowMap,r.source_form,r);if(!r.form_archived&&r.amount_minor>0)add(duplicate,[r.source_form,r.source_array,r.source_row_sha256].join(':'),r.source_key);}
 const totals=new Map();
 for(const [fid,form] of a.sales){const records=rowMap.get(fid)||[];const expected=cents(form.payload.totalExpenses);const sum=records.reduce((n,r)=>r.amount_minor===null?null:n===null?null:n+r.amount_minor,0);
 totals.set(fid,{payloadTotalMinor:expected,lineTotalMinor:sum,verified:expected!==null&&Number.isSafeInteger(sum)&&expected===sum});}
 const indexes={shiftExact:new Map(),shiftNull:new Map(),cashExact:new Map(),cashNull:new Map(),businessExact:new Map(),businessNull:new Map()};
 const seenShifts=new Map(),seenCash=new Set(),seenBusiness=new Set();
 for(const list of [nativeShifts,nativeCashOut,businessExpenses])assert(Array.isArray(list),'Complete evidence lists required');
 // Input projections must be from authorized tenant or explicit legacy NULL scope; no foreign record can be accepted.
 const scope=v=>{assert(v===null||v===tenantId,'Foreign evidence rejected');return v===null?'Null':'Exact';};
 for(const s of nativeShifts){assert(id(s.id)&&day(s.operationalDate)&&!seenShifts.has(s.id),'Invalid/duplicate shift evidence');const k=scope(s.tenantId);seenShifts.set(s.id,s);add(indexes['shift'+k],s.operationalDate,s.id);}
 for(const c of nativeCashOut){const s=seenShifts.get(c.shiftId);assert(id(c.id)&&!seenCash.has(c.id)&&s&&Number.isSafeInteger(c.amountMinor)&&c.amountMinor>0,'Invalid/duplicate cash evidence');seenCash.add(c.id);const k=scope(c.tenantId)==='Null'||scope(s.tenantId)==='Null'?'Null':'Exact';add(indexes['cash'+k],s.operationalDate+':'+c.amountMinor,c.id);}
 for(const b of businessExpenses){assert(id(b.id)&&!seenBusiness.has(b.id)&&day(b.receiptDate)&&Number.isSafeInteger(b.amountMinor),'Invalid/duplicate business evidence');seenBusiness.add(b.id);add(indexes['business'+scope(b.tenantId)],b.receiptDate+':'+b.amountMinor,b.id);}
 const entries=rows.map(r=>{
 const f=a.sales.get(r.source_form),t=totals.get(r.source_form),k=r.receipt_date+':'+r.amount_minor;
 const reasons=[], evidence={};
 if(r.alias_ambiguous||r.amount_conflict||r.amount_minor===null||r.amount_minor<0)reasons.push('amount_or_alias_unresolved');
 if(!t.verified)reasons.push('form_total_unverified');
 if(r.multiple_active_forms)reasons.push('multiple_active_forms');
 if(r.date_conflict)reasons.push('source_date_conflict');
 if((duplicate.get([r.source_form,r.source_array,r.source_row_sha256].join(':'))||[]).length>1)reasons.push('repeated_source_row');
 for(const [idx,key,reason] of [['cashNull',k,'legacy_null_cash_amount'],['cashExact',k,'exact_cash_amount'],['businessExact',k,'exact_business_amount'],['businessNull',k,'legacy_null_business_amount'],['shiftNull',r.receipt_date,'legacy_null_native_shift_date'],['shiftExact',r.receipt_date,'exact_native_shift_date']]){
   const refs=values(indexes[idx],key);if(refs.length){reasons.push(reason);evidence[reason]=refs;}
 }
 const status=r.form_archived?'archived_evidence':r.amount_minor===0&&!r.amount_conflict?'zero_evidence':reasons.length?'held':'eligible_archive_projection';
 const primary=status!=='held'?status:reasons[0];
 return {sourceKey:r.source_key,sourceForm:r.source_form,sourceArray:r.source_array,sourceOrdinal:r.source_ordinal,sourceRevision:r.source_revision,sourceRowSha256:r.source_row_sha256,sourceDate:f.shiftDate,secondaryDate:f.shift_date??null,operationalDate:r.receipt_date,formArchived:r.form_archived,amountMinor:r.amount_minor,amountSource:r.amount_source,formTotal:t,status,primary,reasons,evidence};
 }).sort((a,b)=>a.sourceKey.localeCompare(b.sourceKey));
 assert(new Set(entries.map(r=>r.sourceKey)).size===entries.length,'Duplicate source key');
 const counts={};for(const r of entries)counts[r.primary]=(counts[r.primary]||0)+1;
 // A matching date/amount is evidence for owner review, not a duplicate or a tenant attribution.
 // Eligible is not authority to post; no financial totals/ledger changes are made here.
 const norm=(list,project)=>list.map(project).sort((a,b)=>a[0].localeCompare(b[0]));
 const evidenceSha256=sha(JSON.stringify({tenantId,locationId,shifts:norm(nativeShifts,s=>[s.id,s.tenantId,s.operationalDate]),cash:norm(nativeCashOut,c=>[c.id,c.shiftId,c.tenantId,c.amountMinor]),business:norm(businessExpenses,b=>[b.id,b.tenantId,b.receiptDate,b.amountMinor])}));
 const result={schemaVersion:1,kind:'assessment-only-not-ledger',tenantId,locationId,archiveSha256,sourceSha256:a.manifest.sourceSha256,evidenceSha256,counts,entries};
 return {...result,assessmentSha256:sha(JSON.stringify(result))};
}
