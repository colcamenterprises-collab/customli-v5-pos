import {schemaFingerprintConnection} from './schema-fingerprint.mjs';
export function migrateDailyCloseArchives(db){db.exec('CREATE TABLE IF NOT EXISTS daily_close_archives(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),actor_id TEXT NOT NULL,archived_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,shift_id));')}
const invalid=(message,status=400)=>{throw Object.assign(Error(message),{status})};
const num=(value,max,label,whole=true)=>{
 if(typeof value!=='number'||!Number.isFinite(value)||value<0||value>max||(whole&&!Number.isSafeInteger(value)))invalid('Enter a valid '+label+'.');
 return value;
};
const note=(value,limit,label)=>{
 if(typeof value!=='string'||!value.trim()||value.trim().length>limit)invalid('Enter a valid '+label+'.');
 return value.trim();
};
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const auditGuardDefinitions=Object.freeze({
 daily_close_owner_audit_no_update:"CREATE TRIGGER daily_close_owner_audit_no_update BEFORE UPDATE ON shift_reconciliation_audit WHEN OLD.action IN ('owner_corrected','owner_archived') BEGIN SELECT RAISE(ABORT,'Owner reconciliation audit is immutable'); END",
 daily_close_owner_audit_no_delete:"CREATE TRIGGER daily_close_owner_audit_no_delete BEFORE DELETE ON shift_reconciliation_audit WHEN OLD.action IN ('owner_corrected','owner_archived') BEGIN SELECT RAISE(ABORT,'Owner reconciliation audit is immutable'); END",
 daily_close_owner_audit_no_replace:"CREATE TRIGGER daily_close_owner_audit_no_replace BEFORE INSERT ON shift_reconciliation_audit WHEN EXISTS(SELECT 1 FROM shift_reconciliation_audit WHERE id=NEW.id AND action IN ('owner_corrected','owner_archived')) BEGIN SELECT RAISE(ABORT,'Owner reconciliation audit is immutable'); END",
});
function auditGuardState(db){
 const columns=db.prepare("PRAGMA main.table_info('shift_reconciliation_audit')").all();
 if(!columns.some(column=>column.name==='id'&&column.pk===1)||columns.filter(column=>column.pk).length!==1||!columns.some(column=>column.name==='action'))return 'invalid';
 const rows=db.prepare("SELECT type,tbl_name,sql FROM main.sqlite_master WHERE name=?");
 let missing=0;
 for(const [name,sql] of Object.entries(auditGuardDefinitions)){
  const row=rows.get(name);
  if(!row){missing++;continue}
  if(row.type!=='trigger'||row.tbl_name!=='shift_reconciliation_audit'||row.sql!==sql)return 'invalid';
 }
 return missing===0?'ready':missing===Object.keys(auditGuardDefinitions).length?'absent':'invalid';
}
// Explicit migration/preflight entry point. Never called from a request or the
// generic runtime startup migration. A protected release caller must fence
// old writers, rehearse on a database copy, and verify rollback before use.
export function installDailyCloseOwnerAuditGuards(db,{expectedBefore,expectedAfter}={}){
 if(db.isTransaction)throw Error('Owner audit guard migration requires a dedicated transaction.');
 db.exec('BEGIN IMMEDIATE');
 try{
  if(expectedBefore!==undefined&&schemaFingerprintConnection(db)!==expectedBefore)throw Error('Owner audit guard migration before-schema mismatch.');
  const state=auditGuardState(db);
  if(state==='invalid')throw Error('Owner reconciliation audit guard schema is invalid or incomplete.');
  if(state==='absent')for(const sql of Object.values(auditGuardDefinitions))db.exec(sql);
  if(auditGuardState(db)!=='ready')throw Error('Owner reconciliation audit guard verification failed.');
  if(expectedAfter!==undefined&&schemaFingerprintConnection(db)!==expectedAfter)throw Error('Owner audit guard migration after-schema mismatch.');
  db.exec('COMMIT');
  return {status:'ready',installed:state==='absent'};
 }catch(e){db.exec('ROLLBACK');throw e}
}
export function requireDailyCloseOwnerAuditGuards(db){
 if(auditGuardState(db)!=='ready')invalid('Owner reconciliation audit protection is unavailable.',503);
}
export function manageDailyClose(db,s,user,shift,record,method,b,audit){
 if(user?.role!=='Owner'||!user.id||!user.tenantId||user.tenantId!==s.tenant||user.device?.locationId&&user.device.locationId!==s.location||user.permissions&&!user.permissions.has('operations.closing.financial'))invalid('Only an owner can change this form.',403);
 if(!shift?.closed_at||!record||record.status!=='submitted'||record.tenant_id!==s.tenant||record.location_id!==s.location||record.shift_id!==shift.id)invalid('Submitted Daily Sales & Stock form not found.',404);
 if(!['PATCH','DELETE'].includes(method))invalid('This form action is unavailable.',405);
 if(b?.expectedUpdatedAt!==record.updated_at)invalid('The form has changed. Reload before trying again.',409);
 const reason=note(b.reason,500,'reason (up to 500 characters)');
 const permitted=new Set(['expectedUpdatedAt','reason','sources','channels','methods','bankMinor','reportedRefunds','stock']);
 if(!plain(b)||Object.keys(b).some(key=>!permitted.has(key)))invalid('Unsupported correction field.');
 db.exec('BEGIN IMMEDIATE');
 try{
  // Re-read under the write lock: a stale route snapshot must never overwrite a
  // concurrent owner correction or restore an archived projection.
  const fresh=db.prepare('SELECT * FROM shift_reconciliations WHERE id=? AND tenant_id=? AND location_id=? AND shift_id=?').get(record.id,s.tenant,s.location,shift.id);
  const closed=db.prepare('SELECT closed_at FROM shifts WHERE id=?').get(shift.id);
  if(!fresh||fresh.status!=='submitted'||!closed?.closed_at)invalid('Submitted Daily Sales & Stock form not found.',404);
  if(db.prepare('SELECT 1 FROM daily_close_archives WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,shift.id))invalid('This Daily Sales & Stock form has been archived.',409);
  if(b.expectedUpdatedAt!==fresh.updated_at||record.payload_json!==fresh.payload_json)invalid('The form has changed. Reload before trying again.',409);
  const stamp=Date.parse(fresh.updated_at);if(!Number.isFinite(stamp))invalid('Saved form revision is unavailable.',409);
  const at=new Date(Math.max(Date.now(),stamp+1)).toISOString();
  const prior=JSON.parse(fresh.payload_json);
  // Read-only, fail-closed preflight under the existing write transaction.
  requireDailyCloseOwnerAuditGuards(db);

  if(method==='DELETE'){
   db.prepare('INSERT INTO daily_close_archives(tenant_id,location_id,shift_id,actor_id,archived_at) VALUES(?,?,?,?,?)').run(s.tenant,s.location,shift.id,user.id,at);
   audit('owner_archived',{sales:prior},{reason});
  }else{
   const next={...prior};
   for(const key of ['sources','channels','methods'])if(Object.hasOwn(b,key)){
    if(!plain(prior[key])||!plain(b[key])||Object.keys(b[key]).some(id=>!Object.hasOwn(prior[key],id)))invalid('Choose sales sources recorded on this form.');
    next[key]=Object.fromEntries(Object.entries(prior[key]).map(([id,row])=>{
     if(!Object.hasOwn(b[key],id))return [id,row];
     const v=b[key][id];return [id,{...row,minor:num(v?.minor,1e11,'sales amount'),count:num(v?.count,1e7,'receipt count')}];
    }));
   }
   if(Object.hasOwn(b,'bankMinor'))next.bankMinor=num(b.bankMinor,1e11,'banked cash');
   if(Object.hasOwn(b,'reportedRefunds')){
    if(!Array.isArray(b.reportedRefunds)||b.reportedRefunds.length>50)invalid('Enter up to 50 refunds.');
    next.reportedRefunds=b.reportedRefunds.map(row=>({
     amountMinor:num(row?.amountMinor,1e11,'refund amount'),receiptNumber:note(row?.receiptNumber,80,'receipt number'),reason:note(row?.reason,240,'refund reason')
    }));
    if(next.reportedRefunds.some(r=>r.amountMinor===0))invalid('Enter a positive refund amount.');
   }
   const changes=b.stock??[];
   if(!Array.isArray(changes)||changes.length>500)invalid('Enter up to 500 stock rows.');
   const before=[],after=[],seen=new Set();
   for(const change of changes){
    const {countId,itemId,quantity}=change||{};
    if(typeof countId!=='string'||typeof itemId!=='string')invalid('Choose an existing stock entry.');
    const key=JSON.stringify([countId,itemId]);if(seen.has(key))invalid('Only change each stock entry once.');seen.add(key);
    const row=db.prepare("SELECT e.*, c.nightly_snapshot_json FROM stock_count_entries e JOIN stock_counts c ON c.id=e.count_id WHERE c.id=? AND e.item_id=? AND c.shift_id=? AND c.tenant_id=? AND c.location_id=? AND c.status='submitted' AND c.schedule_id IS NULL").get(countId,itemId,shift.id,s.tenant,s.location);
    if(!row)invalid('Stock entry was not found on this shift.',404);
    const spec=JSON.parse(row.nightly_snapshot_json||'[]').find(x=>x.id===itemId);
    // Never infer a conversion from a missing saved unit specification.
    const factor=spec?.factor;
    if(!(factor>0&&Number.isFinite(factor)))invalid('Saved count unit is unavailable.',409);
    const base=Math.round(num(quantity,1e9,'stock quantity',false)*factor*1e6)/1e6;
    if(!Number.isFinite(base)||base>1e12)invalid('Enter a valid stock quantity.');
    if(row.quantity_base===base)continue;
    const changed=db.prepare('UPDATE stock_count_entries SET quantity_base=? WHERE count_id=? AND item_id=? AND quantity_base=?').run(base,countId,itemId,row.quantity_base);
    if(changed.changes!==1)invalid('The stock entry has changed. Reload before trying again.',409);
    const snapshot=db.prepare('SELECT calculation_json FROM stock_variance_snapshots WHERE count_id=? AND item_id=?').get(countId,itemId);
    let corrected=null,saved=null;
    if(snapshot){
     saved=JSON.parse(snapshot.calculation_json);
     const difference=saved.expected==null?null:Math.round((base-saved.expected)*1e6)/1e6;
     corrected={...saved,closing:base,difference,status:difference==null?'calculation_incomplete':Math.abs(difference)>(saved.toleranceBase??0)?'outside_tolerance':'within_tolerance'};
     db.prepare('UPDATE stock_variance_snapshots SET calculation_json=? WHERE count_id=? AND item_id=?').run(JSON.stringify(corrected),countId,itemId);
    }
    before.push({countId,itemId,quantityBase:row.quantity_base,unitSnapshot:spec,varianceSnapshot:saved});after.push({countId,itemId,quantityBase:base,unitSnapshot:spec,varianceSnapshot:corrected});
   }
   if(JSON.stringify(next)===JSON.stringify(prior)&&!after.length)invalid('No correction to save.');
   const changed=db.prepare('UPDATE shift_reconciliations SET payload_json=?,updated_at=? WHERE id=? AND tenant_id=? AND location_id=? AND shift_id=? AND updated_at=?').run(JSON.stringify(next),at,record.id,s.tenant,s.location,shift.id,fresh.updated_at);
   if(changed.changes!==1)invalid('The form has changed. Reload before trying again.',409);
   audit('owner_corrected',{sales:prior,stock:before},{sales:next,stock:after,reason});
  }
  db.exec('COMMIT');
  return {id:record.id,shiftId:shift.id,updatedAt:at,archived:method==='DELETE'};
 }catch(e){db.exec('ROLLBACK');throw e}
}
