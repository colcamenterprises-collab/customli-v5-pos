import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {beginPartnerScan,resolvePartnerContext} from './partners.mjs';
import {deliveryFeePolicy,captureDeliveryFeeTerms,resolveDeliveryCharge,snapshotDeliveryCharge} from './partner-delivery-charges.mjs';
const feeOptions={integrated:true};
import {priceOrderLine} from './phase1-order.mjs';
import {baseChannel,channelFor,priceFor} from './sales-channels.mjs';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const now=()=>new Date().toISOString(), digest=x=>createHash('sha256').update(x).digest('hex');
function scope(){
 const tenant=process.env.PLATFORM_TENANT_ID,location=process.env.PLATFORM_LOCATION_ID;
 try {const grants=JSON.parse(process.env.V5_PARTNER_INTAKE_SCOPE||'[]').filter(x=>x?.tenantId===tenant&&x.locationId===location);const grant=grants.length===1?grants[0]:null;if(tenant&&location&&grant)return {tenant,location,channelId:typeof grant.channelId==='string'&&grant.channelId?grant.channelId:baseChannel};}catch{}
 fail(404,'Partner ordering is unavailable');
}
export function migratePartnerIntake(db){
 db.exec(`CREATE TABLE IF NOT EXISTS partner_intake_requests(
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 scan_id TEXT NOT NULL REFERENCES partner_scan_sessions(id), venue_id TEXT NOT NULL, qr_id TEXT NOT NULL, channel_id TEXT NOT NULL,
 idempotency_key TEXT NOT NULL,request_hash TEXT NOT NULL,
 customer_name TEXT NOT NULL,customer_phone TEXT NOT NULL,items_json TEXT NOT NULL,
 venue_name TEXT NOT NULL,address_snapshot TEXT NOT NULL,fee_minor INTEGER NOT NULL,
 food_minor INTEGER NOT NULL,total_minor INTEGER NOT NULL,created_at TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN('pending','held','rejected','paid')),rejected_by TEXT,rejected_at TEXT,held_by TEXT,held_at TEXT,paid_order_id TEXT UNIQUE REFERENCES orders(id),claim_device_id TEXT,claim_actor_id TEXT,claim_shift_id TEXT,claimed_at TEXT,
 UNIQUE(tenant_id,location_id,scan_id,idempotency_key));
 CREATE INDEX IF NOT EXISTS partner_intake_pending_idx ON partner_intake_requests(tenant_id,location_id,status,created_at)`);
}
function context(db,req){const secret=req.headers['x-partner-session'];return resolvePartnerContext(db,secret);}
function active(db,s){
 const c=channelFor(db,s.channelId);
 if(!c||c.kind!=='direct'||(s.channelId!==baseChannel&&c.tenant_id!==s.tenant))fail(409,'Direct ordering is unavailable');
 const rows=db.prepare('SELECT id,name,category,price FROM products WHERE tenant_id=? AND active=1 AND available=1 ORDER BY name,id LIMIT 1000').all(s.tenant);
 const groups= id=>db.prepare('SELECT g.* FROM modifier_groups g JOIN product_modifier_groups pg ON pg.group_id=g.id WHERE pg.product_id=? AND g.active=1 ORDER BY g.sort_order,g.id').all(id);
 return rows.flatMap(p=>{
  const g=groups(p.id),base=priceFor(db,p.id,s.channelId);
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
function publicLocale(db,s){
 const exists=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tenant_language_policy'").get();
 const row=exists?db.prepare('SELECT default_locale,enabled_locales FROM tenant_language_policy WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location):null;
 let enabled=['en','th'];try{if(row&&Array.isArray(JSON.parse(row.enabled_locales)))enabled=['en',...(['th'].filter(x=>JSON.parse(row.enabled_locales).includes(x)))]}catch{}
 return {enabled,defaultLocale:row?.default_locale==='th'&&enabled.includes('th')?'th':'en',key:digest(s.tenant+'|'+s.location).slice(0,24)};
}
function localizedMenu(db,s,menu){
 if(!publicLocale(db,s).enabled.includes('th')||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='menu_translations'").get())return menu;
 const labels=db.prepare("SELECT kind,entity_id,source_name,translated_name FROM menu_translations WHERE tenant_id=? AND location_id=? AND locale='th'").all(s.tenant,s.location),map=new Map(labels.map(r=>[r.kind+'|'+r.entity_id,r]));
 const label=(kind,id,name)=>{const r=map.get(kind+'|'+id);return r?.source_name===name&&r.translated_name?r.translated_name:name};
 const hasCategories=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='categories'").get();
 return menu.map(p=>({...p,thaiName:label('product',p.id,p.name),thaiCategory:hasCategories?label('category',db.prepare('SELECT id FROM categories WHERE tenant_id=? AND active=1 AND name=?').get(s.tenant,p.category)?.id,p.category):p.category,modifiers:p.modifiers.map(g=>({...g,thaiName:label('group',g.id,g.name),options:g.options.map(o=>({...o,thaiName:label('option',o.id,o.name)}))}))}));
}
function page(db,s,req,res){
 const policy=publicLocale(db,s);
 const nonce=randomBytes(18).toString('base64url');
 const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Partner order request</title><style nonce="${nonce}">body{margin:0;background:#f6f7f9;color:#20242a;font:16px system-ui}main{margin:auto;max-width:700px;padding:16px}section,article{background:white;border:1px solid #dce1e7;border-radius:12px;padding:16px;margin:12px 0}label{display:block;margin:12px 0}input,button,select{font:inherit;padding:10px;border:1px solid #aab4c0;border-radius:8px}input:not([type=checkbox]){max-width:100%;box-sizing:border-box}button{background:#161d29;color:white;cursor:pointer;width:100%}button:disabled{opacity:.5}small{display:block}</style></head><body><main><label><span id="label-language">Language</span> <select id="locale"></select></label><h1 id="label-title">Partner order request</h1><p id="venue"></p><p id="label-intro">Send a request to the restaurant. Nothing is charged or confirmed until staff accept it.</p><div id="menu"></div><section><label><span id="label-name">First name</span> <input id="name" maxlength="80" autocomplete="given-name"></label><label><span id="label-phone">Mobile</span> <input id="phone" type="tel" maxlength="30" autocomplete="tel"></label><label><input id="consent" type="checkbox"> <span id="label-consent">I agree to share these details with the restaurant to review and fulfil this order request.</span></label><strong id="total"></strong><p id="status" role="status" aria-live="polite"></p><button id="submit" disabled>Send unpaid request</button></section></main><script nonce="${nonce}">
const policy=${JSON.stringify(policy)};
const el=id=>document.getElementById(id),make=(tag,text)=>{const x=document.createElement(tag);if(text!==undefined)x.textContent=text;return x};const token=location.hash.slice(1);let session='',fee=0,rows=[],busy=false,submitted=false,requestKey=crypto.randomUUID(),lastPayload='',currentStatus=null;const keyName='partner-request-key:'+token;try{requestKey=sessionStorage.getItem(keyName)||requestKey;sessionStorage.setItem(keyName,requestKey)}catch{}
const dict={en:{title:'Partner order request',intro:'Send a request to the restaurant. Nothing is charged or confirmed until staff accept it.',language:'Language',name:'First name',phone:'Mobile',consent:'I agree to share these details with the restaurant to review and fulfil this order request.',send:'Send unpaid request',sent:'Request sent',delivery:'Delivery',total:'Food + delivery: ',quantity:'Quantity',select:'Select',unlimited:'as needed',notes:'Item notes (optional)',noMenu:'Online menu unavailable. Please contact the restaurant.',confirm:'Please confirm consent',changed:'The previous request may have been received. Restore the original details or contact the restaurant before changing it.',request:'Request',unpaid:'Not paid or confirmed.',contact:'was sent. Contact the restaurant to confirm.',badQR:'Partner QR unavailable',expired:'Session expired. Refresh to start again.',retry:'Retry the same request if uncertain.',error:'Request unavailable. Please check your details and try again.',errorConflict:'The request or menu has changed. Please review with the restaurant.',errorRate:'Too many requests. Please try again later.',pending:'pending',held:'held',rejected:'rejected',paid:'paid'},
th:{title:'แจ้งคำขอสั่งอาหารผ่านพาร์ทเนอร์',intro:'ส่งคำขอให้ร้านอาหาร ยังไม่เรียกเก็บเงินหรือยืนยันคำสั่งซื้อจนกว่าพนักงานจะรับคำขอ',language:'ภาษา',name:'ชื่อ',phone:'เบอร์มือถือ',consent:'ฉันยินยอมให้ร้านอาหารใช้ข้อมูลนี้เพื่อพิจารณาและดำเนินการตามคำขอสั่งอาหาร',send:'ส่งคำขอ (ยังไม่ชำระเงิน)',sent:'ส่งคำขอแล้ว',delivery:'ค่าจัดส่ง',total:'ค่าอาหาร + ค่าจัดส่ง: ',quantity:'จำนวน',select:'เลือก',unlimited:'ตามต้องการ',notes:'หมายเหตุอาหาร (ไม่บังคับ)',noMenu:'ไม่สามารถแสดงเมนูออนไลน์ได้ กรุณาติดต่อร้านอาหาร',confirm:'กรุณายืนยันความยินยอม',changed:'ร้านอาจได้รับคำขอก่อนหน้านี้แล้ว กรุณาใช้ข้อมูลเดิมหรือติดต่อร้านก่อนเปลี่ยนคำขอ',request:'คำขอ',unpaid:'ยังไม่ได้ชำระเงินหรือยืนยัน',contact:'ส่งแล้ว กรุณาติดต่อร้านเพื่อยืนยัน',badQR:'ไม่สามารถใช้ QR พาร์ทเนอร์นี้ได้',expired:'เซสชันหมดอายุ กรุณารีเฟรชเพื่อเริ่มใหม่',retry:'หากไม่แน่ใจ กรุณาลองส่งคำขอเดิมอีกครั้ง',error:'ไม่สามารถดำเนินการได้ กรุณาตรวจสอบข้อมูลแล้วลองอีกครั้ง',errorConflict:'คำขอหรือเมนูมีการเปลี่ยนแปลง กรุณาตรวจสอบกับร้านอาหาร',errorRate:'มีคำขอมากเกินไป กรุณาลองใหม่ภายหลัง',pending:'รอดำเนินการ',held:'พักคำขอ',rejected:'ปฏิเสธ',paid:'ชำระเงินแล้ว'}};
let locale=policy.defaultLocale;try{const choice=sessionStorage.getItem('partner-locale:'+policy.key);if(policy.enabled.includes(choice))locale=choice}catch{}
const t=k=>dict[locale][k]||dict.en[k]||k,ln=(canonical,thai)=>locale==='th'&&thai?thai:canonical,format=n=>(n/100).toFixed(2);const bindings=[];
function bind(node,fn){bindings.push(()=>{node.textContent=fn()});node.textContent=fn();return node}
function status(fn){currentStatus=typeof fn==='function'?fn:()=>t(fn);el('status').textContent=currentStatus()}
function label(node,fn,input){const l=make('label');l.append(bind(make('span'),fn),document.createTextNode(' '),input);node.append(l)}
function redraw(){const x=cart();el('total').textContent=t('total')+format(x.total);el('submit').textContent=t(submitted?'sent':'send');el('submit').disabled=busy||submitted||!x.items.length}
function translate(){document.documentElement.lang=locale;document.title=t('title');for(const update of bindings)update();if(currentStatus)el('status').textContent=currentStatus();redraw()}
for(const key of ['title','intro','language','name','phone','consent'])bind(el('label-'+key),()=>t(key));
const chooser=el('locale');for(const k of policy.enabled){const opt=make('option',k==='th'?'ไทย':'English');opt.value=k;chooser.append(opt)}chooser.value=locale;chooser.disabled=policy.enabled.length<2;chooser.addEventListener('change',()=>{if(!policy.enabled.includes(chooser.value))return;locale=chooser.value;try{sessionStorage.setItem('partner-locale:'+policy.key,locale)}catch{}translate()});
async function api(path,method='GET',body){const r=await fetch(new URL(path,location.href),{method,headers:{...(body?{'Content-Type':'application/json'}:{}),...(session?{'X-Partner-Session':session}:{})},body:body?JSON.stringify(body):undefined,credentials:'omit',cache:'no-store'});let data;try{data=await r.json()}catch{data={}}if(!r.ok)throw Object.assign(Error(data.message||'Request unavailable'),{status:r.status});return data}
function errorText(e){return locale==='en'&&e.message?e.message:t(e.status===409?'errorConflict':e.status===429?'errorRate':'error')}
function cart(){let subtotal=0;const items=[];for(const row of rows){const quantity=Number(row.qty.value);if(!quantity)continue;const modifiers=[];let unit=row.p.priceMinor;for(const opt of row.options){const q=Number(opt.input.value);if(q>0){modifiers.push({optionId:opt.option.id,quantity:q});unit+=opt.option.price_minor*q}}items.push({productId:row.p.id,quantity,modifiers,instructions:row.note.value});subtotal+=unit*quantity}return {items,total:subtotal+fee}}
function number(max){const x=make('input');x.type='number';x.min='0';x.max=String(max);x.step='1';x.value='0';x.addEventListener('input',redraw);return x}
function render(data){fee=data.deliveryFeeMinor;bind(el('venue'),()=>data.venueName+' · '+data.address+' · '+t('delivery')+' '+format(fee));for(const p of data.menu){const a=make('article'),qty=number(20),note=make('input'),options=[];a.append(bind(make('h2'),()=>ln(p.name,p.thaiName)),bind(make('p'),()=>ln(p.category,p.thaiCategory)+' · '+format(p.priceMinor)));label(a,()=>t('quantity'),qty);for(const g of p.modifiers){a.append(bind(make('h3'),()=>ln(g.name,g.thaiName)),bind(make('small'),()=>t('select')+' '+g.min+'–'+(g.unlimited?t('unlimited'):g.max)));for(const option of g.options){const input=number(20);label(a,()=>ln(option.name,option.thaiName)+' (+ '+format(option.price_minor)+')',input);options.push({option,input})}}note.maxLength=200;label(a,()=>t('notes'),note);note.addEventListener('input',redraw);el('menu').append(a);rows.push({p,qty,note,options})}if(!rows.length)status('noMenu');redraw()}
el('submit').addEventListener('click',async()=>{if(busy||submitted)return;const x=cart();if(!el('consent').checked){status('confirm');return}const payload={name:el('name').value,phone:el('phone').value,consent:true,items:x.items,expectedTotalMinor:x.total};const signature=JSON.stringify(payload);if(lastPayload&&signature!==lastPayload){status('changed');return}lastPayload=signature;busy=true;redraw();try{const r=await api('request','POST',{...payload,idempotencyKey:requestKey});status(()=>t('request')+' '+r.requestId+' · '+t(r.status)+'. '+t('unpaid'));try{sessionStorage.setItem('partner-request-result:'+token,JSON.stringify({requestId:r.requestId,status:r.status}))}catch{}submitted=true;busy=false;redraw()}catch(e){status(()=>errorText(e)+' — '+t('retry'));busy=false;redraw()}});
async function start(){translate();if(!/^[A-Za-z0-9_-]{32}$/.test(token)){status('badQR');return}let previous='';try{previous=sessionStorage.getItem('partner-session:'+token)||''}catch{}session=previous;try{const s=await api('session','POST',{token});session=s.session;try{sessionStorage.setItem('partner-session:'+token,session)}catch{}render(await api('menu'));try{const saved=JSON.parse(sessionStorage.getItem('partner-request-result:'+token)||'null');if(saved?.requestId){submitted=true;redraw();status(()=>t('request')+' '+saved.requestId+' '+t('contact'))}}catch{}}catch(e){status(()=>errorText(e));if(previous){try{sessionStorage.removeItem('partner-session:'+token)}catch{}status('expired')}}}start();
</script></body></html>`;
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"});res.end(html);
}

export function publicPartnerIntake({db,p,method,b,req,res,send}){
 if(!p.startsWith('/partner-intake/'))return false;
 const s=scope();b=b||{};
 if(p==='/partner-intake/page'&&method==='GET'){page(db,s,req,res);return true}
 if(p==='/partner-intake/session'&&method==='POST'){
  // Per-tenant bound before issuing further sessions; existing server-generated session can resume.
  const prior=req.headers['x-partner-session'];
  if(prior){if(!/^[A-Za-z0-9_-]{43}$/.test(prior))fail(404,'Partner session unavailable');context(db,req);const ctx=beginPartnerScan(db,b.token,prior);send(res,200,{session:prior,...ctx});return true}
  if(db.prepare('SELECT count(*) n FROM partner_scan_sessions WHERE tenant_id=? AND location_id=? AND created_at>=?').get(s.tenant,s.location,new Date(Date.now()-3600000).toISOString()).n>=120)fail(429,'Too many requests');
  const secret=randomBytes(32).toString('base64url'),ctx=beginPartnerScan(db,b.token,secret);
  send(res,201,{session:secret,...ctx});return true;
 }
 const ctx=context(db,req);
 if(p==='/partner-intake/menu'&&method==='GET'){send(res,200,{venueName:ctx.name,address:ctx.address,deliveryFeeMinor:ctx.deliveryFeeMinor,menu:localizedMenu(db,s,active(db,s))});return true}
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
    const line=priceOrderLine(db,x,product);return {...x,name:product.name,priceMinor:line.price-product.price+m.priceMinor,modifierSnapshot:line.modifiers};
   });
   const food=items.reduce((sum,x)=>sum+x.priceMinor*x.quantity,0),total=food+ctx.deliveryFeeMinor;
   if(!Number.isSafeInteger(total)||total>100000000||b.expectedTotalMinor!==total)fail(409,'Order total changed; review again');
   const id=randomUUID();
   db.prepare('INSERT INTO partner_intake_requests(id,tenant_id,location_id,scan_id,venue_id,qr_id,channel_id,idempotency_key,request_hash,customer_name,customer_phone,items_json,venue_name,address_snapshot,fee_minor,food_minor,total_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,ctx.scanId,ctx.venueId,ctx.qrId,s.channelId,a.idempotencyKey,signature,a.name,a.phone,JSON.stringify(items),ctx.name,ctx.address,ctx.deliveryFeeMinor,food,total,now());
   if(ctx.deliveryFeeMinor>0&&deliveryFeePolicy(s,feeOptions))captureDeliveryFeeTerms(db,s,id,feeOptions);
   db.exec('COMMIT');send(res,201,{requestId:id,status:'pending'});return true;
  }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
 }
 fail(404,'Route not found');
}
function validateHeldTerms(db,s,a){
   if(!a||a.channel_id!==s.channelId)fail(409,'Request unavailable or channel changed');
   const enabled=db.prepare('SELECT enabled FROM partner_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)?.enabled;
   let armed=false;try{armed=JSON.parse(process.env.V5_PARTNERS_ACTIVATION_SCOPE||'[]').filter(x=>x?.tenantId===s.tenant&&x.locationId===s.location).length===1}catch{}
   if(!enabled||!armed)fail(409,'Partners is disabled');
   const venue=db.prepare('SELECT v.* FROM partner_venues v JOIN partner_qr q ON q.venue_id=v.id AND q.tenant_id=v.tenant_id AND q.location_id=v.location_id JOIN partner_scan_sessions sc ON sc.qr_id=q.id AND sc.venue_id=v.id AND sc.tenant_id=v.tenant_id AND sc.location_id=v.location_id WHERE v.tenant_id=? AND v.location_id=? AND v.id=? AND q.id=? AND sc.id=? AND v.active=1 AND q.active=1 AND sc.expires_at>?').get(s.tenant,s.location,a.venue_id,a.qr_id,a.scan_id,now());
   if(!venue||venue.name!==a.venue_name||venue.address!==a.address_snapshot||venue.delivery_fee_minor!==a.fee_minor)fail(409,'Venue or delivery terms changed; request needs review');
   const saved=JSON.parse(a.items_json),catalogue=new Map(active(db,s).map(x=>[x.id,x]));let sum=0;
   for(const x of saved){
    const m=catalogue.get(x.productId);if(!m||x.modifiers.some(o=>!m.modifiers.some(g=>g.options.some(v=>v.id===o.optionId))))fail(409,'Menu option changed');
    const product=db.prepare('SELECT * FROM products WHERE id=? AND tenant_id=? AND active=1 AND available=1').get(x.productId,s.tenant);
    const line=priceOrderLine(db,x,product);
    if(line.price-product.price+m.priceMinor!==x.priceMinor||product.name!==x.name||JSON.stringify(line.modifiers)!==JSON.stringify(x.modifierSnapshot))fail(409,'Menu or price changed; request needs review');
    sum+=(line.price-product.price+m.priceMinor)*x.quantity;
   }
   if(sum!==a.food_minor||sum+a.fee_minor!==a.total_minor)fail(409,'Amount changed; request needs review');
 return {saved,venue};
}

function posScope(db,user){
 const s=scope(),d=user?.device;
 if(!d||d.mode!=='POS'||d.tenantId!==s.tenant||d.locationId!==s.location||user.tenantId!==s.tenant||!['Owner','Manager','Cashier'].includes(user.role))fail(403,'Registered POS access required');
 if(user.role!=='Owner'&&(!user.permissions||!['applications.pos','pos.order.create','pos.payment.process'].every(k=>user.permissions.has(k))))fail(403,'Sale permission required');
 return s;
}
function payableReason(db,s,a){
 if(a.channel_id!==s.channelId||s.channelId===baseChannel)return 'A dedicated direct Online channel must be configured';
 if(a.fee_minor!==0){if(!deliveryFeePolicy(s,feeOptions))return 'Delivery fee accounting must be supported before payment';try{resolveDeliveryCharge(db,s,a.id,feeOptions)}catch(e){return e.status?e.message:'Delivery fee accounting unavailable'}}
 return null;
}
function openScopeShift(db,s){return db.prepare("SELECT * FROM shifts WHERE closed_at IS NULL AND (tenant_id=? OR tenant_id IS NULL) ORDER BY opened_at DESC LIMIT 1").get(s.tenant)}
function queueRow(db,s,a,user,shift){
 let blockedReason=payableReason(db,s,a)||(!shift?'Open a shift before payment':null);
 const claimed=Boolean(a.claim_device_id),mine=claimed&&a.claim_device_id===user.device.id&&a.claim_actor_id===user.id&&a.claim_shift_id===shift?.id;
 if(claimed&&!mine)blockedReason='Request already reserved; staff must resolve before another payment';
 try{validateHeldTerms(db,s,a)}catch(e){blockedReason=e.status?e.message:'Request needs review'}
 return {id:a.id,venueName:a.venue_name,address:a.address_snapshot,foodMinor:a.food_minor,deliveryFeeMinor:a.fee_minor,feeAccountingEnabled:a.fee_minor>0&&Boolean(deliveryFeePolicy(s,feeOptions))&&!payableReason(db,s,a),expectedTotalMinor:a.total_minor,channelId:a.channel_id,items:JSON.parse(a.items_json),status:a.status,payable:!blockedReason,blockedReason,claimed,claimedByThisDevice:mine};
}
export function staffPartnerIntake({db,p,method,b,user,res,send}){
 if(!['/partners/intake/checkout','/partners/intake/claim','/partners/intake/release'].includes(p))return false;
 const s=posScope(db,user),shift=openScopeShift(db,s);
 if(p==='/partners/intake/checkout'&&method==='GET'){
  const requests=db.prepare("SELECT * FROM partner_intake_requests WHERE tenant_id=? AND location_id=? AND status='held' ORDER BY created_at LIMIT 100").all(s.tenant,s.location).map(a=>queueRow(db,s,a,user,shift));
  send(res,200,{requests});return true;
 }
 if(method!=='POST'||!shift)fail(409,'An open shift is required');
 db.exec('BEGIN IMMEDIATE');
 try{
  const a=db.prepare("SELECT * FROM partner_intake_requests WHERE id=? AND tenant_id=? AND location_id=? AND status='held'").get(String(b?.id||''),s.tenant,s.location);
  if(!a)fail(409,'Held request unavailable');
  const row=queueRow(db,s,a,user,shift);
  if(p==='/partners/intake/claim'){
   if(!row.payable)fail(409,row.blockedReason||'Request is unavailable');
   if(!row.claimed){const r=db.prepare("UPDATE partner_intake_requests SET claim_device_id=?,claim_actor_id=?,claim_shift_id=?,claimed_at=? WHERE id=? AND tenant_id=? AND location_id=? AND claim_device_id IS NULL AND status='held'").run(user.device.id,user.id,shift.id,now(),a.id,s.tenant,s.location);if(r.changes!==1)fail(409,'Request already reserved')}
   const fresh=db.prepare('SELECT * FROM partner_intake_requests WHERE id=?').get(a.id);
   db.exec('COMMIT');send(res,200,{request:queueRow(db,s,fresh,user,shift)});return true;
  }
  if(p==='/partners/intake/release'){
   if(!row.claimedByThisDevice||b.noPaymentReceived!==true)fail(409,'Only the reserving staff/device can release after confirming no payment');
   db.prepare("UPDATE partner_intake_requests SET claim_device_id=NULL,claim_actor_id=NULL,claim_shift_id=NULL,claimed_at=NULL WHERE id=? AND status='held'").run(a.id);
   db.exec('COMMIT');send(res,200,{ok:true});return true;
  }
  fail(404,'Route not found');
 }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
}
const canonicalItems=items=>Array.isArray(items)?items.map(x=>({productId:x.productId,quantity:x.quantity,modifiers:(Array.isArray(x.modifiers)?x.modifiers:[]).map(m=>({optionId:m.optionId,quantity:m.quantity})).sort((a,b)=>String(a.optionId).localeCompare(String(b.optionId))),instructions:String(x.instructions||'').trim()})):null;
export function resolvePartnerIntakeSale(db,user,b,shift){
 if(!Object.hasOwn(b,'partnerIntakeId'))return null;
 const s=posScope(db,user);
 if(!shift||shift.closed_at||shift.tenant_id&&shift.tenant_id!==s.tenant||b.expectedShiftId!==shift.id)fail(409,'Use the original open shift');
 if(typeof b.partnerIntakeId!=='string'||!b.partnerIntakeId||b.partnerIntakeId.length>100)fail(400,'Invalid held request');
 const a=db.prepare("SELECT * FROM partner_intake_requests WHERE id=? AND tenant_id=? AND location_id=? AND status='held'").get(b.partnerIntakeId,s.tenant,s.location);
 if(!a)fail(409,'Held request unavailable or already paid');
 if(a.claim_device_id!==user.device.id||a.claim_actor_id!==user.id||a.claim_shift_id!==shift.id)fail(409,'Reserve the request at this POS before payment');
 const reason=payableReason(db,s,a);if(reason)fail(409,reason);
 const {saved,venue}=validateHeldTerms(db,s,a);
 if(b.channelId!==a.channel_id||b.mode!=='Delivery'||!['Cash','QR'].includes(b.paymentMethod)||b.expectedTotalMinor!==a.total_minor||b.discountId||b.membership||b.approval||b.discountAmount||b.discountReason||b.partnerReference||b.partnerOrderDiscountMinor||b.partnerTicketTotalMinor||b.partnerDiscountLabel||b.items?.some(x=>x.itemDiscountMinor))fail(409,'Held request must be paid at its exact quoted items and total');
 if(JSON.stringify(canonicalItems(b.items))!==JSON.stringify(canonicalItems(saved)))fail(409,'Held request cart changed');
 return {a,venue,s};
}
export function snapshotPartnerIntakeSale(db,user,b,shift,orderId){
 if(!Object.hasOwn(b,'partnerIntakeId'))return;
 if(!db.isTransaction)fail(409,'Partner payment requires an order transaction');
 const {a,venue,s}=resolvePartnerIntakeSale(db,user,b,shift);
 const o=db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
 if(!o||o.status!=='paid'||o.shift_id!==shift.id||o.channel_id!==a.channel_id||o.total!==a.total_minor||o.discount_total!==0||!['Cash','QR'].includes(o.payment_method)||o.tenant_id&&o.tenant_id!==s.tenant)fail(409,'Recorded sale does not match held request');
 db.prepare('UPDATE orders SET tenant_id=? WHERE id=? AND tenant_id IS NULL').run(s.tenant,o.id);
 if(a.fee_minor>0)snapshotDeliveryCharge(db,s,a.id,o.id,feeOptions);
 db.prepare('INSERT INTO partner_order_attribution(order_id,tenant_id,location_id,venue_id,qr_id,scan_id,venue_name,venue_code,address_snapshot,delivery_fee_minor,total_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(o.id,s.tenant,s.location,a.venue_id,a.qr_id,a.scan_id,a.venue_name,venue.code,a.address_snapshot,a.fee_minor,a.total_minor,o.created_at);
 const r=db.prepare("UPDATE partner_intake_requests SET status='paid',paid_order_id=? WHERE id=? AND tenant_id=? AND location_id=? AND status='held' AND paid_order_id IS NULL").run(o.id,a.id,s.tenant,s.location);
 if(r.changes!==1)fail(409,'Held request already processed');
}

export function ownerPartnerIntake({db,p,method,b,user,res,send}){
 if(!p.startsWith('/partners/intake'))return false;
 const s=scope();if(user?.role!=='Owner'||user.device||user.tenantId!==s.tenant||user.onboardingLocationId!==s.location)fail(403,'Owner access required');
 if(p==='/partners/intake'&&method==='GET'){
  const rows=db.prepare('SELECT id,customer_name,customer_phone,items_json,venue_name,address_snapshot,food_minor,fee_minor,total_minor,created_at,status,CASE WHEN claim_device_id IS NOT NULL THEN 1 ELSE 0 END AS claimed FROM partner_intake_requests WHERE tenant_id=? AND location_id=? AND status IN(\'pending\',\'held\') ORDER BY created_at LIMIT 100').all(s.tenant,s.location);
  send(res,200,{requests:rows});return true;
 }
 if(p==='/partners/intake/hold'&&method==='POST'){
  db.exec('BEGIN IMMEDIATE');
  try{
   const a=db.prepare("SELECT * FROM partner_intake_requests WHERE id=? AND tenant_id=? AND location_id=? AND status IN('pending','held')").get(String(b?.id||''),s.tenant,s.location);
   const {saved}=validateHeldTerms(db,s,a);
   if(a.status==='pending')db.prepare("UPDATE partner_intake_requests SET status='held',held_by=?,held_at=? WHERE id=? AND tenant_id=? AND location_id=? AND status='pending'").run(user.id,now(),a.id,s.tenant,s.location);
   else if(a.held_by!==user.id)fail(409,'Request held by another owner');
   db.exec('COMMIT');send(res,200,{requestId:a.id,status:'held',cart:{items:saved.map(({productId,quantity,modifiers,instructions})=>({productId,quantity,modifiers,instructions})),foodMinor:a.food_minor,deliveryFeeMinor:a.fee_minor,expectedTotalMinor:a.total_minor,venueName:a.venue_name,address:a.address_snapshot},message:'Unpaid request held for staff review. No sale or kitchen ticket created.'});return true;
  }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
 }
 if(p==='/partners/intake/reject'&&method==='POST'){
  const r=db.prepare("UPDATE partner_intake_requests SET status='rejected',rejected_by=?,rejected_at=? WHERE id=? AND tenant_id=? AND location_id=? AND status IN('pending','held') AND claim_device_id IS NULL").run(user.id,now(),String(b?.id||''),s.tenant,s.location);
  if(!r.changes)fail(409,'Request unavailable');send(res,200,{ok:true});return true;
 }
 fail(404,'Route not found');
}
