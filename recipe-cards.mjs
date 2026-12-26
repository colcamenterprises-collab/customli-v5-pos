import {readFileSync,existsSync} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const text=v=>typeof v==='string'&&v.trim()?v.trim():null;
const fields=['preparationInstructions','cookingInstructions','equipment','prepMinutes','cookMinutes','cookTemperature','assembly','allergens','holding','storage','notes','servingQuantity','servingUnit'];
const numeric=new Set(['prepMinutes','cookMinutes']);
const imageFile=v=>/^\/v5(?:-test)?\/api\/images\/([a-f0-9-]{36}\.(?:jpg|png|webp))$/i.exec(v||'')?.[1]||null;
const idOk=id=>/^[a-f0-9-]{36}$/i.test(id||'');
const blank=()=>Object.fromEntries(fields.map(k=>[k,null]));
const object=v=>v&&typeof v==='object'&&!Array.isArray(v);
function scope(user){
 const tenant=process.env.PLATFORM_TENANT_ID,location=process.env.PLATFORM_LOCATION_ID;
 // Location must be verified from introspected account identity, not a request header.
 if(!tenant||!location||user.tenantId!==tenant||!['Owner','Manager','Cashier','Staff'].includes(user.role)||!user.printLocationVerified||user.device&& (user.device.mode!=='POS'||user.device.locationId!==location||user.device.tenantId!==tenant))fail(403,'Recipe cards require authenticated staff access assigned to this location.');
 if(user.role!=='Owner'&&!(user.permissions instanceof Set))fail(403,'Recipe cards require assigned staff access.');
 return {tenant,location};
}
export function migrateRecipeCards(db){
 // Older, unreviewed metadata is not read by the staff projection.
 db.exec(`CREATE TABLE IF NOT EXISTS recipe_card_publications(
 recipe_id TEXT NOT NULL REFERENCES food_recipes(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 draft_json TEXT NOT NULL,revision INTEGER NOT NULL,published_json TEXT,published_revision INTEGER,
 published_at TEXT,published_by TEXT,updated_by TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(recipe_id,tenant_id,location_id));`);
}
function legacyScope(db,s,dataDir){
 // Operator must independently establish ownership of the exact dedicated runtime
 // database before enabling this narrowly scoped compatibility read. No request
 // parameter, recipe record or inferred tenant can opt in.
 let a;try{a=JSON.parse(process.env.V5_RECIPE_CARDS_LEGACY_SCOPE||'null');}catch{return false;}
 if(!object(a)||a.ownership!=='verified-dedicated-location'||a.tenantId!==s.tenant||a.locationId!==s.location||!dataDir||typeof a.databasePath!=='string')return false;
 const file=db.prepare('PRAGMA database_list').all().find(x=>x.name==='main')?.file;
 const expected=path.join(path.resolve(dataDir),'pos.sqlite');
 if(!file||!path.isAbsolute(a.databasePath)||path.resolve(a.databasePath)!==expected||path.resolve(file)!==expected)return false;
 // Even an attested runtime must fail closed if evidence of another tenant exists.
 for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()){
  const quoted='"'+name.replaceAll('"','""')+'"';
  if(!db.prepare('PRAGMA table_info('+quoted+')').all().some(c=>c.name==='tenant_id'))continue;
  if(db.prepare('SELECT 1 FROM '+quoted+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant))return false;
 }
 return true;
}
function rows(db,s,id){
 const projection='id,name,category,image_url,status,yield_quantity,yield_unit,preparation_instructions,cooking_instructions,instructions';
 const tenantCondition=s.legacy?'(tenant_id=? OR tenant_id IS NULL)':'tenant_id=?';
 return id?db.prepare(`SELECT ${projection} FROM food_recipes WHERE id=? AND active=1 AND ${tenantCondition}`).all(id,s.tenant):
 db.prepare(`SELECT ${projection} FROM food_recipes WHERE active=1 AND ${tenantCondition} ORDER BY name COLLATE NOCASE,id`).all(s.tenant);
}
function record(db,r,s){
 return db.prepare('SELECT * FROM recipe_card_publications WHERE recipe_id=? AND tenant_id=? AND location_id=?').get(r.id,s.tenant,s.location);
}
function metadata(json){
 const parsed=json?JSON.parse(json):{};
 // Explicit allowlist even when persisted JSON was written by another version.
 return Object.fromEntries(fields.map(k=>[k,Object.hasOwn(parsed,k)?parsed[k]:null]));
}
function ownerReview(db,r,s,m=record(db,r,s)){
 return {draft:metadata(m?.draft_json),revision:m?.revision??0,publishedRevision:m?.published_revision??null,
 legacyReview:{preparationInstructions:text(r.preparation_instructions),cookingInstructions:text(r.cooking_instructions)||text(r.instructions)}};
}
function card(db,r,s,m=record(db,r,s)){
 // Child cost rows belong to globally unique scoped recipe IDs; explicit conflicting tenant IDs are never trusted.
 const hasTenant=t=>db.prepare('PRAGMA table_info('+t+')').all().some(c=>c.name==='tenant_id');
 const lineScope=hasTenant('recipe_cost_lines')?' AND (l.tenant_id=? OR l.tenant_id IS NULL)':'';
 const manualScope=hasTenant('manual_recipe_cost_lines')?' AND (tenant_id=? OR tenant_id IS NULL)':'';
 const lines=db.prepare(`SELECT i.name,l.quantity,l.unit_used AS unit,l.sort_order,l.rowid AS position,0 AS source
 FROM recipe_cost_lines l JOIN food_ingredients i ON i.id=l.item_id
 WHERE l.recipe_id=? AND l.line_type='ingredient' AND ${s.legacy?'(i.tenant_id=? OR i.tenant_id IS NULL)':'i.tenant_id=?'}${lineScope}`).all(r.id,s.tenant,...(lineScope?[s.tenant]:[]));
 const manual=db.prepare("SELECT name,quantity,unit_used AS unit,sort_order,rowid AS position,1 AS source FROM manual_recipe_cost_lines WHERE recipe_id=? AND line_type='ingredient'"+manualScope).all(r.id,...(manualScope?[s.tenant]:[]));
 const expected=db.prepare("SELECT count(*) n FROM recipe_cost_lines WHERE recipe_id=? AND line_type='ingredient'").get(r.id).n+
 db.prepare("SELECT count(*) n FROM manual_recipe_cost_lines WHERE recipe_id=? AND line_type='ingredient'").get(r.id).n;
 const ingredients=[...lines,...manual].sort((a,b)=>a.sort_order-b.sort_order||a.source-b.source||a.position-b.position).filter(l=>text(l.name)&&Number.isFinite(Number(l.quantity))&&Number(l.quantity)>0&&text(l.unit)).map(l=>({name:l.name,quantity:Number(l.quantity),unit:l.unit}));
 const status=text(r.status)||'Draft',approved=status.toLowerCase()==='approved';
 const imageUrl=imageFile(r.image_url)?(process.env.V5_API_PREFIX||'/v5/api')+'/recipe-cards/'+r.id+'/image':null;
 const published=m?.published_json!=null;
 const result={id:r.id,name:r.name,category:text(r.category),imageUrl,status,approved,yieldQuantity:Number(r.yield_quantity)>0?Number(r.yield_quantity):null,yieldUnit:text(r.yield_unit),ingredients,
 ...metadata(m?.published_json),published,publicationRevision:m?.published_revision??null,publishedAt:m?.published_at??null};
 const missingFields=['category','yieldQuantity','yieldUnit','preparationInstructions','cookingInstructions',...fields.filter(x=>!['notes','preparationInstructions','cookingInstructions'].includes(x))].filter(key=>result[key]===null);
 if(!ingredients.length||ingredients.length!==expected)missingFields.push('ingredients');
 if(!published)missingFields.push('published');
 result.missingFields=missingFields;result.complete=missingFields.length===0;
 // Exact staff-visible card fingerprint changes with recipe quantities or reviewed metadata,
 // not with private draft edits, and can be printed to distinguish older copies.
 result.cardVersion=createHash('sha256').update(JSON.stringify(result)).digest('hex');return result;
}
function normalizeMetadata(body,old){
 if(!object(body)||Object.keys(body).some(k=>!['draft','expectedRevision','publish'].includes(k))||!object(body.draft)||Object.keys(body.draft).some(k=>!fields.includes(k))||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0||typeof body.publish!=='boolean')fail(400,'Use reviewed recipe card fields, current revision and explicit publish choice.');
 if(body.expectedRevision!==(old?.revision??0))fail(409,'Recipe card was edited. Reload before saving.');
 const draft=metadata(old?.draft_json);
 for(const key of fields){
  if(!Object.hasOwn(body.draft,key))continue;
  const v=body.draft[key];
  if(v===null||v===''){draft[key]=null;continue;}
  if(numeric.has(key)){if(!Number.isSafeInteger(v)||v<0||v>1440)fail(400,'Enter a valid recorded time.');draft[key]=v;continue;}
  if(key==='servingQuantity'){if(typeof v!=='number'||!Number.isFinite(v)||v<=0)fail(400,'Enter a valid serving quantity.');draft[key]=v;continue;}
  if(typeof v!=='string'||v.length>(key==='servingUnit'?80:3000))fail(400,'Enter valid recorded instruction text.');
  draft[key]=text(v);
 }
 if((draft.servingQuantity===null)!==(draft.servingUnit===null))fail(400,'Serving quantity and unit must be recorded together.');
 return draft;
}
export function handleRecipeCards({db,p,method,b,user,res,dataDir}){
 if(p!=='/recipe-cards'&&!p.startsWith('/recipe-cards/'))return false;
 try{
  const s=scope(user);s.legacy=legacyScope(db,s,dataDir);const match=p.match(/^\/recipe-cards\/([a-f0-9-]{36})(\/(?:metadata|image))?$/i);
  if(p==='/recipe-cards'&&method==='GET'){const result={cards:rows(db,s).map(r=>card(db,r,s))};
   if(user.role==='Owner')result.excludedLegacyCount=s.legacy?0:db.prepare('SELECT count(*) n FROM food_recipes WHERE active=1 AND tenant_id IS NULL').get().n;
   send(res,200,result);return true;}
  if(!match||!idOk(match[1]))fail(404,'Recipe card not found.');
  const r=rows(db,s,match[1])[0];if(!r)fail(404,'Recipe card not found.');
  if(!match[2]&&method==='GET'){send(res,200,{card:card(db,r,s)});return true;}
  if(match[2]==='/image'&&method==='GET'){
   const file=imageFile(r.image_url),full=file&&dataDir&&path.join(dataDir,'images',file);
   if(!full||!existsSync(full))fail(404,'Recipe card image not found.');
   res.writeHead(200,{'Content-Type':file.endsWith('.png')?'image/png':file.endsWith('.webp')?'image/webp':'image/jpeg','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(readFileSync(full));return true;
  }
  if(match[2]==='/metadata'){
   if(user.role!=='Owner')fail(403,'Only the Owner can review or edit recipe card metadata.');
   if(method==='GET'){send(res,200,{card:card(db,r,s),...ownerReview(db,r,s)});return true;}
   if(method==='PUT'){
    db.exec('BEGIN IMMEDIATE');
    try{
     const fresh=rows(db,s,r.id)[0];if(!fresh)fail(404,'Recipe card not found.');
     const old=record(db,fresh,s), draft=normalizeMetadata(b,old),revision=(old?.revision??0)+1,now=new Date().toISOString(),json=JSON.stringify(draft);
     const pub=b.publish?json:old?.published_json??null,pubRevision=b.publish?revision:old?.published_revision??null,pubAt=b.publish?now:old?.published_at??null,pubBy=b.publish?user.id:old?.published_by??null;
     db.prepare(`INSERT INTO recipe_card_publications(recipe_id,tenant_id,location_id,draft_json,revision,published_json,published_revision,published_at,published_by,updated_by,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(recipe_id,tenant_id,location_id) DO UPDATE SET draft_json=excluded.draft_json,revision=excluded.revision,published_json=excluded.published_json,published_revision=excluded.published_revision,published_at=excluded.published_at,published_by=excluded.published_by,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(r.id,s.tenant,s.location,json,revision,pub,pubRevision,pubAt,pubBy,user.id,now);
     db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    send(res,200,{card:card(db,r,s),...ownerReview(db,r,s)});return true;
   }
  }
  fail(405,'Method not allowed.');
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Recipe cards could not be loaded.'});return true;}
}
