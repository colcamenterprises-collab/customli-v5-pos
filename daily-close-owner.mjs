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
export function manageDailyClose(db,s,user,shift,record,method,b,audit){
 if(user.role!=='Owner'||user.permissions&&!user.permissions.has('operations.closing.financial'))invalid('Only an owner can change this form.',403);
 if(!shift.closed_at||!record||record.status!=='submitted')invalid('Submitted Daily Sales & Stock form not found.',404);
 if(!['PATCH','DELETE'].includes(method))invalid('This form action is unavailable.',405);
 if(b?.expectedUpdatedAt!==record.updated_at)invalid('The form has changed. Reload before trying again.',409);
 const reason=note(b.reason,500,'reason (up to 500 characters)');
 const at=new Date(Math.max(Date.now(),(Date.parse(record.updated_at)||0)+1)).toISOString();
 const prior=JSON.parse(record.payload_json);
 db.exec('BEGIN IMMEDIATE');
 try{
  if(method==='DELETE'){
   db.prepare('INSERT INTO daily_close_archives VALUES(?,?,?,?,?)').run(s.tenant,s.location,shift.id,user.id,at);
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
    const factor=spec?.factor??1;
    if(!(factor>0&&Number.isFinite(factor)))invalid('Saved count unit is unavailable.',409);
    const base=Math.round(num(quantity,1e9,'stock quantity',false)*factor*1e6)/1e6;
    if(!Number.isFinite(base)||base>1e12)invalid('Enter a valid stock quantity.');
    if(row.quantity_base===base)continue;
    db.prepare('UPDATE stock_count_entries SET quantity_base=? WHERE count_id=? AND item_id=?').run(base,countId,itemId);
    const snapshot=db.prepare('SELECT calculation_json FROM stock_variance_snapshots WHERE count_id=? AND item_id=?').get(countId,itemId);
    if(snapshot){
     const saved=JSON.parse(snapshot.calculation_json);
     const difference=saved.expected==null?null:Math.round((base-saved.expected)*1e6)/1e6;
     const corrected={...saved,closing:base,difference,status:difference==null?'calculation_incomplete':Math.abs(difference)>(saved.toleranceBase??0)?'outside_tolerance':'within_tolerance'};
     db.prepare('UPDATE stock_variance_snapshots SET calculation_json=? WHERE count_id=? AND item_id=?').run(JSON.stringify(corrected),countId,itemId);
    }
    before.push({countId,itemId,quantityBase:row.quantity_base});after.push({countId,itemId,quantityBase:base});
   }
   db.prepare('UPDATE shift_reconciliations SET payload_json=?,updated_at=? WHERE id=?').run(JSON.stringify(next),at,record.id);
   audit('owner_corrected',{sales:prior,stock:before},{sales:next,stock:after,reason});
  }
  db.exec('COMMIT');
 }catch(e){db.exec('ROLLBACK');throw e}
 return {id:record.id,shiftId:shift.id,updatedAt:at,archived:method==='DELETE'};
}
