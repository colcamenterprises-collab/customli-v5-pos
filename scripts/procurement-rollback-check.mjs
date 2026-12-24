// Read-only preflight for rollback to a binary that predates procurement links.
// Exit 0 if this feature has no incompatible usage, 2 if only a compatible
// rollback target is safe. Never mutates or deletes operational data.
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
const exists=(db,t)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const column=(db,t,c)=>exists(db,t)&&db.prepare('PRAGMA table_info('+t+')').all().some(x=>x.name===c);
const n=(db,t,where='1=1')=>exists(db,t)?db.prepare('SELECT COUNT(*) n FROM '+t+' WHERE '+where).get().n:0;
export function procurementRollbackReadiness(db){
 const activeLinks=n(db,'stock_procurement_links','active=1');
 const mappedRequests=column(db,'stock_requisition_items','pack_snapshot_json')?n(db,'stock_requisition_items',"pack_snapshot_json LIKE '%\"stock_procurement\"%'"):0;
 const mappedPurchases=n(db,'stock_purchase_line_terms');
 const attributionEvents=n(db,'stock_count_attribution_events');
 const taggedSales=column(db,'order_item_cost_snapshots','components_json')?n(db,'order_item_cost_snapshots',"components_json LIKE '%\"stock_attribution\"%' OR components_json LIKE '%\"stock_attribution_error\"%'"):0;
 const counts={activeLinks,mappedRequests,mappedPurchases,attributionEvents,taggedSales};
 const safeToUsePreProcurementBinary=Object.values(counts).every(x=>x===0);
 return {safeToUsePreProcurementBinary,counts,
  action:safeToUsePreProcurementBinary?'No incompatible procurement-link usage recorded; ordinary release/backup safeguards still apply.':'Use a release that supports immutable mapped receipts and stock attribution. Do not revert historical data.'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 if(process.argv.length!==3){console.error('Usage: node scripts/procurement-rollback-check.mjs <explicit SQLite path>');process.exitCode=1;}
 else{
  const db=new DatabaseSync(process.argv[2],{readOnly:true});db.exec('PRAGMA query_only=ON');
  try{const result=procurementRollbackReadiness(db);console.log(JSON.stringify(result));if(!result.safeToUsePreProcurementBinary)process.exitCode=2;}finally{db.close();}
 }
}
