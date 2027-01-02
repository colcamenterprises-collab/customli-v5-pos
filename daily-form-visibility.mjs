import {createHash} from 'node:crypto';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId=id=>typeof id==='string'&&id.length>0&&id.length<=128&&!/[\u0000-\u001f\u007f]/.test(id);
const fields=(db,name)=>db.prepare('PRAGMA table_info('+name+')').all().map(row=>row.name);
const exactKeys=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));
export function migrateDailyFormVisibility(db){
 db.exec(`CREATE TABLE IF NOT EXISTS daily_form_visibility_revisions(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),effective_at TEXT NOT NULL,item_preferences_json TEXT NOT NULL,category_preferences_json TEXT NOT NULL,membership_json TEXT NOT NULL,version TEXT NOT NULL,actor_id TEXT NOT NULL,action TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,revision));
 CREATE INDEX IF NOT EXISTS daily_form_visibility_effective ON daily_form_visibility_revisions(tenant_id,location_id,effective_at,revision);
 CREATE TRIGGER IF NOT EXISTS daily_form_visibility_no_update BEFORE UPDATE ON daily_form_visibility_revisions BEGIN SELECT RAISE(ABORT,'Daily form visibility policy is immutable');END;
 CREATE TRIGGER IF NOT EXISTS daily_form_visibility_no_delete BEFORE DELETE ON daily_form_visibility_revisions BEGIN SELECT RAISE(ABORT,'Daily form visibility policy is immutable');END;
 CREATE TRIGGER IF NOT EXISTS daily_form_visibility_no_replace BEFORE INSERT ON daily_form_visibility_revisions WHEN EXISTS(SELECT 1 FROM daily_form_visibility_revisions WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND revision=NEW.revision) BEGIN SELECT RAISE(ABORT,'Daily form visibility policy is immutable');END;`);
}
function latest(db,s){return db.prepare('SELECT * FROM daily_form_visibility_revisions WHERE tenant_id=? AND location_id=? ORDER BY revision DESC LIMIT 1').get(s.tenant,s.location)||null}
function parse(row){
 if(!row)return {revision:0,effectiveAt:null,items:new Map(),categories:new Map(),membership:new Map()};
 try{
  const items=JSON.parse(row.item_preferences_json),categories=JSON.parse(row.category_preferences_json),membership=JSON.parse(row.membership_json);
  const prefs=list=>Array.isArray(list)&&list.length<=10000&&list.every(pair=>Array.isArray(pair)&&pair.length===2&&validId(pair[0])&&typeof pair[1]==='boolean')&&new Set(list.map(pair=>pair[0])).size===list.length;
  if(!prefs(items)||!prefs(categories)||!Array.isArray(membership)||membership.length>10000||membership.some(pair=>!Array.isArray(pair)||pair.length!==2||!validId(pair[0])||pair[1]!==null&&!validId(pair[1]))||new Set(membership.map(pair=>pair[0])).size!==membership.length||!Number.isFinite(Date.parse(row.effective_at))||row.version!==digest({tenantId:row.tenant_id,locationId:row.location_id,revision:row.revision,effectiveAt:row.effective_at,items,categories,membership,actorId:row.actor_id,action:row.action}))fail(409,'Daily form visibility evidence requires owner review.');
  return {revision:row.revision,effectiveAt:row.effective_at,items:new Map(items),categories:new Map(categories),membership:new Map(membership)};
 }catch{fail(409,'Daily form visibility evidence requires owner review.');}
}
export function effectiveDailyFormVisibility(db,s,record){
 const newest=latest(db,s);if(!newest)return parse(null);parse(newest);
 if(record?.tenant_id!=null&&record.tenant_id!==s.tenant||record?.location_id!=null&&record.location_id!==s.location||process.env.PLATFORM_TENANT_ID!==s.tenant||process.env.PLATFORM_LOCATION_ID!==s.location)fail(403,'Exact shift visibility scope is required.');
 if(!record||!Number.isFinite(Date.parse(record.opened_at)))fail(409,'This shift opening time cannot determine the saved form policy.');
 // A change is only effective for a shift that opens strictly AFTER the server save time.
 const row=db.prepare('SELECT * FROM daily_form_visibility_revisions WHERE tenant_id=? AND location_id=? AND julianday(effective_at)<julianday(?) ORDER BY revision DESC LIMIT 1').get(s.tenant,s.location,record.opened_at);
 return parse(row||null);
}
export function dailyFormItemVisible(policy,itemId){
 // No guessed category for a new item missing from the approved snapshot. Keep its
 // independent item preference and require owner review of changed catalogue membership.
 const category=policy.membership.get(itemId);
 return policy.items.get(itemId)!==false&&(!category||policy.categories.get(category)!==false);
}
function authorize(db,user,s,env){
 if(!validId(s.tenant)||!validId(s.location)||env.PLATFORM_TENANT_ID!==s.tenant||env.PLATFORM_LOCATION_ID!==s.location||user?.tenantId!==s.tenant||user.role!=='Owner'||user.device||user.operationalOnly||!validId(user.id)||user.permissions&&(!user.permissions.has('operations.stock.configure')||!user.permissions.has('operations.purchasing'))||!(user.onboardingLocationId===s.location||user.intelligenceLocationVerified===true||user.printLocationVerified===true))fail(403,'Exact restaurant owner authority is required.');
 // Current native purchasing catalogue is dedicated per runtime; refuse ambiguous ownership.
 // Legacy NULL category rows stay untouched and are scoped only by the exact dedicated runtime.
 for(const name of ['food_ingredients','purchasing_categories','stock_settings','shifts']){
  const cols=fields(db,name);
  if(cols.includes('tenant_id')&&db.prepare('SELECT 1 FROM '+name+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant))fail(409,'A shared or foreign tenant catalogue requires review.');
  if(cols.includes('location_id')&&db.prepare('SELECT 1 FROM '+name+' WHERE location_id IS NOT NULL AND location_id<>? LIMIT 1').get(s.location))fail(409,'A shared or foreign location catalogue requires review.');
 }
}
function catalogue(db,s){
 const categories=db.prepare('SELECT id,name,active FROM purchasing_categories ORDER BY name COLLATE NOCASE,id').all();
 const known=new Set(categories.map(row=>row.id));
 const hasTenant=fields(db,'food_ingredients').includes('tenant_id'),hasCategory=fields(db,'food_ingredients').includes('category_id');
 const rows=db.prepare('SELECT id,name,'+(hasCategory?'category_id':'NULL AS category_id')+' FROM food_ingredients WHERE active=1'+(hasTenant?' AND (tenant_id=? OR tenant_id IS NULL)':'')+' ORDER BY id').all(...(hasTenant?[s.tenant]:[]));
 if(rows.length>10000||categories.length>10000)fail(409,'Catalogue is too large to review safely.');
 if(rows.some(row=>!validId(row.id)||row.category_id!=null&&!known.has(row.category_id))||categories.some(row=>!validId(row.id)))fail(409,'Purchasing category ownership or link requires review.');
 return {rows,categories,membership:rows.map(row=>[row.id,row.category_id??null])};
}
function projection(db,s){
 const stored=latest(db,s),policy=parse(stored),source=catalogue(db,s),scopeFields=fields(db,'shifts');
 const openRows=db.prepare("SELECT id,opened_at FROM shifts WHERE closed_at IS NULL"+(scopeFields.includes('tenant_id')?' AND (tenant_id=? OR tenant_id IS NULL)':'')+(scopeFields.includes('location_id')?' AND (location_id=? OR location_id IS NULL)':'')+' ORDER BY opened_at DESC LIMIT 2').all(...(scopeFields.includes('tenant_id')?[s.tenant]:[]),...(scopeFields.includes('location_id')?[s.location]:[]));
 const current=openRows.length===1?effectiveDailyFormVisibility(db,s,openRows[0]):null;
 const nextPolicy={...policy,membership:new Map(source.membership)};
 const categories=source.categories.map(row=>({categoryId:row.id,name:row.name,active:row.active===1,visible:policy.categories.get(row.id)!==false,currentVisible:current?current.categories.get(row.id)!==false:null}));
 return {revision:policy.revision,effectiveAfter:policy.effectiveAt,appliesTo:'future-shifts',currentShift:current?{id:openRows[0].id,openedAt:openRows[0].opened_at,revision:current.revision}:null,membershipChanged:!!stored&&digest(source.membership)!==digest([...policy.membership]),categories,items:source.rows.map(row=>({itemId:row.id,categoryId:row.category_id??null,itemVisible:policy.items.get(row.id)!==false,categoryVisible:!row.category_id||policy.categories.get(row.category_id)!==false,effectiveVisible:dailyFormItemVisible(policy,row.id),pendingEffectiveVisible:dailyFormItemVisible(nextPolicy,row.id),savedCategoryId:policy.membership.get(row.id)??null,currentVisible:current?dailyFormItemVisible(current,row.id):null}))};
}
function writesEnabled(db,s,env){
 if(!/^[A-Za-z0-9_-]{1,128}$/.test(s.tenant)||!/^[A-Za-z0-9_-]{1,128}$/.test(s.location)||env.V5_DAILY_FORM_VISIBILITY_SCOPE!==s.tenant+'/'+s.location)return false;
 const markers=db.prepare('SELECT tenant_id,location_id FROM stock_settings LIMIT 2').all();return markers.length===1&&markers[0].tenant_id===s.tenant&&markers[0].location_id===s.location;
}
export function handleDailyFormVisibility(db,user,s,method,body,{env=process.env,clock=()=>new Date()}={}){
 authorize(db,user,s,env);
 if(method==='GET')return {...projection(db,s),writeEnabled:writesEnabled(db,s,env)};
 if(method!=='PUT')fail(405,'This daily form visibility action is unavailable.');
 if(!writesEnabled(db,s,env))fail(503,'Daily form visibility changes are not enabled for this exact restaurant.');
 if(!exactKeys(body,['expectedRevision','kind','id','visible'])||!Number.isSafeInteger(body.expectedRevision)||body.expectedRevision<0||!['item','category','refresh'].includes(body.kind)||body.kind!=='refresh'&&(!validId(body.id)||typeof body.visible!=='boolean')||body.kind==='refresh'&&(body.id!==undefined||body.visible!==undefined))fail(400,'Choose an explicit item or category visibility setting and current revision.');
 db.exec('BEGIN IMMEDIATE');
 try{
  authorize(db,user,s,env);
  if(!writesEnabled(db,s,env))fail(503,'Daily form visibility changes are not enabled for this exact restaurant.');
  const prior=parse(latest(db,s));if(prior.revision!==body.expectedRevision)fail(409,'Visibility settings changed. Reload before saving.');
  const source=catalogue(db,s);
  if(body.kind==='item'){if(!source.rows.some(row=>row.id===body.id))fail(404,'Active purchasing item not found.');prior.items.set(body.id,body.visible);}
  if(body.kind==='category'){if(!source.categories.some(row=>row.id===body.id))fail(404,'Purchasing category not found.');prior.categories.set(body.id,body.visible);}
  const items=[...prior.items].sort((a,b)=>a[0].localeCompare(b[0])),categories=[...prior.categories].sort((a,b)=>a[0].localeCompare(b[0])),membership=source.membership;
  const revision=prior.revision+1,effectiveAt=clock().toISOString(),action=body.kind;
  const version=digest({tenantId:s.tenant,locationId:s.location,revision,effectiveAt,items,categories,membership,actorId:user.id,action});
  db.prepare('INSERT INTO daily_form_visibility_revisions(tenant_id,location_id,revision,effective_at,item_preferences_json,category_preferences_json,membership_json,version,actor_id,action) VALUES(?,?,?,?,?,?,?,?,?,?)').run(s.tenant,s.location,revision,effectiveAt,JSON.stringify(items),JSON.stringify(categories),JSON.stringify(membership),version,user.id,action);
  const result={...projection(db,s),writeEnabled:true};db.exec('COMMIT');return result;
 }catch(e){db.exec('ROLLBACK');throw e;}
}
