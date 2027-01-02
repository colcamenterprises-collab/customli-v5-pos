import {languageOptions} from './locale-catalog.mjs';
import {languagePolicyForUser} from './language-policy.mjs';
const kinds=Object.freeze({product:'products',category:'categories',group:'modifier_groups',option:'modifier_options',ingredient:'food_ingredients'});
const locales=new Set(languageOptions.filter(x=>x.code!=='en').map(x=>x.code));
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
export function migrateMenuTranslations(db){
 db.exec(`CREATE TABLE IF NOT EXISTS menu_translations(
 tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, kind TEXT NOT NULL, entity_id TEXT NOT NULL,
 locale TEXT NOT NULL, source_name TEXT NOT NULL, translated_name TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 updated_by TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,location_id,kind,entity_id,locale))`);
}
function scoped(db,user,env,edit=false){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 const policy=languagePolicyForUser(db,user,env);
 if(!tenantId||!locationId||user?.tenantId!==tenantId||
  (user.device?user.device.mode!=='POS'||user.device.tenantId!==tenantId||user.device.locationId!==locationId:
   user.intelligenceLocationVerified!==true&&user.onboardingLocationId!==locationId)||
  (edit&&!policy.canManage))fail(403,'Verified menu access is required.');
 return {tenantId,locationId,policy};
}
const hasTable=(db,table)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
function ingredientScope(db,tenantId){
 if(!hasTable(db,'food_ingredients'))return {sql:'0=1',args:[]};
 const columns=db.prepare('PRAGMA table_info(food_ingredients)').all().map(c=>c.name);
 return columns.includes('tenant_id')?{sql:'(tenant_id=? OR tenant_id IS NULL)',args:[tenantId]}:{sql:'1=1',args:[]};
}
function source(db,kind,id,tenantId){
 if(!Object.hasOwn(kinds,kind)||!hasTable(db,kinds[kind]))return null;
 const scope=kind==='ingredient'?ingredientScope(db,tenantId):{sql:'1=1',args:[]};
 return db.prepare(`SELECT id,name FROM ${kinds[kind]} WHERE id=? AND active=1 AND ${scope.sql}`).get(id,...scope.args);
}
export function readMenuTranslations(db,user,env=process.env,editor=false){
 const {tenantId,locationId,policy}=scoped(db,user,env,editor);
 const saved=db.prepare('SELECT kind,entity_id AS id,locale,source_name AS sourceName,translated_name AS label,revision FROM menu_translations WHERE tenant_id=? AND location_id=?').all(tenantId,locationId);
 const translations=saved.filter(x=>policy.enabledLocales.includes(x.locale)&&x.label&&source(db,x.kind,x.id,tenantId)?.name===x.sourceName);
 // POS checkout must never receive purchasing catalogue names.
 if(!editor)return {translations:translations.filter(x=>x.kind!=='ingredient')};
 const entities=Object.entries(kinds).flatMap(([kind,table])=>{if(!hasTable(db,table))return [];
 const scope=kind==='ingredient'?ingredientScope(db,tenantId):{sql:'1=1',args:[]};
 const rows=db.prepare(`SELECT id,name FROM ${table} WHERE active=1 AND ${scope.sql} ORDER BY name,id LIMIT 5001`).all(...scope.args);if(rows.length>5000)fail(409,'Menu translation catalogue is too large to edit in this view.');return rows.map(x=>({...x,kind}));});
 return {translations,entities,edits:saved.map(x=>({...x,stale:source(db,x.kind,x.id,tenantId)?.name!==x.sourceName})),locales:policy.enabledLocales.filter(x=>locales.has(x))};
}
export function saveMenuTranslation(db,user,b,env=process.env){
 const {tenantId,locationId,policy}=scoped(db,user,env,true);
 if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(x=>!['kind','id','locale','sourceName','label','revision'].includes(x))||
  !Object.hasOwn(kinds,b.kind)||typeof b.id!=='string'||!b.id||b.id.length>200||
  !locales.has(b.locale)||!policy.enabledLocales.includes(b.locale)||
  typeof b.sourceName!=='string'||b.sourceName.length>500||typeof b.label!=='string'||b.label.length>160||
  /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(b.label)||!Number.isSafeInteger(b.revision)||b.revision<0)
  fail(400,'Enter valid menu translation details.');
 const label=b.label.trim();
 db.exec('BEGIN IMMEDIATE');
 try{
  const entity=source(db,b.kind,b.id,tenantId);if(!entity)fail(404,'Menu item is unavailable.');
  if(entity.name!==b.sourceName)fail(409,'Original name changed. Refresh and review the translation.');
  const args=[tenantId,locationId,b.kind,b.id,b.locale];
  const prior=db.prepare('SELECT revision FROM menu_translations WHERE tenant_id=? AND location_id=? AND kind=? AND entity_id=? AND locale=?').get(...args);
  if((prior?.revision||0)!==b.revision||b.revision>=Number.MAX_SAFE_INTEGER)fail(409,'Translation changed. Refresh and try again.');
  const revision=b.revision+1;
  db.prepare(`INSERT INTO menu_translations(tenant_id,location_id,kind,entity_id,locale,source_name,translated_name,revision,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id,kind,entity_id,locale)
   DO UPDATE SET source_name=excluded.source_name,translated_name=excluded.translated_name,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
   .run(...args,entity.name,label,revision,user.id,new Date().toISOString());
  db.exec('COMMIT');return {kind:b.kind,id:b.id,locale:b.locale,sourceName:entity.name,label,revision};
 }catch(e){db.exec('ROLLBACK');throw e}
}

export function localizedStockItems(db,user,rows,env=process.env){
 if(!Array.isArray(rows))return rows;
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 if(!tenantId||!locationId||user?.tenantId!==tenantId||user.device||
  (user.intelligenceLocationVerified!==true&&user.onboardingLocationId!==locationId)||!hasTable(db,'menu_translations')||!hasTable(db,'tenant_language_policy'))return rows;
 const policy=languagePolicyForUser(db,user,env);
 const lookup=db.prepare("SELECT locale,translated_name AS label FROM menu_translations WHERE tenant_id=? AND location_id=? AND kind='ingredient' AND entity_id=? AND source_name=? AND translated_name<>''");
 return rows.map(row=>{
  // Snapshot/current row has to match the current owned source; never rename the snapshot.
  if(!row||source(db,'ingredient',row.id,tenantId)?.name!==row.name)return row;
  const labels=Object.fromEntries(lookup.all(tenantId,locationId,row.id,row.name).filter(r=>r.locale!=='en'&&policy.enabledLocales.includes(r.locale)).map(r=>[r.locale,r.label]));
  return Object.keys(labels).length?{...row,localizedNames:labels}:row;
 });
}
