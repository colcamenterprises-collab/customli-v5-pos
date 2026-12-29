import {prospectiveCostForSale} from './prospective-cost-revision.mjs';
import {costRecipe} from './recipe-costing.mjs';
const baseUnit=u=>({mg:'g',g:'g',kg:'g',ml:'ml',L:'ml',each:'each'}[String(u||'')]||String(u||''));
// Immutable recipe and modifier ingredient cost snapshots at point of sale.
// All monetary values are integer THB satang. Unknown costs are never treated as zero.
const units={mg:.001,g:1,kg:1000,ml:1,L:1000,each:1};
export function mappedModifierCostMinor(r,quantity){
 const multi=r.pack_unit==='each'&&r.each_unit&&r.each_unit!=='each';
 const packQuantity=Number(r.pack_quantity)*(multi?Number(r.each_quantity)*units[r.each_unit]:units[r.pack_unit]);
 if(!Number.isFinite(packQuantity)||packQuantity<=0||!Number.isFinite(quantity)||!Number.isSafeInteger(r.pack_cost_minor)||r.pack_cost_minor<0)return null;
 if(baseUnit(multi?r.each_unit:r.pack_unit)!==r.base_unit)return null;
 return Math.round(quantity/packQuantity*r.pack_cost_minor);
}
const costOf=(r,quantity)=>Math.round(quantity/(r.pack_quantity*units[r.pack_unit])*r.pack_cost_minor);
export function migrateSaleCosts(db){
 db.exec(`CREATE TABLE IF NOT EXISTS order_item_cost_snapshots (
  order_item_id TEXT PRIMARY KEY REFERENCES order_items(id),
  recipe_id TEXT,recipe_name TEXT,
  per_item_cost_minor INTEGER,
  total_cost_minor INTEGER,
  quantity INTEGER NOT NULL,
  complete INTEGER NOT NULL CHECK(complete IN (0,1)),
  reason TEXT NOT NULL DEFAULT '',
  components_json TEXT NOT NULL DEFAULT '[]',
  recorded_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS food_modifier_ingredients (
  option_id TEXT NOT NULL REFERENCES modifier_options(id),
  ingredient_id TEXT NOT NULL REFERENCES food_ingredients(id),
  quantity REAL NOT NULL CHECK(quantity<>0),
  PRIMARY KEY(option_id,ingredient_id));
 CREATE TABLE IF NOT EXISTS food_modifier_recipe_links(option_id TEXT PRIMARY KEY REFERENCES modifier_options(id),recipe_id TEXT NOT NULL REFERENCES food_recipes(id));
 CREATE TABLE IF NOT EXISTS food_modifier_removal_ingredients(option_id TEXT NOT NULL REFERENCES modifier_options(id),ingredient_id TEXT NOT NULL REFERENCES food_ingredients(id),PRIMARY KEY(option_id,ingredient_id));
 CREATE TABLE IF NOT EXISTS food_manual_recipe_stock_links(manual_line_id TEXT PRIMARY KEY,ingredient_id TEXT NOT NULL REFERENCES food_ingredients(id),stock_unit TEXT NOT NULL CHECK(stock_unit IN ('g','ml','each')));`);
}
const tableExists=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
function recipeComponents(db, recipe, lines, factor=1){
 const manualStockEnabled=tableExists(db,'food_manual_recipe_stock_links');
 return lines.map(l=>{
   const manual=!l.item_id&&manualStockEnabled?db.prepare('SELECT m.ingredient_id,m.stock_unit,i.base_unit,i.name AS canonical_name FROM food_manual_recipe_stock_links m JOIN food_ingredients i ON i.id=m.ingredient_id WHERE m.manual_line_id=?').get(l.id):null;
   const canonical=manual&&manual.stock_unit===l.quantity_base_unit&&manual.stock_unit===manual.base_unit?manual.ingredient_id:null;
   const amount=l.quantity_base==null?null:l.quantity_base/recipe.yield_quantity*(l.line_type==='ingredient'?1/(1-l.waste_percent/100):1+l.waste_percent/100)*(1+recipe.waste_percent/100)*factor;
   return {ingredient_id:l.item_id||canonical,name:canonical?manual.canonical_name:l.name,...(canonical?{source_name:l.name}:{}),quantity:l.quantity,unit:l.unit_used,stock_unit:l.quantity_base_unit,line_type:l.line_type,cost_minor:l.cost_minor,cost_source:l.cost_source,...(l.cost_revision_status?{cost_revision_status:l.cost_revision_status}:{}),...(l.cost_revision_id?{cost_revision_id:l.cost_revision_id,cost_evidence:l.cost_evidence}:{}),per_serve_cost_minor:l.cost_minor===null?null:l.cost_minor/recipe.yield_quantity*(1+recipe.waste_percent/100)*factor,stock_base_per_item:Number.isFinite(amount)?amount:null,...(manual&&!canonical?{issue:'Manual stock mapping unit mismatch'}:{})};
 });
}
export function snapshotSaleCost(db,lineId,productId,qty,options={}){
 const hasLines=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recipe_cost_lines'").get();
 const recipe=hasLines?db.prepare('SELECT r.* FROM food_recipes r LEFT JOIN recipe_menu_links l ON l.recipe_id=r.id WHERE r.product_id=? OR l.product_id=? LIMIT 1').get(productId,productId):db.prepare('SELECT * FROM food_recipes WHERE product_id=?').get(productId);
 const mods=db.prepare('SELECT option_id,option_name,quantity FROM order_item_modifiers WHERE order_item_id=? ORDER BY rowid').all(lineId);
 let complete=true,reason='',components=[],unitCost=null,parentBatchCost=null;
 if(!recipe){complete=false;reason='No linked recipe';}
 else{
  const current=hasLines?prospectiveCostForSale(db,recipe,costRecipe(db,recipe),{lineId,env:options.env||process.env}):null;
  const ingredients=db.prepare('SELECT i.*,c.quantity FROM food_recipe_components c JOIN food_ingredients i ON i.id=c.ingredient_id WHERE c.recipe_id=?').all(recipe.id);
  if(hasLines&&current?.lines.length){
   components=recipeComponents(db,recipe,current.lines);
   if(current.cost_per_serve_minor===null){complete=false;reason='Recipe has incomplete costing lines';}
   else {unitCost=current.cost_per_serve_minor;parentBatchCost=current.lines.reduce((n,r)=>n+r.cost_minor,recipe.packaging_cost_minor);}
  }else if(!ingredients.length){complete=false;reason='Recipe has no ingredient quantities';}
  else if(!hasLines||!current?.lines.length){
   components=ingredients.map(r=>({ingredient_id:r.id,name:r.name,quantity:r.quantity,unit:r.base_unit,stock_unit:baseUnit(r.base_unit),line_type:'ingredient',cost_minor:costOf(r,r.quantity),per_serve_cost_minor:costOf(r,r.quantity)/recipe.yield_quantity*(1+recipe.waste_percent/100),stock_base_per_item:r.quantity/recipe.yield_quantity*(1+recipe.waste_percent/100)}));
   parentBatchCost=components.reduce((n,r)=>n+r.cost_minor,0)+recipe.packaging_cost_minor;
   unitCost=Math.round(Math.round(parentBatchCost*(1+recipe.waste_percent/100))/recipe.yield_quantity);
  }
 }
 const baseAvailable=new Map(),baseValue=new Map();
 const ingredientKey=(id,unit)=>JSON.stringify([id,unit]);
 const flag=message=>{complete=false;if(!reason)reason=message;};
 for(const c of components)if(c.line_type==='ingredient'&&c.ingredient_id&&Number.isFinite(c.stock_base_per_item)){
   const key=ingredientKey(c.ingredient_id,c.stock_unit);baseAvailable.set(key,(baseAvailable.get(key)||0)+c.stock_base_per_item);
   const value=Number.isFinite(c.cost_minor)?c.cost_minor:NaN;
   baseValue.set(key,(baseValue.get(key)??0)+value);
 }
 const parentIngredients=components.filter(c=>c.line_type==='ingredient');
 const completeParentIngredients=!!recipe&&parentIngredients.length>0&&parentIngredients.every(c=>c.ingredient_id&&['g','ml','each'].includes(c.stock_unit)&&Number.isFinite(c.stock_base_per_item)&&c.stock_base_per_item>=0);
 const normalizedName=name=>String(name||'').trim().normalize('NFKC').toLocaleLowerCase('en');
 const parentAvailable=new Map(baseAvailable);
 let roundedParentCost=unitCost;
 const roundParent=batch=>Math.round(Math.round(batch*(1+recipe.waste_percent/100))/recipe.yield_quantity);
 const removalsSeen=new Set(),recipeLinksEnabled=tableExists(db,'food_modifier_recipe_links'),removalLinksEnabled=tableExists(db,'food_modifier_removal_ingredients');
 for(const m of mods){
   const option={modifier:m.option_name,option_id:m.option_id,option_quantity:m.quantity};
   const ref=recipeLinksEnabled?db.prepare('SELECT r.* FROM food_modifier_recipe_links l JOIN food_recipes r ON r.id=l.recipe_id WHERE l.option_id=?').get(m.option_id):null;
   const removals=removalLinksEnabled?db.prepare('SELECT i.* FROM food_modifier_removal_ingredients l JOIN food_ingredients i ON i.id=l.ingredient_id WHERE l.option_id=? ORDER BY i.id').all(m.option_id):[];
   if(ref){
     const current=hasLines?prospectiveCostForSale(db,ref,costRecipe(db,ref),{lineId,env:options.env||process.env}):null;
     if(current?.cost_per_serve_minor==null){flag('Modifier recipe is incomplete: '+m.option_name);components.push({...option,name:m.option_name,line_type:'modifier',recipe_id:ref.id,stock_base_per_item:null});}
     else if(unitCost!==null)unitCost+=current.cost_per_serve_minor*m.quantity;
     if(current?.lines)for(const c of recipeComponents(db,ref,current.lines,m.quantity))components.push({...c,...option,recipe_id:ref.id,component_source:'modifier_recipe'});
   }
   for(const ing of removals){
     const key=ingredientKey(ing.id,ing.base_unit),component={...option,ingredient_id:ing.id,name:ing.name,unit:ing.base_unit,stock_unit:ing.base_unit,line_type:'modifier',component_source:'remove_parent'};
     if(removalsSeen.has(key)){components.push({...component,quantity:0,stock_base_per_item:0,cost_minor:0});continue;}
     if(!parentAvailable.has(key)){
       // A shared removal option may be offered on a product that has no such
       // ingredient. With a fully identified parent, a genuinely absent target
       // is a no-op, not missing COGS or negative stock. Never infer equivalence
       // from a label: a matching/ambiguous label or mismatched dimension holds
       // the result incomplete until the physical identity is explicitly linked.
       const targetName=normalizedName(ing.name);
       const ambiguous=parentIngredients.some(c=>c.ingredient_id===ing.id||targetName&&(normalizedName(c.name)===targetName||normalizedName(c.source_name)===targetName));
       if(completeParentIngredients&&!ambiguous){
         removalsSeen.add(key);
         components.push({...component,quantity:0,stock_base_per_item:0,cost_minor:0,removal_outcome:'not_present_in_complete_parent'});
         continue;
       }
       const issue='Cannot verify full parent ingredient quantity: '+ing.name;flag(issue);components.push({...component,stock_base_per_item:null,issue});continue;
     }
     removalsSeen.add(key);
     const delta=-(baseAvailable.get(key)||0);baseAvailable.set(key,0);
     const deductedValue=baseValue.get(key)*(-delta)/parentAvailable.get(key);
     let cost=null;
     if(Number.isFinite(deductedValue)&&parentBatchCost!==null){
       // Difference of rounded remaining parent totals, not independent rounding of each removal.
       parentBatchCost-=deductedValue;
       const remaining=roundParent(parentBatchCost);
       cost=remaining-roundedParentCost;
       roundedParentCost=remaining;
     }
     if(cost===null)flag('Removal cost unavailable: '+ing.name);else if(unitCost!==null)unitCost+=cost;
     const provenance=parentIngredients.filter(c=>c.ingredient_id===ing.id&&c.stock_unit===ing.base_unit);
     const approved=provenance.length&&provenance.every(c=>c.cost_revision_id&&c.cost_revision_id===provenance[0].cost_revision_id)?provenance[0]:null;
     components.push({...component,quantity:delta,stock_base_per_item:delta,cost_minor:cost,...(approved?{cost_source:'approved purchase revision',cost_revision_id:approved.cost_revision_id,cost_revision_status:approved.cost_revision_status,cost_evidence:approved.cost_evidence}:{}),...(!completeParentIngredients?{issue:'Only verified parent quantity deducted; parent stock coverage is incomplete'}:{})});
   }
   const mappings=db.prepare('SELECT i.*,fm.quantity FROM food_modifier_ingredients fm JOIN food_ingredients i ON i.id=fm.ingredient_id WHERE fm.option_id=? ORDER BY i.id').all(m.option_id);
   if(!mappings.length&&!ref&&!removals.length){
     const issue='Modifier missing ingredient mapping: '+m.option_name;
     flag(issue);components.push({...option,name:m.option_name,line_type:'modifier',stock_base_per_item:null,issue});continue;
   }
   for(const ing of mappings){
     const delta=ing.quantity*m.quantity,stockUnit=baseUnit(ing.base_unit),key=ingredientKey(ing.id,stockUnit);
     const component={...option,line_type:'modifier',ingredient_id:ing.id,name:ing.name,quantity:delta,unit:ing.base_unit,stock_unit:stockUnit};
     if(delta<0&&(!baseAvailable.has(key)||baseAvailable.get(key)+delta< -1e-6)){
       const issue='Modifier deduction exceeds known base ingredient: '+m.option_name+' / '+ing.name;
       flag(issue);components.push({...component,stock_base_per_item:null,issue});continue;
     }
     if(delta<0)baseAvailable.set(key,baseAvailable.get(key)+delta);
     const matching=components.filter(c=>c.ingredient_id===ing.id&&c.stock_unit===stockUnit&&c.cost_revision_id&&c.cost_evidence?.baseUnit===stockUnit);
     const basis=matching.length&&matching.every(c=>c.cost_evidence.receiptId===matching[0].cost_evidence.receiptId&&c.cost_evidence.unitCostMinor===matching[0].cost_evidence.unitCostMinor)?matching[0]:null;
     const cost=basis?Math.round(delta*basis.cost_evidence.unitCostMinor):mappedModifierCostMinor(ing,delta);
     if(!Number.isFinite(cost))flag('Modifier costing unavailable: '+m.option_name);
     else if(unitCost!==null)unitCost+=cost;
     components.push({...component,cost_minor:Number.isFinite(cost)?cost:null,stock_base_per_item:delta,...(basis?{cost_source:'approved purchase revision',cost_revision_id:basis.cost_revision_id,cost_revision_status:basis.cost_revision_status,cost_evidence:basis.cost_evidence}:{})});
   }
 }
 if(complete&&unitCost<0){complete=false;reason='Modifier deductions exceed recipe cost';}
 db.prepare('INSERT INTO order_item_cost_snapshots(order_item_id,recipe_id,recipe_name,per_item_cost_minor,total_cost_minor,quantity,complete,reason,components_json,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
 .run(lineId,recipe?.id||null,recipe?.name||null,complete?unitCost:null,complete?unitCost*qty:null,qty,complete?1:0,reason,JSON.stringify(components),new Date().toISOString());
}
export function shiftCostSummary(db,shiftId){
 if(!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='order_item_cost_snapshots'").get())return {costs_available:false,costed_lines:0,items_to_cost:db.prepare('SELECT COUNT(*) n FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.shift_id=?').get(shiftId).n,known_cogs_minor:0,cogs_minor:null};
 const s=db.prepare(`SELECT COUNT(*) AS total,COALESCE(SUM(CASE WHEN c.complete=1 THEN 1 ELSE 0 END),0) AS complete_lines,COALESCE(SUM(CASE WHEN c.complete=1 THEN c.total_cost_minor ELSE 0 END),0) AS known_cogs
  FROM order_items oi JOIN orders o ON o.id=oi.order_id LEFT JOIN order_item_cost_snapshots c ON c.order_item_id=oi.id WHERE o.shift_id=? AND o.status IN ('paid','refunded')`).get(shiftId);
 return {costs_available:s.total>0&&s.total===s.complete_lines,costed_lines:s.complete_lines,items_to_cost:s.total,known_cogs_minor:s.known_cogs,cogs_minor:s.total>0&&s.total===s.complete_lines?s.known_cogs:null};
}
