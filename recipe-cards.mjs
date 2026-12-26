import {readFileSync,existsSync} from 'node:fs';
import path from 'node:path';

const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));};
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const text=v=>typeof v==='string'&&v.trim()?v.trim():null;
const fields=['equipment','prepMinutes','cookMinutes','cookTemperature','assembly','allergens','holding','storage','notes'];
const numeric=new Set(['prepMinutes','cookMinutes']);
const imageFile=v=>/^\/v5(?:-test)?\/api\/images\/([a-f0-9-]{36}\.(?:jpg|png|webp))$/i.exec(v||'')?.[1]||null;
const idOk=id=>/^[a-f0-9-]{36}$/i.test(id||'');
function scope(user){
 const tenant=process.env.PLATFORM_TENANT_ID,location=process.env.PLATFORM_LOCATION_ID;
 if(!tenant||!location||user.tenantId!==tenant||!['Owner','Manager','Cashier','Staff'].includes(user.role)||['CDS','KDS'].includes(user.device?.mode))fail(403,'Recipe cards require authenticated staff access.');
 if(user.role!=='Owner'&&!user.permissions&&!user.printLocationVerified)fail(403,'Recipe cards require assigned location access.');
 return {tenant,location};
}
export function migrateRecipeCards(db){
 db.exec(`CREATE TABLE IF NOT EXISTS recipe_card_metadata(
 recipe_id TEXT NOT NULL REFERENCES food_recipes(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 equipment TEXT,prep_minutes INTEGER,cook_minutes INTEGER,cook_temperature TEXT,assembly TEXT,allergens TEXT,
 holding TEXT,storage TEXT,notes TEXT,updated_by TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(recipe_id,tenant_id,location_id));`);
}
function rows(db,tenant,id){
 const projection='id,name,category,image_url,status,yield_quantity,yield_unit,preparation_instructions,cooking_instructions,instructions';
 return id?db.prepare(`SELECT ${projection} FROM food_recipes WHERE id=? AND active=1 AND (tenant_id=? OR tenant_id IS NULL)`).all(id,tenant):
 db.prepare(`SELECT ${projection} FROM food_recipes WHERE active=1 AND (tenant_id=? OR tenant_id IS NULL) ORDER BY name COLLATE NOCASE,id`).all(tenant);
}
function operational(v){
 const clean=text(v);if(!clean)return null;
 // Legacy free text may contain business information. Do not expose lines explicitly about finance/suppliers.
 const filtered=clean.split('\n').filter(line=>!/\b(?:supplier|COGS|margin|cost(?:ing)?|price|THB|baht)\b|บาท/i.test(line)).join('\n').trim();
 return filtered||null;
}
const fieldMap={equipment:'equipment',prepMinutes:'prep_minutes',cookMinutes:'cook_minutes',cookTemperature:'cook_temperature',assembly:'assembly',allergens:'allergens',holding:'holding',storage:'storage',notes:'notes'};
function card(db,r,s){
 const m=db.prepare('SELECT equipment,prep_minutes,cook_minutes,cook_temperature,assembly,allergens,holding,storage,notes FROM recipe_card_metadata WHERE recipe_id=? AND tenant_id=? AND location_id=?').get(r.id,s.tenant,s.location)||{};
 const lines=db.prepare(`SELECT i.name,l.quantity,l.unit_used AS unit,l.sort_order,l.rowid AS position
 FROM recipe_cost_lines l JOIN food_ingredients i ON i.id=l.item_id
 WHERE l.recipe_id=? AND l.line_type='ingredient' AND (i.tenant_id=? OR i.tenant_id IS NULL)`).all(r.id,s.tenant);
 const manual=db.prepare("SELECT name,quantity,unit_used AS unit,sort_order,rowid AS position FROM manual_recipe_cost_lines WHERE recipe_id=? AND line_type='ingredient'").all(r.id);
 const expected=db.prepare("SELECT count(*) n FROM recipe_cost_lines WHERE recipe_id=? AND line_type='ingredient'").get(r.id).n+manual.length;
 const ingredients=[...lines,...manual].sort((a,b)=>a.sort_order-b.sort_order||a.position-b.position).filter(l=>text(l.name)&&Number.isFinite(Number(l.quantity))&&Number(l.quantity)>0&&text(l.unit)).map(l=>({name:l.name,quantity:Number(l.quantity),unit:l.unit}));
 const status=text(r.status)||'Draft',approved=status.toLowerCase()==='approved';
 // Only local authenticated image endpoint is accepted; external legacy image URLs are not embedded.
 const imageUrl=imageFile(r.image_url)?(process.env.V5_API_PREFIX||'/v5/api')+'/recipe-cards/'+r.id+'/image':null;
 const result={id:r.id,name:r.name,category:text(r.category),imageUrl,status,approved,yieldQuantity:Number(r.yield_quantity)>0?Number(r.yield_quantity):null,yieldUnit:text(r.yield_unit),ingredients,
 preparationInstructions:operational(r.preparation_instructions),cookingInstructions:operational(r.cooking_instructions)||operational(r.instructions)};
 for(const key of fields)result[key]=numeric.has(key)?(m[fieldMap[key]]??null):operational(m[fieldMap[key]]);
 const missingFields=['category','yieldQuantity','yieldUnit','preparationInstructions','cookingInstructions',...fields.filter(x=>x!=='notes')].filter(key=>result[key]===null);
 if(!ingredients.length||ingredients.length!==expected)missingFields.push('ingredients');
 result.missingFields=missingFields;result.complete=missingFields.length===0;return result;
}
function normalizeMetadata(body,old){
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(k=>!fields.includes(k)))fail(400,'Use only recipe card fields.');
 return fields.map(key=>{
  if(!Object.hasOwn(body,key))return old?.[fieldMap[key]]??null;
  const v=body[key];if(v===null||v==='')return null;
  if(numeric.has(key)){if(!Number.isSafeInteger(v)||v<0||v>1440)fail(400,'Enter a valid recorded time.');return v;}
  if(typeof v!=='string'||v.length>3000)fail(400,'Enter valid recorded instruction text.');
  return text(v);
 });
}
export function handleRecipeCards({db,p,method,b,user,res,dataDir}){
 if(p!=='/recipe-cards'&&!p.startsWith('/recipe-cards/'))return false;
 try{
  const s=scope(user),match=p.match(/^\/recipe-cards\/([a-f0-9-]{36})(\/(?:metadata|image))?$/i);
  if(p==='/recipe-cards'&&method==='GET'){send(res,200,{cards:rows(db,s.tenant).map(r=>card(db,r,s))});return true;}
  if(!match||!idOk(match[1]))fail(404,'Recipe card not found.');
  const r=rows(db,s.tenant,match[1])[0];if(!r)fail(404,'Recipe card not found.');
  if(!match[2]&&method==='GET'){send(res,200,{card:card(db,r,s)});return true;}
  if(match[2]==='/image'&&method==='GET'){
   const file=imageFile(r.image_url),full=file&&dataDir&&path.join(dataDir,'images',file);
   if(!full||!existsSync(full))fail(404,'Recipe card image not found.');
   res.writeHead(200,{'Content-Type':file.endsWith('.png')?'image/png':file.endsWith('.webp')?'image/webp':'image/jpeg','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(readFileSync(full));return true;
  }
  if(match[2]==='/metadata'&&method==='PUT'){
   if(user.role!=='Owner')fail(403,'Only the Owner can edit recipe card metadata.');
   db.exec('BEGIN IMMEDIATE');
   try{
    const fresh=rows(db,s.tenant,r.id)[0];if(!fresh)fail(404,'Recipe card not found.');
    const old=db.prepare('SELECT * FROM recipe_card_metadata WHERE recipe_id=? AND tenant_id=? AND location_id=?').get(r.id,s.tenant,s.location);
    const values=normalizeMetadata(b,old);
    db.prepare(`INSERT INTO recipe_card_metadata(recipe_id,tenant_id,location_id,equipment,prep_minutes,cook_minutes,cook_temperature,assembly,allergens,holding,storage,notes,updated_by,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(recipe_id,tenant_id,location_id) DO UPDATE SET equipment=excluded.equipment,prep_minutes=excluded.prep_minutes,cook_minutes=excluded.cook_minutes,cook_temperature=excluded.cook_temperature,assembly=excluded.assembly,allergens=excluded.allergens,holding=excluded.holding,storage=excluded.storage,notes=excluded.notes,updated_by=excluded.updated_by,updated_at=excluded.updated_at`).run(r.id,s.tenant,s.location,...values,user.id,new Date().toISOString());
    db.exec('COMMIT');
   }catch(e){db.exec('ROLLBACK');throw e;}
   send(res,200,{card:card(db,r,s)});return true;
  }
  fail(405,'Method not allowed.');
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Recipe cards could not be loaded.'});return true;}
}
