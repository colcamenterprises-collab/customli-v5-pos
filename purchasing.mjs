import {purchasingAuthorityReference} from './purchasing-authority-reference.mjs';
import {localizedStockItems} from './menu-translations.mjs';
import {randomUUID,createHash} from 'node:crypto';

const units={g:['g',1],kg:['g',1000],ml:['ml',1],L:['ml',1000],each:['each',1]};
const stamp=()=>new Date().toISOString();
const error=(status,message)=>{throw Object.assign(new Error(message),{status})};
const name=(value,field,max=120)=>{const text=String(value??'').trim();if(!text||text.length>max)error(400,'Enter a valid '+field+'.');return text};
const optional=(value,max=500)=>String(value??'').trim().slice(0,max);
const positive=(value,field)=>{if(typeof value!=='number'&&(typeof value!=='string'||!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())))error(400,'Enter a valid '+field+'.');const number=Number(value);if(!Number.isFinite(number)||number<=0||number>1e9)error(400,'Enter a valid '+field+'.');return number};
const integer=(value,field)=>{const n=positive(value,field);if(!Number.isSafeInteger(n))error(400,'Enter a whole '+field+'.');return n};
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const previewHash=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const hasColumn=(db,table,column)=>db.prepare('PRAGMA table_info('+table+')').all().some(row=>row.name===column);
const hasTable=(db,table)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
const money=(value,field='purchase cost')=>{const raw=String(value??'').trim(),number=Number(raw);if(!/^\d+(?:\.\d{1,2})?$/.test(raw)||!Number.isFinite(number)||number>1e9)error(400,'Enter a valid '+field+'.');return Math.round(number*100)};
const amount=(value,field)=>{if(!Number.isSafeInteger(value)||value<0||value>1e11)error(400,'Enter a valid '+field+'.');return value};
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data))};
const audit=(db,user,type,id,action)=>db.prepare('INSERT INTO food_model_audit(id,actor_id,entity_type,entity_id,action,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),user.id,type,id,action,stamp());
const columns={brand:"TEXT NOT NULL DEFAULT ''",supplier_id:'TEXT',supplier_sku:"TEXT NOT NULL DEFAULT ''",supplier_product_name:"TEXT NOT NULL DEFAULT ''",supplier_url:"TEXT NOT NULL DEFAULT ''",currency:"TEXT NOT NULL DEFAULT 'THB'",category_id:'TEXT',pack_type:"TEXT NOT NULL DEFAULT ''",units_per_pack:'REAL NOT NULL DEFAULT 1',each_quantity:'REAL NOT NULL DEFAULT 1',each_unit:"TEXT NOT NULL DEFAULT 'each'",equivalence_key:"TEXT NOT NULL DEFAULT ''",active:'INTEGER NOT NULL DEFAULT 1',show_on_requisition:'INTEGER NOT NULL DEFAULT 1',stock_count_eligible:'INTEGER NOT NULL DEFAULT 1',notes:"TEXT NOT NULL DEFAULT ''",promotion:"TEXT NOT NULL DEFAULT ''",external_id:"TEXT NOT NULL DEFAULT ''",source_base_unit:"TEXT NOT NULL DEFAULT ''",source_unit_cost:"TEXT NOT NULL DEFAULT ''",last_updated:'TEXT'};
const fixedPurchasingCategories=['Fresh Food','Frozen Food','Kitchen Supplies','Packaging','Shelf Items'];
const canonicalCategoryKey=value=>String(value??'').trim().toLocaleLowerCase().replace(/[\s_-]+/g,' ');
const categoryAliases=new Map([
 ...[['fresh food','Fresh Food'],['fresh items','Fresh Food'],['vegetables','Fresh Food'],['dairy','Fresh Food'],['meat','Fresh Food'],['chicken','Fresh Food'],['bread','Fresh Food'],['bread items','Fresh Food']].map(([a,b])=>[a,b]),
 ...[['frozen food','Frozen Food'],['frozen items','Frozen Food'],['frozen','Frozen Food']].map(([a,b])=>[a,b]),
 ...[['kitchen supplies','Kitchen Supplies'],['kitchen items','Kitchen Supplies'],['cleaning','Kitchen Supplies'],['cleaning supplies','Kitchen Supplies'],['admin','Kitchen Supplies']].map(([a,b])=>[a,b]),
 ...[['packaging','Packaging'],['packaging items','Packaging']].map(([a,b])=>[a,b]),
 ...[['shelf items','Shelf Items'],['shelf','Shelf Items'],['drinks','Shelf Items'],['beverages','Shelf Items'],['sauces','Shelf Items'],['sauce','Shelf Items'],['seasonings','Shelf Items'],['condiments','Shelf Items']].map(([a,b])=>[a,b])
]);
function canonicalPurchasingCategoryName(value){return categoryAliases.get(canonicalCategoryKey(value))||null}
function inferredPurchasingCategory(itemName){
 const n=String(itemName??'').toLocaleLowerCase();
 if(/frozen|fries|nugget|karaage|chicken fillet|sweet potato/.test(n))return 'Frozen Food';
 if(/packaging|wrap paper|food bag|carry bag|box|fork|spoon|cutlery|container|tray|label/.test(n))return 'Packaging';
 if(/cleaner|saniti[sz]er|glove|paper towel|serviette|foil|food wrap|cling film/.test(n))return 'Kitchen Supplies';
 if(/beef|meat|bacon|burger bun|bread|cheese|milk|cabbage|lettuce|tomato|onion|jalapeno|coleslaw|pickle/.test(n))return 'Fresh Food';
 return 'Shelf Items';
}
function migrateCanonicalPurchasingCategories(db){
 const done=db.prepare("SELECT 1 FROM purchasing_catalogue_meta WHERE key='canonical_five_v1'").get();
 if(done)return;
 db.exec('BEGIN IMMEDIATE');
 try{
  const recipeFlags={'Fresh Food':1,'Frozen Food':1,'Kitchen Supplies':0,'Packaging':1,'Shelf Items':1};
  for(const name of fixedPurchasingCategories)if(!db.prepare('SELECT 1 FROM purchasing_categories WHERE name=? COLLATE NOCASE').get(name))db.prepare('INSERT INTO purchasing_categories(id,name,active,recipe_eligible,tenant_id) VALUES(?,?,1,?,NULL)').run(randomUUID(),name,recipeFlags[name]);
  const categoryRows=db.prepare('SELECT id,name FROM purchasing_categories').all(),targets=new Map(fixedPurchasingCategories.map(name=>[name,categoryRows.find(row=>canonicalCategoryKey(row.name)===canonicalCategoryKey(name))?.id]).filter(([,id])=>id));
  if(targets.size!==fixedPurchasingCategories.length)throw Error('Canonical purchasing categories could not be prepared.');
  for(const name of fixedPurchasingCategories)db.prepare('UPDATE purchasing_categories SET name=?,active=1 WHERE id=?').run(name,targets.get(name));
  const targetIds=new Set(targets.values());
  const byId=new Map(categoryRows.map(row=>[row.id,row.name]));
  const items=db.prepare('SELECT id,name,category_id FROM food_ingredients').all();
  for(const row of items){
   const oldName=byId.get(row.category_id),target=canonicalPurchasingCategoryName(oldName)||inferredPurchasingCategory(row.name),targetId=targets.get(target);
   if(!targetId)throw Error('Purchasing item could not be assigned to a canonical category.');
   if(row.category_id!==targetId)db.prepare('UPDATE food_ingredients SET category_id=? WHERE id=?').run(targetId,row.id);
  }
  for(const row of categoryRows)if(!targetIds.has(row.id))db.prepare('DELETE FROM purchasing_categories WHERE id=?').run(row.id);
  db.prepare("INSERT INTO purchasing_catalogue_meta(key,value) VALUES('canonical_five_v1','1')").run();
  db.exec('COMMIT');
 }catch(error){db.exec('ROLLBACK');throw error}
}


export function migratePurchasing(db){
 // The legacy table made names globally unique. Equivalent products from different
 // suppliers need separate records; keep every ID and foreign-key relationship.
 const legacySql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='food_ingredients'").get()?.sql||'';
 if(/name\s+TEXT\s+NOT\s+NULL\s+UNIQUE\s+COLLATE\s+NOCASE/i.test(legacySql)){
  const rebuilt=legacySql.replace(/CREATE TABLE(?: IF NOT EXISTS)?\s+food_ingredients/i,'CREATE TABLE food_ingredients_rebuild').replace(/name\s+TEXT\s+NOT\s+NULL\s+UNIQUE\s+COLLATE\s+NOCASE/i,'name TEXT NOT NULL COLLATE NOCASE');
  db.exec('PRAGMA foreign_keys=OFF;BEGIN IMMEDIATE');
  try{db.exec(rebuilt);db.exec('INSERT INTO food_ingredients_rebuild SELECT * FROM food_ingredients;DROP TABLE food_ingredients;ALTER TABLE food_ingredients_rebuild RENAME TO food_ingredients;COMMIT');}
  catch(e){db.exec('ROLLBACK');throw e}finally{db.exec('PRAGMA foreign_keys=ON')}
 }
 db.exec(`CREATE TABLE IF NOT EXISTS purchasing_suppliers(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,contact_name TEXT NOT NULL DEFAULT '',email TEXT NOT NULL DEFAULT '',phone TEXT NOT NULL DEFAULT '',website TEXT NOT NULL DEFAULT '',active INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS purchasing_categories(id TEXT PRIMARY KEY,name TEXT NOT NULL UNIQUE COLLATE NOCASE,active INTEGER NOT NULL DEFAULT 1,recipe_eligible INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS purchasing_price_history(id TEXT PRIMARY KEY,item_id TEXT NOT NULL REFERENCES food_ingredients(id) ON DELETE RESTRICT,previous_minor INTEGER NOT NULL,new_minor INTEGER NOT NULL,change_minor INTEGER NOT NULL,change_percent REAL,effective_date TEXT NOT NULL,recorded_at TEXT NOT NULL,actor_id TEXT NOT NULL,source TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS purchasing_price_item ON purchasing_price_history(item_id,recorded_at DESC);`);
 const existing=new Set(db.prepare('PRAGMA table_info(food_ingredients)').all().map(row=>row.name));
 for(const [column,definition] of Object.entries(columns))if(!existing.has(column))db.exec(`ALTER TABLE food_ingredients ADD COLUMN ${column} ${definition}`);
 if(!db.prepare('PRAGMA table_info(purchasing_categories)').all().some(x=>x.name==='recipe_eligible')){
  db.exec('ALTER TABLE purchasing_categories ADD COLUMN recipe_eligible INTEGER NOT NULL DEFAULT 1');
  db.prepare("UPDATE purchasing_categories SET recipe_eligible=0 WHERE name IN ('Admin','Cleaning')").run();
 }
 db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS purchasing_supplier_sku ON food_ingredients(supplier_id,supplier_sku) WHERE supplier_id IS NOT NULL AND supplier_sku<>'';
 CREATE UNIQUE INDEX IF NOT EXISTS purchasing_supplier_product ON food_ingredients(supplier_id,name COLLATE NOCASE,brand COLLATE NOCASE) WHERE supplier_id IS NOT NULL;
 CREATE INDEX IF NOT EXISTS purchasing_category ON food_ingredients(category_id,active);`);
 // Seed once, never on every restart. Renamed/deleted categories, even an intentionally
 // empty catalogue, must remain the tenant's choice. Existing catalogues are left intact.
 db.exec('CREATE TABLE IF NOT EXISTS purchasing_catalogue_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
 if(!hasColumn(db,'purchasing_categories','tenant_id'))db.exec('ALTER TABLE purchasing_categories ADD COLUMN tenant_id TEXT');
 migrateCanonicalPurchasingCategories(db);
 // Preserve all historical tenant-created and legacy categories. Mark the old migration
 // complete without generating default categories, including when an older binary rolls back.
 if(!db.prepare("SELECT 1 FROM purchasing_catalogue_meta WHERE key='defaults_seeded'").get()){
  db.exec('BEGIN IMMEDIATE');try{
   db.prepare("INSERT INTO purchasing_catalogue_meta(key,value) VALUES('defaults_seeded','1')").run();db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 db.prepare("UPDATE food_ingredients SET last_updated=substr(updated_at,1,10) WHERE last_updated IS NULL").run();
}

function history(db,user,id,before,after,effective,source){
 if(before===after)return;
 db.prepare('INSERT INTO purchasing_price_history(id,item_id,previous_minor,new_minor,change_minor,change_percent,effective_date,recorded_at,actor_id,source) VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),id,before,after,after-before,before===0?null:Math.round((after-before)/before*10000)/100,effective,stamp(),user.id,source);
}
export function recordLegacyPriceChange(db,user,id,before,after){if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='purchasing_price_history'").get())history(db,user,id,before,after,stamp().slice(0,10),'legacy edit')}

const itemQuery=`SELECT i.*,s.name AS supplier,c.name AS category,c.recipe_eligible FROM food_ingredients i LEFT JOIN purchasing_suppliers s ON s.id=i.supplier_id LEFT JOIN purchasing_categories c ON c.id=i.category_id`;
function tenantCurrency(db){
 const table=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='restaurant_setup'").get();
 if(table){const row=db.prepare("SELECT profile_json FROM restaurant_setup WHERE id='primary'").get();if(row){try{const value=JSON.parse(row.profile_json).currency;if(/^[A-Z]{3}$/.test(value))return value}catch{}}}
 return process.env.V5_CURRENCY||'THB';
}
const getItem=(db,id)=>db.prepare(itemQuery+' WHERE i.id=?').get(id);
function dedicatedTenant(db,user){const configured=process.env.PLATFORM_TENANT_ID,tenant=configured||user.tenantId||null;if(configured&&user.tenantId!==configured)error(403,'This restaurant is unavailable.');for(const table of ['food_ingredients','purchasing_categories'])if(hasColumn(db,table,'tenant_id')){const foreign=tenant?db.prepare('SELECT 1 FROM '+table+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(tenant):db.prepare('SELECT 1 FROM '+table+' WHERE tenant_id IS NOT NULL LIMIT 1').get();if(foreign)error(403,'This purchasing catalogue requires exact restaurant scope.');}return tenant;}
function linkedHistory(db,id){return [['food_recipe_components','ingredient_id'],['recipe_cost_lines','item_id'],['food_modifier_ingredients','ingredient_id'],['stock_count_entries','item_id'],['stock_movements','item_id'],['stock_item_policies','item_id'],['stock_requisition_items','item_id'],['stock_purchase_lines','item_id'],['stock_schedule_items','item_id'],['stock_count_hints','item_id'],['purchasing_price_history','item_id']].some(([table,column])=>hasTable(db,table)&&hasColumn(db,table,column)&&db.prepare('SELECT 1 FROM '+table+' WHERE '+column+'=? LIMIT 1').get(id))||[['order_item_cost_snapshots','components_json'],['stock_audit','previous_json'],['stock_audit','next_json'],['stock_closing_purchase_declarations','entries_json'],['stock_closing_purchase_declarations','receipts_json'],['stock_variance_snapshots','calculation_json']].some(([table,column])=>hasTable(db,table)&&hasColumn(db,table,column)&&db.prepare('SELECT 1 FROM '+table+' WHERE instr(lower(CAST('+column+' AS TEXT)),lower(?))>0 LIMIT 1').get(id));}
function getAvailabilityItem(db,user,id){
 const hasTenant=db.prepare('PRAGMA table_info(food_ingredients)').all().some(column=>column.name==='tenant_id');
 if(!hasTenant)return getItem(db,id); // dedicated pre-tenant database
 const tenant=user.tenantId||process.env.PLATFORM_TENANT_ID;
 if(!tenant)error(403,'Restaurant identity required.');
 const ownsLegacy=process.env.PLATFORM_TENANT_ID===tenant;
 const condition=ownsLegacy?'(i.tenant_id=? OR i.tenant_id IS NULL)':'i.tenant_id=?';
 return db.prepare(itemQuery+' WHERE i.id=? AND '+condition).get(id,tenant);
}
const controlFields=['showOnRequisition','stockCountEligible','show_on_requisition','stock_count_eligible'];
const isControlOnly=b=>typeof b==='object'&&b!==null&&!Array.isArray(b)&&Object.keys(b).length>0&&Object.keys(b).every(k=>controlFields.includes(k));
function dedicatedCatalogueAllowed(db,user){
 try{dedicatedTenant(db,user);return true}catch(e){if(e.status===403)return false;throw e}
}
// Shared catalogues may expose only linked supplier/category data owned by the caller.
function getControlItem(db,user,id){
 const row=getAvailabilityItem(db,user,id);
 if(!row||dedicatedCatalogueAllowed(db,user))return row;
 const result={...row},tenant=user.tenantId,ownsLegacy=process.env.PLATFORM_TENANT_ID===tenant;
 const allowed=(value)=>value===tenant||(value==null&&ownsLegacy);
 if(row.supplier_id){
  let visible=true;
  if(hasColumn(db,'purchasing_suppliers','tenant_id')){
   const supplier=db.prepare('SELECT tenant_id FROM purchasing_suppliers WHERE id=?').get(row.supplier_id);
   visible=!!supplier&&allowed(supplier.tenant_id);
  }else if(!ownsLegacy){
   // Legacy supplier records have no owner. Do not return a supplier used by another tenant.
   const foreign=db.prepare('SELECT 1 FROM food_ingredients WHERE supplier_id=? AND (tenant_id IS NULL OR tenant_id<>?) LIMIT 1').get(row.supplier_id,tenant);
   visible=!foreign;
  }
  if(!visible){result.supplier=null;result.supplier_id=null;}
 }
 if(row.category_id&&hasColumn(db,'purchasing_categories','tenant_id')){
  const category=db.prepare('SELECT name,tenant_id FROM purchasing_categories WHERE id=?').get(row.category_id);
  // NULL-owned canonical categories are the global fixed category definitions.
  const globalDefault=category&&category.tenant_id==null&&fixedPurchasingCategories.includes(category.name);
  if(category&&!allowed(category.tenant_id)&&!globalDefault){result.category=null;result.recipe_eligible=null;result.category_id=null;}
 }
 return result;
}
const parseControlFlag=(value,fallback,field)=>{if(value===undefined)return fallback?1:0;if(![true,false,0,1].includes(value))error(400,'Choose a valid '+field+'.');return Number(!!value);};
const norm=value=>String(value??'').trim().toLocaleLowerCase();
function match(db,row){
 if(row.id){const found=getItem(db,String(row.id));if(!found)error(409,'An item selected for update no longer exists. Refresh the preview.');return found}
 const skuMatches=row.supplierId&&row.supplierSku?db.prepare('SELECT id FROM food_ingredients WHERE supplier_id=? AND supplier_sku=? COLLATE NOCASE').all(row.supplierId,row.supplierSku):[];
 if(skuMatches.length>1)error(409,'Several items share this supplier SKU. Choose the correct item.');
 const extMatches=row.externalId?db.prepare('SELECT i.id,i.supplier_id,i.supplier_sku,i.name,i.brand,s.name AS supplier_name FROM food_ingredients i LEFT JOIN purchasing_suppliers s ON s.id=i.supplier_id WHERE i.external_id=?').all(row.externalId).filter(x=>row.supplierId?x.supplier_id===row.supplierId:row.supplier?norm(x.supplier_name)===norm(row.supplier):!x.supplier_id):[];
 if(extMatches.length>1||skuMatches.length&&extMatches.length&&skuMatches[0].id!==extMatches[0].id)error(409,'Supplier SKU and source ID identify conflicting purchasing items. Choose the correct item.');
 if(skuMatches.length){const existing=getItem(db,skuMatches[0].id);if(row.externalId&&existing.external_id&&existing.external_id!==row.externalId)error(409,'This SKU belongs to another source item. Review the exact identity.');return existing;}
 if(extMatches.length){const hit=extMatches[0];if(norm(hit.name)!==norm(row.name)||norm(hit.brand)!==norm(row.brand)||row.supplierSku&&hit.supplier_sku&&norm(hit.supplier_sku)!==norm(row.supplierSku))error(409,'This previous item ID belongs to another product or supplier SKU. Choose the correct item.');return getItem(db,hit.id)}
 const options=db.prepare("SELECT id FROM food_ingredients WHERE name=? COLLATE NOCASE AND brand=? COLLATE NOCASE AND COALESCE(supplier_id,'')=?").all(row.name,row.brand||'',row.supplierId||'');
 if(options.length)error(409,'An existing item has this supplier, brand and name. Choose its exact ID rather than update by name.');
 return null;
}
function validate(db,input,existing=null){
 for(const key of ['supplierId','categoryId'])if(input[key]!=null&&input[key]!==''&&typeof input[key]!=='string')error(400,'Choose an exact supplier or category identifier.');
 const row={name:name(input.name,'item name'),brand:optional(input.brand,120),supplierId:input.supplierId||null,supplierSku:optional(input.supplierSku,120),supplierProductName:optional(input.supplierProductName,200),supplierUrl:optional(input.supplierUrl,500),currency:name(input.currency||tenantCurrency(db),'currency',3).toUpperCase(),categoryId:input.categoryId||null,packType:optional(input.packType,60),unitsPerPack:null,eachQuantity:null,eachUnit:null,packQuantity:positive(input.packQuantity,'pack quantity'),packUnit:input.packUnit,equivalenceKey:optional(input.equivalenceKey,120),active:input.active===false||input.active===0?0:1,showOnRequisition:parseControlFlag(input.showOnRequisition??input.show_on_requisition,existing?existing.show_on_requisition!==0:true,'show on requisition setting'),stockCountEligible:parseControlFlag(input.stockCountEligible??input.stock_count_eligible,existing?existing.stock_count_eligible!==0:true,'stock count eligible setting'),notes:optional(input.notes,5000),promotion:optional(input.promotion,1000),externalId:optional(input.externalId,120),sourceBaseUnit:optional(input.sourceBaseUnit,500),sourceUnitCost:optional(input.sourceUnitCost,120),lastUpdated:input.lastUpdated||stamp().slice(0,10)};
 if(!units[row.packUnit])error(400,'Choose a valid purchase measurement unit.');
 if(row.packUnit==='each'&&!Number.isSafeInteger(row.packQuantity))error(400,'Enter a whole number of units in the purchase pack.');
 if(input.unitsPerPack!==undefined)row.unitsPerPack=integer(input.unitsPerPack,'number of units per pack');else row.unitsPerPack=existing?.units_per_pack??(row.packUnit==='each'?row.packQuantity:1);
 if((input.eachQuantity===undefined)!==(input.eachUnit===undefined))error(400,'Enter both quantity and measurement for each unit.');
 if(input.eachQuantity===undefined){row.eachQuantity=existing?.each_quantity??1;row.eachUnit=existing?.each_unit??'each';}else{row.eachUnit=input.eachUnit;row.eachQuantity=positive(input.eachQuantity,'quantity per unit');}
 if(!units[row.eachUnit])error(400,'Choose a valid individual measurement unit.');
 if(row.eachUnit==='each'&&!Number.isSafeInteger(row.eachQuantity))error(400,'Enter a whole number of individual pieces.');
 if(row.packUnit!=='each'&&row.eachUnit!=='each'&&units[row.packUnit][0]!==units[row.eachUnit][0])error(400,'Individual and purchase measurements have different dimensions.');
 if(row.packUnit==='each'&&row.eachUnit==='each'&&row.eachQuantity!==1&&!(existing&&existing.pack_unit===row.packUnit&&existing.each_unit===row.eachUnit&&existing.each_quantity===row.eachQuantity))error(400,'For a counted pack, enter the pack count and one each per unit.');
 const factor=row.packQuantity*(row.packUnit==='each'&&row.eachUnit!=='each'?row.eachQuantity*units[row.eachUnit][1]:units[row.packUnit][1]);if(!Number.isFinite(factor)||factor<=0||factor>1e9)error(400,'The purchase pack conversion is outside the supported range.');
 if(!/^\d{4}-\d\d-\d\d$/.test(row.lastUpdated)||Number.isNaN(Date.parse(row.lastUpdated)))error(400,'Choose a valid last updated date.');
 if(!/^[A-Z]{3}$/.test(row.currency))error(400,'Choose a three-letter currency.');
 if(row.supplierUrl){try{const url=new URL(row.supplierUrl);if(!['http:','https:'].includes(url.protocol))throw Error()}catch{error(400,'Enter a valid supplier product URL.')}}
 if(row.supplierId&&!db.prepare('SELECT id FROM purchasing_suppliers WHERE id=?').get(row.supplierId))error(400,'Choose an existing supplier.');
 if(!row.categoryId)error(400,'Choose one of the five purchasing categories.');
 if(row.categoryId){const category=db.prepare('SELECT id,name,active FROM purchasing_categories WHERE id=? AND (active=1 OR id=?)').get(row.categoryId,existing?.category_id??'');if(!category||!fixedPurchasingCategories.includes(category.name))error(400,'Choose one of the five active purchasing categories.');}
 const base=units[row.packUnit==='each'&&row.eachUnit!=='each'?row.eachUnit:row.packUnit][0];if(existing&&existing.base_unit!==base&&linkedHistory(db,existing.id))error(409,'This item has recipe, stock or price history. Choose a distinct unit identity rather than change its measurement type.');
 const purchaseCostMinor=input.purchaseCostMinor!==undefined?amount(input.purchaseCostMinor,'purchase cost'):money(input.purchaseCost,'purchase cost');
 return {...row,baseUnit:base,purchaseCostMinor};
}
const fieldNames=['name','brand','supplierId','supplierSku','supplierProductName','supplierUrl','currency','categoryId','packType','unitsPerPack','eachQuantity','eachUnit','packQuantity','packUnit','baseUnit','purchaseCostMinor','equivalenceKey','active','showOnRequisition','stockCountEligible','notes','promotion','externalId','sourceBaseUnit','sourceUnitCost','lastUpdated'];
const dbNames=['name','brand','supplier_id','supplier_sku','supplier_product_name','supplier_url','currency','category_id','pack_type','units_per_pack','each_quantity','each_unit','pack_quantity','pack_unit','base_unit','pack_cost_minor','equivalence_key','active','show_on_requisition','stock_count_eligible','notes','promotion','external_id','source_base_unit','source_unit_cost','last_updated'];
function save(db,user,input,source='manual edit',existing=null){
 const row=validate(db,input,existing),id=existing?.id||randomUUID(),now=stamp();
 if(existing){
  db.prepare(`UPDATE food_ingredients SET ${dbNames.map(x=>x+'=?').join(',')},updated_at=? WHERE id=?`).run(...fieldNames.map(x=>row[x]),now,id);
  history(db,user,id,existing.pack_cost_minor,row.purchaseCostMinor,row.lastUpdated,source);
 }else{const scoped=hasColumn(db,'food_ingredients','tenant_id')&&(process.env.PLATFORM_TENANT_ID||user.tenantId);const names=['id',...dbNames,'updated_at',...(scoped?['tenant_id']:[])],values=[id,...fieldNames.map(x=>row[x]),now,...(scoped?[scoped]:[])];db.prepare('INSERT INTO food_ingredients('+names.join(',')+') VALUES('+names.map(()=>'?').join(',')+')').run(...values);}
 audit(db,user,'purchasing_item',id,existing?'updated':'created');return getItem(db,id);
}
function atomicSave(db,user,input,existing=null){db.exec('BEGIN IMMEDIATE');try{const item=save(db,user,input,'manual edit',existing);db.exec('COMMIT');return item}catch(e){db.exec('ROLLBACK');throw e}}
const csvCell=value=>'"'+String(value??'').replaceAll('"','""')+'"';
const exportFields=['id','name','brand','supplier','supplier_sku','supplier_product_name','supplier_url','pack_cost_minor','currency','pack_type','units_per_pack','each_quantity','each_unit','pack_quantity','pack_unit','base_unit','category','last_updated','active','notes','promotion','external_id','equivalence_key','source_base_unit','source_unit_cost'];
export function handlePurchasing(url,method,res,db,user,body){
 const path=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');if(!path.startsWith('/purchasing'))return false;
 try{
  if(user.permissions?!user.permissions.has('operations.purchasing'):user.role!=='Owner')error(403,'Purchasing access is required.');
  const p=path.slice('/purchasing'.length).split('/').filter(Boolean),b=body||{};
  // Only exact Form 2 control updates support shared catalogues. Every other operation
  // retains the dedicated-catalogue restriction.
  const sharedControlUpdate=method==='PATCH'&&p.length===2&&p[0]==='items'&&isControlOnly(b)&&hasColumn(db,'food_ingredients','tenant_id');
  let tenant;
  if(sharedControlUpdate){
   const configured=process.env.PLATFORM_TENANT_ID;
   if(configured&&user.tenantId!==configured)error(403,'This restaurant is unavailable.');
   tenant=user.tenantId||null;
   if(!tenant)error(403,'Restaurant identity required.');
  }else tenant=dedicatedTenant(db,user);
  if(p[0]==='authority'&&p.length===1){if(method!=='GET')error(405,'Purchasing authority is read only.');send(res,200,purchasingAuthorityReference(user,url.searchParams.get('includeInactive')==='1'));return true}
  if(p[0]==='config'&&method==='GET'){send(res,200,{currency:tenantCurrency(db),canManageCategories:user.role==='Owner'});return true}
  if(p[0]==='categories'||p[0]==='suppliers'){
   const categories=p[0]==='categories',table=categories?'purchasing_categories':'purchasing_suppliers';
   if(method==='GET'){send(res,200,{[p[0]]:db.prepare(`SELECT * FROM ${table} ORDER BY name COLLATE NOCASE`).all()});return true}
   if(categories&&user.role!=='Owner')error(403,'Owner access is required to manage purchasing categories.');
   if(categories&&['POST','PATCH','DELETE'].includes(method))error(409,'The five purchasing categories are fixed. Reassign items within those groups.');
   if(categories&&method==='DELETE'&&p[1]&&p.length===2){
    db.exec('BEGIN IMMEDIATE');try{
     if(!db.prepare('SELECT id FROM purchasing_categories WHERE id=?').get(p[1]))error(404,'Record not found.');
     if(db.prepare('SELECT 1 FROM food_ingredients WHERE category_id=? LIMIT 1').get(p[1]))error(409,'Reassign all purchasing items in this category before deleting it.');
     db.prepare('DELETE FROM purchasing_categories WHERE id=?').run(p[1]);audit(db,user,'categories',p[1],'deleted');db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    send(res,200,{ok:true});return true;
   }
   if(!['POST','PATCH'].includes(method))error(405,'This action is unavailable.');
   const value=name(b.name,categories?'category name':'supplier name');let id=p[1]||randomUUID();
   const before=method==='PATCH'?db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id):null;
   if(method==='PATCH'&&!before)error(404,'Record not found.');
   const activeInput=categories?b.active??before?.active:b.active;
   const active=activeInput===false||activeInput===0?0:1;
   if(categories){
    const eligibleInput=b.recipeEligible??before?.recipe_eligible;
    const eligible=eligibleInput===false||eligibleInput===0?0:1;
    if(method==='POST')db.prepare('INSERT INTO purchasing_categories(id,name,active,recipe_eligible,tenant_id) VALUES(?,?,?,?,?)').run(id,value,active,eligible,tenant);
    else db.prepare('UPDATE purchasing_categories SET name=?,active=?,recipe_eligible=? WHERE id=?').run(value,active,eligible,id);
   }else{
    const details=[value,optional(b.contactName??before?.contact_name,120),optional(b.email??before?.email,200),optional(b.phone??before?.phone,80),optional(b.website??before?.website,500),active];
    if(details[2]&&!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(details[2]))error(400,'Enter a valid supplier email.');
    if(details[4]){try{const url=new URL(details[4]);if(!['http:','https:'].includes(url.protocol))throw Error()}catch{error(400,'Enter a valid supplier website URL.')}}
    if(method==='POST')db.prepare('INSERT INTO purchasing_suppliers(id,name,contact_name,email,phone,website,active) VALUES(?,?,?,?,?,?,?)').run(id,...details);
    else db.prepare('UPDATE purchasing_suppliers SET name=?,contact_name=?,email=?,phone=?,website=?,active=? WHERE id=?').run(...details,id);
   }
   audit(db,user,p[0],id,method==='POST'?'created':'updated');send(res,200,{record:db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id)});return true;
  }
  if(p[0]==='export'&&method==='GET'){
   const ids=url.searchParams.get('ids')?.split(',').filter(Boolean)||null;
   if(ids?.length>5000)error(400,'Select fewer items for export.');
   const all=db.prepare(itemQuery+' ORDER BY i.name COLLATE NOCASE').all().filter(r=>!ids||ids.includes(r.id));
   const csv=[exportFields.map(csvCell).join(','),...all.map(r=>exportFields.map(f=>csvCell(r[f])).join(','))].join('\r\n')+'\r\n';
   res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="purchasing.csv"','Cache-Control':'no-store'});res.end('\uFEFF'+csv);return true;
  }
  if(p[0]==='price-update'&&method==='POST'){
   if(!Array.isArray(b.records)||!b.records.length||b.records.length>500)error(400,'Choose 1 to 500 supplier prices.');
   const commit=b.confirm===true;if(commit)db.exec('BEGIN IMMEDIATE');
   try{
    const seen=new Set(),proposals=b.records.map((r,index)=>{
     const supplier=r.supplierId?db.prepare('SELECT id,name FROM purchasing_suppliers WHERE id=?').get(r.supplierId):db.prepare('SELECT id,name FROM purchasing_suppliers WHERE name=? COLLATE NOCASE').get(r.supplier||'');
     if(!supplier||r.supplier&&norm(r.supplier)!==norm(supplier.name))error(400,'Row '+(index+1)+': choose a known supplier.');
     const sku=name(r.supplierSku,'supplier SKU'),matches=db.prepare('SELECT id FROM food_ingredients WHERE supplier_id=? AND supplier_sku=? COLLATE NOCASE').all(supplier.id,sku);
     if(matches.length!==1)error(409,'Row '+(index+1)+': exactly one purchasing item must match this supplier and SKU.');
     const id=matches[0].id;if(seen.has(id))error(409,'The same supplier SKU appears twice in the upload.');seen.add(id);
     const item=getItem(db,id),newCost=r.purchaseCostMinor!==undefined?amount(r.purchaseCostMinor,'purchase cost'):money(r.purchaseCost);
     const effective=r.lastUpdated||stamp().slice(0,10);if(!/^\d{4}-\d\d-\d\d$/.test(effective)||Number.isNaN(Date.parse(effective)))error(400,'Row '+(index+1)+': choose a valid effective date.');
     return {id,name:item.name,supplierId:supplier.id,supplierSku:sku,previousCostMinor:item.pack_cost_minor,newCostMinor:newCost,updatedAt:item.updated_at,effective,currentVersion:previewHash(item)};
    });
    const expected=proposals.map(({id,updatedAt})=>({id,updatedAt})),previewVersion=previewHash({tenant,kind:'price-update',proposals});
    if(!commit){send(res,200,{proposals,previewVersion,summary:{create:0,update:proposals.length,newSuppliers:[],newCategories:[]}});return true}
    if(b.expectedPreviewVersion!==previewVersion||JSON.stringify(b.expected)!==JSON.stringify(expected))error(409,'Prices or reviewed values changed since preview. Review the update again.');
    for(const row of proposals){db.prepare('UPDATE food_ingredients SET pack_cost_minor=?,last_updated=?,updated_at=? WHERE id=?').run(row.newCostMinor,row.effective,stamp(),row.id);history(db,user,row.id,row.previousCostMinor,row.newCostMinor,row.effective,'supplier price update');audit(db,user,'purchasing_item',row.id,'supplier_price_updated')}
    db.exec('COMMIT');send(res,200,{ok:true,created:0,updated:proposals.length,atomic:true});return true;
   }catch(e){if(commit)db.exec('ROLLBACK');throw e}
  }
  if(p[0]==='import'&&method==='POST'){
   if(!Array.isArray(b.records)||!b.records.length||b.records.length>500)error(400,'Choose 1 to 500 purchasing rows.');
   const commit=b.confirm===true;if(commit)db.exec('BEGIN IMMEDIATE');
   try{
    const proposals=[],seen=new Set(),newSuppliers=new Map(),newCategories=new Map();
    for(const [index,r] of b.records.entries()){
     if(!r||typeof r!=='object'||Array.isArray(r))error(400,'Choose a valid purchasing row.');
     const supplierLabel=r.supplier==null||r.supplier===''?null:name(r.supplier,'supplier name');
     const supplier=r.supplierId?db.prepare('SELECT id,name FROM purchasing_suppliers WHERE id=?').get(r.supplierId):supplierLabel?db.prepare('SELECT id,name FROM purchasing_suppliers WHERE name=? COLLATE NOCASE').get(supplierLabel):null;
     if(r.supplierId&&!supplier||supplier&&supplierLabel&&norm(supplier.name)!==norm(supplierLabel))error(409,'The selected supplier does not match the upload label.');
     if(supplierLabel&&!supplier){const prior=newSuppliers.get(norm(supplierLabel));if(prior&&prior!==supplierLabel)error(409,'Supplier labels conflict in the upload. Choose an exact name.');newSuppliers.set(norm(supplierLabel),supplierLabel);}
     const rawCategoryLabel=r.category==null||r.category===''?null:name(r.category,'category name');
     const categoryLabel=rawCategoryLabel?canonicalPurchasingCategoryName(rawCategoryLabel):null;
     if(rawCategoryLabel&&!categoryLabel)error(400,'Choose Fresh Food, Frozen Food, Kitchen Supplies, Packaging or Shelf Items.');
     const category=r.categoryId?db.prepare('SELECT id,name,active,recipe_eligible,tenant_id FROM purchasing_categories WHERE id=?').get(r.categoryId):categoryLabel?db.prepare('SELECT id,name,active,recipe_eligible,tenant_id FROM purchasing_categories WHERE name=? COLLATE NOCASE').get(categoryLabel):null;
     if(r.categoryId&&!category||category&&categoryLabel&&norm(category.name)!==norm(categoryLabel))error(409,'The selected category does not match the uploaded label.');
     if(categoryLabel&&!category){const prior=newCategories.get(norm(categoryLabel));if(prior&&prior!==categoryLabel)error(409,'Category labels conflict in the upload. Choose an exact label.');newCategories.set(norm(categoryLabel),categoryLabel);}
     const prepared={...r,supplier:supplierLabel??undefined,supplierId:supplier?.id||null,category:categoryLabel??undefined,categoryId:category?.id||null};
     const existing=match(db,prepared);if(!categoryLabel&&!r.categoryId&&existing)prepared.categoryId=existing.category_id??null;
     if(!prepared.categoryId&&!existing)error(400,'Choose one of the five purchasing categories for every new item.');
     const row=validate(db,prepared,existing);
     const key=existing?.id||norm((row.supplierId||supplierLabel)+'|'+row.supplierSku+'|'+row.name+'|'+row.brand);
     if(seen.has(key))error(409,'The upload contains the same item more than once. Review row '+(index+1)+'.');seen.add(key);
     proposals.push({index,action:existing?'update':'create',id:existing?.id||null,name:row.name,previousCostMinor:existing?.pack_cost_minor??null,newCostMinor:row.purchaseCostMinor,updatedAt:existing?.updated_at||null,currentVersion:existing?previewHash(existing):null,category:{uploadedLabel:categoryLabel,categoryId:prepared.categoryId,action:categoryLabel&&!category?'create':prepared.categoryId?'use':'unassigned',existing:category??null},terms:row,prepared});
    }
    const summary={create:proposals.filter(p=>p.action==='create').length,update:proposals.filter(p=>p.action==='update').length,newSuppliers:[...newSuppliers.values()],newCategories:[...newCategories.values()]},previewVersion=previewHash({tenant,kind:'import',proposals,summary});
    if(!commit){send(res,200,{proposals,summary,previewVersion});return true}
    if(b.expectedPreviewVersion!==previewVersion||!Array.isArray(b.expected)||JSON.stringify(b.expected)!==JSON.stringify(proposals.map(({action,id,updatedAt})=>({action,id,updatedAt}))))error(409,'The purchasing list, supplier/category labels or exact pack terms changed since preview. Review the upload again.');
    for(const supplier of newSuppliers.values()){const id=randomUUID();db.prepare('INSERT INTO purchasing_suppliers(id,name) VALUES(?,?)').run(id,supplier);audit(db,user,'suppliers',id,'created_by_import')}
    for(const category of newCategories.values()){const id=randomUUID();db.prepare('INSERT INTO purchasing_categories(id,name,tenant_id) VALUES(?,?,?)').run(id,category,tenant);audit(db,user,'categories',id,'created_by_import')}
    for(const proposal of proposals){const r={...proposal.prepared};
     if(!r.supplierId&&r.supplier)r.supplierId=db.prepare('SELECT id FROM purchasing_suppliers WHERE name=? COLLATE NOCASE').get(r.supplier).id;
     if(!r.categoryId&&r.category)r.categoryId=db.prepare('SELECT id FROM purchasing_categories WHERE name=? COLLATE NOCASE').get(r.category).id;
     save(db,user,r,'CSV or XLSX import',proposal.id?getItem(db,proposal.id):null);
    }
    db.exec('COMMIT');send(res,200,{ok:true,created:summary.create,updated:summary.update,atomic:true});return true;
   }catch(e){if(commit)db.exec('ROLLBACK');throw e}
  }
  if(p[0]==='items'&&p.length===1&&method==='GET'){
   const items=db.prepare(itemQuery+' ORDER BY i.name COLLATE NOCASE').all();send(res,200,{items:localizedStockItems(db,user,items)});return true;
  }
  if(p[0]==='items'&&p[1]&&p[2]==='history'&&method==='GET'){
   if(!getItem(db,p[1]))error(404,'Item not found.');send(res,200,{history:db.prepare('SELECT * FROM purchasing_price_history WHERE item_id=? ORDER BY recorded_at DESC').all(p[1])});return true;
  }
  if(p[0]==='items'&&method==='POST'&&!p[1]){const item=atomicSave(db,user,b);send(res,201,{item});return true}
  if(p[0]==='items'&&p[1]){
   // Availability is a catalogue flag, not a price or recipe edit. Permit exact status-only
   // updates even when a legacy item has a retired category or other obsolete metadata.
   // Resolve ownership inside the write lock; NULL legacy rows belong only to this process's tenant.
   if(method==='PATCH'&&Object.keys(b).length===1&&Object.hasOwn(b,'active')){
    if(![true,false,0,1].includes(b.active))error(400,'Choose a valid active status.');
    const active=Number(!!b.active);let item;db.exec('BEGIN IMMEDIATE');try{
     const existing=getAvailabilityItem(db,user,p[1]);if(!existing)error(404,'Item not found.');
     if(active!==existing.active){db.prepare('UPDATE food_ingredients SET active=?,updated_at=? WHERE id=?').run(active,stamp(),existing.id);audit(db,user,'purchasing_item',existing.id,active?'activated':'deactivated')}
     item=getAvailabilityItem(db,user,existing.id);db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    send(res,200,{item});return true;
   }
   if(method==='PATCH'&&Object.keys(b).length>0&&Object.keys(b).every(k=>controlFields.includes(k))){
    const reqInput=Object.hasOwn(b,'showOnRequisition')?b.showOnRequisition:b.show_on_requisition;
    const countInput=Object.hasOwn(b,'stockCountEligible')?b.stockCountEligible:b.stock_count_eligible;
    if(reqInput!==undefined&&![true,false,0,1].includes(reqInput))error(400,'Choose a valid show on requisition setting.');
    if(countInput!==undefined&&![true,false,0,1].includes(countInput))error(400,'Choose a valid stock count eligible setting.');
    let item;db.exec('BEGIN IMMEDIATE');try{
     const existing=getControlItem(db,user,p[1]);if(!existing)error(404,'Item not found.');
     const nextReq=reqInput===undefined?existing.show_on_requisition:Number(!!reqInput);
     const nextCount=countInput===undefined?existing.stock_count_eligible:Number(!!countInput);
     if(nextReq!==existing.show_on_requisition||nextCount!==existing.stock_count_eligible){
      const changed=hasColumn(db,'food_ingredients','tenant_id')
        ?db.prepare('UPDATE food_ingredients SET show_on_requisition=?,stock_count_eligible=?,updated_at=? WHERE id=? AND tenant_id IS ?').run(nextReq,nextCount,stamp(),existing.id,existing.tenant_id)
        :db.prepare('UPDATE food_ingredients SET show_on_requisition=?,stock_count_eligible=?,updated_at=? WHERE id=?').run(nextReq,nextCount,stamp(),existing.id);
      if(Number(changed.changes)!==1)error(404,'Item not found.');
      audit(db,user,'purchasing_item',existing.id,'controls_updated');
     }
     item=getControlItem(db,user,existing.id);db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    send(res,200,{item});return true;
   }
   const existing=getItem(db,p[1]);if(!existing)error(404,'Item not found.');
   if(method==='PATCH'){
    const merged={...existing,name:b.name??existing.name,brand:b.brand??existing.brand,supplierId:Object.hasOwn(b,'supplierId')?b.supplierId:existing.supplier_id,supplierSku:b.supplierSku??existing.supplier_sku,supplierProductName:b.supplierProductName??existing.supplier_product_name,supplierUrl:b.supplierUrl??existing.supplier_url,currency:b.currency??existing.currency,categoryId:Object.hasOwn(b,'categoryId')?b.categoryId:existing.category_id,packType:b.packType??existing.pack_type,unitsPerPack:Object.hasOwn(b,'unitsPerPack')?b.unitsPerPack:existing.units_per_pack,eachQuantity:Object.hasOwn(b,'eachQuantity')?b.eachQuantity:existing.each_quantity,eachUnit:Object.hasOwn(b,'eachUnit')?b.eachUnit:existing.each_unit,packQuantity:Object.hasOwn(b,'packQuantity')?b.packQuantity:existing.pack_quantity,packUnit:Object.hasOwn(b,'packUnit')?b.packUnit:existing.pack_unit,purchaseCostMinor:b.purchaseCostMinor!==undefined?b.purchaseCostMinor:b.purchaseCost!==undefined?undefined:existing.pack_cost_minor,purchaseCost:b.purchaseCost,lastUpdated:b.lastUpdated??existing.last_updated,notes:b.notes??existing.notes,promotion:b.promotion??existing.promotion,externalId:b.externalId??existing.external_id,sourceBaseUnit:b.sourceBaseUnit??existing.source_base_unit,sourceUnitCost:b.sourceUnitCost??existing.source_unit_cost,equivalenceKey:b.equivalenceKey??existing.equivalence_key,active:b.active??existing.active,showOnRequisition:Object.hasOwn(b,'showOnRequisition')?b.showOnRequisition:(Object.hasOwn(b,'show_on_requisition')?b.show_on_requisition:existing.show_on_requisition),stockCountEligible:Object.hasOwn(b,'stockCountEligible')?b.stockCountEligible:(Object.hasOwn(b,'stock_count_eligible')?b.stock_count_eligible:existing.stock_count_eligible)};
    const item=atomicSave(db,user,merged,existing);send(res,200,{item});return true;
   }
   if(method==='DELETE'){
    if(user.role!=='Owner')error(403,'Owner access is required to delete an unused purchasing item.');
    db.exec('BEGIN IMMEDIATE');try{
     if(linkedHistory(db,p[1]))error(409,'This item has recipe, stock or price history. Deactivate it instead.');
     db.prepare('DELETE FROM food_ingredients WHERE id=?').run(p[1]);audit(db,user,'purchasing_item',p[1],'deleted');db.exec('COMMIT')
    }catch(e){db.exec('ROLLBACK');throw e}send(res,200,{ok:true});return true;
   }
  }
  error(405,'This action is unavailable.');
 }catch(e){const conflict=e.code?.startsWith('SQLITE_CONSTRAINT')||/\b(?:UNIQUE|FOREIGN KEY|CHECK) constraint failed\b/i.test(e.message);send(res,e.status|| (conflict?409:500),{message:e.status?e.message:conflict?'An item with these details already exists.':'Purchasing could not be saved.'});return true}
}
