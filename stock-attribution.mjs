// Prototype forward-only inventory attribution. Must be integrated at sale-time insert,
// not reapplied to old sales. Original ingredient and price/cost fields stay unchanged.
import {consumptionFromSnapshots} from './stock-math.mjs';
const bad=message=>{throw Object.assign(new Error(message),{status:409})};
const validDate=v=>typeof v==='string'&&Number.isFinite(Date.parse(v));
const own=(row,scope)=>row.tenant_id===scope.tenant||(row.tenant_id===null&&scope.allowLegacy===true&&scope.dedicatedTenant===scope.tenant);
export function validateAttributionAlias(alias,from,to,scope) {
 if(!alias||!from||!to||!scope?.tenant||!scope.location||!own(from,scope)||!own(to,scope)||
  alias.tenant_id!==scope.tenant||alias.location_id!==scope.location||
  alias.cost_item_id!==from.id||alias.count_item_id!==to.id||from.id===to.id||
  alias.reviewed!==true||typeof alias.evidence!=='string'||alias.evidence.trim().length<12||
  !alias.version||!validDate(alias.effective_at))bad('Reviewed, scoped stock attribution alias required');
 if(from.active!==1||to.active!==1||from.base_unit!==to.base_unit||alias.base_unit!==from.base_unit||!['g','ml','each'].includes(alias.base_unit))bad('Attribution aliases require identical verified physical stock dimensions');
 return Object.freeze({...alias});
}
export function annotateNewSale(components,aliases,{saleCreatedAt,tenant,location}) {
 if(!validDate(saleCreatedAt)||!tenant||!location)bad('New sale timestamp and restaurant scope required');
 const active=new Map();
 for(const a of aliases){
  if(a.tenant_id!==tenant||a.location_id!==location||a.reviewed!==true)bad('Foreign or unreviewed attribution');
  if(Date.parse(a.effective_at)>Date.parse(saleCreatedAt))continue;
  if(active.has(a.cost_item_id))bad('Ambiguous attribution: more than one active mapping for item');
  active.set(a.cost_item_id,a);
 }
 for(const a of active.values())if(active.has(a.count_item_id))bad('Chained attribution mapping is not allowed');
 return components.map(c=>{
  const a=active.get(c.ingredient_id);
  if(!a)return {...c};
  // Reject mismatched units/forged quantities before annotating; existing snapshot incomplete
  // remains incomplete, and no historical record is changed by this function.
  if(c.stock_unit!==a.base_unit||!Number.isFinite(c.stock_base_per_item))bad('Sale snapshot quantity cannot be attributed safely');
  return {...c,stock_attribution:Object.freeze({version:a.version,count_item_id:a.count_item_id,cost_item_id:a.cost_item_id,tenant_id:tenant,location_id:location,unit:a.base_unit,quantity:c.stock_base_per_item,effective_at:a.effective_at})};
 });
}
export function projectForStock(rows,scope) {
 // For a stock report, project only annotations pinned at sale-time. Cost/recipe data
 // remain untouched. Invalid annotations produce an incomplete result, not a zero.
 return rows.map(row=>{
  if(!row.complete)return {...row};
  let parts;try{parts=JSON.parse(row.components_json)}catch{return {...row,complete:false,reason:'Invalid sale snapshot'}}
  if(!Array.isArray(parts))return {...row,complete:false,reason:'Invalid sale snapshot'};
  const projected=[];
  for(const c of parts){
   const a=c?.stock_attribution;
   if(!c)return {...row,complete:false,reason:'Invalid sale snapshot'};
   if(c.stock_attribution_error)return {...row,complete:false,reason:c.stock_attribution_error};
   if(!a){projected.push(c);continue;}
   if(a.tenant_id!==scope.tenant||a.location_id!==scope.location||!a.version||!a.count_item_id||a.cost_item_id!==c.ingredient_id||a.unit!==c.stock_unit||a.quantity!==c.stock_base_per_item||!validDate(a.effective_at)||row.sale_created_at&&(!validDate(row.sale_created_at)||Date.parse(a.effective_at)>Date.parse(row.sale_created_at)))return {...row,complete:false,reason:'Invalid stock attribution snapshot'};
   projected.push({...c,ingredient_id:a.count_item_id,stock_unit:a.unit,stock_base_per_item:a.quantity});
  }
  return {...row,components_json:JSON.stringify(projected)};
 });
}
export function futureStockConsumption(rows,countId,scope,{intervalFrom,intervalTo,activations}){
 const relevant=activations.filter(a=>a.count_item_id===countId&&a.tenant_id===scope.tenant&&a.location_id===scope.location);
 if(!relevant.length)return consumptionFromSnapshots(projectForStock(rows,scope),countId);
 if(!validDate(intervalFrom)||!validDate(intervalTo)||Date.parse(intervalFrom)>Date.parse(intervalTo))return {quantity:null,knownQuantity:0,missing:[{reason:'Missing verified stock interval'}]};
 const effective=relevant.filter(a=>validDate(a.effective_at)&&Date.parse(a.effective_at)<=Date.parse(intervalTo));
 // Historical windows entirely before the feature stay identical.
 if(!effective.length)return consumptionFromSnapshots(projectForStock(rows,scope),countId);
 if(effective.some(a=>Date.parse(a.effective_at)>Date.parse(intervalFrom)&&Date.parse(a.effective_at)<=Date.parse(intervalTo)))
  return {quantity:null,knownQuantity:0,missing:[{reason:'Stock attribution changed during this interval; verify a new opening count'}]};
 const tracked=new Set(effective.map(a=>a.cost_item_id));
 // After disable/re-target, a sale with the old source ingredient must not
 // become a false zero for the old counted item. Never retrospectively map it.
 for(const row of rows){let parts;try{parts=JSON.parse(row.components_json)}catch{continue}
  if(Array.isArray(parts)&&parts.some(c=>tracked.has(c?.ingredient_id)&&(!c.stock_attribution||c.stock_attribution.count_item_id!==countId)))
   return {quantity:null,knownQuantity:0,missing:[{orderItemId:row.order_item_id,reason:'Stock attribution missing or changed for this counted item'}]};
 }
 return consumptionFromSnapshots(projectForStock(rows,scope),countId);
}

