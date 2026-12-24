// Location-scoped, explicit procurement mapping. There is deliberately no
// name-based matching, automatic item mutation or historical recipe migration.
import {randomUUID,createHash} from 'node:crypto';
import {buildProcurementSnapshot} from './procurement-source.mjs';
import {toBase,purchasePackBase} from './stock-math.mjs';
const bad=(status,message)=>{throw Object.assign(new Error(message),{status})};
const now=()=>new Date().toISOString();
const round=n=>Math.round((n+Number.EPSILON)*1e6)/1e6;
const table=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const hasColumn=(db,t,c)=>table(db,t)&&db.prepare('PRAGMA table_info('+t+')').all().some(x=>x.name===c);
const scopeContext=s=>({tenant:s.tenant,location:s.location,dedicatedTenant:process.env.PLATFORM_TENANT_ID,allowLegacy:process.env.PLATFORM_TENANT_ID===s.tenant&&process.env.PLATFORM_LOCATION_ID===s.location});
const schemaExists=db=>table(db,'stock_procurement_links');
const scoped=(db,s,id,{active=true}={})=>{
 if(typeof id!=='string'||!id.length||id.length>128)bad(400,'Choose a purchasing item.');
 const owned=scopeContext(s),hasTenant=hasColumn(db,'food_ingredients','tenant_id'),args=[id];
 let condition='';
 if(hasTenant){
  condition=owned.allowLegacy?' AND (tenant_id=? OR tenant_id IS NULL)':' AND tenant_id=?';
  args.push(s.tenant);
 }else if(!owned.allowLegacy)bad(503,'Trusted restaurant scope required.');
 const row=db.prepare('SELECT * FROM food_ingredients WHERE id=?'+condition+(active?' AND active=1':'')).get(...args);
 if(!row)bad(404,'Purchasing item not found.');
 return {...row,tenant_id:row.tenant_id??null};
};
const supplier=(db,id)=>id?db.prepare('SELECT name FROM purchasing_suppliers WHERE id=?').get(id)?.name??null:null;
const verifySupplier=(db,id)=>{if(!id||!db.prepare('SELECT 1 FROM purchasing_suppliers WHERE id=? AND active=1').get(id))bad(409,'Supplier offer requires an active supplier.');};
const physicalKeys=['name','brand','supplier_id','supplier_sku','currency','base_unit','pack_unit','pack_quantity','each_unit','each_quantity','units_per_pack','pack_type'];
const fingerprint=row=>createHash('sha256').update(JSON.stringify(physicalKeys.map(k=>row[k]??null))).digest('hex');
export function procurementAttributionSignature(db,s,id){const row=scoped(db,s,id,{active:false});return {signature:fingerprint(row),base_unit:row.base_unit,active:row.active};}
export function migrateStockProcurement(db){
 db.exec(`CREATE TABLE IF NOT EXISTS stock_procurement_links(
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,source_item_id TEXT NOT NULL REFERENCES food_ingredients(id),inventory_item_id TEXT NOT NULL REFERENCES food_ingredients(id),
 kind TEXT NOT NULL CHECK(kind IN ('offer','requisition_alias')),conversion TEXT NOT NULL CHECK(conversion IN ('same-base','retail-each')),confirmed_items_per_pack INTEGER,
 evidence TEXT NOT NULL,inventory_signature TEXT NOT NULL,source_signature TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
 forward_count INTEGER NOT NULL DEFAULT 0 CHECK(forward_count IN (0,1)),
 version INTEGER NOT NULL DEFAULT 1 CHECK(version>0),actor_id TEXT NOT NULL,updated_at TEXT NOT NULL,
 PRIMARY KEY(tenant_id,location_id,source_item_id),CHECK(source_item_id<>inventory_item_id)
 );
 CREATE UNIQUE INDEX IF NOT EXISTS stock_procurement_one_offer ON stock_procurement_links(tenant_id,location_id,inventory_item_id) WHERE kind='offer' AND active=1;
 CREATE TABLE IF NOT EXISTS stock_purchase_line_terms(line_id TEXT PRIMARY KEY REFERENCES stock_purchase_lines(id),terms_json TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS stock_count_attribution_events(
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,cost_item_id TEXT NOT NULL REFERENCES food_ingredients(id),count_item_id TEXT NOT NULL REFERENCES food_ingredients(id),
 link_version INTEGER NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)),base_unit TEXT NOT NULL CHECK(base_unit IN ('g','ml','each')),
 cost_signature TEXT NOT NULL,count_signature TEXT NOT NULL,effective_at TEXT NOT NULL,actor_id TEXT NOT NULL
 );
 CREATE INDEX IF NOT EXISTS stock_count_attribution_scope ON stock_count_attribution_events(tenant_id,location_id,effective_at);
 CREATE INDEX IF NOT EXISTS stock_count_attribution_source ON stock_count_attribution_events(tenant_id,location_id,cost_item_id,effective_at);`);
 if(!hasColumn(db,'stock_procurement_links','forward_count'))db.exec('ALTER TABLE stock_procurement_links ADD COLUMN forward_count INTEGER NOT NULL DEFAULT 0 CHECK(forward_count IN (0,1))');
}
const links=(db,s)=>schemaExists(db)?db.prepare('SELECT * FROM stock_procurement_links WHERE tenant_id=? AND location_id=? AND active=1 ORDER BY source_item_id').all(s.tenant,s.location):[];
function stockObligations(db,s,affectedIds){
 // Deliberately fail closed even on an empty draft; do not reinterpret an
 // in-progress closing form or orphan a saved supplier request.
 if(db.prepare('SELECT 1 FROM shifts WHERE closed_at IS NULL LIMIT 1').get())bad(409,'Close the trading shift before changing procurement links.');
 if(db.prepare("SELECT 1 FROM stock_counts WHERE tenant_id=? AND location_id=? AND status='draft' LIMIT 1").get(s.tenant,s.location))bad(409,'Submit or resolve draft stock counts before changing procurement links.');
 if(db.prepare("SELECT 1 FROM stock_requisitions WHERE tenant_id=? AND location_id=? AND status='draft' LIMIT 1").get(s.tenant,s.location))bad(409,'Submit or resolve draft requisitions before changing procurement links.');
 const ids=[...new Set(affectedIds.filter(id=>typeof id==='string'&&id.length>0))],placeholders=ids.map(()=>'?').join(',');
 if(ids.length&&db.prepare(`SELECT 1 FROM stock_requisitions r JOIN stock_requisition_items i ON i.requisition_id=r.id WHERE r.tenant_id=? AND r.location_id=? AND r.status NOT IN ('completed','cancelled','rejected') AND i.item_id IN (${placeholders}) LIMIT 1`).get(s.tenant,s.location,...ids))bad(409,'Complete or resolve open requisitions for these items before changing procurement links.');
 if(ids.length&&db.prepare(`SELECT 1 FROM stock_purchases p JOIN stock_purchase_lines l ON l.purchase_id=p.id WHERE p.tenant_id=? AND p.location_id=? AND p.status NOT IN ('completed','cancelled') AND l.item_id IN (${placeholders}) LIMIT 1`).get(s.tenant,s.location,...ids))bad(409,'Complete or resolve open purchases for these items before changing procurement links.');
}
const existsRef=(db,tableName,column,id)=>hasColumn(db,tableName,column)&&!!db.prepare('SELECT 1 FROM '+tableName+' WHERE '+column+'=? LIMIT 1').get(id);
const costRefs=[['recipe_cost_lines','item_id'],['food_recipe_components','ingredient_id'],['food_modifier_ingredients','ingredient_id'],['food_modifier_removal_ingredients','ingredient_id'],['food_manual_recipe_stock_links','ingredient_id']];
const hasCostRefs=(db,id)=>costRefs.some(([t,c])=>existsRef(db,t,c,id));
const forwardSafe=(db,s,source,inventory)=>{
 if(!hasCostRefs(db,source.id))bad(409,'Forward stock attribution requires an existing recipe or modifier stock link.');
 if(!db.prepare('SELECT 1 FROM stock_item_policies WHERE tenant_id=? AND location_id=? AND item_id=? AND count_enabled=1').get(s.tenant,s.location,inventory.id))bad(409,'Choose a configured counted inventory item for forward stock attribution.');
 if(source.base_unit!==inventory.base_unit||!['each','g','ml'].includes(source.base_unit))bad(409,'Forward stock attribution must use the same verified physical base unit.');
};
const sourceRefCheck=(db,s,id,kind)=>{
 // Source records hidden from new requisitions must not be active count identities.
 // Old terminal request rows remain untouched and readable.
 if(db.prepare('SELECT 1 FROM stock_item_policies WHERE tenant_id=? AND location_id=? AND item_id=? AND count_enabled=1').get(s.tenant,s.location,id))bad(409,'This source is already a counted inventory item.');
 if(['stock_count_entries','stock_movements','stock_schedule_items'].some(t=>existsRef(db,t,'item_id',id)))bad(409,'This source has independent stock history or a scheduled count. Review the inventory identity first.');
 if(kind==='offer'&&hasCostRefs(db,id))bad(409,'The supplier-source row is used for recipe or modifier costing. Use a reviewed inventory alias instead.');
};
const guardOwner=(user,s)=>{
 if(user?.role!=='Owner'||user.permissions&&!user.permissions.has('operations.stock.configure')||user.permissions&&!user.permissions.has('operations.purchasing'))bad(403,'Only an owner with stock and purchasing access can manage procurement links.');
 if(!process.env.PLATFORM_TENANT_ID||process.env.PLATFORM_TENANT_ID!==s.tenant||process.env.PLATFORM_LOCATION_ID!==s.location)bad(503,'Trusted restaurant scope required.');
};
const publicLink=(db,s,l)=>{
 const source=scoped(db,s,l.source_item_id,{active:false}),inventory=scoped(db,s,l.inventory_item_id,{active:false});
 let stale=l.active===1&&(fingerprint(source)!==l.source_signature||fingerprint(inventory)!==l.inventory_signature||source.active!==1||inventory.active!==1);
 if(l.active===1&&!stale){try{if(l.kind==='offer'){verifySupplier(db,source.supplier_id);sourceRefCheck(db,s,source.id,'offer')}else {sourceRefCheck(db,s,source.id,'requisition_alias');if(l.forward_count===1)forwardSafe(db,s,source,inventory)}}catch(e){if(e.status===409)stale=true;else throw e}}
 return {...l,source_name:source.name,inventory_name:inventory.name,source_active:source.active,inventory_active:inventory.active,stale};
};
export function listProcurementLinks(db,s,user){
 guardOwner(user,s);return db.prepare('SELECT * FROM stock_procurement_links WHERE tenant_id=? AND location_id=? ORDER BY updated_at DESC,source_item_id').all(s.tenant,s.location).map(l=>publicLink(db,s,l));
}
// Explicit release-controller/operator arm after compatible rollback and exact Test preflight.
// Missing/mismatched scope denies creation and edits; historical reads and disable remain available.
export const procurementActivationAllowed=s=>process.env.V5_PROCUREMENT_ACTIVATION_SCOPE===JSON.stringify([s.tenant,s.location]);
export function saveProcurementLink(db,s,user,body,{disable=false}={}){
 guardOwner(user,s);
 if(!disable&&!procurementActivationAllowed(s))bad(409,'Procurement link activation is not enabled for this location.');
 const id=body.sourceItemId;
 if(typeof id!=='string'||!id.length||id.length>128)bad(400,'Choose a source item.');
 if(!Number.isSafeInteger(body.expectedVersion)||body.expectedVersion<0)bad(400,'Reload the procurement link before saving.');
 db.exec('BEGIN IMMEDIATE');
 try{
  const prior=db.prepare('SELECT * FROM stock_procurement_links WHERE tenant_id=? AND location_id=? AND source_item_id=?').get(s.tenant,s.location,id);
  if((prior?.version??0)!==body.expectedVersion)bad(409,'The procurement link changed. Reload before saving.');
  stockObligations(db,s,[id,prior?.inventory_item_id,body.inventoryItemId]);
  const at=now();
  if(disable){
   if(!prior||prior.active!==1)bad(404,'Active procurement link not found.');
   db.prepare('UPDATE stock_procurement_links SET active=0,version=version+1,actor_id=?,updated_at=? WHERE tenant_id=? AND location_id=? AND source_item_id=?').run(user.id,at,s.tenant,s.location,id);
  }else{
   const source=scoped(db,s,id),inventory=scoped(db,s,body.inventoryItemId);
   if(source.id===inventory.id)bad(400,'Choose two different item records.');
   const kind=body.kind,conversion=body.conversion,evidence=String(body.evidence??'').trim(),forward=body.forwardCount===true?1:0;
   if(body.forwardCount!==undefined&&typeof body.forwardCount!=='boolean')bad(400,'Choose whether to attribute future stock usage.');
   if(forward&&kind!=='requisition_alias')bad(409,'Only a recipe alias can attribute future stock usage.');
   if(!['offer','requisition_alias'].includes(kind)||!['same-base','retail-each'].includes(conversion)||body.reviewed!==true||evidence.length<12||evidence.length>500)bad(400,'Confirm the physical product and enter evidence (12–500 characters).');
   const active=links(db,s).filter(l=>l.source_item_id!==id);
   if(active.some(l=>l.inventory_item_id===source.id||l.source_item_id===inventory.id))bad(409,'Chained or cyclic procurement links are not allowed.');
   if(kind==='offer'&&active.some(l=>l.kind==='offer'&&l.inventory_item_id===inventory.id))bad(409,'An active preferred supplier offer is already linked to this inventory item.');
   sourceRefCheck(db,s,source.id,kind);
   const confirmed=body.confirmedItemsPerPack??null;
   if(kind==='offer'){
    verifySupplier(db,source.supplier_id);
    buildProcurementSnapshot(inventory,source,{inventory_item_id:inventory.id,offer_item_id:source.id,tenant_id:s.tenant,location_id:s.location,verified:true,evidence,conversion,confirmed_items_per_pack:confirmed},scopeContext(s));
   }else if(conversion!=='same-base'||inventory.base_unit!==source.base_unit||confirmed!==null)bad(409,'A requisition-only alias must have the same verified physical base unit.');
   if(forward)forwardSafe(db,s,source,inventory);
   db.prepare(`INSERT INTO stock_procurement_links(tenant_id,location_id,source_item_id,inventory_item_id,kind,conversion,confirmed_items_per_pack,evidence,inventory_signature,source_signature,active,forward_count,version,actor_id,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,1,?,1,?,?) ON CONFLICT(tenant_id,location_id,source_item_id) DO UPDATE SET inventory_item_id=excluded.inventory_item_id,kind=excluded.kind,conversion=excluded.conversion,
    confirmed_items_per_pack=excluded.confirmed_items_per_pack,evidence=excluded.evidence,inventory_signature=excluded.inventory_signature,source_signature=excluded.source_signature,
    active=1,forward_count=excluded.forward_count,version=stock_procurement_links.version+1,actor_id=excluded.actor_id,updated_at=excluded.updated_at`)
    .run(s.tenant,s.location,source.id,inventory.id,kind,conversion,confirmed,evidence,fingerprint(inventory),fingerprint(source),forward,user.id,at);
  }
  const next=db.prepare('SELECT * FROM stock_procurement_links WHERE tenant_id=? AND location_id=? AND source_item_id=?').get(s.tenant,s.location,id);
  const result=publicLink(db,s,next);
  const event=db.prepare('INSERT INTO stock_count_attribution_events(id,tenant_id,location_id,cost_item_id,count_item_id,link_version,active,base_unit,cost_signature,count_signature,effective_at,actor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)');
  if(prior?.active===1&&prior.forward_count===1){
   const activation=db.prepare('SELECT base_unit FROM stock_count_attribution_events WHERE tenant_id=? AND location_id=? AND cost_item_id=? AND count_item_id=? AND active=1 ORDER BY effective_at DESC,rowid DESC LIMIT 1').get(s.tenant,s.location,id,prior.inventory_item_id);
   if(!activation)bad(409,'Prior stock attribution event needs review.');
   event.run(randomUUID(),s.tenant,s.location,id,prior.inventory_item_id,next.version,0,activation.base_unit,prior.source_signature,prior.inventory_signature,at,user.id);
  }
  if(next.active===1&&next.forward_count===1){
   const source=scoped(db,s,id);event.run(randomUUID(),s.tenant,s.location,id,next.inventory_item_id,next.version,1,source.base_unit,next.source_signature,next.inventory_signature,at,user.id);
  }
  db.prepare('INSERT INTO stock_audit VALUES(?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),s.tenant,s.location,'procurement_link',id,user.id,disable?'disabled':'saved',JSON.stringify(prior??null),JSON.stringify(next),at);
  db.exec('COMMIT');return result;
 }catch(e){db.exec('ROLLBACK');throw e}
}
const catalogueLinks=(db,s)=>{const rows=links(db,s);return {hidden:new Map(rows.map(l=>[l.source_item_id,l])),offers:new Map(rows.filter(l=>l.kind==='offer').map(l=>[l.inventory_item_id,l]))}};
const state=(db,s,id,index)=>{const lookup=index||catalogueLinks(db,s);return {hidden:lookup.hidden.get(id),offer:lookup.offers.get(id)};};
export function newRequisitionTerms(db,s,inventory,legacySnapshot,{directPurchase=false,index}={}){
 const {hidden,offer}=state(db,s,inventory.id,index);
 if(hidden)bad(409,'This item is linked to another purchasing entry. Choose the inventory entry.');
 // requisition_enabled controls automatic PAR suggestions, never the manual picker.
 if(!offer)return directPurchase?null:legacySnapshot(db,inventory);
 const source=scoped(db,s,offer.source_item_id),owned=scoped(db,s,inventory.id);
 verifySupplier(db,source.supplier_id);sourceRefCheck(db,s,source.id,'offer');
 if(fingerprint(source)!==offer.source_signature||fingerprint(owned)!==offer.inventory_signature)bad(409,'Supplier pack or inventory terms changed. The owner must review this link.');
 const snap=buildProcurementSnapshot(owned,source,{inventory_item_id:owned.id,offer_item_id:source.id,tenant_id:s.tenant,location_id:s.location,verified:true,evidence:offer.evidence,conversion:offer.conversion,confirmed_items_per_pack:offer.confirmed_items_per_pack},scopeContext(s));
 // Flat supplier terms preserve existing shopping-list rendering. The nested
 // immutable record distinguishes source terms from canonical inventory units.
 const {version,inventory_item_id,offer_item_id,tenant_id,location_id,inventory_base_unit,offer_base_unit,pack_factor,offer_pack_factor,conversion,inventory_cost_pack_factor}=snap;
 const inventory_terms=Object.fromEntries(['base_unit','pack_unit','pack_type','pack_quantity','each_unit','each_quantity'].map(k=>[k,snap.inventory_terms[k]]));
 return {...snap.source_terms,name:owned.name,supplier:supplier(db,source.supplier_id),
  pack_factor:snap.pack_factor,stock_procurement:{version,inventory_item_id,offer_item_id,tenant_id,location_id,inventory_base_unit,offer_base_unit,pack_factor,offer_pack_factor,conversion,inventory_cost_pack_factor,inventory_terms,link_version:offer.version}};
}
export function assertCountTarget(db,s,id){if(state(db,s,id).hidden)bad(409,'This is a linked purchasing source. Count the inventory item instead.');}
export function requisitionDisplay(db,s,row,legacySnapshot,index){
 const blocked={requisition_available:false};
 try{
  const mapped=state(db,s,row.id,index);if(mapped.hidden)return {...blocked,procurement_source_hidden:true};
  if(!mapped.offer)return {requisition_available:true};
  const snap=newRequisitionTerms(db,s,scoped(db,s,row.id),legacySnapshot,{index});
  // No price/evidence/tenant metadata in staff catalogue. The owner can read
  // exact source rows in Purchasing, and the supplier copy uses saved terms.
  const {brand,supplier_sku,supplier,pack_quantity,pack_unit,each_quantity,each_unit,pack_type}=snap;
  return {requisition_available:true,requisition_offer:{brand,supplier_sku,supplier,pack_quantity,pack_unit,each_quantity,each_unit,pack_type,version:snap.stock_procurement.link_version}};
 }catch(e){if(e.status===400||e.status===404||e.status===409)return {...blocked,requisition_link_needs_review:true};throw e}
}
export function decorateRequisitionCatalogue(db,s,rows,legacySnapshot){const index=catalogueLinks(db,s);return rows.map(row=>({...row,...requisitionDisplay(db,s,row,legacySnapshot,index)}));}
export function requisitionToBase(terms,quantity,unit){
 const mapped=terms?.stock_procurement;
 if(!mapped)return toBase(terms,quantity,unit);
 const n=Number(quantity);
 if(!Number.isFinite(n)||n<0||n>1e9)bad(400,'Enter a valid non-negative quantity.');
 return unit==='purchase'?round(n*mapped.pack_factor):toBase(mapped.inventory_terms,n,unit);
}
export function assertMappedTerms(terms,s,id){
 const p=terms?.stock_procurement;
 if(!p)return;
 if(p.tenant_id!==s.tenant||p.location_id!==s.location||p.inventory_item_id!==id||p.version!==1||!Number.isSafeInteger(p.link_version)||p.link_version<1||
   !Number.isFinite(p.pack_factor)||p.pack_factor<=0||p.pack_factor!==terms.pack_factor||p.inventory_base_unit!==p.inventory_terms?.base_unit||
   !p.offer_item_id||p.offer_item_id===id||p.offer_base_unit!==terms.base_unit||
   !['each','g','ml'].includes(p.inventory_base_unit)||!['each','g','ml'].includes(p.offer_base_unit))bad(409,'Saved supplier pack terms are invalid.');
 let stockFactor,offerFactor;
 try{stockFactor=purchasePackBase(p.inventory_terms);offerFactor=purchasePackBase(terms)}catch{bad(409,'Saved supplier pack terms are invalid.')}
 if(stockFactor!==p.inventory_cost_pack_factor||offerFactor!==p.offer_pack_factor||
   !(p.conversion==='same-base'&&p.inventory_base_unit===p.offer_base_unit&&p.pack_factor===offerFactor||
     p.conversion==='retail-each'&&p.inventory_base_unit==='each'&&['g','ml'].includes(p.offer_base_unit)&&terms.pack_unit==='each'&&Number.isSafeInteger(terms.pack_quantity)&&p.pack_factor===terms.pack_quantity))bad(409,'Saved supplier pack terms are invalid.');
}
export function requireProcurementVersion(terms,expected){if(terms?.stock_procurement&&expected!==terms.stock_procurement.link_version)bad(409,'Purchasing pack changed. Reload and review the recorded pack before saving.');}
export function savePurchaseLineTerms(db,lineId,terms,s,itemId){
 if(!terms?.stock_procurement)return;
 assertMappedTerms(terms,s,itemId);
 db.prepare('INSERT INTO stock_purchase_line_terms(line_id,terms_json) VALUES(?,?)').run(lineId,JSON.stringify(terms));
}
export function purchaseLineTerms(db,line,s){
 const raw=db.prepare('SELECT terms_json FROM stock_purchase_line_terms WHERE line_id=?').get(line.id);
 if(!raw)return null;
 let terms;try{terms=JSON.parse(raw.terms_json)}catch{bad(409,'Saved supplier pack terms are invalid.')}
 assertMappedTerms(terms,s,line.item_id);
 if(!terms.stock_procurement)bad(409,'Saved supplier pack terms are invalid.');
 // Verify current ownership but not active: a historical mapped receipt must not
 // fail because the owner later archived the item. No pricing row is modified.
 scoped(db,s,line.item_id,{active:false});
 return terms;
}

// Forecast and configured-par suggestions use the same approved stock-base
// factor as the actual requisition route. Hidden/stale links cannot recommend.
export function procurementPackForRecommendation(db,s,item){
 try{
  const terms=newRequisitionTerms(db,s,item,(_db,row)=>({pack_factor:purchasePackBase(row)}));
  return terms?.pack_factor>0?terms.pack_factor:null;
 }catch(e){if(e.status===400||e.status===404||e.status===409)return null;throw e}
}
export function procurementSourceHidden(db,s,id){return !!state(db,s,id).hidden;}
export function procurementOfferOnly(db,id){
 const s={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};
 if(!s.tenant||!s.location||!schemaExists(db))return false;
 return !!db.prepare("SELECT 1 FROM stock_procurement_links WHERE tenant_id=? AND location_id=? AND source_item_id=? AND kind='offer' AND active=1").get(s.tenant,s.location,id);
}

export function procurementOfferOnlyIds(db){
 const s={tenant:process.env.PLATFORM_TENANT_ID,location:process.env.PLATFORM_LOCATION_ID};
 if(!s.tenant||!s.location||!schemaExists(db))return new Set();
 return new Set(db.prepare("SELECT source_item_id FROM stock_procurement_links WHERE tenant_id=? AND location_id=? AND kind='offer' AND active=1").all(s.tenant,s.location).map(row=>row.source_item_id));
}
