// Dedicated-location proof for source-backed Home / exact Shift Review.
// Never accept tenant/location from URL or infer historical NULL ownership in mixed DB.
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const id=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
export const tableExists=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const TABLES=['shifts','orders','order_items','refunds','shift_cash_movements','business_expenses','sales_channels','order_item_cost_snapshots','shift_signoffs','shift_expense_reviews','order_delivery_charges','order_delivery_charge_refunds'];
export function verifyBusinessReportScope({db,user,tenantId,locationId}){
 if(!id(tenantId)||!id(locationId)||!user||user.device||user.tenantId!==tenantId||user.onboardingLocationId!==locationId)fail(403,'Verified restaurant location required.');
 if(!tableExists(db,'stock_settings'))fail(409,'Restaurant data scope is unavailable.');
 const markers=db.prepare('SELECT tenant_id,location_id,timezone FROM stock_settings LIMIT 2').all();
 if(markers.length!==1||markers[0].tenant_id!==tenantId||markers[0].location_id!==locationId)fail(409,'Restaurant data scope is unavailable.');
 for(const t of TABLES){
  if(!tableExists(db,t))continue;
  const cols=new Set(db.prepare('PRAGMA table_info('+t+')').all().map(x=>x.name));
  for(const [col,v] of [['tenant_id',tenantId],['location_id',locationId]])if(cols.has(col)&&db.prepare('SELECT 1 FROM '+t+' WHERE '+col+' IS NOT NULL AND '+col+'<>? LIMIT 1').get(v))fail(409,'Mixed restaurant data requires review.');
 }
 return {tenantId,locationId,timezone:markers[0].timezone};
}
export function verifiedBusinessLocale(db,scope){
 if(!tableExists(db,'restaurant_setup'))return null;
 const row=db.prepare("SELECT organization_id,location_id,profile_json FROM restaurant_setup WHERE id='primary'").get();
 try{const p=JSON.parse(row?.profile_json||'null');
  if(row.organization_id!==scope.tenantId||row.location_id!==scope.locationId||p.organizationId!==scope.tenantId||p.locationId!==scope.locationId||p.timezone!==scope.timezone)return null;
  // Existing V5 accounting runtime supports only the explicit THB/Bangkok contract.
  if(p.currency!=='THB'||p.timezone!=='Asia/Bangkok')return null;
  return {currency:p.currency,timezone:p.timezone};
 }catch{return null;}
}
