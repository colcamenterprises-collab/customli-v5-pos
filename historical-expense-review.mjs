// Owner-only, detached P0-03 review. No mutation API, financial posting or P&L inclusion.
import {DatabaseSync} from 'node:sqlite';
import {constants,openSync,fstatSync,readFileSync,closeSync} from 'node:fs';
import {join} from 'node:path';
import {assessHistoricalExpenseReconciliation} from './historical-expense-reconciliation.mjs';
const route='/historical-daily-close/expense-review',archiveFile='historical-daily-close-v1.json';
const date=v=>typeof v==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString().slice(0,10)===v;
const hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const statuses=['eligible_archive_projection','held','zero_evidence','archived_evidence'];
const send=(res,status,body)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));};
const loadArchive=dir=>{const fd=openSync(join(dir,archiveFile),constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=fstatSync(fd);if(!st.isFile()||st.size<2||st.size>8*1024*1024)throw Error('Invalid archive file');return readFileSync(fd);}finally{closeSync(fd);}};
function readProjections(dir,tenantId){
 // This service database is bound to the configured location. NULL-tenant rows
 // are internal *potential* matches only; never returned as native record IDs.
 const db=new DatabaseSync(join(dir,'pos.sqlite'),{readOnly:true});try{
 db.exec('PRAGMA query_only=ON; BEGIN');
 const nativeShifts=db.prepare("SELECT id,tenant_id tenantId,date(opened_at,'+7 hours') operationalDate FROM shifts WHERE tenant_id=? OR tenant_id IS NULL LIMIT 100001").all(tenantId);
 const nativeCashOut=db.prepare("SELECT m.id,m.shift_id shiftId,m.tenant_id tenantId,m.amount amountMinor FROM shift_cash_movements m JOIN shifts s ON s.id=m.shift_id WHERE m.direction='out' AND (s.tenant_id=? OR s.tenant_id IS NULL) AND (m.tenant_id=? OR m.tenant_id IS NULL) LIMIT 100001").all(tenantId,tenantId);
 const businessExpenses=db.prepare("SELECT id,tenant_id tenantId,receipt_date receiptDate,amount_minor amountMinor FROM business_expenses WHERE tenant_id=? OR tenant_id IS NULL LIMIT 100001").all(tenantId);
 if([nativeShifts,nativeCashOut,businessExpenses].some(a=>a.length>100000))throw Error('Review evidence exceeds bounded limit');
 db.exec('ROLLBACK');return {nativeShifts,nativeCashOut,businessExpenses};
 }finally{db.close();}
}
export function createHistoricalExpenseReviewHandler({dir,scope,env=process.env}){
 return (url,method,res,user)=>{
 const p=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');
 if(p!==route)return false;
 if(user?.role!=='Owner'||user.device||user.intelligenceLocationVerified!==true)return send(res,403,{message:'Verified owner Dashboard location access is required.'});
 const {tenantId,locationId}=scope;
 if(!tenantId||!locationId||user.tenantId!==tenantId)return send(res,404,{message:'Historical expense review not available.'});
 if(method!=='GET')return send(res,405,{message:'Historical expense review is read-only.'});
 // Exact operator-approved scope + archive digest are mandatory. No wildcard,
 // request-body scope, feature activation, legacy assignment or fallback.
 if(env.V5_HISTORICAL_EXPENSE_REVIEW_SCOPE!==tenantId+'/'+locationId||!hash(env.V5_HISTORICAL_EXPENSE_REVIEW_ARCHIVE_SHA256))return send(res,404,{message:'Historical expense review is not enabled for this location.'});
 const keys=[...url.searchParams.keys()],allowed=['from','to','status','page','assessment'];
 if(keys.some(k=>!allowed.includes(k))||new Set(keys).size!==keys.length)return send(res,400,{message:'Invalid review filters.'});
 const from=url.searchParams.get('from'),to=url.searchParams.get('to'),status=url.searchParams.get('status')||'held',pageText=url.searchParams.get('page')||'1',page=Number(pageText),snapshot=url.searchParams.get('assessment'),size=100;
 if(!date(from)||!date(to)||from>to||(!statuses.includes(status)&&status!=='all')||!/^\d{1,5}$/.test(pageText)||!Number.isSafeInteger(page)||page<1||page>10000||snapshot!==null&&!hash(snapshot)||page>1&&!snapshot)return send(res,400,{message:'Choose valid historical expense review filters and snapshot.'});
 try{
 const archiveBytes=loadArchive(dir),archiveSha256=env.V5_HISTORICAL_EXPENSE_REVIEW_ARCHIVE_SHA256;
 // Scope and original hash are verified in the pure planner before response.
 const assessment=assessHistoricalExpenseReconciliation({archiveBytes,archiveSha256,tenantId,locationId,evidenceLocationId:locationId,...readProjections(dir,tenantId)});
 if(snapshot&&snapshot!==assessment.assessmentSha256)return send(res,409,{message:'Historical evidence changed. Refresh the review.'});
 const dated=assessment.entries.filter(r=>r.operationalDate>=from&&r.operationalDate<=to);
 const counts=Object.fromEntries(statuses.map(s=>[s,0]));for(const r of dated)counts[r.status]++;
 const rows=dated.filter(r=>status==='all'||r.status===status).sort((a,b)=>b.operationalDate.localeCompare(a.operationalDate)||a.sourceKey.localeCompare(b.sourceKey));
 return send(res,200,{schemaVersion:1,kind:'assessment-only-not-ledger',accountingIncluded:false,postingAvailable:false,scope:{tenantId,locationId},archiveSha256:assessment.archiveSha256,sourceSha256:assessment.sourceSha256,evidenceSha256:assessment.evidenceSha256,assessmentSha256:assessment.assessmentSha256,from,to,status,counts,results:rows.length,page,pageSize:size,rows:rows.slice((page-1)*size,page*size).map(({evidence,...row})=>({...row,candidateCounts:Object.fromEntries(Object.entries(evidence).map(([reason,ids])=>[reason,ids.length]))}))});
 }catch{return send(res,503,{message:'Historical expense review evidence is temporarily unavailable.'});}
 };
}
