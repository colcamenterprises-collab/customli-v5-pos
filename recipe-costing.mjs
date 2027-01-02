import {randomUUID} from 'node:crypto';

const units={mg:['g',0.001],g:['g',1],kg:['g',1000],ml:['ml',1],L:['ml',1000],each:['each',1]};
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data))};
const string=(v,max=5000)=>String(v??'').trim().slice(0,max);
const positive=(v,field)=>{const n=Number(v);if(!Number.isFinite(n)||n<=0||n>1e7)fail(400,'Enter a valid '+field+'.');return n};
const percent=(v,field)=>{const n=Number(v||0);if(!Number.isFinite(n)||n<0||n>100)fail(400,'Enter a valid '+field+' between 0 and 100.');return n};
const minor=(v,field)=>{if(v===null||v===undefined||v==='')return null;const n=Number(v);if(!Number.isSafeInteger(n)||n<0||n>1e11)fail(400,'Enter a valid '+field+'.');return n};
const properties={description:"TEXT NOT NULL DEFAULT ''",category:"TEXT NOT NULL DEFAULT ''",yield_unit:"TEXT NOT NULL DEFAULT 'portion'",image_url:"TEXT NOT NULL DEFAULT ''",status:"TEXT NOT NULL DEFAULT 'Draft'",delivery_price_minor:'INTEGER',direct_price_minor:'INTEGER',suggested_price_minor:'INTEGER',notes:"TEXT NOT NULL DEFAULT ''",preparation_instructions:"TEXT NOT NULL DEFAULT ''",cooking_instructions:"TEXT NOT NULL DEFAULT ''",special_notes:"TEXT NOT NULL DEFAULT ''",historical_metadata:"TEXT NOT NULL DEFAULT '{}'",active:'INTEGER NOT NULL DEFAULT 1'};
export function migrateRecipeCosting(db){
 db.exec(`CREATE TABLE IF NOT EXISTS recipe_ingredient_library (
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL,
 name_key TEXT NOT NULL, pack_quantity REAL NOT NULL, pack_unit TEXT NOT NULL,
 each_quantity REAL NOT NULL DEFAULT 1, each_unit TEXT NOT NULL DEFAULT 'each',
 pack_cost_minor INTEGER NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(tenant_id,name_key,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor)
 )`);
 const existing=new Set(db.prepare('PRAGMA table_info(food_recipes)').all().map(x=>x.name));
 for(const [column,definition] of Object.entries(properties))if(!existing.has(column))db.exec(`ALTER TABLE food_recipes ADD COLUMN ${column} ${definition}`);
 db.exec(`CREATE TABLE IF NOT EXISTS recipe_cost_lines(id TEXT PRIMARY KEY,recipe_id TEXT NOT NULL REFERENCES food_recipes(id) ON DELETE CASCADE,item_id TEXT NOT NULL REFERENCES food_ingredients(id) ON DELETE RESTRICT,line_type TEXT NOT NULL CHECK(line_type IN ('ingredient','packaging')),quantity REAL NOT NULL CHECK(quantity>0),unit_used TEXT NOT NULL,waste_percent REAL NOT NULL DEFAULT 0,manual_unit_cost_minor INTEGER,notes TEXT NOT NULL DEFAULT '');
 CREATE INDEX IF NOT EXISTS recipe_cost_lines_recipe ON recipe_cost_lines(recipe_id);
 CREATE TABLE IF NOT EXISTS manual_recipe_cost_lines(id TEXT PRIMARY KEY,recipe_id TEXT NOT NULL REFERENCES food_recipes(id) ON DELETE CASCADE,line_type TEXT NOT NULL CHECK(line_type IN ('ingredient','packaging')),name TEXT NOT NULL,brand TEXT NOT NULL DEFAULT '',supplier TEXT NOT NULL DEFAULT '',quantity REAL NOT NULL CHECK(quantity>0),unit_used TEXT NOT NULL,waste_percent REAL NOT NULL DEFAULT 0,pack_quantity REAL NOT NULL CHECK(pack_quantity>0),pack_unit TEXT NOT NULL,each_quantity REAL NOT NULL DEFAULT 1 CHECK(each_quantity>0),each_unit TEXT NOT NULL DEFAULT 'each',pack_cost_minor INTEGER NOT NULL CHECK(pack_cost_minor>=0),manual_line_cost_minor INTEGER,costing_incomplete INTEGER NOT NULL DEFAULT 0,sort_order INTEGER NOT NULL DEFAULT 0,notes TEXT NOT NULL DEFAULT '');
 CREATE INDEX IF NOT EXISTS manual_recipe_cost_lines_recipe ON manual_recipe_cost_lines(recipe_id);
 CREATE TABLE IF NOT EXISTS recipe_menu_links(recipe_id TEXT NOT NULL REFERENCES food_recipes(id) ON DELETE CASCADE,product_id TEXT NOT NULL REFERENCES products(id),PRIMARY KEY(recipe_id,product_id));`);
 if(!db.prepare('PRAGMA table_info(manual_recipe_cost_lines)').all().some(c=>c.name==='costing_incomplete'))db.exec('ALTER TABLE manual_recipe_cost_lines ADD COLUMN costing_incomplete INTEGER NOT NULL DEFAULT 0');
 if(!db.prepare('PRAGMA table_info(recipe_cost_lines)').all().some(c=>c.name==='sort_order'))db.exec('ALTER TABLE recipe_cost_lines ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
 // Existing ingredient IDs and quantities are copied without conversion.
 db.prepare("INSERT INTO recipe_cost_lines(id,recipe_id,item_id,line_type,quantity,unit_used,waste_percent) SELECT lower(hex(randomblob(16))),c.recipe_id,c.ingredient_id,'ingredient',c.quantity,i.base_unit,0 FROM food_recipe_components c JOIN food_ingredients i ON i.id=c.ingredient_id WHERE NOT EXISTS(SELECT 1 FROM recipe_cost_lines l WHERE l.recipe_id=c.recipe_id AND l.item_id=c.ingredient_id AND l.line_type='ingredient')").run();
 db.prepare('INSERT OR IGNORE INTO recipe_menu_links(recipe_id,product_id) SELECT id,product_id FROM food_recipes WHERE product_id IS NOT NULL').run();
}
export function costRecipe(db,recipe){
 const lines=db.prepare('SELECT l.*,l.rowid AS row_index,i.name,i.pack_quantity,i.pack_unit,i.each_quantity,i.each_unit,i.pack_cost_minor,i.active,i.category_id FROM recipe_cost_lines l JOIN food_ingredients i ON i.id=l.item_id WHERE l.recipe_id=? ORDER BY l.line_type,l.rowid').all(recipe.id);
 const manual=db.prepare('SELECT m.*,m.rowid AS row_index,NULL AS item_id,m.pack_cost_minor AS purchase_cost_minor FROM manual_recipe_cost_lines m WHERE m.recipe_id=? ORDER BY m.line_type,m.rowid').all(recipe.id);
 const costed=[...lines,...manual].sort((a,b)=>(a.sort_order||0)-(b.sort_order||0)||a.line_type.localeCompare(b.line_type)||a.row_index-b.row_index).map(l=>{const purchase=units[l.pack_unit],used=units[l.unit_used],contents=units[l.each_unit],pending=Number(l.costing_incomplete)===1;const multi=l.pack_unit==='each'&&l.each_unit!=='each'&&!!contents;const portion=!l.item_id&&l.pack_unit!=='each'&&l.each_unit!=='each'&&contents?.[0]===purchase?.[0]&&l.unit_used==='each';
  const base=multi?contents[0]:purchase?.[0],valid=!pending&&!!used&&(used[0]===base||multi&&l.unit_used==='each'||portion);const quantityBase=valid?((multi&&l.unit_used==='each'||portion)?l.quantity*l.each_quantity*contents[1]:l.quantity*used[1]):null,packBase=l.pack_quantity*(multi?l.each_quantity*contents[1]:purchase?.[1]||1);
  const price=valid&&packBase>0?(l.item_id?(l.manual_unit_cost_minor===null?Math.round(quantityBase/packBase*l.pack_cost_minor):Math.round(quantityBase*l.manual_unit_cost_minor)):(l.manual_line_cost_minor===null?Math.round(quantityBase/packBase*l.pack_cost_minor):l.manual_line_cost_minor)):null;
  const costWithWaste=price===null?null:l.line_type==='ingredient'?Math.round(price/(1-l.waste_percent/100)):Math.round(price*(1+l.waste_percent/100));
  return {...l,quantity_base:quantityBase,quantity_base_unit:valid?base:null,cost_minor:costWithWaste,cost_source:!l.item_id?'manual estimate':l.manual_unit_cost_minor===null?'purchasing':'manual override'};
 });
 const complete=costed.length>0&&costed.every(l=>l.cost_minor!==null),base=complete?costed.reduce((sum,l)=>sum+l.cost_minor,0)+recipe.packaging_cost_minor:null;
 const total=base===null?null:Math.round(base*(1+recipe.waste_percent/100)),per=total===null?null:Math.round(total/recipe.yield_quantity);
 const links=db.prepare('SELECT p.id,p.name,p.price FROM recipe_menu_links l JOIN products p ON p.id=l.product_id WHERE l.recipe_id=?').all(recipe.id);
 const direct=links[0]?.price??recipe.direct_price_minor??recipe.target_price_minor,delivery=recipe.delivery_price_minor;
 const ratio=price=>per!==null&&price>0?Math.round((price-per)/price*10000)/100:null;
 let historical={};try{historical=JSON.parse(recipe.historical_metadata||'{}')}catch{}
 return {...recipe,lines:costed,menu_items:links,total_cost_minor:total,cost_per_serve_minor:per,cogs_percent:per!==null&&direct>0?Math.round(per/direct*10000)/100:null,direct_margin_percent:ratio(direct),delivery_margin_percent:ratio(delivery),suggested_price_minor:per===null?null:Math.ceil(per/0.3),historical,imported_cost_discrepancy_minor:historical.totalCost==null||total===null?null:total-Math.round(Number(historical.totalCost)*100)};
}
function validate(db,input,existing=null,options={}){
 const name=string(input.name,120);if(!name)fail(400,'Enter a recipe name.');
 const yieldQuantity=positive(input.yieldQuantity,'yield quantity'),waste=percent(input.wastePercent,'waste percentage');
 if(!Array.isArray(input.lines)||!input.lines.length||input.lines.length>150)fail(400,'Add at least one ingredient or packaging item.');
 const lines=input.lines.map((line,index)=>{
  const type=line.lineType==='packaging'?'packaging':line.lineType==='ingredient'?'ingredient':null;if(!type)fail(400,'Choose ingredient or packaging.');
  const quantity=positive(line.quantity,'quantity'),wastePercent=percent(line.wastePercent,'waste percentage'),notes=string(line.notes,500);
  if(type==='ingredient'&&wastePercent>=100)fail(400,'Ingredient waste must be below 100%.');
  if(line.manual===true){
   const manualName=string(line.manualName,120);if(!manualName)fail(400,'Line '+(index+1)+': enter the ingredient name.');
   const unitUsed=String(line.unitUsed||''),packUnit=String(line.manualPackUnit||''),eachUnit=String(line.manualEachUnit||'each');
   const purchase=units[packUnit],used=units[unitUsed],each=units[eachUnit],multi=packUnit==='each'&&eachUnit!=='each';
   const compatible=!!purchase&&!!each&&!!used&&(used[0]===(multi?each[0]:purchase[0])||multi&&unitUsed==='each'||packUnit!=='each'&&unitUsed==='each'&&eachUnit!=='each'&&each[0]===purchase[0]);
   const suppliedPurchaseSize=line.manualPackQuantity!==null&&line.manualPackQuantity!==undefined&&line.manualPackQuantity!=='';
   const suppliedPurchaseUnit=line.manualPackUnit!==null&&line.manualPackUnit!==undefined&&line.manualPackUnit!=='';
   const suppliedPurchaseCost=line.manualPackCostMinor!==null&&line.manualPackCostMinor!==undefined&&line.manualPackCostMinor!=='';
   const costingIncomplete=options.allowIncompleteCosting===true&&(line.costingIncomplete===true||!compatible||!suppliedPurchaseSize||!suppliedPurchaseUnit||!suppliedPurchaseCost);
   if(!compatible&&!costingIncomplete)fail(400,'Line '+(index+1)+': choose matching purchase and portion measurements.');
   const packUnitSafe=purchase?packUnit:(used?unitUsed:'each');
   const eachUnitSafe=each?eachUnit:'each';
   const packQuantity=costingIncomplete&&(!suppliedPurchaseSize||!(Number(line.manualPackQuantity)>0))?1:positive(line.manualPackQuantity,'purchase quantity');
   const eachQuantity=costingIncomplete&&(!Number.isFinite(Number(line.manualEachQuantity))||Number(line.manualEachQuantity)<=0)?1:positive(line.manualEachQuantity??1,'quantity per unit');
   const packCostMinor=minor(line.manualPackCostMinor,'estimated purchase price');if(packCostMinor===null&&!costingIncomplete)fail(400,'Line '+(index+1)+': enter the estimated purchase price.');
   return {manual:true,manualName,brand:string(line.manualBrand,120),supplier:string(line.manualSupplier,120),lineType:type,quantity,unitUsed,wastePercent,packQuantity,packUnit:packUnitSafe,eachQuantity,eachUnit:eachUnitSafe,packCostMinor:packCostMinor??0,manualLineCostMinor:minor(line.manualLineCostMinor,'portion cost'),costingIncomplete,notes};
  }
  const item=db.prepare('SELECT i.*,c.name AS category,c.recipe_eligible FROM food_ingredients i LEFT JOIN purchasing_categories c ON c.id=i.category_id WHERE i.id=?').get(line.itemId);if(!item)fail(400,'Line '+(index+1)+': choose a purchasing item or enter it manually.');
  if(!item.active&&!(existing?.id&&db.prepare('SELECT 1 FROM recipe_cost_lines WHERE recipe_id=? AND item_id=?').get(existing.id,item.id)))fail(400,'Line '+(index+1)+': this purchasing item is inactive.');
  if(item.recipe_eligible===0)fail(400,'Line '+(index+1)+': this category is not used for recipes.');
  const unit=line.unitUsed||item.base_unit,multi=item.pack_unit==='each'&&item.each_unit!=='each';if(!units[unit]||(units[unit][0]!==item.base_unit&&!(multi&&unit==='each')))fail(400,'Line '+(index+1)+': choose a matching measurement unit.');
  return {itemId:item.id,lineType:type,quantity,unitUsed:unit,wastePercent,manualUnitCostMinor:minor(line.manualUnitCostMinor,'manual unit cost'),notes};
 });
 const productIds=existing?db.prepare('SELECT product_id FROM recipe_menu_links WHERE recipe_id=? ORDER BY product_id').all(existing.id).map(x=>x.product_id):[];
 const requestedProductIds=input.productIds===undefined?null:[...new Set(input.productIds)];
 if(requestedProductIds&&JSON.stringify([...requestedProductIds].sort())!==JSON.stringify([...productIds].sort()))fail(409,'Recipe links are managed in the Menu Item Editor. Save without changing the existing menu links.');
 const status=string(input.status??existing?.status,30)||'Draft',active=(input.active??existing?.active)!==false&&(input.active??existing?.active)!==0?1:0;

 return {name,yieldQuantity,yieldUnit:string(input.yieldUnit,60)||'portion',waste,packaging:minor(input.packagingCostMinor??0,'packaging allowance'),description:string(input.description,2000),category:string(input.category,120),imageUrl:string(input.imageUrl,500),status,active,instructions:string(input.instructions),notes:string(input.notes),target:minor(input.targetPriceMinor,'target price'),direct:minor(input.directPriceMinor,'direct price'),delivery:minor(input.deliveryPriceMinor,'delivery price'),suggested:minor(input.suggestedPriceMinor,'suggested price'),preparationInstructions:string(input.preparationInstructions,5000),cookingInstructions:string(input.cookingInstructions??input.instructions,5000),specialNotes:string(input.specialNotes??input.notes,3000),historical:input.historical||{},lines,productIds};
}
function rememberIngredient(db,user,line){
 if(!line.manual||line.lineType!=='ingredient'||line.costingIncomplete)return;
 const tenant=user.tenantId||process.env.PLATFORM_TENANT_ID;
 if(!tenant)fail(403,'Restaurant identity required.');
 db.prepare('INSERT OR IGNORE INTO recipe_ingredient_library(id,tenant_id,name,name_key,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),tenant,line.manualName,line.manualName.normalize('NFKC').toLowerCase(),line.packQuantity,line.packUnit,line.eachQuantity,line.eachUnit,line.packCostMinor,new Date().toISOString());
}
function manualFingerprint(l){
 const pack=l.packUnit??l.pack_unit, each=l.eachUnit??l.each_unit;
 const dimension=units[pack==='each'&&each!=='each'?each:pack]?.[0];
 if(!dimension||(l.lineType??l.line_type)!=='ingredient')return null;
 return JSON.stringify([l.manualName??l.name,l.brand||'',l.supplier||'',dimension]);
}
function save(db,user,input,existing,options={}){const row=validate(db,input,existing,options),id=existing?.id||randomUUID(),now=new Date().toISOString();
 const clash=db.prepare('SELECT id FROM food_recipes WHERE name=? COLLATE NOCASE AND id<>?').get(row.name,id);if(clash)fail(409,'A recipe with this name already exists.');
 const old=existing?.historical_metadata;const historical=Object.keys(row.historical).length?JSON.stringify(row.historical):old||'{}';
 if(existing)db.prepare('UPDATE food_recipes SET name=?,yield_quantity=?,packaging_cost_minor=?,waste_percent=?,target_price_minor=?,product_id=?,instructions=?,updated_at=?,description=?,category=?,yield_unit=?,image_url=?,status=?,delivery_price_minor=?,direct_price_minor=?,suggested_price_minor=?,notes=?,preparation_instructions=?,cooking_instructions=?,special_notes=?,historical_metadata=?,active=? WHERE id=?').run(row.name,row.yieldQuantity,row.packaging,row.waste,row.target,existing.product_id||null,row.instructions,now,row.description,row.category,row.yieldUnit,row.imageUrl,row.status,row.delivery,row.direct,row.suggested,row.notes,row.preparationInstructions,row.cookingInstructions,row.specialNotes,historical,row.active,id);
 else db.prepare('INSERT INTO food_recipes(id,name,yield_quantity,packaging_cost_minor,waste_percent,target_price_minor,product_id,instructions,updated_at,description,category,yield_unit,image_url,status,delivery_price_minor,direct_price_minor,suggested_price_minor,notes,preparation_instructions,cooking_instructions,special_notes,historical_metadata,active) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,row.name,row.yieldQuantity,row.packaging,row.waste,row.target,null,row.instructions,now,row.description,row.category,row.yieldUnit,row.imageUrl,row.status,row.delivery,row.direct,row.suggested,row.notes,row.preparationInstructions,row.cookingInstructions,row.specialNotes,historical,row.active);
 const retainManualIds=new Map();
 if(existing&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='food_manual_recipe_stock_links'").get()){
   const previous=db.prepare('SELECT l.*,m.manual_line_id FROM manual_recipe_cost_lines l LEFT JOIN food_manual_recipe_stock_links m ON m.manual_line_id=l.id WHERE l.recipe_id=?').all(id);
   const next=row.lines.filter(l=>l.manual);
   for(const line of previous){
     if(!line.manual_line_id)continue;
     const key=manualFingerprint(line);
     if(key&&previous.filter(l=>manualFingerprint(l)===key).length===1&&next.filter(l=>manualFingerprint(l)===key).length===1)retainManualIds.set(key,line.id);
     else db.prepare('DELETE FROM food_manual_recipe_stock_links WHERE manual_line_id=?').run(line.id);
   }
 }
 db.prepare('DELETE FROM recipe_cost_lines WHERE recipe_id=?').run(id);db.prepare('DELETE FROM manual_recipe_cost_lines WHERE recipe_id=?').run(id);db.prepare('DELETE FROM food_recipe_components WHERE recipe_id=?').run(id);
 const add=db.prepare('INSERT INTO recipe_cost_lines(id,recipe_id,item_id,line_type,quantity,unit_used,waste_percent,manual_unit_cost_minor,notes,sort_order) VALUES(?,?,?,?,?,?,?,?,?,?)'),addManual=db.prepare('INSERT INTO manual_recipe_cost_lines(id,recipe_id,line_type,name,brand,supplier,quantity,unit_used,waste_percent,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,manual_line_cost_minor,costing_incomplete,notes,sort_order) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'),legacy=db.prepare('INSERT OR IGNORE INTO food_recipe_components(recipe_id,ingredient_id,quantity) VALUES(?,?,?)');
 for(const [position,l] of row.lines.entries()){if(l.manual){rememberIngredient(db,user,l);addManual.run(retainManualIds.get(manualFingerprint(l))||randomUUID(),id,l.lineType,l.manualName,l.brand,l.supplier,l.quantity,l.unitUsed,l.wastePercent,l.packQuantity,l.packUnit,l.eachQuantity,l.eachUnit,l.packCostMinor,l.manualLineCostMinor,l.costingIncomplete?1:0,l.notes,position+1);continue}add.run(randomUUID(),id,l.itemId,l.lineType,l.quantity,l.unitUsed,l.wastePercent,l.manualUnitCostMinor,l.notes,position+1);if(l.lineType==='ingredient'){const item=db.prepare('SELECT pack_unit,each_unit,each_quantity FROM food_ingredients WHERE id=?').get(l.itemId);legacy.run(id,l.itemId,l.quantity*(item.pack_unit==='each'&&item.each_unit!=='each'&&l.unitUsed==='each'?item.each_quantity*units[item.each_unit][1]:units[l.unitUsed][1]))}}
 db.prepare('INSERT INTO food_model_audit(id,actor_id,entity_type,entity_id,action,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),user.id,'recipe',id,existing?'updated':'created',now);
 return costRecipe(db,db.prepare('SELECT * FROM food_recipes WHERE id=?').get(id));
}
export function handleRecipeCosting(url,method,res,db,user,body){
 const path=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');if(!path.startsWith('/recipe-costing'))return false;
 try{
  if(user.permissions?!user.permissions.has('operations.recipes')||!user.permissions.has('operations.costing'):user.role!=='Owner')fail(403,'Recipe costing access is required.');
  if(user.tenantId&&process.env.PLATFORM_TENANT_ID&&user.tenantId!==process.env.PLATFORM_TENANT_ID)fail(403,'This restaurant is unavailable.');
  const p=path.slice('/recipe-costing'.length).split('/').filter(Boolean),b=body||{};
  if(p.length===1&&p[0]==='ingredients'){
   const tenant=user.tenantId||process.env.PLATFORM_TENANT_ID;
   if(!tenant)fail(403,'Restaurant identity required.');
   if(method==='GET'){
    send(res,200,{ingredients:db.prepare('SELECT id,name,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor FROM recipe_ingredient_library WHERE tenant_id=? ORDER BY name COLLATE NOCASE,pack_cost_minor').all(tenant)});return true;
   }
   if(method==='POST'){
    const ingName=string(b.name,120);if(!ingName)fail(400,'Enter an ingredient name.');
    const packQuantity=positive(b.packQuantity,'pack quantity');
    const packUnit=string(b.packUnit,10);if(!units[packUnit]||packUnit==='mg')fail(400,'Choose a valid pack unit.');
    const eachQuantity=b.eachQuantity===undefined||b.eachQuantity===null||b.eachQuantity===''?1:positive(b.eachQuantity,'each quantity');
    const eachUnit=b.eachUnit===undefined||b.eachUnit===null||b.eachUnit===''?'each':string(b.eachUnit,10);
    if(!units[eachUnit]||eachUnit==='mg')fail(400,'Choose a valid each unit.');
    const packCostMinor=minor(b.packCostMinor,'pack cost');if(packCostMinor===null)fail(400,'Enter a valid pack cost.');
    const nameKey=ingName.toLocaleLowerCase();
    const id=randomUUID(),now=new Date().toISOString();
    db.prepare('INSERT OR IGNORE INTO recipe_ingredient_library(id,tenant_id,name,name_key,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,tenant,ingName,nameKey,packQuantity,packUnit,eachQuantity,eachUnit,packCostMinor,now);
    const saved=db.prepare('SELECT id,name,pack_quantity,pack_unit,each_quantity,each_unit,pack_cost_minor FROM recipe_ingredient_library WHERE tenant_id=? AND name_key=? AND pack_quantity=? AND pack_unit=? AND each_quantity=? AND each_unit=? AND pack_cost_minor=?').get(tenant,nameKey,packQuantity,packUnit,eachQuantity,eachUnit,packCostMinor);
    send(res,201,{ingredient:saved});return true;
   }
  }
  if(method==='GET'&&p.length===0){send(res,200,{recipes:db.prepare('SELECT * FROM food_recipes ORDER BY name COLLATE NOCASE').all().map(r=>costRecipe(db,r))});return true}
  if(p[0]==='import'&&method==='POST'){
   if(!Array.isArray(b.records)||!b.records.length||b.records.length>100)fail(400,'Choose 1 to 100 recipes.');
   const seen=new Set(),proposals=b.records.map(r=>{const key=string(r.name,120).toLocaleLowerCase();if(seen.has(key))fail(409,'The upload contains a duplicate recipe name.');seen.add(key);
    const existing=db.prepare('SELECT * FROM food_recipes WHERE name=? COLLATE NOCASE').get(r.name);
    if(existing&&!r.id)fail(409,'A recipe already has this name. Choose it explicitly before updating.');
    if(r.id&&existing?.id!==r.id)fail(409,'The selected recipe does not match its name.');
    validate(db,r,existing,{allowIncompleteCosting:b.allowIncompleteCosting===true});return {action:existing?'update':'create',id:existing?.id||null,name:r.name,updatedAt:existing?.updated_at||null};
   });
   if(b.confirm!==true){send(res,200,{proposals});return true}
   if(JSON.stringify(b.expected)!==JSON.stringify(proposals))fail(409,'Recipes changed since preview. Review the import again.');
   db.exec('BEGIN IMMEDIATE');try{const saved=b.records.map((r,i)=>save(db,user,r,proposals[i].id?db.prepare('SELECT * FROM food_recipes WHERE id=?').get(proposals[i].id):null,{allowIncompleteCosting:b.allowIncompleteCosting===true}));db.exec('COMMIT');send(res,200,{ok:true,created:saved.filter((_,i)=>proposals[i].action==='create').length,updated:saved.filter((_,i)=>proposals[i].action==='update').length,discrepancies:saved.map(r=>({name:r.name,importedCost:r.historical.totalCost,currentCostMinor:r.total_cost_minor,differenceMinor:r.imported_cost_discrepancy_minor}))});return true}catch(e){db.exec('ROLLBACK');throw e}
  }
  if(method==='POST'&&p.length===0){db.exec('BEGIN IMMEDIATE');try{const recipe=save(db,user,b,null);db.exec('COMMIT');send(res,201,{recipe});return true}catch(e){db.exec('ROLLBACK');throw e}}
  if(p.length===1){const existing=db.prepare('SELECT * FROM food_recipes WHERE id=?').get(p[0]);if(!existing)fail(404,'Recipe not found.');
   if(method==='GET'){send(res,200,{recipe:costRecipe(db,existing)});return true}
   if(method==='PATCH'){
    if(Object.keys(b).length===1&&Object.prototype.hasOwnProperty.call(b,'active')){
     if(typeof b.active!=='boolean')fail(400,'Choose whether this recipe is active.');
     const now=new Date().toISOString();db.prepare('UPDATE food_recipes SET active=?,status=?,updated_at=? WHERE id=?').run(b.active?1:0,b.active?'Approved':'Archived',now,existing.id);
     const updated=db.prepare('SELECT * FROM food_recipes WHERE id=?').get(existing.id);send(res,200,{recipe:costRecipe(db,updated)});return true;
    }
    db.exec('BEGIN IMMEDIATE');try{const recipe=save(db,user,b,existing);db.exec('COMMIT');send(res,200,{recipe});return true}catch(e){db.exec('ROLLBACK');throw e}
   }
  }
  fail(405,'This action is unavailable.');
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Recipe costing could not be saved.'});return true}
}