// Integration helpers. Sale cost records retain canonical costing ingredient
// IDs and all monetary fields. Only the stock projection reads these tags.
const tableExists=(db,t)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
export function readStockAttributionEvents(db,scope,ingredientIds=null){
 if(!scope?.tenant||!scope.location||!tableExists(db,'stock_count_attribution_events'))return [];
 const ids=ingredientIds?[...new Set(ingredientIds.filter(id=>typeof id==='string'&&id.length))]:null;
 if(ids&&ids.length===0)return [];
 const condition=ids?' AND cost_item_id IN ('+ids.map(()=>'?').join(',')+')':'';
 return db.prepare('SELECT * FROM stock_count_attribution_events WHERE tenant_id=? AND location_id=?'+condition+' ORDER BY effective_at,rowid').all(scope.tenant,scope.location,...(ids||[]));
}
const eventBySource=(events,time)=>{
 const cutoff=Date.parse(time),bySource=new Map();
 for(const event of events)if(validDate(event.effective_at)&&Date.parse(event.effective_at)<=cutoff)bySource.set(event.cost_item_id,event);
 return bySource;
};
export function annotateSaleAttribution(db,lineId,components,recordedAt,{signatureFor}={}){
 const scope={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};
 if(!scope.tenant||!scope.location||!tableExists(db,'stock_count_attribution_events'))return components;
 const affected=new Set();
 try{
  const events=readStockAttributionEvents(db,scope,components.map(c=>c?.ingredient_id));
  if(!events.some(e=>components.some(c=>c?.ingredient_id===e.cost_item_id)))return components;
  const columns=db.prepare('PRAGMA table_info(orders)').all().map(c=>c.name);
  const actual=db.prepare('SELECT o.created_at'+(columns.includes('tenant_id')?',o.tenant_id':'')+' FROM order_items i JOIN orders o ON i.order_id=o.id WHERE i.id=?').get(lineId);
  if(!actual||!validDate(actual.created_at)||Date.parse(actual.created_at)>Date.parse(recordedAt)||actual.tenant_id!=null&&actual.tenant_id!==scope.tenant){
   // No valid order timestamp/scope; do not guess. Checkout still records monetary cost.
   const tracked=new Set(events.map(e=>e.cost_item_id));return components.map(c=>tracked.has(c?.ingredient_id)?{...c,stock_attribution_error:'Stock attribution order scope needs review'}:c);
  }
  const active=eventBySource(events,actual.created_at);
  for(const e of active.values())if(e.active===1)affected.add(e.cost_item_id);
  if(!affected.size)return components;
  const aliases=new Map();
  for(const event of active.values()){
   if(event.active!==1||!components.some(c=>c?.ingredient_id===event.cost_item_id))continue;
   // Exact signatures bind the chosen physical inventory and cost identity.
   // A later catalogue edit cannot silently change the attribution conversion.
   if(typeof signatureFor!=='function')continue;
   const from=signatureFor(db,scope,event.cost_item_id),to=signatureFor(db,scope,event.count_item_id);
   if(!from||!to||from.signature!==event.cost_signature||to.signature!==event.count_signature||
      from.base_unit!==event.base_unit||to.base_unit!==event.base_unit||to.active!==1)continue;
   if(affected.has(event.count_item_id))continue; // never chain aliases
   aliases.set(event.cost_item_id,event);
  }
  return components.map(c=>{
   if(!affected.has(c?.ingredient_id))return c;
   const e=aliases.get(c.ingredient_id);
   if(!e||c.stock_unit!==e.base_unit||!Number.isFinite(c.stock_base_per_item)||c.stock_base_per_item<0&&c.line_type!=='modifier')
    return {...c,stock_attribution_error:'Stock attribution mapping or unit needs review'};
   return {...c,stock_attribution:{version:e.link_version,count_item_id:e.count_item_id,cost_item_id:e.cost_item_id,tenant_id:scope.tenant,location_id:scope.location,unit:e.base_unit,quantity:c.stock_base_per_item,effective_at:e.effective_at}};
  });
 }catch{
  // A future stock-only mapping error must never prevent checkout or
  // recalculate the sale's money. Mark stock evidence incomplete instead.
  return components.map(c=>c?.ingredient_id&&(affected.size===0||affected.has(c.ingredient_id))?{...c,stock_attribution_error:'Stock attribution needs review'}:c);
 }
}
