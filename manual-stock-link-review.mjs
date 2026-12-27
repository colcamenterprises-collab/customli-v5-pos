import {createHash,randomUUID} from 'node:crypto';
import {costRecipe} from './recipe-costing.mjs';
import {appendFraudAudit} from './fraud-audit.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const sha=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ident=(v,label)=>{if(typeof v!=='string'||!v.trim()||v.trim()!==v||v.length>180)fail(400,'Invalid '+label);return v;};
const reason=v=>{if(typeof v!=='string'||v.trim().length<5||v.trim().length>1500)fail(400,'Describe the reviewed source evidence.');return v.trim()};
const unit=v=>['g','ml','each'].includes(v);
const exists=(db,table)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const cols=(db,table)=>new Set(db.prepare('PRAGMA table_info('+table+')').all().map(r=>r.name));
const snapshotDigest=(id,raw)=>sha([id,raw]);
function configuredScope(db,env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 let config;try{config=JSON.parse(env.V5_STOCK_LINK_REVIEW_SCOPE||'null')}catch{}
 // Explicit deployment enable binds the operator-reviewed dedicated database
 // to this exact location. Never accept client-supplied tenant or location.
 if(!tenantId||!locationId||config?.tenantId!==tenantId||config?.locationId!==locationId||typeof config.allowLegacy!=='boolean')fail(503,'Stock link review is not enabled for this verified location.');
 for(const table of ['food_recipes','manual_recipe_cost_lines','food_ingredients','shifts','orders','order_items','order_item_cost_snapshots']){
  if(!exists(db,table)||!cols(db,table).has('tenant_id'))fail(503,'Stock ownership schema unavailable.');
  if(db.prepare('SELECT 1 FROM '+table+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(tenantId))fail(409,'Stock review requires a dedicated database with no foreign tenant rows.');
  if(!config.allowLegacy&&db.prepare('SELECT 1 FROM '+table+' WHERE tenant_id IS NULL LIMIT 1').get())fail(409,'Stock review requires verified legacy ownership.');
  if(cols(db,table).has('location_id')&&db.prepare('SELECT 1 FROM '+table+' WHERE location_id IS NULL OR location_id<>? LIMIT 1').get(locationId))fail(409,'Stock review requires a dedicated outlet database.');
 }
 if(!exists(db,'stock_settings')||!exists(db,'fraud_audit_events')||!exists(db,'food_manual_recipe_stock_links'))fail(503,'Stock or audit schema unavailable.');
 const settings=db.prepare('SELECT tenant_id,location_id FROM stock_settings LIMIT 2').all();
 if(settings.length!==1||settings[0].tenant_id!==tenantId||settings[0].location_id!==locationId)fail(409,'Verified outlet configuration required.');
 return {tenantId,locationId};
}
function ownerScope(db,user,env){
 if(user?.role!=='Owner'||user.device||user.printLocationVerified!==true||user.tenantId!==env.PLATFORM_TENANT_ID)fail(403,'Only the Owner at this verified location can review manual stock links.');
 return configuredScope(db,env);
}
function sourceTarget(db,manualLineId,targetId){
 const manual=db.prepare('SELECT * FROM manual_recipe_cost_lines WHERE id=? AND line_type=?').get(manualLineId,'ingredient');
 if(!manual)fail(404,'Manual ingredient line not found.');
 const recipe=db.prepare('SELECT * FROM food_recipes WHERE id=? AND active=1').get(manual.recipe_id);
 if(!recipe)fail(404,'Active recipe not found.');
 const current=costRecipe(db,recipe),line=current.lines.find(l=>l.id===manualLineId&&!l.item_id);
 const target=db.prepare('SELECT i.*,c.recipe_eligible FROM food_ingredients i LEFT JOIN purchasing_categories c ON c.id=i.category_id WHERE i.id=? AND i.active=1').get(targetId);
 if(!target||target.recipe_eligible===0)fail(404,'Active recipe-eligible stock item not found.');
 if(!line||!unit(line.quantity_base_unit)||!Number.isFinite(line.quantity_base)||line.quantity_base<=0||line.quantity_base_unit!==target.base_unit)fail(409,'Recipe and selected stock item do not have the same verified base unit.');
 return {manual,recipe,current,line,target};
}
function preview(db,scope,input){
 const type=input.type;if(!['future','history'].includes(type))fail(400,'Choose a future link or exact historical projection.');
 const manualLineId=ident(input.manualLineId,'manual line'),targetId=ident(input.targetId,'stock target'),why=reason(input.reason);
 const {manual,recipe,current,line,target}=sourceTarget(db,manualLineId,targetId);
 const old=db.prepare('SELECT ingredient_id,stock_unit FROM food_manual_recipe_stock_links WHERE manual_line_id=?').get(manualLineId)??null;
 let review={type,manualLineId,recipeId:recipe.id,targetId,targetName:target.name,stockUnit:target.base_unit,reason:why,
  sourceName:manual.name,sourceBrand:manual.brand,sourceSupplier:manual.supplier,quantityBase:line.quantity_base,costPerServeMinor:current.cost_per_serve_minor,priorLink:old?{ingredient_id:old.ingredient_id,stock_unit:old.stock_unit}:null};
 let rawEvidence={manual:{...manual},target:{id:target.id,name:target.name,base_unit:target.base_unit,brand:target.brand,supplier_id:target.supplier_id,supplier_sku:target.supplier_sku,pack_quantity:target.pack_quantity,pack_unit:target.pack_unit,each_quantity:target.each_quantity,each_unit:target.each_unit,pack_cost_minor:target.pack_cost_minor},recipeId:recipe.id};
 if(type==='history'){
  const lineId=ident(input.lineId,'sale line'),index=input.componentIndex;
  if(!Number.isSafeInteger(index)||index<0||index>500)fail(400,'Invalid saved component ordinal.');
  const snap=db.prepare('SELECT c.components_json,c.recipe_id,c.quantity,o.id AS order_id,o.shift_id FROM order_item_cost_snapshots c JOIN order_items i ON i.id=c.order_item_id JOIN orders o ON o.id=i.order_id WHERE c.order_item_id=? AND o.status IN (\'paid\',\'refunded\')').get(lineId);
  if(!snap)fail(404,'Saved sale-time recipe snapshot not found.');
  let parts;try{parts=JSON.parse(snap.components_json);}catch{}
  const c=Array.isArray(parts)?parts[index]:null;
  if(!c||c.ingredient_id||!Number.isFinite(c.stock_base_per_item)||c.stock_base_per_item<0||c.stock_unit!==target.base_unit||c.name!==manual.name||String(c.recipe_id||snap.recipe_id)!==recipe.id||!['ingredient','modifier'].includes(c.line_type))fail(409,'This exact saved component cannot be attributed to the reviewed manual line.');
  const digest=snapshotDigest(lineId,snap.components_json),componentDigest=sha(c);
  // Only the immutable authority event may add a historical display projection.
  // A prior projection remains in place until an explicit separate correction
  // workflow exists; a repeated request is handled by idempotency.
  const existing=db.prepare("SELECT 1 FROM fraud_audit_events WHERE tenant_id=? AND location_id=? AND event_type='stock_link.history_reviewed' AND reference_id=? AND json_extract(revised_json,'$.componentIndex')=? LIMIT 1").get(scope.tenantId,scope.locationId,lineId,index);
  if(existing)fail(409,'This component already has a reviewed historical projection.');
  review={...review,lineId,orderId:snap.order_id,shiftId:snap.shift_id,componentIndex:index,snapshotDigest:digest,componentDigest,originalQuantity:c.stock_base_per_item,originalIngredientId:null,receiptStockAttributionOnly:true};
  rawEvidence={...rawEvidence,snapshotDigest:digest,componentDigest};
 }
 const fingerprint=sha([scope,review,rawEvidence]);
 return {...review,fingerprint};
}
function savepoint(db,work){const id='stock_review_'+randomUUID().replaceAll('-','');db.exec('SAVEPOINT '+id);try{const out=work();db.exec('RELEASE '+id);return out;}catch(e){db.exec('ROLLBACK TO '+id);db.exec('RELEASE '+id);throw e;}}
export function reviewManualStockLink({db,user,input,apply=false,env=process.env}){
 const scope=ownerScope(db,user,env);
 if(!input||typeof input!=='object'||Array.isArray(input))fail(400,'Invalid stock-link review.');
 const allowed=new Set(['type','manualLineId','targetId','reason','lineId','componentIndex','expectedFingerprint','requestId']);
 if(Object.keys(input).some(k=>!allowed.has(k)))fail(400,'Unknown stock-link review field.');
 if(!apply)return preview(db,scope,input);
 const requestId=ident(input.requestId,'review request'),expected=ident(input.expectedFingerprint,'review fingerprint'),why=reason(input.reason);
 if(!/^[0-9a-f]{64}$/.test(expected))fail(400,'Invalid review fingerprint.');
 return savepoint(db,()=>{
  const oldEvent=db.prepare('SELECT id,event_type,original_json,revised_json,reason FROM fraud_audit_events WHERE tenant_id=? AND location_id=? AND actor_id=? AND request_id=?').get(scope.tenantId,scope.locationId,user.id,requestId);
  if(oldEvent){
   const old=JSON.parse(oldEvent.original_json),rev=JSON.parse(oldEvent.revised_json);
   if(oldEvent.event_type!=='stock_link.'+(input.type==='history'?'history_reviewed':'future_reviewed')||old.fingerprint!==expected||rev.manualLineId!==input.manualLineId||rev.targetId!==input.targetId||oldEvent.reason!==why||(input.type==='history'&&(rev.lineId!==input.lineId||rev.componentIndex!==input.componentIndex)))fail(409,'Review request reference was used for another operation.');
   const duplicate=appendFraudAudit(db,user,{type:oldEvent.event_type,requestId,shiftId:input.type==='history'?rev.shiftId:null,referenceId:input.type==='history'?rev.lineId:rev.manualLineId,original:old,revised:rev,reason:why,authorizedBy:user.id,outcome:'recorded'},env);
   return {auditEventId:duplicate.id,duplicate:true,projection:rev};
  }
  const plan=preview(db,scope,input);
  if(plan.fingerprint!==expected)fail(409,'Recipe, stock identity or saved snapshot changed. Review again.');
  if(plan.type==='future'){
   db.prepare('INSERT INTO food_manual_recipe_stock_links(manual_line_id,ingredient_id,stock_unit) VALUES(?,?,?) ON CONFLICT(manual_line_id) DO UPDATE SET ingredient_id=excluded.ingredient_id,stock_unit=excluded.stock_unit').run(plan.manualLineId,plan.targetId,plan.stockUnit);
   const cost=costRecipe(db,db.prepare('SELECT * FROM food_recipes WHERE id=?').get(plan.recipeId)).cost_per_serve_minor;
   if(cost!==plan.costPerServeMinor)fail(409,'Stock link would alter recipe cost.');
  }
  const audit=appendFraudAudit(db,user,{type:'stock_link.'+(plan.type==='history'?'history_reviewed':'future_reviewed'),requestId,shiftId:plan.type==='history'?plan.shiftId:null,referenceId:plan.type==='history'?plan.lineId:plan.manualLineId,original:{fingerprint:expected,priorLink:plan.priorLink,originalIngredientId:plan.type==='history'?null:plan.priorLink?.ingredient_id??null},revised:plan,reason:why,authorizedBy:user.id,outcome:'recorded'},env);
  return {auditEventId:audit.id,duplicate:false,projection:plan};
 });
}
export function createReviewedStockProjector(db,env=process.env){
 let scope;try{scope=configuredScope(db,env)}catch{return (lineId,componentsJson)=>project(undefined,db,lineId,componentsJson)}
 const lookup=db.prepare("SELECT id,revised_json FROM fraud_audit_events WHERE tenant_id=? AND location_id=? AND event_type='stock_link.history_reviewed' AND actor_role='Owner' AND authorized_by=actor_id AND outcome='recorded' AND reference_id=? ORDER BY sequence");
 return (lineId,componentsJson)=>project(scope,db,lineId,componentsJson,lookup);
}
export function reviewedStockProjection(db,lineId,componentsJson,env=process.env){
 return createReviewedStockProjector(db,env)(lineId,componentsJson);
}
function project(scope,db,lineId,componentsJson,lookup){
 let original;try{original=JSON.parse(componentsJson)}catch{return {components:[],reviewed:[]}};
 if(!Array.isArray(original))return {components:[],reviewed:[]};
 // Default off or unavailable: preserve raw snapshot values, no guessed result.
 if(!scope)return {components:original,reviewed:[]};;
 const records=lookup.all(scope.tenantId,scope.locationId,lineId);
 const reviewed=[],components=original.map(c=>c&&typeof c==='object'?{...c}:c),digest=snapshotDigest(lineId,componentsJson);
 for(const row of records){
  let p;try{p=JSON.parse(row.revised_json);}catch{continue}
  const i=p.componentIndex,c=original[i];
  if(!c||c.ingredient_id||p.lineId!==lineId||p.snapshotDigest!==digest||p.componentDigest!==sha(c)||!unit(p.stockUnit)||p.stockUnit!==c.stock_unit||!p.targetId||!p.targetName||reviewed.some(x=>x.componentIndex===i))continue;
  components[i]={...c,ingredient_id:p.targetId,name:p.targetName,source_name:c.name,reviewed_original_ingredient_id:null,stock_review_event_id:row.id};
  reviewed.push({componentIndex:i,auditEventId:row.id,sourceName:c.name,targetId:p.targetId,quantity:c.stock_base_per_item});
 }
 return {components,reviewed};
}
export function handleManualStockLinkReview({db,user,p,method,b,res,send,env=process.env}){
 if(p!=='/fraud/stock-link-review/preview'&&p!=='/fraud/stock-link-review/apply')return false;
 if(method!=='POST')fail(405,'Unsupported stock-link review request.');
 send(res,200,reviewManualStockLink({db,user,input:b,apply:p.endsWith('/apply'),env}));return true;
}
