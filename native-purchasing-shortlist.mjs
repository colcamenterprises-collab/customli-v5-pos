import {createHash,randomUUID} from 'node:crypto';
import {purchasePackBase} from './stock-math.mjs';
import {parsePinnedPurchasingAuthorityManifest} from './purchasing-authority-reference.mjs';
import {openSync,closeSync,readFileSync,fstatSync,constants} from 'node:fs';
import path from 'node:path';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const safeLocation=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const table=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const fields=(db,name)=>db.prepare('PRAGMA table_info('+name+')').all().map(c=>c.name);
export function migrateNativePurchasingShortlistAudit(db){
 db.exec(`CREATE TABLE IF NOT EXISTS stock_requisition_categories(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,label TEXT NOT NULL,label_key TEXT NOT NULL,sort_order INTEGER NOT NULL,actor_id TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,label_key));
 CREATE TABLE IF NOT EXISTS native_purchasing_shortlist_state(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,source_version TEXT NOT NULL,plan_version TEXT NOT NULL,audit_id TEXT NOT NULL,eligible_json TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id));
 CREATE TABLE IF NOT EXISTS native_purchasing_shortlist_audit(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,actor_id TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN ('apply','rollback')),plan_version TEXT NOT NULL,source_version TEXT NOT NULL,prior_json TEXT NOT NULL,next_json TEXT NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS native_shortlist_no_update BEFORE UPDATE ON native_purchasing_shortlist_audit BEGIN SELECT RAISE(ABORT,'Native purchasing shortlist audit is immutable');END;
 CREATE TRIGGER IF NOT EXISTS native_shortlist_no_delete BEFORE DELETE ON native_purchasing_shortlist_audit BEGIN SELECT RAISE(ABORT,'Native purchasing shortlist audit is immutable');END;
 CREATE TRIGGER IF NOT EXISTS native_shortlist_no_replace BEFORE INSERT ON native_purchasing_shortlist_audit WHEN EXISTS(SELECT 1 FROM native_purchasing_shortlist_audit WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'Native purchasing shortlist audit is immutable');END;`);
 if(!fields(db,'stock_item_policies').includes('requisition_category_id'))db.exec('ALTER TABLE stock_item_policies ADD COLUMN requisition_category_id TEXT REFERENCES stock_requisition_categories(id)');
}
function authorize(db,user,s,env){
 if(!uuid(s?.tenant)||!safeLocation(s?.location)||env.PLATFORM_TENANT_ID!==s.tenant||env.PLATFORM_LOCATION_ID!==s.location||user?.tenantId!==s.tenant||user.role!=='Owner'||user.device||user.operationalOnly||!user.id||user.permissions&&(!user.permissions.has('operations.stock.configure')||!user.permissions.has('operations.purchasing'))||!(user.onboardingLocationId===s.location||user.intelligenceLocationVerified===true||user.printLocationVerified===true))fail(403,'Exact restaurant owner authority is required.');
 if(!table(db,'native_purchasing_shortlist_audit')||!table(db,'native_purchasing_shortlist_state')||!fields(db,'stock_item_policies').includes('requisition_category_id')||!table(db,'stock_requisition_categories')||!fields(db,'food_ingredients').includes('tenant_id')||!db.prepare('SELECT 1 FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location))fail(503,'The dedicated stock policy and audit schema must be verified.');
 // Native catalogue includes NULL legacy tenants for this dedicated runtime. Do not silently
 // include another location's records, or change policies in a shared catalogue.
 if(db.prepare('SELECT 1 FROM food_ingredients WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant))fail(409,'A shared or foreign catalogue requires separate review.');
 for(const name of ['food_ingredients','stock_settings','stock_counts','stock_requisitions','stock_purchases','stock_movements','stock_receipts','shifts']){
  if(!table(db,name))continue;const cols=fields(db,name);
  if(cols.includes('tenant_id')&&db.prepare('SELECT 1 FROM '+name+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(s.tenant))fail(409,'A shared or foreign tenant requires separate review.');
  if(cols.includes('location_id')&&db.prepare('SELECT 1 FROM '+name+' WHERE location_id IS NOT NULL AND location_id<>? LIMIT 1').get(s.location))fail(409,'A shared or foreign location requires separate review.');
 }
}
function sourceManifest(bytes,expected,s){const {doc,entries}=parsePinnedPurchasingAuthorityManifest(bytes,expected,{allowSafeLocation:true});if(doc.tenantId!==s.tenant||doc.locationId!==s.location)fail(503,'The pinned purchasing source does not match the exact configured location.');return {...doc,entries};}
function config(s,env){
 const scope=env.V5_NATIVE_PURCHASING_SHORTLIST_SCOPE,sourceVersion=env.V5_NATIVE_PURCHASING_SHORTLIST_SOURCE_SHA256;
 if(!scope&&!sourceVersion)return null;
 const dataDir=env.V5_DATA_DIR,prefix=env.V5_API_PREFIX;
 if(scope!==s.tenant+'/'+s.location||!hex(sourceVersion)||!((prefix==='/v5/api'&&dataDir==='/var/lib/customli-v5')||(prefix==='/v5-test/api'&&dataDir==='/var/lib/customli-v5-test')))fail(503,'Exact purchasing shortlist source is not configured for this location.');
 return {sourceVersion,dataDir};
}
function readPinnedSource(dataDir){
 const fd=openSync(path.join(dataDir,'sbb-native-purchasing-shortlist.json'),constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const info=fstatSync(fd);if(!info.isFile()||info.size<1||info.size>262144)fail(503,'The pinned purchasing source is unavailable.');return readFileSync(fd);}finally{closeSync(fd);}
}
const keys=(value,allowed)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(key=>allowed.includes(key));
function state(db,s){return db.prepare('SELECT * FROM native_purchasing_shortlist_state WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)||null;}
function stateEntries(row){
 if(!row)return null;try{const values=JSON.parse(row.eligible_json);if(!Array.isArray(values)||values.length<1||values.length>68||values.some(value=>!uuid(value.itemId)||!hex(value.termVersion)||!uuid(value.groupId)||typeof value.group!=='string'||!value.group)||new Set(values.map(value=>value.itemId)).size!==values.length)return new Map();return new Map(values.map(value=>[value.itemId,value]));}catch{return new Map();}
}
export function nativePurchasingShortlist(db,s){
 const stored=state(db,s),saved=stateEntries(stored);if(!stored)return {active:false,eligible:new Map()};
 const eligible=new Map();
 for(const entry of saved.values()){
  const row=db.prepare('SELECT * FROM food_ingredients WHERE id=? AND tenant_id=? AND active=1').get(entry.itemId,s.tenant);
  if(!row||row.location_id!=null&&row.location_id!==s.location||digest(terms(db,row))!==entry.termVersion)continue;
  const category=db.prepare('SELECT id,label,sort_order FROM stock_requisition_categories WHERE id=? AND tenant_id=? AND location_id=?').get(entry.groupId,s.tenant,s.location);if(!category||category.label!==entry.group)continue;
  eligible.set(entry.itemId,{...entry,sortOrder:category.sort_order});
 }
 return {active:true,eligible,approvedCount:saved.size,stored};
}
function terms(db,row){
 let packFactor=null;try{const factor=purchasePackBase(row);if(Number.isFinite(factor)&&factor>0)packFactor=factor}catch{}
 const supplier=row.supplier_id?db.prepare('SELECT name,active FROM purchasing_suppliers WHERE id=?').get(row.supplier_id):null;
 return {brand:row.brand??null,supplier:supplier?.name??null,supplierActive:supplier?.active??null,baseUnit:row.base_unit,packQuantity:row.pack_quantity,packUnit:row.pack_unit,packType:row.pack_type,unitsPerPack:row.units_per_pack,eachQuantity:row.each_quantity,eachUnit:row.each_unit,packFactor,packCostMinor:row.pack_cost_minor,currency:row.currency,supplierId:row.supplier_id,supplierSku:row.supplier_sku,updatedAt:row.updated_at};
}
function stockPolicy(db,s,id){return db.prepare('SELECT * FROM stock_item_policies WHERE tenant_id=? AND location_id=? AND item_id=?').get(s.tenant,s.location,id)||null;}
function snapshot(db,s,id){const row=db.prepare('SELECT id,category_id,updated_at FROM food_ingredients WHERE id=?').get(id);return {itemId:id,categoryId:row.category_id??null,updatedAt:row.updated_at,policy:stockPolicy(db,s,id)};}
function categoryList(db,s){return db.prepare('SELECT id,label,sort_order AS sortOrder FROM stock_requisition_categories WHERE tenant_id=? AND location_id=? ORDER BY sort_order,label COLLATE NOCASE,id').all(s.tenant,s.location);}
function createCategory(db,user,s,body){if(!keys(body,['label','confirm','sortOrder'])||body.confirm!==true||body.sortOrder!==undefined&&(!Number.isSafeInteger(body.sortOrder)||body.sortOrder<0||body.sortOrder>100000)||typeof body.label!=='string'||body.label.length<1||body.label.length>120||body.label.trim()!==body.label||/[\u0000-\u001f\u007f]/.test(body.label))fail(400,'Explicitly confirm an exact category label.');const key=body.label.normalize('NFKC').toLocaleLowerCase('en-US');if(!key.trim())fail(400,'Enter a category label.');db.exec('BEGIN IMMEDIATE');try{if(db.prepare('SELECT id FROM stock_requisition_categories WHERE tenant_id=? AND location_id=? AND label_key=?').get(s.tenant,s.location,key))fail(409,'This purchasing group already exists.');const id=randomUUID(),sortOrder=body.sortOrder??Math.min(100000,db.prepare('SELECT COALESCE(MAX(sort_order),-1)+1 n FROM stock_requisition_categories WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location).n);db.prepare('INSERT INTO stock_requisition_categories VALUES(?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,body.label,key,sortOrder,user.id,new Date().toISOString());db.exec('COMMIT');return {category:{id,label:body.label,sortOrder}};}catch(e){db.exec('ROLLBACK');throw e;}}
function buildPlan(db,user,s,input,{env=process.env,sourceBytes}={}){
 authorize(db,user,s,env);
 if(!input||!Array.isArray(input.approvedCurrentTerms)||input.approvedCurrentTerms.length>68||input.approvedCurrentTerms.some(row=>!keys(row,['itemId','termVersion']))||!Array.isArray(input.unresolvedSourceIds)||input.unresolvedSourceIds.length>68||new Set(input.unresolvedSourceIds).size!==input.unresolvedSourceIds.length||input.unresolvedSourceIds.some(id=>!Number.isSafeInteger(id)||id<1))fail(400,'Provide the exact reviewed current terms and acknowledged holds.');
 const approval=new Map(input.approvedCurrentTerms.map(row=>[row?.itemId,row?.termVersion]));
 if(approval.size!==input.approvedCurrentTerms.length||[...approval].some(([id,version])=>!uuid(id)||!hex(version)))fail(400,'Current pack term approvals must identify an exact native UUID/version.');
 const doc=sourceManifest(sourceBytes,input.sourceVersion,s);
 if(!Array.isArray(input.categoryMappings)||input.categoryMappings.length>68||input.categoryMappings.some(row=>!keys(row,['sourceLabel','categoryId'])||typeof row.sourceLabel!=='string'||row.sourceLabel.length<1||row.sourceLabel.length>250||!uuid(row.categoryId))||new Set(input.categoryMappings.map(row=>row.sourceLabel)).size!==input.categoryMappings.length)fail(400,'Choose exact source labels and tenant-owned category IDs.');
 const sourceLabels=new Set(doc.entries.filter(row=>row.active).map(row=>row.category)),categories=new Map(categoryList(db,s).map(row=>[row.id,row])),categoryChoices=new Map();
 for(const choice of input.categoryMappings){const category=categories.get(choice.categoryId);if(!sourceLabels.has(choice.sourceLabel)||!category)fail(409,'The selected source category or tenant-owned group is unavailable.');categoryChoices.set(choice.sourceLabel,category);}
 const rows=db.prepare('SELECT * FROM food_ingredients WHERE tenant_id=? OR tenant_id IS NULL ORDER BY id').all(s.tenant);
 if(rows.some(row=>!uuid(row.id)))fail(409,'Native purchasing identity requires review.');
 const native=rows.filter(row=>row.tenant_id===s.tenant),active=rows.filter(row=>row.active===1),targetById=new Map(),mappings=[];
 for(const source of doc.entries.filter(row=>row.active)){
  // SKU is meaningful only in its exact supplier namespace. An external source ID
  // cannot override a conflicting supplier/SKU identity, even after terms approval.
  const supplierName=row=>row.supplier_id?db.prepare('SELECT name FROM purchasing_suppliers WHERE id=?').get(row.supplier_id)?.name:null;
  const sameSupplier=row=>typeof source.supplier==='string'&&source.supplier.length>0&&supplierName(row)===source.supplier;
  const exactSku=typeof source.supplierSku==='string'&&source.supplierSku.length>0;
  const sameSku=row=>exactSku&&typeof row.supplier_sku==='string'&&row.supplier_sku.toLowerCase()===source.supplierSku.toLowerCase();
  const ext=native.filter(row=>row.external_id===String(source.sourceId));
  const sku=native.filter(row=>sameSupplier(row)&&sameSku(row));
  const external=ext.length===1?ext[0]:null;
  const compatibleExternal=external&&(!source.supplier||sameSupplier(external))&&(!exactSku||!external.supplier_sku||sameSku(external));
  const visibleLegacy=rows.some(row=>row.tenant_id===null&&((source.supplier&&sameSupplier(row)&&sameSku(row))||row.external_id===String(source.sourceId)&&(!source.supplier||sameSupplier(row))));
  const row=visibleLegacy||ext.length>1||sku.length>1||ext.length===1&&!compatibleExternal||external&&sku.length===1&&external.id!==sku[0].id?null:external||sku[0]||null;
  const pack=row?terms(db,row):null,termVersion=pack?digest(pack):null;
  const group=categoryChoices.get(source.category),sourceGroup=group?.label??null,sourceGroupId=group?.id??null;
  const sourcePackKnown=Number.isFinite(source.packQuantity)&&source.packQuantity>0&&typeof source.packUnit==='string';
  const samePack=sourcePackKnown&&pack?.packFactor===source.packQuantity&&pack?.baseUnit===source.packUnit;
  const samePurchaseEvidence=samePack&&source.packCostMinor===pack?.packCostMinor&&(!source.supplier||source.supplier===pack?.supplier)&&(!source.supplierSku||source.supplierSku===pack?.supplierSku)&&(!source.brand||source.brand===pack?.brand);
  let status=!row?'identity_conflict':row.active!==1?'inactive_target':!sourceGroupId?'source_group_unmapped':!pack.packFactor||pack.packFactor>1e9||pack.baseUnit==='each'&&!Number.isSafeInteger(pack.packFactor)||!pack.supplier||pack.supplierActive===0||!Number.isSafeInteger(pack.packCostMinor)||pack.packCostMinor<0||pack.currency!=='THB'?'native_terms_unavailable':(!samePurchaseEvidence||source.flags.length>0)&&approval.get(row.id)!==termVersion?'current_terms_review_required':'orderable';
  const mapped={sourceId:source.sourceId,sourceName:source.name,sourceCategory:source.category,sourcePack:{quantity:source.packQuantity,unit:source.packUnit,priceMinor:source.packCostMinor,flags:source.flags},sourceRowVersion:digest(source),itemId:row?.id??null,identity:row?row.external_id===String(source.sourceId)?'external-id':'supplier-sku':null,termVersion,currentTerms:pack,sourceGroup,sourceGroupId,samePack,samePurchaseEvidence,status};
  mappings.push(mapped);if(row){const prior=targetById.get(row.id)||[];prior.push(mapped);targetById.set(row.id,prior);}
 }
 for(const entries of targetById.values())if(entries.length>1)for(const mapping of entries)mapping.status='duplicate_target_conflict';
 const orderable=new Set(mappings.filter(row=>row.status==='orderable').map(row=>row.itemId)),held=mappings.filter(row=>row.status!=='orderable').map(row=>row.sourceId).sort((a,b)=>a-b);
 const acknowledged=[...new Set(input.unresolvedSourceIds)].sort((a,b)=>a-b);
 const changes=active.map(row=>{const mapping=targetById.get(row.id)?.length===1?targetById.get(row.id)[0]:null,before=snapshot(db,s,row.id),requisitionCategoryId=mapping?.sourceGroupId&&mapping.status!=='duplicate_target_conflict'?mapping.sourceGroupId:before.policy?.requisition_category_id??null;return {itemId:row.id,itemVersion:digest(row),previous:before,orderable:orderable.has(row.id),requisitionCategoryId,requisitionCategory:categories.get(requisitionCategoryId)?.label??null,groupChange:requisitionCategoryId!==(before.policy?.requisition_category_id??null)};});
 // Inactive exact targets are not reactivated, and no alternate legacy catalogue row is selected.
 // Scope includes all active rows exposed by the existing native requisition picker.
 const currentState=state(db,s),plan={stateVersion:digest(currentState),tenantId:s.tenant,locationId:s.location,sourceVersion:input.sourceVersion,sourceScope:{tenantId:doc.tenantId,locationId:doc.locationId},sourceActiveCount:doc.source.activeCount,categoryMappings:[...categoryChoices].map(([sourceLabel,category])=>({sourceLabel,categoryId:category.id,label:category.label,sortOrder:category.sortOrder})).sort((a,b)=>a.sourceLabel.localeCompare(b.sourceLabel)),orderableCount:orderable.size,heldSources:held,acknowledgedHolds:acknowledged,holdsAcknowledged:JSON.stringify(held)===JSON.stringify(acknowledged),mappings,changes};
 return {...plan,planVersion:digest(plan)};
}
export function previewNativePurchasingShortlist(db,user,scope,input,options={}){return buildPlan(db,user,scope,input,options)}
function confirmInput(input){if(input?.confirm!==true||input.confirmNoLocalDrafts!==true||!hex(input.expectedPlanVersion)||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>500)fail(400,'Approve the exact plan, confirm all devices have synced with no local drafts, and give a reason.')}
function assertNoPendingClose(db,s){
 if(!table(db,'shifts')||db.prepare("SELECT 1 FROM shifts WHERE closed_at IS NULL LIMIT 1").get())fail(409,'Close all active shifts before changing the purchasing shortlist.');
 for(const name of ['stock_counts','stock_requisitions','shift_reconciliations','stock_closing_purchase_declarations']){if(!table(db,name))continue;const cols=fields(db,name);if(!['tenant_id','location_id','status'].every(k=>cols.includes(k)))fail(409,'Closing draft scope cannot be verified.');if(db.prepare('SELECT 1 FROM '+name+" WHERE tenant_id=? AND location_id=? AND status='draft' LIMIT 1").get(s.tenant,s.location))fail(409,'Finish or reconcile pending closing and requisition drafts before changing the purchasing shortlist.');}
}
function writeAudit(db,user,s,action,plan,prior,next,reason,id=randomUUID()){
 db.prepare('INSERT INTO native_purchasing_shortlist_audit VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,user.id,action,plan.planVersion,plan.sourceVersion,JSON.stringify(prior),JSON.stringify(next),reason,new Date().toISOString());return id;
}
export function applyNativePurchasingShortlist(db,user,s,input,options={}){
 confirmInput(input);if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail(503,'Foreign-key enforcement is required.');
 db.exec('BEGIN IMMEDIATE');try{
  const plan=buildPlan(db,user,s,input,options);
  assertNoPendingClose(db,s);
  if(plan.planVersion!==input.expectedPlanVersion||!plan.holdsAcknowledged||!plan.orderableCount)fail(409,'The plan changed or has unacknowledged holds.');
  const now=new Date().toISOString(),prior=[],next=[],priorState=state(db,s),auditId=randomUUID();
  for(const change of plan.changes){
   // Existing policy is updated only for requisition eligibility. No physical count,
   // frequency, count unit, tolerance, storage, PAR, ingredient category, price or recipe is changed.
   if((change.previous.policy?.requisition_enabled??1)===Number(change.orderable)&&!change.groupChange)continue;
   prior.push(change.previous);
   if(change.previous.policy)db.prepare('UPDATE stock_item_policies SET requisition_enabled=?,requisition_category_id=?,updated_at=? WHERE tenant_id=? AND location_id=? AND item_id=?').run(Number(change.orderable),change.requisitionCategoryId,now,s.tenant,s.location,change.itemId);
   else {const unit=db.prepare('SELECT base_unit FROM food_ingredients WHERE id=?').get(change.itemId).base_unit;db.prepare('INSERT INTO stock_item_policies(tenant_id,location_id,item_id,requisition_enabled,requisition_category_id,count_unit,updated_at) VALUES(?,?,?,?,?,?,?)').run(s.tenant,s.location,change.itemId,Number(change.orderable),change.requisitionCategoryId,unit,now);}
   next.push(snapshot(db,s,change.itemId));
  }
  if(db.prepare('PRAGMA foreign_key_check').all().length)fail(409,'Database relationship validation failed.');
  const eligible=plan.mappings.filter(row=>row.status==='orderable').map(row=>({itemId:row.itemId,termVersion:row.termVersion,group:row.sourceGroup,groupId:row.sourceGroupId}));
  db.prepare('INSERT INTO native_purchasing_shortlist_state VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET source_version=excluded.source_version,plan_version=excluded.plan_version,audit_id=excluded.audit_id,eligible_json=excluded.eligible_json,updated_at=excluded.updated_at').run(s.tenant,s.location,plan.sourceVersion,plan.planVersion,auditId,JSON.stringify(eligible),now);
  writeAudit(db,user,s,'apply',plan,{items:prior,state:priorState},{items:next,state:state(db,s)},input.reason,auditId);db.exec('COMMIT');return {status:'applied',auditId,planVersion:plan.planVersion,orderableCount:plan.orderableCount,heldSources:plan.heldSources,changedCount:next.length};
 }catch(e){db.exec('ROLLBACK');throw e;}
}
export function rollbackNativePurchasingShortlist(db,user,s,input,{env=process.env}={}){
 confirmInput(input);if(!uuid(input.auditId)||db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1)fail(400,'Exact audit and foreign-key verification required.');
 db.exec('BEGIN IMMEDIATE');try{
  authorize(db,user,s,env);
  assertNoPendingClose(db,s);
  const row=db.prepare("SELECT * FROM native_purchasing_shortlist_audit WHERE id=? AND tenant_id=? AND location_id=? AND action='apply'").get(input.auditId,s.tenant,s.location);
  if(!row||row.plan_version!==input.expectedPlanVersion)fail(409,'Exact applied plan unavailable.');
  const old=JSON.parse(row.prior_json),newer=JSON.parse(row.next_json),prior=old.items,next=newer.items;
  if(!Array.isArray(prior)||!Array.isArray(next)||digest(state(db,s))!==digest(newer.state)||newer.state?.audit_id!==input.auditId)fail(409,'The current shortlist no longer matches this audit.');
  if(prior.length!==next.length||next.some((item,i)=>item.itemId!==prior[i].itemId||digest(snapshot(db,s,item.itemId))!==digest(item)))fail(409,'Later policy or category changes require manual reconciliation.');
  for(const previous of prior){
   if(previous.policy){const columns=Object.keys(previous.policy),updates=columns.filter(c=>!['tenant_id','location_id','item_id'].includes(c));db.prepare('UPDATE stock_item_policies SET '+updates.map(c=>c+'=?').join(',')+' WHERE tenant_id=? AND location_id=? AND item_id=?').run(...updates.map(c=>previous.policy[c]),s.tenant,s.location,previous.itemId);}
   else db.prepare('DELETE FROM stock_item_policies WHERE tenant_id=? AND location_id=? AND item_id=?').run(s.tenant,s.location,previous.itemId);
  }
  if(db.prepare('PRAGMA foreign_key_check').all().length)fail(409,'Database relationship validation failed.');
  if(old.state)db.prepare('UPDATE native_purchasing_shortlist_state SET source_version=?,plan_version=?,audit_id=?,eligible_json=?,updated_at=? WHERE tenant_id=? AND location_id=?').run(old.state.source_version,old.state.plan_version,old.state.audit_id,old.state.eligible_json,old.state.updated_at,s.tenant,s.location);
  else db.prepare('DELETE FROM native_purchasing_shortlist_state WHERE tenant_id=? AND location_id=?').run(s.tenant,s.location);
  const auditId=writeAudit(db,user,s,'rollback',{planVersion:row.plan_version,sourceVersion:row.source_version},newer,old,input.reason);db.exec('COMMIT');return {status:'rolled_back',auditId};
 }catch(e){db.exec('ROLLBACK');throw e;}
}

export function handleNativePurchasingShortlist(db,user,s,action,method,body,{env=process.env,readSource=readPinnedSource}={}){
 authorize(db,user,s,env);
 if(action==='categories'){if(method==='GET')return {categories:categoryList(db,s)};if(method==='POST'){const pinned=config(s,env);if(!pinned)fail(503,'Exact purchasing shortlist source is not configured.');let bytes;try{bytes=readSource(pinned.dataDir)}catch{fail(503,'The pinned purchasing source is unavailable.');}sourceManifest(bytes,pinned.sourceVersion,s);return createCategory(db,user,s,body);}fail(405,'This purchasing category action is unavailable.');}
 if(action==='status'&&method==='GET'){
  const current=nativePurchasingShortlist(db,s);let pinned=null;
  try{pinned=config(s,env)}catch{}
  return {configured:!!pinned,active:current.active,sourceVersion:current.stored?.source_version??pinned?.sourceVersion??null,planVersion:current.stored?.plan_version??null,auditId:current.stored?.audit_id??null,approvedCount:current.approvedCount??0,orderableCount:current.eligible.size};
 }
 if(action==='revert'&&method==='POST'){
  if(!keys(body,['auditId','expectedPlanVersion','confirm','confirmNoLocalDrafts','reason']))fail(400,'Invalid rollback request.');
  return rollbackNativePurchasingShortlist(db,user,s,body,{env});
 }
 if(!['preview','apply'].includes(action)||method!=='POST')fail(405,'This purchasing shortlist action is unavailable.');
 const pinned=config(s,env);if(!pinned)fail(503,'Exact purchasing shortlist source is not configured.');
 let sourceBytes;try{sourceBytes=readSource(pinned.dataDir)}catch{fail(503,'The pinned purchasing source is unavailable.');}
 const source=sourceManifest(sourceBytes,pinned.sourceVersion,s);
 if(source.source.activeCount!==68)fail(409,'The approved SBB reference must contain exactly 68 active source identities.');
 const input={...body,sourceVersion:pinned.sourceVersion};
 if(action==='preview'){
  if(!keys(body,['approvedCurrentTerms','unresolvedSourceIds','categoryMappings']))fail(400,'Invalid preview request.');
  return previewNativePurchasingShortlist(db,user,s,input,{env,sourceBytes});
 }
 if(!keys(body,['approvedCurrentTerms','unresolvedSourceIds','categoryMappings','approvedMappings','sourceVersion','expectedPlanVersion','confirm','confirmNoLocalDrafts','reason'])||body.sourceVersion!==pinned.sourceVersion||!Array.isArray(body.approvedMappings)||body.approvedMappings.length>68||body.approvedMappings.some(value=>!keys(value,['sourceId','itemId'])||!Number.isSafeInteger(value.sourceId)||!uuid(value.itemId)))fail(400,'Approve an exact native item mapping and the pinned source version.');
 const preview=previewNativePurchasingShortlist(db,user,s,input,{env,sourceBytes}),mapping=preview.mappings.filter(row=>row.itemId!==null).map(row=>({sourceId:row.sourceId,itemId:row.itemId})).sort((a,b)=>a.sourceId-b.sourceId);
 const approved=body.approvedMappings.map(row=>({sourceId:row.sourceId,itemId:row.itemId})).sort((a,b)=>a.sourceId-b.sourceId);
 if(mapping.length!==68||new Set(mapping.map(row=>row.itemId)).size!==68||digest(approved)!==digest(mapping)||body.expectedPlanVersion!==preview.planVersion)fail(409,'The exact 68 source identities and native approved mappings must be reviewed without duplicates.');
 return applyNativePurchasingShortlist(db,user,s,input,{env,sourceBytes});
}
