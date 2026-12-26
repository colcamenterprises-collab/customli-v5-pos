import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {beginPartnerScan,resolvePartnerContext} from './partners.mjs';
import {priceOrderLine} from './phase1-order.mjs';
import {baseChannel,channelFor,priceFor} from './sales-channels.mjs';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const now=()=>new Date().toISOString(), digest=x=>createHash('sha256').update(x).digest('hex');
function scope(){
 const tenant=process.env.PLATFORM_TENANT_ID,location=process.env.PLATFORM_LOCATION_ID;
 try {if(tenant&&location&&JSON.parse(process.env.V5_PARTNER_INTAKE_SCOPE||'[]').some(x=>x?.tenantId===tenant&&x.locationId===location))return {tenant,location};}catch{}
 fail(404,'Partner ordering is unavailable');
}
export function migratePartnerIntake(db){
 db.exec(`CREATE TABLE IF NOT EXISTS partner_intake_requests(
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 scan_id TEXT NOT NULL REFERENCES partner_scan_sessions(id), venue_id TEXT NOT NULL, qr_id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL,request_hash TEXT NOT NULL,
 customer_name TEXT NOT NULL,customer_phone TEXT NOT NULL,items_json TEXT NOT NULL,
 venue_name TEXT NOT NULL,address_snapshot TEXT NOT NULL,fee_minor INTEGER NOT NULL,
 food_minor INTEGER NOT NULL,total_minor INTEGER NOT NULL,created_at TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','rejected')),rejected_by TEXT,rejected_at TEXT,
 UNIQUE(tenant_id,location_id,scan_id,idempotency_key));
 CREATE INDEX IF NOT EXISTS partner_intake_pending_idx ON partner_intake_requests(tenant_id,location_id,status,created_at)`);
}
function context(db,req){const secret=req.headers['x-partner-session'];return resolvePartnerContext(db,secret);}
function active(db,s){
 const c=channelFor(db,baseChannel);
 if(!c||c.kind!=='direct')fail(409,'Direct ordering is unavailable');
 const rows=db.prepare('SELECT id,name,category,price FROM products WHERE tenant_id=? AND active=1 AND available=1 ORDER BY sort_order,name LIMIT 1000').all(s.tenant);
 const groups= id=>db.prepare('SELECT g.* FROM modifier_groups g JOIN product_modifier_groups pg ON pg.group_id=g.id WHERE pg.product_id=? AND g.active=1 ORDER BY g.sort_order,g.id').all(id);
 return rows.flatMap(p=>{
  const g=groups(p.id),base=priceFor(db,p.id,baseChannel);
  // Never expose unscoped historical catalogue rows or unverified modifiers.
  if(!Number.isSafeInteger(base)||base<0||g.some(x=>x.tenant_id!==s.tenant))return [];
  const modifiers=g.map(x=>({id:x.id,name:x.name,min:x.min_select,max:x.max_select,unlimited:Boolean(x.max_unlimited),options:db.prepare('SELECT id,name,price_minor,default_quantity FROM modifier_options WHERE group_id=? AND tenant_id=? AND active=1 ORDER BY sort_order,id').all(x.id,s.tenant)}));
  if(modifiers.some(x=>!x.options.length&&x.min>0))return [];
  return [{id:p.id,name:p.name,category:p.category,priceMinor:base,modifiers}];
 });
}
function norm(b){
 const name=typeof b?.name==='string'?b.name.trim():'',phone=typeof b?.phone==='string'?b.phone.trim():'';
 if(!name||name.length>80||!/^[+0-9 ()-]{5,30}$/.test(phone)||b.consent!==true)fail(400,'Enter name, phone and consent');
 if(!/^[a-zA-Z0-9_-]{16,80}$/.test(b.idempotencyKey||''))fail(400,'Invalid request identifier');
 if(!Array.isArray(b.items)||!b.items.length||b.items.length>40)fail(400,'Choose menu items');
 const items=b.items.map(x=>{
  if(typeof x?.productId!=='string'||x.productId.length>100||!Number.isSafeInteger(x.quantity)||x.quantity<1||x.quantity>20||x.modifiers!==undefined&&!Array.isArray(x.modifiers)||(x.modifiers||[]).length>30)fail(400,'Invalid menu item');
  const modifiers=(x.modifiers||[]).map(m=>{if(typeof m?.optionId!=='string'||m.optionId.length>100||!Number.isSafeInteger(m.quantity)||m.quantity<1||m.quantity>20)fail(400,'Invalid menu option');return {optionId:m.optionId,quantity:m.quantity}}).sort((a,b)=>a.optionId.localeCompare(b.optionId));
  const instructions=typeof x.instructions==='string'?x.instructions.trim():'';
  if(instructions.length>200)fail(400,'Item notes too long');
  return {productId:x.productId,quantity:x.quantity,modifiers,instructions};
 });
 return {name,phone,idempotencyKey:b.idempotencyKey,items};
}
export function publicPartnerIntake({db,p,method,b,req,res,send}){
 if(!p.startsWith('/partner-intake/'))return false;
 const s=scope();b=b||{};
 if(p==='/partner-intake/session'&&method==='POST'){
  // Per-tenant bound before issuing further sessions; existing server-generated session can resume.
  const prior=req.headers['x-partner-session'];
  if(prior){if(!/^[A-Za-z0-9_-]{43}$/.test(prior))fail(404,'Partner session unavailable');context(db,req);const ctx=beginPartnerScan(db,b.token,prior);send(res,200,{session:prior,...ctx});return true}
  if(db.prepare('SELECT count(*) n FROM partner_scan_sessions WHERE tenant_id=? AND location_id=? AND created_at>=?').get(s.tenant,s.location,new Date(Date.now()-3600000).toISOString()).n>=120)fail(429,'Too many requests');
  const secret=randomBytes(32).toString('base64url'),ctx=beginPartnerScan(db,b.token,secret);
  send(res,201,{session:secret,...ctx});return true;
 }
 const ctx=context(db,req);
 if(p==='/partner-intake/menu'&&method==='GET'){send(res,200,{venueName:ctx.name,address:ctx.address,deliveryFeeMinor:ctx.deliveryFeeMinor,menu:active(db,s)});return true}
 if(p==='/partner-intake/request'&&method==='POST'){
  const a=norm(b),signature=digest(JSON.stringify(a));
  db.exec('BEGIN IMMEDIATE');
  try {
   const prior=db.prepare('SELECT id,request_hash,status FROM partner_intake_requests WHERE tenant_id=? AND location_id=? AND scan_id=? AND idempotency_key=?').get(s.tenant,s.location,ctx.scanId,a.idempotencyKey);
   if(prior){if(prior.request_hash!==signature)fail(409,'Request changed');db.exec('COMMIT');send(res,200,{requestId:prior.id,status:prior.status});return true}
   if(db.prepare('SELECT count(*) n FROM partner_intake_requests WHERE tenant_id=? AND location_id=? AND scan_id=?').get(s.tenant,s.location,ctx.scanId).n>=3)fail(429,'Too many requests');
   const catalogue=new Map(active(db,s).map(x=>[x.id,x]));
   const items=a.items.map(x=>{
    const m=catalogue.get(x.productId);if(!m)fail(409,'Menu item unavailable');
    if(x.modifiers.some(o=>!m.modifiers.some(g=>g.options.some(v=>v.id===o.optionId))))fail(409,'Menu option unavailable');
    const product=db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=? AND active=1 AND available=1').get(x.productId,s.tenant);
    const line=priceOrderLine(db,x,product);return {...x,name:product.name,priceMinor:line.price,modifierSnapshot:line.modifiers};
   });
   const food=items.reduce((sum,x)=>sum+x.priceMinor*x.quantity,0),total=food+ctx.deliveryFeeMinor;
   if(!Number.isSafeInteger(total)||total>100000000||b.expectedTotalMinor!==total)fail(409,'Order total changed; review again');
   const id=randomUUID();
   db.prepare('INSERT INTO partner_intake_requests(id,tenant_id,location_id,scan_id,venue_id,qr_id,idempotency_key,request_hash,customer_name,customer_phone,items_json,venue_name,address_snapshot,fee_minor,food_minor,total_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,ctx.scanId,ctx.venueId,ctx.qrId,a.idempotencyKey,signature,a.name,a.phone,JSON.stringify(items),ctx.name,ctx.address,ctx.deliveryFeeMinor,food,total,now());
   db.exec('COMMIT');send(res,201,{requestId:id,status:'pending'});return true;
  }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
 }
 fail(404,'Route not found');
}
export function ownerPartnerIntake({db,p,method,b,user,res,send}){
 if(!p.startsWith('/partners/intake'))return false;
 const s=scope();if(user?.role!=='Owner'||user.device||user.tenantId!==s.tenant||user.onboardingLocationId!==s.location)fail(403,'Owner access required');
 if(p==='/partners/intake'&&method==='GET'){
  const rows=db.prepare('SELECT id,customer_name,customer_phone,items_json,venue_name,address_snapshot,food_minor,fee_minor,total_minor,created_at,status FROM partner_intake_requests WHERE tenant_id=? AND location_id=? AND status=\'pending\' ORDER BY created_at LIMIT 100').all(s.tenant,s.location);
  send(res,200,{requests:rows});return true;
 }
 if(p==='/partners/intake/reject'&&method==='POST'){
  const r=db.prepare("UPDATE partner_intake_requests SET status='rejected',rejected_by=?,rejected_at=? WHERE id=? AND tenant_id=? AND location_id=? AND status='pending'").run(user.id,now(),String(b?.id||''),s.tenant,s.location);
  if(!r.changes)fail(409,'Request unavailable');send(res,200,{ok:true});return true;
 }
 fail(404,'Route not found');
}
