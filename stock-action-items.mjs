// Narrow, detached item labels for already-authorised stock actions.
// Does not expose costs, supplier details, stock counts, policy or variances.
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const permitted=(user,grant)=>user?.permissions?.has(grant)===true||user?.role==='Owner'&&!user.permissions;
const exactScope=(user,s,env)=>!!s?.tenant&&!!s?.location&&!user?.device&&user?.tenantId===s.tenant&&user.intelligenceLocationVerified===true&&env.PLATFORM_TENANT_ID===s.tenant&&env.PLATFORM_LOCATION_ID===s.location;
const unit=x=>['each','g','ml'].includes(x);
const columns=(db,table)=>db.prepare('PRAGMA table_info('+table+')').all().map(x=>x.name);
function itemScope(db,s){
 if(!columns(db,'food_ingredients').includes('tenant_id'))fail(503,'Stock action item scope is unavailable.');
 // Legacy NULL is observable only on an exact dedicated process with an
 // established location policy and no contrary tenant/shift evidence.
 const dedicated=columns(db,'shifts').includes('tenant_id')&&
  !!db.prepare('SELECT 1 FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)&&
  !db.prepare('SELECT 1 FROM food_ingredients WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant)&&
  !db.prepare('SELECT 1 FROM shifts WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant)&&
  !db.prepare('SELECT 1 FROM stock_settings WHERE tenant_id<>? OR location_id<>? LIMIT 1').get(s.tenant,s.location);
 return {sql:dedicated?'(tenant_id=? OR tenant_id IS NULL)':'tenant_id=?',args:[s.tenant]};
}
function validItem(row){return !!row&&typeof row.id==='string'&&row.id.length>0&&typeof row.name==='string'&&row.name.trim().length>0&&unit(row.base_unit)}
function scopedItem(db,s,id){
 const scope=itemScope(db,s),row=db.prepare('SELECT id,name,base_unit FROM food_ingredients WHERE id=? AND active=1 AND '+scope.sql).get(id,...scope.args);
 return validItem(row)?row:null;
}
export function movementActionItems(db,user,s,env=process.env){
 if(!exactScope(user,s,env)||!['operations.stock.waste','operations.stock.adjust'].some(g=>permitted(user,g)))fail(403,'Verified stock movement access is required.');
 const scope=itemScope(db,s),rows=db.prepare("SELECT id,name,base_unit FROM food_ingredients WHERE active=1 AND base_unit IN ('each','g','ml') AND "+scope.sql+" ORDER BY name COLLATE NOCASE,id LIMIT 5001").all(...scope.args);
 if(rows.length>5000)fail(503,'Stock action item list exceeds the permitted limit.');
 return rows.filter(validItem);
}
export const canProjectReceiptItems=(user,s,env=process.env)=>exactScope(user,s,env)&&permitted(user,'operations.stock.receive');
export function receiptActionItem(db,user,s,purchase,line,verifyShift,env=process.env){
 if(!canProjectReceiptItems(user,s,env))return null;
 if(!purchase||purchase.tenant_id!==s.tenant||purchase.location_id!==s.location||purchase.status==='cancelled'||line?.purchase_id!==purchase.id||typeof line.item_id!=='string')return null;
 try{
  const product=scopedItem(db,s,line.item_id);if(!product)return null;
  if(purchase.requisition_id){
   const parent=db.prepare('SELECT id,shift_id FROM stock_requisitions WHERE id=? AND tenant_id=? AND location_id=?').get(purchase.requisition_id,s.tenant,s.location);
   if(!parent||typeof verifyShift!=='function')return null;
   verifyShift(parent.shift_id);
   const link=db.prepare('SELECT pack_snapshot_json FROM stock_requisition_items WHERE requisition_id=? AND item_id=?').get(parent.id,line.item_id);
   if(!link)return null;
   if(link.pack_snapshot_json){const terms=JSON.parse(link.pack_snapshot_json);if(!unit(terms?.base_unit)||terms.base_unit!==product.base_unit)return null;}
  }
  return product;
 }catch{return null}
}
