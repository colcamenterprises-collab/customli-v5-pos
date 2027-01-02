import {createHash,randomUUID} from 'node:crypto';
import {costRecipe} from './recipe-costing.mjs';
import {prospectiveRecipePreview} from './prospective-recipe-cost.mjs';
import {purchasePackBase} from './stock-math.mjs';
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const table=(db,n)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(n));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const parse=v=>{try{return JSON.parse(v)}catch{return null}};
const positive=v=>Number.isFinite(v)&&v>0;
const minor=v=>Number.isSafeInteger(v)&&v>=0;
const enabled=env=>Boolean(env.PLATFORM_TENANT_ID&&env.PLATFORM_LOCATION_ID&&env.V5_PROSPECTIVE_COST_REVISION_SCOPE===env.PLATFORM_TENANT_ID+'/'+env.PLATFORM_LOCATION_ID);
const txt=(v,n)=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=n;
const scopeOf=env=>({tenantId:env.PLATFORM_TENANT_ID,locationId:env.PLATFORM_LOCATION_ID});
function initialize(db){db.exec(`CREATE TABLE IF NOT EXISTS verified_recipe_cost_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,recipe_id TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>0),recipe_fingerprint TEXT NOT NULL,preview_fingerprint TEXT NOT NULL,actor_id TEXT NOT NULL,approved_at TEXT NOT NULL,reason TEXT NOT NULL,batch_cost_minor INTEGER NOT NULL CHECK(batch_cost_minor>=0),per_serve_cost_minor INTEGER NOT NULL CHECK(per_serve_cost_minor>=0),lines_json TEXT NOT NULL,UNIQUE(tenant_id,location_id,recipe_id,revision));
CREATE TRIGGER IF NOT EXISTS verified_cost_revision_no_update BEFORE UPDATE ON verified_recipe_cost_revisions BEGIN SELECT RAISE(ABORT,'Approved cost revision is immutable'); END;
CREATE TRIGGER IF NOT EXISTS verified_cost_revision_no_delete BEFORE DELETE ON verified_recipe_cost_revisions BEGIN SELECT RAISE(ABORT,'Approved cost revision is immutable'); END;
CREATE TRIGGER IF NOT EXISTS verified_cost_revision_no_replace BEFORE INSERT ON verified_recipe_cost_revisions WHEN EXISTS(SELECT 1 FROM verified_recipe_cost_revisions WHERE id=NEW.id OR (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND recipe_id=NEW.recipe_id AND revision=NEW.revision)) BEGIN SELECT RAISE(ABORT,'Approved cost revision is immutable'); END;`);}
function current(db,s,id){return table(db,'verified_recipe_cost_revisions')?db.prepare('SELECT * FROM verified_recipe_cost_revisions WHERE tenant_id=? AND location_id=? AND recipe_id=? ORDER BY revision DESC LIMIT 1').get(s.tenantId,s.locationId,id):null}
function identity(db,recipe,recorded){
 const rows=recorded.lines.map(l=>{
  const mapped=!l.item_id&&table(db,'food_manual_recipe_stock_links')?db.prepare('SELECT ingredient_id,stock_unit FROM food_manual_recipe_stock_links WHERE manual_line_id=?').get(l.id):null;
  const itemId=l.item_id||mapped?.ingredient_id||null;
  const item=itemId?db.prepare('SELECT id,active,base_unit,currency,supplier_id,supplier_sku,pack_quantity,pack_unit,each_quantity,each_unit FROM food_ingredients WHERE id=?').get(itemId):null;
  return {lineId:l.id,itemId,mapped,quantity:l.quantity,unit:l.unit_used,type:l.line_type,waste:l.waste_percent,item:item??null};
 });
 return {hash:digest([recipe.id,recipe.updated_at,recipe.yield_quantity,recipe.yield_unit,recipe.waste_percent,recipe.packaging_cost_minor,rows]),rows};
}
function view(row){return row?{id:row.id,revision:row.revision,recipeId:row.recipe_id,approvedAt:row.approved_at,actorId:row.actor_id,reason:row.reason,batchCostMinor:row.batch_cost_minor,perServeCostMinor:row.per_serve_cost_minor,recipeFingerprint:row.recipe_fingerprint,lines:parse(row.lines_json)}:null;}
export function approveProspectiveCost({db,user,env=process.env,body,clock=Date.now}){
 if(!enabled(env))fail(409,'Prospective cost revisions are not enabled.');
 if(user?.role!=='Owner'||user.device||!txt(user.id,128))fail(403,'Owner Dashboard access required.');
 const s=scopeOf(env),b=body||{};
 if(Object.keys(b).some(k=>!['recipeId','selections','fingerprint','expectedRevision','confirm','reason','packEvidence'].includes(k))||b.confirm!==true||!txt(b.reason,500)||!Number.isSafeInteger(b.expectedRevision)||b.expectedRevision<0||typeof b.fingerprint!=='string'||!Array.isArray(b.packEvidence)||b.packEvidence.length>150||new Set(b.packEvidence.map(x=>x?.lineId)).size!==b.packEvidence.length)fail(400,'Explicit approval, revision, reason and exact pack evidence are required.');
 db.exec('BEGIN IMMEDIATE');
 try{
  const preview=prospectiveRecipePreview({db,user,...s,recipeId:b.recipeId,selections:b.selections,clock});
  if(preview.status!=='available'||preview.fingerprint!==b.fingerprint||!minor(preview.prospectiveBatchCostMinor)||!minor(preview.prospectiveCostPerServeMinor))fail(409,'Recipe or purchase evidence changed or is incomplete. Recalculate preview.');
  const prior=current(db,s,b.recipeId);
  if((prior?.revision??0)!==b.expectedRevision)fail(409,'Cost revision changed. Reload before approval.');
  const recipe=db.prepare('SELECT * FROM food_recipes WHERE id=?').get(b.recipeId),recorded=costRecipe(db,recipe),id=identity(db,recipe,recorded);
  if(b.packEvidence.length!==preview.lines.length)fail(400,'Confirm every recipe line pack and supplier SKU.');
  const lines=preview.lines.map(l=>{
   const e=b.packEvidence.find(x=>x?.lineId===l.lineId),cur=id.rows.find(x=>x.lineId===l.lineId),item=cur?.item;
   if(l.candidates[0]?.receivedAt!==l.evidence.receivedAt)fail(409,'A newer qualifying purchase receipt exists. Reload the current cost evidence.');
   if(!e||Object.keys(e).some(k=>!['lineId','supplierSku','packQuantityBase','packCount','invoiceReference'].includes(k))||!txt(e.supplierSku,120)||!txt(e.invoiceReference,200)||!positive(e.packQuantityBase)||!Number.isSafeInteger(e.packCount)||e.packCount<=0||!item||item.active!==1||item.supplier_sku!==e.supplierSku||item.supplier_id!==l.evidence.supplierId||item.currency!==preview.currency||item.base_unit!==l.baseUnit||Math.abs(purchasePackBase(item)-e.packQuantityBase)>1e-6||Math.abs(e.packCount*e.packQuantityBase-l.evidence.purchaseQuantityBase)>1e-6)fail(409,'Correct the canonical supplier SKU and measured purchasing pack before cost approval.');
   const observed=db.prepare('SELECT pack_cost_minor FROM food_ingredients WHERE id=?').get(l.ingredientId)?.pack_cost_minor;if(!minor(observed))fail(409,'Current catalogue price requires review before approval.');
   return {...l,evidence:{...l.evidence,cataloguePackCostMinorAtApproval:observed,confirmedSupplierSku:e.supplierSku,confirmedPackQuantityBase:e.packQuantityBase,confirmedPackCount:e.packCount,ownerInvoiceReference:e.invoiceReference,source:'owner_attested_recorded_receipt'},candidates:undefined};
  });
  const priceByItem=new Map();for(const l of lines){const prev=priceByItem.get(l.ingredientId);if(prev!==undefined&&Math.abs(prev-l.evidence.unitCostMinor)>1e-9)fail(409,'One ingredient has conflicting approved receipt prices. Choose a consistent cost source.');priceByItem.set(l.ingredientId,l.evidence.unitCostMinor);}
  initialize(db);const newId=randomUUID(),at=new Date(clock()).toISOString();
  db.prepare('INSERT INTO verified_recipe_cost_revisions(id,tenant_id,location_id,recipe_id,revision,recipe_fingerprint,preview_fingerprint,actor_id,approved_at,reason,batch_cost_minor,per_serve_cost_minor,lines_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(newId,s.tenantId,s.locationId,b.recipeId,b.expectedRevision+1,id.hash,preview.fingerprint,user.id,at,b.reason,preview.prospectiveBatchCostMinor,preview.prospectiveCostPerServeMinor,JSON.stringify(lines));
  const approved=current(db,s,b.recipeId);db.exec('COMMIT');return view(approved);
 }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
}
// Checkout only; no previous snapshot changes. A stale revision cannot silently reprice.
function receiptStillMatches(db,s,a){
 const e=a.evidence;
 const rows=db.prepare(`SELECT r.id,r.line_id,r.usable_base,r.rejected_base,r.received_at,l.item_id,l.supplier_id,l.purchased_base,l.received_base,l.rejected_base AS line_rejected,l.total_price_minor,p.id purchase_id,p.purchased_at,p.status,ra.next_json receipt_proof,pa.next_json purchase_proof
 FROM stock_receipts r JOIN stock_purchase_lines l ON l.id=r.line_id AND l.purchase_id=r.purchase_id
 JOIN stock_purchases p ON p.id=r.purchase_id AND p.tenant_id=r.tenant_id AND p.location_id=r.location_id
 LEFT JOIN stock_audit ra ON ra.tenant_id=r.tenant_id AND ra.location_id=r.location_id AND ra.entity='receipt' AND ra.entity_id=r.id AND ra.action='confirmed'
 LEFT JOIN stock_audit pa ON pa.tenant_id=r.tenant_id AND pa.location_id=r.location_id AND pa.entity='purchase' AND pa.entity_id=p.id AND pa.action='recorded'
 WHERE r.id=? AND r.tenant_id=? AND r.location_id=?`).all(e.receiptId,s.tenantId,s.locationId);
 if(rows.length!==1)return false;const r=rows[0],proof=parse(r.receipt_proof),purchase=parse(r.purchase_proof),matches=Array.isArray(purchase)?purchase.filter(x=>x?.itemId===a.ingredientId&&x.purchased===e.purchaseQuantityBase&&x.price===e.priceMinor):[];
 return r.status==='completed'&&r.purchase_id===e.purchaseId&&r.item_id===a.ingredientId&&r.supplier_id===e.supplierId&&r.purchased_base===e.purchaseQuantityBase&&r.received_base===e.purchaseQuantityBase&&r.usable_base===e.purchaseQuantityBase&&r.rejected_base===0&&r.line_rejected===0&&r.total_price_minor===e.priceMinor&&r.purchased_at===e.effectiveAt&&r.received_at===e.receivedAt&&proof?.receiptBaseUnit===e.baseUnit&&proof.lineId===r.line_id&&proof.usable===r.usable_base&&proof.rejected===0&&matches.length===1;
}
export function prospectiveCostForSale(db,recipe,recorded,{env=process.env,lineId}={}){
 if(!enabled(env)||!recorded||!lineId)return recorded;
 const held=status=>({...recorded,lines:recorded.lines.map(l=>({...l,cost_revision_status:status}))});
 if(!table(db,'verified_recipe_cost_revisions'))return held('not_approved');
 const s=scopeOf(env);
 try{
  const order=db.prepare('SELECT o.tenant_id,o.created_at FROM order_items i JOIN orders o ON o.id=i.order_id WHERE i.id=?').get(lineId);
  const markers=db.prepare('SELECT tenant_id,location_id FROM stock_settings LIMIT 2').all();
  if(order?.tenant_id!==s.tenantId||markers.length!==1||markers[0].tenant_id!==s.tenantId||markers[0].location_id!==s.locationId)return held('review_required');
  const row=current(db,s,recipe.id);if(!row)return held('not_approved');
  if(!Number.isFinite(Date.parse(order.created_at))||!Number.isFinite(Date.parse(row.approved_at))||Date.parse(order.created_at)<Date.parse(row.approved_at))return held('review_required');
  const approved=parse(row.lines_json),id=identity(db,recipe,recorded);
  if(row.recipe_fingerprint!==id.hash||!Array.isArray(approved)||approved.length!==recorded.lines.length||!minor(row.per_serve_cost_minor)||!minor(row.batch_cost_minor))return held('review_required');
  const stale=approved.some(a=>{try{
   const e=a.evidence,item=db.prepare('SELECT pack_cost_minor FROM food_ingredients WHERE id=?').get(a.ingredientId);
   if(!minor(e?.cataloguePackCostMinorAtApproval)||item?.pack_cost_minor!==e.cataloguePackCostMinorAtApproval||!Number.isFinite(Date.parse(e.receivedAt))||!receiptStillMatches(db,s,a))return true;
   return Boolean(db.prepare("SELECT 1 FROM stock_receipts r JOIN stock_purchase_lines l ON l.id=r.line_id AND l.purchase_id=r.purchase_id JOIN stock_purchases p ON p.id=r.purchase_id AND p.tenant_id=r.tenant_id AND p.location_id=r.location_id WHERE r.tenant_id=? AND r.location_id=? AND l.item_id=? AND r.usable_base>0 AND r.received_at>? LIMIT 1").get(s.tenantId,s.locationId,a.ingredientId,e.receivedAt));
  }catch{return true}});
  const lines=recorded.lines.map(l=>{const a=approved.find(x=>x.lineId===l.id);if(!a||!minor(a.prospectiveCostMinor))throw Error('Cost revision invalid');return {...l,quantity_base:a.quantityBase,quantity_base_unit:a.baseUnit,cost_minor:a.prospectiveCostMinor,cost_source:'approved purchase revision',cost_revision_id:row.id,cost_revision_status:stale?'review_required':'approved',cost_evidence:{receiptId:a.evidence.receiptId,purchaseId:a.evidence.purchaseId,supplierId:a.evidence.supplierId,baseUnit:a.evidence.baseUnit,unitCostMinor:a.evidence.unitCostMinor,effectiveAt:a.evidence.effectiveAt,source:'owner_attested_recorded_receipt'}};});
  return {...recorded,lines,cost_per_serve_minor:row.per_serve_cost_minor,total_cost_minor:row.batch_cost_minor,cost_revision_id:row.id};
 }catch{return held('review_required')}
}
export function handleProspectiveCostRevision({db,user,url,p,method,b,res,send,env=process.env}){
 if(p!=='/recipe-costing/verified-revision')return false;
 try{
  if(!enabled(env))fail(409,'Prospective cost revisions are not enabled.');
  if(user?.role!=='Owner'||user.device)fail(403,'Owner Dashboard access required.');
  const s=scopeOf(env);
  if(method==='POST'&&!url.search){send(res,201,{revision:approveProspectiveCost({db,user,env,body:b})});return true}
  if(method==='GET'&&url.searchParams.getAll('recipeId').length===1&&[...url.searchParams.keys()].every(k=>k==='recipeId')){
   const recipeId=url.searchParams.get('recipeId');prospectiveRecipePreview({db,user,...s,recipeId});send(res,200,{revision:view(current(db,s,recipeId))});return true;
  }fail(405,'Choose exact recipe revision action.');
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Prospective cost revision could not be verified.'});return true}
}
