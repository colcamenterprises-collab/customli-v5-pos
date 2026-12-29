// Prospective cost evidence preview; never changes recipes, sale snapshots or product prices.
import {createHash} from 'node:crypto';
import {verifyBusinessReportScope,verifiedBusinessLocale,tableExists} from './business-report-scope.mjs';
import {costRecipe} from './recipe-costing.mjs';
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const validId=v=>typeof v==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const finite=v=>Number.isFinite(v);
const positive=v=>finite(v)&&v>0;
const minor=v=>Number.isSafeInteger(v)&&v>=0;
const validTime=v=>typeof v==='string'&&finite(Date.parse(v));
const parse=v=>{try{return JSON.parse(v)}catch{return null}};
const units={mg:['g',.001],g:['g',1],kg:['g',1000],ml:['ml',1],L:['ml',1000],each:['each',1]};
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const required=['food_recipes','recipe_cost_lines','manual_recipe_cost_lines','food_ingredients','recipe_menu_links','stock_receipts','stock_purchases','stock_purchase_lines','stock_audit','purchasing_suppliers'];
function ownsRows(db,scope,table){
 const columns=new Set(db.prepare('PRAGMA table_info('+table+')').all().map(x=>x.name));
 for(const [field,value] of [['tenant_id',scope.tenantId],['location_id',scope.locationId]])if(columns.has(field)&&db.prepare('SELECT 1 FROM '+table+' WHERE '+field+' IS NOT NULL AND '+field+'<>? LIMIT 1').get(value))fail(409,'Mixed catalogue scope requires review.');
}
function candidateReceipts(db,scope,itemId,unit,currency,asOf){
 const rows=db.prepare(`SELECT r.id receiptId,p.id purchaseId,l.supplier_id supplierId,p.purchased_at effectiveAt,r.received_at receivedAt,l.purchased_base packQuantityBase,l.received_base,l.rejected_base,r.usable_base,r.rejected_base receiptRejected,l.total_price_minor priceMinor,r.line_id,a.next_json receiptProof,pa.next_json purchaseProof
 FROM stock_receipts r JOIN stock_purchase_lines l ON l.id=r.line_id AND l.purchase_id=r.purchase_id JOIN stock_purchases p ON p.id=l.purchase_id AND p.tenant_id=r.tenant_id AND p.location_id=r.location_id
 JOIN purchasing_suppliers sup ON sup.id=l.supplier_id
 LEFT JOIN stock_audit a ON a.tenant_id=r.tenant_id AND a.location_id=r.location_id AND a.entity='receipt' AND a.entity_id=r.id AND a.action='confirmed'
 LEFT JOIN stock_audit pa ON pa.tenant_id=r.tenant_id AND pa.location_id=r.location_id AND pa.entity='purchase' AND pa.entity_id=p.id AND pa.action='recorded'
 WHERE r.tenant_id=? AND r.location_id=? AND l.item_id=? AND p.status='completed' ORDER BY r.received_at DESC,r.id DESC LIMIT 100`).all(scope.tenantId,scope.locationId,itemId);
 const seen=new Set(),result=[];
 for(const r of rows){
  if(seen.has(r.receiptId)){const idx=result.findIndex(v=>v.receiptId===r.receiptId);if(idx>=0)result.splice(idx,1);continue}seen.add(r.receiptId);
  const proof=parse(r.receiptProof),purchase=parse(r.purchaseProof);
  const matching=Array.isArray(purchase)?purchase.filter(x=>x?.itemId===itemId&&x.purchased===r.packQuantityBase&&x.price===r.priceMinor):[];
  if(!validId(r.receiptId)||!validId(r.purchaseId)||!validId(r.supplierId)||!validTime(r.effectiveAt)||!validTime(r.receivedAt)||Date.parse(r.effectiveAt)>Date.parse(r.receivedAt)||Date.parse(r.receivedAt)>asOf||!positive(r.packQuantityBase)||r.received_base!==r.packQuantityBase||r.usable_base!==r.packQuantityBase||r.rejected_base!==0||r.receiptRejected!==0||!minor(r.priceMinor)||r.priceMinor===0||proof?.receiptBaseUnit!==unit||proof.lineId!==r.line_id||proof.usable!==r.usable_base||proof.rejected!==0||matching.length!==1)continue;
  result.push({receiptId:r.receiptId,purchaseId:r.purchaseId,supplierId:r.supplierId,effectiveAt:r.effectiveAt,receivedAt:r.receivedAt,packQuantityBase:r.packQuantityBase,purchaseQuantityBase:r.packQuantityBase,baseUnit:unit,priceMinor:r.priceMinor,unitCostMinor:r.priceMinor/r.packQuantityBase,currency,source:'recorded_purchase_receipt'});
 }
 return result.slice(0,20);
}
export function prospectiveRecipePreview({db,user,tenantId,locationId,recipeId,selections=[],clock=Date.now}){
 if(user?.role!=='Owner'||user.device)fail(403,'Owner Dashboard access required.');
 const scope=verifyBusinessReportScope({db,user,tenantId,locationId}),locale=verifiedBusinessLocale(db,scope);
 if(!locale)fail(409,'Verified accounting currency and timezone are unavailable.');
 if(!validId(recipeId)||!Array.isArray(selections)||selections.length>150||selections.some(x=>!x||Object.keys(x).some(k=>!['lineId','receiptId'].includes(k))||!validId(x.lineId)||!validId(x.receiptId))||new Set(selections.map(s=>s.lineId)).size!==selections.length)fail(400,'Choose exact recipe lines and purchase receipt evidence.');
 if(!required.every(t=>tableExists(db,t)))fail(409,'Recipe or purchase evidence is unavailable.');
 for(const table of ['food_recipes','food_ingredients','purchasing_suppliers'])ownsRows(db,scope,table);
 const recipe=db.prepare('SELECT * FROM food_recipes WHERE id=?').get(recipeId);if(!recipe)fail(404,'Recipe not found.');
 if(!positive(recipe.yield_quantity)||typeof recipe.yield_unit!=='string'||!recipe.yield_unit.trim()||!finite(recipe.waste_percent)||recipe.waste_percent<0||recipe.waste_percent>=100||!minor(recipe.packaging_cost_minor))fail(409,'Recorded batch yield or packaging policy requires review.');
 const recorded=costRecipe(db,recipe),chosen=new Map(selections.map(x=>[x.lineId,x.receiptId])),lines=[];
 for(const line of recorded.lines){
  if(!validId(line.id))fail(409,'Recipe line identity is invalid.');
  const mapped=!line.item_id&&tableExists(db,'food_manual_recipe_stock_links')?db.prepare('SELECT ingredient_id,stock_unit FROM food_manual_recipe_stock_links WHERE manual_line_id=?').get(line.id):null;
  const ingredientId=line.item_id||mapped?.ingredient_id||null;
  const ingredient=ingredientId?db.prepare('SELECT id,base_unit,currency,active FROM food_ingredients WHERE id=?').get(ingredientId):null;
  const measure=units[line.unit_used];
  const valid=ingredient?.active===1&&ingredient.currency===locale.currency&&(!mapped||mapped.stock_unit===ingredient.base_unit)&&measure?.[0]===ingredient.base_unit&&positive(line.quantity)&&finite(line.waste_percent)&&line.waste_percent>=0&&line.waste_percent<100;
  const quantityBase=valid?line.quantity*measure[1]:null;
  const candidates=valid?candidateReceipts(db,scope,ingredientId,ingredient.base_unit,locale.currency,clock()):[];
  const selectedReceipt=chosen.get(line.id),evidence=selectedReceipt?candidates.find(c=>c.receiptId===selectedReceipt):null;
  if(selectedReceipt&&!evidence)fail(409,'Selected purchase evidence no longer matches this recipe line. Reload preview.');
  // Same two-stage per-line rounding as the existing recipe calculator.
  const base=evidence?Math.round(quantityBase*evidence.unitCostMinor):null;
  const prospectiveCostMinor=base===null?null:Math.round(line.line_type==='ingredient'?base/(1-line.waste_percent/100):base*(1+line.waste_percent/100));
  lines.push({lineId:line.id,name:line.name,lineType:line.line_type,ingredientId,quantity:line.quantity,unitUsed:line.unit_used,quantityBase,baseUnit:valid?ingredient.base_unit:null,wastePercent:line.waste_percent,recordedEstimateMinor:minor(line.cost_minor)?line.cost_minor:null,status:evidence&&minor(prospectiveCostMinor)?'available':candidates.length?'partial':'unavailable',source:line.cost_source,reason:evidence?null:!valid?'Exact ingredient identity, currency and compatible base-unit measurement require review.':candidates.length?'Choose recorded purchase evidence.':'No exact recorded purchase receipt and supplier price evidence.',evidence:evidence??null,candidates,prospectiveCostMinor:minor(prospectiveCostMinor)?prospectiveCostMinor:null});
 }
 if(lines.length>150||selections.some(x=>!lines.some(l=>l.lineId===x.lineId)))fail(409,'Recipe line selection changed. Reload preview.');
 const sum=lines.reduce((n,l)=>n+(l.prospectiveCostMinor??0),0),all=lines.length>0&&lines.every(l=>l.status==='available')&&recipe.packaging_cost_minor===0&&minor(sum);
 const batch=all?Math.round(sum*(1+recipe.waste_percent/100)):null,per=batch===null?null:Math.round(batch/recipe.yield_quantity);
 const fingerprint=digest([scope.tenantId,scope.locationId,recipe.id,recipe.updated_at,recipe.yield_quantity,recipe.yield_unit,recipe.waste_percent,recipe.packaging_cost_minor,lines.map(l=>[l.lineId,l.ingredientId,l.quantity,l.unitUsed,l.wastePercent,l.recordedEstimateMinor,l.evidence])]);
 return {scope:{tenantId:scope.tenantId,locationId:scope.locationId},currency:locale.currency,recipeId:recipe.id,recipeName:recipe.name,yieldQuantity:recipe.yield_quantity,yieldUnit:recipe.yield_unit,status:all&&minor(batch)&&minor(per)?'available':lines.some(l=>l.status!=='unavailable')?'partial':'unavailable',recordedEstimateMinor:minor(recorded.cost_per_serve_minor)?recorded.cost_per_serve_minor:null,prospectiveBatchCostMinor:minor(batch)?batch:null,prospectiveCostPerServeMinor:minor(per)?per:null,packagingAllowanceMinor:recipe.packaging_cost_minor,recipeWastePercent:recipe.waste_percent,fingerprint,lines,reason:recipe.packaging_cost_minor>0?'Fixed packaging allowance remains an estimate; replace with individually sourced packaging lines before full prospective costing.':'Preview only. Recorded receipt price evidence is not independently audited invoice verification. Nothing will be saved or applied.'};
}
export function handleProspectiveRecipePreview({db,user,url,p,method,b,res,send,tenantId,locationId,env=process.env}){
 if(p!=='/recipe-costing/verified-preview')return false;
 try{
  if(user?.role!=='Owner'||user.device)fail(403,'Owner Dashboard access required.');
  if(!tenantId||!locationId||env.V5_PROSPECTIVE_COST_PREVIEW_SCOPE!==tenantId+'/'+locationId)fail(409,'Prospective costing preview is not enabled.');
  if(method!=='GET'&&method!=='POST')fail(405,'Prospective preview is read-only.');
  if(method==='GET'&&([...url.searchParams.keys()].some(k=>k!=='recipeId')||url.searchParams.getAll('recipeId').length!==1)||method==='POST'&&(url.search||!b||Object.keys(b).some(k=>!['recipeId','selections'].includes(k))))fail(400,'Choose exact prospective recipe evidence.');
  const value=prospectiveRecipePreview({db,user,tenantId,locationId,recipeId:method==='GET'?url.searchParams.get('recipeId'):b.recipeId,selections:method==='POST'?b.selections:[]});
  send(res,200,value);return true;
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Prospective recipe evidence could not be verified.'});return true;}
}
