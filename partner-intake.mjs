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
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','held','rejected')),rejected_by TEXT,rejected_at TEXT,held_by TEXT,held_at TEXT,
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
function page(req,res){
 const nonce=randomBytes(18).toString('base64url');
 const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Partner order request</title><style nonce="${nonce}">body{margin:0;background:#f6f7f9;color:#20242a;font:16px system-ui}main{margin:auto;max-width:700px;padding:16px}section,article{background:white;border:1px solid #dce1e7;border-radius:12px;padding:16px;margin:12px 0}label{display:block;margin:12px 0}input,button{font:inherit;padding:10px;border:1px solid #aab4c0;border-radius:8px}input:not([type=checkbox]){max-width:100%;box-sizing:border-box}button{background:#161d29;color:white;cursor:pointer;width:100%}button:disabled{opacity:.5}small{display:block}</style></head><body><main><h1>Partner order request</h1><p id="venue"></p><p>Send a request to the restaurant. Nothing is charged or confirmed until staff accept it.</p><div id="menu"></div><section><label>First name <input id="name" maxlength="80" autocomplete="given-name"></label><label>Mobile <input id="phone" type="tel" maxlength="30" autocomplete="tel"></label><label><input id="consent" type="checkbox"> I agree to share these details with the restaurant to review and fulfil this order request.</label><strong id="total"></strong><p id="status" role="status" aria-live="polite"></p><button id="submit" disabled>Send unpaid request</button></section></main><script nonce="${nonce}">
const el=id=>document.getElementById(id),make=(tag,text)=>{const x=document.createElement(tag);if(text!==undefined)x.textContent=text;return x};const token=location.hash.slice(1);let session='',fee=0,rows=[],busy=false,requestKey=crypto.randomUUID(),lastPayload='';const keyName='partner-request-key:'+token;try{requestKey=sessionStorage.getItem(keyName)||requestKey;sessionStorage.setItem(keyName,requestKey)}catch{}
const format=n=>(n/100).toFixed(2);const status=t=>{el('status').textContent=t};
async function api(path,method='GET',body){const r=await fetch(new URL(path,location.href),{method,headers:{...(body?{'Content-Type':'application/json'}:{}),...(session?{'X-Partner-Session':session}:{})},body:body?JSON.stringify(body):undefined,credentials:'omit',cache:'no-store'});const data=await r.json();if(!r.ok)throw Error(data.message||'Request unavailable');return data}
function cart(){let subtotal=0;const items=[];for(const row of rows){const quantity=Number(row.qty.value);if(!quantity)continue;const modifiers=[];let unit=row.p.priceMinor;for(const opt of row.options){const q=Number(opt.input.value);if(q>0){modifiers.push({optionId:opt.option.id,quantity:q});unit+=opt.option.price_minor*q}}items.push({productId:row.p.id,quantity,modifiers,instructions:row.note.value});subtotal+=unit*quantity}return {items,total:subtotal+fee}}
function redraw(){const x=cart();el('total').textContent='Food + delivery: '+format(x.total);el('submit').disabled=busy||!x.items.length}
function number(max){const x=make('input');x.type='number';x.min='0';x.max=String(max);x.step='1';x.value='0';x.addEventListener('input',redraw);return x}
function labelled(node,text,input){const l=make('label',text+' ');l.append(input);node.append(l)}
function render(data){fee=data.deliveryFeeMinor;el('venue').textContent=data.venueName+' · '+data.address+' · Delivery '+format(fee);for(const p of data.menu){const a=make('article'),qty=number(20),note=make('input'),options=[];a.append(make('h2',p.name),make('p',p.category+' · '+format(p.priceMinor)));labelled(a,'Quantity',qty);for(const g of p.modifiers){a.append(make('h3',g.name),make('small','Select '+g.min+'–'+(g.unlimited?'as needed':g.max)));for(const option of g.options){const input=number(20);labelled(a,option.name+' (+ '+format(option.price_minor)+')',input);options.push({option,input})}}note.maxLength=200;labelled(a,'Item notes (optional)',note);note.addEventListener('input',redraw);el('menu').append(a);rows.push({p,qty,note,options})}if(!rows.length)status('Online menu unavailable. Please contact the restaurant.');redraw()}
el('submit').addEventListener('click',async()=>{if(busy)return;const x=cart();if(!el('consent').checked){status('Please confirm consent');return}const payload={name:el('name').value,phone:el('phone').value,consent:true,items:x.items,expectedTotalMinor:x.total};const signature=JSON.stringify(payload);if(lastPayload&&signature!==lastPayload){status('The previous request may have been received. Restore the original details or contact the restaurant before changing it.');return}lastPayload=signature;busy=true;redraw();try{const r=await api('request','POST',{...payload,idempotencyKey:requestKey});status('Request '+r.requestId+' · '+r.status+'. Not paid or confirmed.');try{sessionStorage.setItem('partner-request-result:'+token,JSON.stringify({requestId:r.requestId,status:r.status}))}catch{}el('submit').textContent='Request sent';el('submit').disabled=true}catch(e){status(e.message+' — retry the same request if uncertain.');busy=false;redraw()}});
async function start(){if(!/^[A-Za-z0-9_-]{32}$/.test(token)){status('Partner QR unavailable');return}let previous='';try{previous=sessionStorage.getItem('partner-session:'+token)||''}catch{}session=previous;try{const s=await api('session','POST',{token});session=s.session;try{sessionStorage.setItem('partner-session:'+token,session)}catch{}render(await api('menu'));try{const saved=JSON.parse(sessionStorage.getItem('partner-request-result:'+token)||'null');if(saved?.requestId){busy=true;redraw();status('Request '+saved.requestId+' was sent. Contact the restaurant to confirm.');el('submit').textContent='Request sent'}}catch{}}catch(e){status(e.message);if(previous){try{sessionStorage.removeItem('partner-session:'+token)}catch{}status('Session expired. Refresh to start again.')}}}start();
</script></body></html>`;
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});res.end(html);
}

export function publicPartnerIntake({db,p,method,b,req,res,send}){
 if(!p.startsWith('/partner-intake/'))return false;
 const s=scope();b=b||{};
 if(p==='/partner-intake/page'&&method==='GET'){page(req,res);return true}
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
  const rows=db.prepare('SELECT id,customer_name,customer_phone,items_json,venue_name,address_snapshot,food_minor,fee_minor,total_minor,created_at,status FROM partner_intake_requests WHERE tenant_id=? AND location_id=? AND status IN(\'pending\',\'held\') ORDER BY created_at LIMIT 100').all(s.tenant,s.location);
  send(res,200,{requests:rows});return true;
 }
 if(p==='/partners/intake/hold'&&method==='POST'){
  db.exec('BEGIN IMMEDIATE');
  try{
   const a=db.prepare("SELECT * FROM partner_intake_requests WHERE id=? AND tenant_id=? AND location_id=? AND status IN('pending','held')").get(String(b?.id||''),s.tenant,s.location);
   if(!a)fail(409,'Request unavailable');
   const enabled=db.prepare('SELECT enabled FROM partner_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)?.enabled;
   let armed=false;try{armed=JSON.parse(process.env.V5_PARTNERS_ACTIVATION_SCOPE||'[]').some(x=>x?.tenantId===s.tenant&&x.locationId===s.location)}catch{}
   if(!enabled||!armed)fail(409,'Partners is disabled');
   const venue=db.prepare('SELECT v.* FROM partner_venues v JOIN partner_qr q ON q.venue_id=v.id AND q.tenant_id=v.tenant_id AND q.location_id=v.location_id JOIN partner_scan_sessions sc ON sc.qr_id=q.id AND sc.venue_id=v.id AND sc.tenant_id=v.tenant_id AND sc.location_id=v.location_id WHERE v.tenant_id=? AND v.location_id=? AND v.id=? AND q.id=? AND sc.id=? AND v.active=1 AND q.active=1 AND sc.expires_at>?').get(s.tenant,s.location,a.venue_id,a.qr_id,a.scan_id,now());
   if(!venue||venue.name!==a.venue_name||venue.address!==a.address_snapshot||venue.delivery_fee_minor!==a.fee_minor)fail(409,'Venue or delivery terms changed; request needs review');
   const saved=JSON.parse(a.items_json),catalogue=new Map(active(db,s).map(x=>[x.id,x]));let sum=0;
   for(const x of saved){
    const m=catalogue.get(x.productId);if(!m||x.modifiers.some(o=>!m.modifiers.some(g=>g.options.some(v=>v.id===o.optionId))))fail(409,'Menu option changed');
    const product=db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=? AND active=1 AND available=1').get(x.productId,s.tenant);
    const line=priceOrderLine(db,x,product);
    if(line.price!==x.priceMinor||product.name!==x.name||JSON.stringify(line.modifiers)!==JSON.stringify(x.modifierSnapshot))fail(409,'Menu or price changed; request needs review');
    sum+=line.price*x.quantity;
   }
   if(sum!==a.food_minor||sum+a.fee_minor!==a.total_minor)fail(409,'Amount changed; request needs review');
   if(a.status==='pending')db.prepare("UPDATE partner_intake_requests SET status='held',held_by=?,held_at=? WHERE id=? AND tenant_id=? AND location_id=? AND status='pending'").run(user.id,now(),a.id,s.tenant,s.location);
   else if(a.held_by!==user.id)fail(409,'Request held by another owner');
   db.exec('COMMIT');send(res,200,{requestId:a.id,status:'held',cart:{items:saved.map(({productId,quantity,modifiers,instructions})=>({productId,quantity,modifiers,instructions})),foodMinor:a.food_minor,deliveryFeeMinor:a.fee_minor,expectedTotalMinor:a.total_minor,venueName:a.venue_name,address:a.address_snapshot},message:'Unpaid request held for staff review. No sale or kitchen ticket created.'});return true;
  }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
 }
 if(p==='/partners/intake/reject'&&method==='POST'){
  const r=db.prepare("UPDATE partner_intake_requests SET status='rejected',rejected_by=?,rejected_at=? WHERE id=? AND tenant_id=? AND location_id=? AND status IN('pending','held')").run(user.id,now(),String(b?.id||''),s.tenant,s.location);
  if(!r.changes)fail(409,'Request unavailable');send(res,200,{ok:true});return true;
 }
 fail(404,'Route not found');
}
