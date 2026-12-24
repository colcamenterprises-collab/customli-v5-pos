import {languageOptions} from './locale-catalog.mjs';
const supported=new Set(languageOptions.map(x=>x.code));
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const fallback=()=>({defaultLocale:'en',enabledLocales:[...supported],revision:0});
export function migrateLanguagePolicy(db){
 db.exec(`CREATE TABLE IF NOT EXISTS tenant_language_policy(
 tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, default_locale TEXT NOT NULL,
 enabled_locales TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), updated_by TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,location_id))`);
}
function scope(user,env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 if(!tenantId||!locationId||user?.tenantId!==tenantId)return null;
 if(user.device){
  if(user.device.tenantId!==tenantId||user.device.locationId!==locationId)return null;
 }else if(user.intelligenceLocationVerified!==true&&user.onboardingLocationId!==locationId)return null;
 return {tenantId,locationId};
}
function normalize(value){
 if(!value||typeof value!=='object'||Array.isArray(value))fail(400,'Choose valid language settings.');
 if(typeof value.defaultLocale!=='string'||!supported.has(value.defaultLocale)||!Array.isArray(value.enabledLocales)||
  value.enabledLocales.length<1||value.enabledLocales.length>supported.size||
  !value.enabledLocales.every(x=>typeof x==='string'&&supported.has(x))||
  new Set(value.enabledLocales).size!==value.enabledLocales.length||!value.enabledLocales.includes('en')||
  !value.enabledLocales.includes(value.defaultLocale)||!Number.isSafeInteger(value.revision)||value.revision<0)
  fail(400,'Choose supported languages, keep English as fallback, and choose an enabled default language.');
 return {defaultLocale:value.defaultLocale,enabledLocales:[...supported].filter(x=>value.enabledLocales.includes(x)),revision:value.revision};
}
function read(db,ids){
 const row=db.prepare('SELECT default_locale,enabled_locales,revision FROM tenant_language_policy WHERE tenant_id=? AND location_id=?').get(ids.tenantId,ids.locationId);
 if(!row)return fallback();
 try{return normalize({defaultLocale:row.default_locale,enabledLocales:JSON.parse(row.enabled_locales),revision:row.revision})}catch{return {...fallback(),revision:row.revision}}
}
export function languagePolicyForUser(db,user,env=process.env){
 const ids=scope(user,env);
 // Older identity versions may not provide verified location membership. In
 // that case only the generic bundled fallback is returned, not tenant data.
 return ids?{...read(db,ids),canManage:user.role==='Owner'&&!user.device&&user.onboardingLocationId===ids.locationId}:{...fallback(),canManage:false};
}
export function readDisplayLanguagePolicy(db,user,env=process.env){
 const ids=scope(user,env);if(!ids||user.device?.mode!=='CDS')fail(403,'Verified customer display access is required.');
 return {...ids,languagePolicy:{...read(db,ids),canManage:false}};
}
export function saveLanguagePolicy(db,user,body,env=process.env){
 const ids=scope(user,env);
 if(!ids||user.role!=='Owner'||user.device||user.onboardingLocationId!==ids.locationId)fail(403,'Verified restaurant owner access is required.');
 if(!body||Object.keys(body).some(x=>!['defaultLocale','enabledLocales','revision'].includes(x)))fail(400,'Unsupported language settings.');
 const next=normalize(body);
 db.exec('BEGIN IMMEDIATE');
 try{
  if(read(db,ids).revision!==next.revision)fail(409,'Language settings changed. Refresh and try again.');
  const revision=next.revision+1;
  if(!Number.isSafeInteger(revision))fail(409,'Language settings require review.');
  db.prepare(`INSERT INTO tenant_language_policy(tenant_id,location_id,default_locale,enabled_locales,revision,updated_by,updated_at)
  VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET default_locale=excluded.default_locale,enabled_locales=excluded.enabled_locales,revision=excluded.revision,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
   .run(ids.tenantId,ids.locationId,next.defaultLocale,JSON.stringify(next.enabledLocales),revision,user.id,new Date().toISOString());
  db.exec('COMMIT');
  return {...next,revision,canManage:true};
 }catch(e){db.exec('ROLLBACK');throw e}
}
