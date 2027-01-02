import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';
const bad=(status,message)=>{throw Object.assign(new Error(message),{status})};
const now=()=>new Date().toISOString();
const text=(value,max)=>typeof value==='string'?value.trim().slice(0,max):'';
const scope=(user,env=process.env)=>{
 const tenant=env.PLATFORM_TENANT_ID,location=env.PLATFORM_LOCATION_ID;
 if(!tenant||!location)bad(503,'Membership is unavailable');
 if(user&&(user.tenantId!==tenant||user.device&&user.device.locationId!==location))bad(403,'Membership is unavailable');
 return tenant;
};
const owner=user=>{if(user?.role!=='Owner'||user.device||user.onboardingLocationId!==process.env.PLATFORM_LOCATION_ID)bad(403,'Owner access is required')};
const pos=(user,discount=false)=>{
 if(user?.device?.mode!=='POS')bad(403,'Use a registered POS');
 if(user.role!=='Owner'&&(!user.permissions||!user.permissions.has('pos.order.create')||(discount&&!user.permissions.has('pos.discount.apply'))))bad(403,'Membership permission is required');
};
const qr=value=>{const {modules}=QRCode.create(value,{errorCorrectionLevel:'M'});return Array.from({length:modules.size},(_,r)=>Array.from({length:modules.size},(_,c)=>Boolean(modules.get(r,c))))};
const cardCode=()=> 'V5M-'+randomBytes(18).toString('base64url');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function migrateMembership(db){
 db.exec(`
 CREATE TABLE IF NOT EXISTS membership_settings(tenant_id TEXT PRIMARY KEY,enabled INTEGER NOT NULL DEFAULT 0,registration_enabled INTEGER NOT NULL DEFAULT 0,registration_token TEXT NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS membership_members(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,card_code TEXT NOT NULL UNIQUE,first_name TEXT NOT NULL,mobile TEXT,email TEXT,registered_at TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,consent_at TEXT,source_key TEXT,source_id TEXT,CHECK(mobile IS NOT NULL OR email IS NOT NULL),UNIQUE(tenant_id,source_key,source_id));
 CREATE UNIQUE INDEX IF NOT EXISTS membership_mobile ON membership_members(tenant_id,mobile) WHERE mobile IS NOT NULL;
 CREATE UNIQUE INDEX IF NOT EXISTS membership_email ON membership_members(tenant_id,email) WHERE email IS NOT NULL;
 CREATE TABLE IF NOT EXISTS membership_imports(tenant_id TEXT NOT NULL,preview_hash TEXT NOT NULL,imported INTEGER NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(tenant_id,preview_hash));
 CREATE TABLE IF NOT EXISTS membership_aliases(tenant_id TEXT NOT NULL,alias TEXT NOT NULL,member_id TEXT NOT NULL REFERENCES membership_members(id),PRIMARY KEY(tenant_id,alias));
 CREATE TABLE IF NOT EXISTS membership_offers(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,name TEXT NOT NULL,type TEXT NOT NULL CHECK(type IN ('percent','fixed')),value INTEGER NOT NULL CHECK(value>0),active INTEGER NOT NULL DEFAULT 1,starts_at TEXT,ends_at TEXT,retired_at TEXT);
 CREATE TABLE IF NOT EXISTS membership_purchases(order_id TEXT PRIMARY KEY REFERENCES orders(id),tenant_id TEXT NOT NULL,member_id TEXT NOT NULL REFERENCES membership_members(id),offer_id TEXT,offer_name TEXT,offer_type TEXT,offer_value INTEGER,discount_minor INTEGER NOT NULL,created_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS membership_purchase_history ON membership_purchases(tenant_id,member_id,created_at);
 `);
}
function settings(db,tenant){return db.prepare('SELECT * FROM membership_settings WHERE tenant_id=?').get(tenant)}
const activation=(tenant)=>{try{const scopes=JSON.parse(process.env.V5_MEMBERSHIP_ACTIVATION_SCOPE||'[]');if(!Array.isArray(scopes))return null;const tenantScopes=scopes.filter(s=>s?.tenantId===tenant);const matches=tenantScopes.filter(s=>s.locationId===process.env.PLATFORM_LOCATION_ID);if(new Set(tenantScopes.map(s=>s.country||'')).size>1)return null;return matches.length===1?matches[0]:null}catch{return null}};
const available=tenant=>Boolean(activation(tenant));
// Only trusted server configuration can select a national numbering plan.
// No country inferred from browser locale, currency, timezone or tenant name.
const country=tenant=>activation(tenant)?.country;
function mobileForms(raw,tenant){
 const digits=raw.replace(/[ .()-]/g,'');
 if(country(tenant)==='TH'){
  // Thai mobile national numbers have 10 digits starting 06, 08 or 09.
  const match=/^(?:0|\+66|66)([689][0-9]{8})$/.exec(digits);
  if(match)return ['+66'+match[1],'0'+match[1],'66'+match[1]];
 }
 return [digits];
}
function duplicateContact(db,tenant,c,except=''){
 const forms=mobileForms(c.mobile||'',tenant).filter(Boolean);
 return db.prepare('SELECT 1 FROM membership_members WHERE tenant_id=? AND id<>? AND (mobile IN ('+(forms.length?forms.map(()=>'?').join(','):'NULL')+') OR email=?)').get(tenant,except,...forms,c.email);
}
// Snapshot is a scoped insertion high-water mark, not authentication. Existing
// authenticated offset clients remain compatible; repeat the returned token
// to exclude concurrent inserts. No PII in tokens.
function pageSnapshot(db,table,where,args,url,scopeKey){
 const key=createHash('sha256').update(JSON.stringify(scopeKey)).digest('hex').slice(0,24);
 const value=url.searchParams.get('snapshot');
 const max=db.prepare('SELECT coalesce(max(rowid),0) AS n FROM '+table+' WHERE '+where).get(...args).n;
 if(value===null)return {max,token:key+'.'+max};
 const match=/^([a-f0-9]{24})\.(0|[1-9][0-9]{0,15})$/.exec(value);
 if(!match||match[1]!==key||!Number.isSafeInteger(Number(match[2]))||Number(match[2])>max)bad(400,'Invalid page snapshot');
 return {max:Number(match[2]),token:value};
}
const enabled=(db,tenant)=>available(tenant)&&Boolean(settings(db,tenant)?.enabled);
function ready(db,tenant){if(!enabled(db,tenant))bad(409,'Membership is not enabled')}
function contact(b,tenant){
 if(!b||typeof b!=='object'||typeof b.firstName!=='string'||b.firstName.length>120||b.mobile!=null&&(typeof b.mobile!=='string'||b.mobile.length>100)||b.email!=null&&(typeof b.email!=='string'||b.email.length>254))bad(400,'Enter valid contact details');
 const firstName=b.firstName.trim(),raw=(b.mobile||'').trim(),email=(b.email||'').trim().toLowerCase(),mobile=raw.replace(/[ .()-]/g,'');
 if(!firstName||firstName.length>120||/^[=+@-]/.test(firstName)||/^[=+@-]/.test(email)||/[\u0000-\u001f\u007f]/.test(firstName+raw+email)||(!mobile&&!email)||mobile&&!/^\+?[0-9]{7,15}$/.test(mobile)||email&&(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254))bad(400,'Enter a first name and valid mobile or email');
 return {firstName,mobile:mobileForms(mobile,tenant)[0]||null,email:email||null};
}
function memberView(m,full=false){return {id:m.id,cardCode:m.card_code,firstName:m.first_name,registeredAt:m.registered_at,active:Boolean(m.active),contactVerified:false,...(full?{mobile:m.mobile,email:m.email,cardQr:qr(m.card_code)}:{})}}
function offerView(o){return {id:o.id,name:o.name,type:o.type,value:o.value,active:Boolean(o.active),startsAt:o.starts_at,endsAt:o.ends_at}}
function createMember(db,tenant,b,publicRoute=false){
 if(b.consent!==true)bad(400,'Consent is required');
 const c=contact(b,tenant),id=randomUUID(),code=cardCode(),stamp=now();
 db.exec('BEGIN IMMEDIATE');try{
 if(duplicateContact(db,tenant,c)) {
  if(publicRoute){db.exec('COMMIT');return {accepted:true}}
  bad(409,'Contact details already registered');
 }
 db.prepare('INSERT INTO membership_members(id,tenant_id,card_code,first_name,mobile,email,registered_at,consent_at) VALUES(?,?,?,?,?,?,?,?)').run(id,tenant,code,c.firstName,c.mobile,c.email,stamp,stamp);
 const m=db.prepare('SELECT * FROM membership_members WHERE id=?').get(id);
 let businessName='';
 if(publicRoute){try{const p=db.prepare("SELECT profile_json FROM restaurant_setup WHERE id='primary'").get();businessName=text(JSON.parse(p?.profile_json||'{}').restaurantName,120)}catch{}}
 const response={member:publicRoute?{...memberView(m),cardQr:qr(code),...(businessName?{businessName}:{})}:memberView(m,true)};db.exec('COMMIT');return response;
 }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
}
const buckets=new Map();
function rate(key,max=30){
 const t=Date.now(),window=60000;
 for(const [k,v] of buckets)if(t-v.start>=window)buckets.delete(k);
 if(!buckets.has(key)){if(buckets.size>=1000)bad(429,'Please try again later');buckets.set(key,{start:t,count:0})}
 if(++buckets.get(key).count>max)bad(429,'Please try again later');
}
export function publicMembership({db,p,method,b,req,res,send}){
 if(p!=='/membership/register')return false;
 if(method!=='POST')bad(404,'Not found');
 const tenant=scope(null);rate('public:'+tenant,120);rate('public:'+tenant+':'+(req.socket.remoteAddress||''),40);
 const s=settings(db,tenant);
 if(!enabled(db,tenant)||!s.registration_enabled||!equal(s.registration_token,b?.registrationToken))bad(404,'Registration unavailable');
 // Never expose existing member/card from unverified contact details. New
 // cards are enrollment-only and do not prove contact ownership. Immediate
 // first-enrollment card issuance necessarily distinguishes a duplicate from
 // a new submission. No public recovery, existing-card lookup or contact
 // reassignment is permitted. An owner must resolve claims out of band.
 send(res,201,createMember(db,tenant,b,true));return true;
}
function currentOffers(db,tenant,t=now()){
 return db.prepare("SELECT * FROM membership_offers WHERE tenant_id=? AND active=1 AND retired_at IS NULL AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>?) ORDER BY name,id").all(tenant,t,t)
}
function parseOffer(b){
 const name=text(b.name,101),type=b.type,value=Number(b.value);
 if(!name||name.length>100||!['percent','fixed'].includes(type)||!Number.isSafeInteger(value)||value<=0||value>(type==='percent'?10000:10000000))bad(400,'Select a valid offer');
 const date=v=>{if(!v)return null;const d=new Date(v);if(!Number.isFinite(d.getTime()))bad(400,'Enter a valid offer date');return d.toISOString()};
 const start=date(b.startsAt),end=date(b.endsAt);if(start&&end&&start>=end)bad(400,'End date must follow start date');
 return {name,type,value,start,end,active:b.active!==false?1:0};
}
function importPlan(db,tenant,b){
 const rows=b?.rows;
 if(!Array.isArray(rows)||!rows.length||rows.length>500||Buffer.byteLength(JSON.stringify(rows))>250000)bad(400,'Import 1–500 rows, up to 250 KB');
 const previewHash=createHash('sha256').update(JSON.stringify(rows)).digest('hex'),seenMobile=new Set(),seenEmail=new Set();
 const normalized=[],results=rows.map((row,index)=>{
  try{
   if(!row||Object.keys(row).some(k=>!['firstName','mobile','email'].includes(k)))bad(400,'Map first name, mobile and email only');
   const c=contact(row,tenant);
   if((c.mobile&&seenMobile.has(c.mobile))||(c.email&&seenEmail.has(c.email))||duplicateContact(db,tenant,c))return {index,status:'duplicate',message:'Duplicate contact'};
   if(c.mobile)seenMobile.add(c.mobile);if(c.email)seenEmail.add(c.email);
   normalized.push(c);return {index,status:'ready',message:'Ready'};
  }catch{return {index,status:'invalid',message:'Invalid name or contact details'}}
 });
 return {previewHash,normalized,rows:results,ready:normalized.length,total:rows.length,canCommit:normalized.length===rows.length};
}
function importMembers(db,tenant,b,commit){
 if(!commit){const {normalized,...response}=importPlan(db,tenant,b);return response}
 if(!Array.isArray(b?.rows)||!b.rows.length||b.rows.length>500||Buffer.byteLength(JSON.stringify(b.rows))>250000)bad(400,'Invalid import');
 const hash=createHash('sha256').update(JSON.stringify(b.rows)).digest('hex');
 if(!equal(hash,b.previewHash))bad(409,'Preview this exact import before committing');
 db.exec('BEGIN IMMEDIATE');try{
  const previous=db.prepare('SELECT imported FROM membership_imports WHERE tenant_id=? AND preview_hash=?').get(tenant,hash);
  if(previous){db.exec('COMMIT');return {imported:previous.imported,replayed:true}}
  const p=importPlan(db,tenant,b);if(!p.canCommit)bad(409,'Resolve every invalid or duplicate row and preview again');
  const insert=db.prepare('INSERT INTO membership_members(id,tenant_id,card_code,first_name,mobile,email,registered_at,consent_at,source_key) VALUES(?,?,?,?,?,?,?,NULL,?)');
  for(const c of p.normalized)insert.run(randomUUID(),tenant,cardCode(),c.firstName,c.mobile,c.email,now(),'owner-csv');
  db.prepare('INSERT INTO membership_imports(tenant_id,preview_hash,imported,created_at) VALUES(?,?,?,?)').run(tenant,hash,p.ready,now());
  db.exec('COMMIT');return {imported:p.ready,replayed:false}
 }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
}
export function membershipRoute({db,p,method,b,url,user,res,send}){
 const tenant=scope(user);
 if(p==='/membership/availability'&&method==='GET'){pos(user);return send(res,200,{enabled:enabled(db,tenant)})}
 if(p==='/membership/lookup'&&method==='POST'){
  pos(user);ready(db,tenant);rate('lookup:'+tenant+':'+user.id,60);
  const q=text(b?.query,255),forms=mobileForms(q,tenant);
  if(!q)bad(400,'Enter a membership card or contact');
  const matches=db.prepare('SELECT * FROM membership_members WHERE tenant_id=? AND (card_code=? OR mobile IN ('+forms.map(()=>'?').join(',')+') OR email=? OR id IN (SELECT member_id FROM membership_aliases WHERE tenant_id=? AND alias=?))').all(tenant,q,...forms,q.toLowerCase(),tenant,q);
  if(matches.length!==1||!matches[0].active)bad(404,'Member not found');
  const offers=user.role==='Owner'||user.permissions?.has('pos.discount.apply')?currentOffers(db,tenant).map(offerView):[];
  return send(res,200,{member:memberView(matches[0]),offers})
 }
 owner(user);
 if(p==='/membership/settings'){
  if(method==='GET'){const s=settings(db,tenant);return send(res,200,{available:available(tenant),enabled:enabled(db,tenant),registrationEnabled:enabled(db,tenant)&&Boolean(s?.registration_enabled),registrationToken:s?.registration_token||''})}
  if(method==='PUT'){
   if(b.enabled===true&&!available(tenant))bad(409,'Membership rollout is not available');
   const s=settings(db,tenant),token=s?.registration_token||randomBytes(24).toString('base64url');
   db.prepare('INSERT INTO membership_settings(tenant_id,enabled,registration_enabled,registration_token) VALUES(?,?,?,?) ON CONFLICT(tenant_id) DO UPDATE SET enabled=excluded.enabled,registration_enabled=excluded.registration_enabled').run(tenant,b.enabled===true?1:0,b.enabled===true&&b.registrationEnabled===true?1:0,token);
   return send(res,200,{available:available(tenant),enabled:b.enabled===true,registrationEnabled:b.enabled===true&&b.registrationEnabled===true,registrationToken:token});
  }
 }
 ready(db,tenant);
 if((p==='/membership/import/preview'||p==='/membership/import/commit')&&method==='POST')return send(res,200,importMembers(db,tenant,b,p.endsWith('/commit')));
 if(p==='/membership/registration-qr'&&method==='POST'){
  let u;try{u=new URL(b.url)}catch{bad(400,'Invalid registration URL')}
  if(!['https://customli.io','https://www.customli.io'].includes(u.origin)||!['/v5-dashboard/','/v5-dashboard-test/'].includes(u.pathname)||u.search||u.hash!=='#member-register='+settings(db,tenant)?.registration_token)bad(400,'Invalid registration URL');
  return send(res,200,{qr:qr(u.href)});
 }
 if(p==='/membership/members'){
  if(method==='POST')return send(res,201,createMember(db,tenant,b));
  if(method==='GET'){
   const q=text(url.searchParams.get('q'),255),like='%'+q.replace(/[\\%_]/g,'\\$&')+'%',limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit'))||30)),offset=Math.max(0,Number(url.searchParams.get('offset'))||0);
   if(!Number.isSafeInteger(limit)||!Number.isSafeInteger(offset))bad(400,'Invalid page');
   const forms=mobileForms(q,tenant);
   const where="tenant_id=? AND (first_name LIKE ? ESCAPE '\\' OR mobile LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' OR mobile IN ("+forms.map(()=>'?').join(',')+"))",args=[tenant,like,like,like,...forms];
   const snap=pageSnapshot(db,'membership_members','tenant_id=?',[tenant],url,[tenant,'members',q]);
   const bounded=where+' AND rowid<=?',params=[...args,snap.max];
   return send(res,200,{members:db.prepare('SELECT * FROM membership_members WHERE '+bounded+' ORDER BY registered_at DESC,id LIMIT ? OFFSET ?').all(...params,limit,offset).map(m=>memberView(m,true)),total:db.prepare('SELECT count(*) AS n FROM membership_members WHERE '+bounded).get(...params).n,snapshot:snap.token});
  }
 }
 const m=/^\/membership\/members\/([a-zA-Z0-9-]+)(\/history)?$/.exec(p);
 if(m){
  const row=db.prepare('SELECT * FROM membership_members WHERE tenant_id=? AND id=?').get(tenant,m[1]);if(!row)bad(404,'Member not found');
  if(m[2]&&method==='GET'){
   const limit=Math.min(100,Math.max(1,Number(url.searchParams.get('limit'))||50)),offset=Math.max(0,Number(url.searchParams.get('offset'))||0);
   if(!Number.isSafeInteger(limit)||!Number.isSafeInteger(offset))bad(400,'Invalid page');
   const snap=pageSnapshot(db,'membership_purchases','tenant_id=? AND member_id=?',[tenant,row.id],url,[tenant,'history',row.id]);
   const purchases=db.prepare('SELECT o.id AS orderId,o.receipt_number AS receiptNumber,o.created_at AS purchasedAt,o.subtotal AS subtotalMinor,o.total-o.discount_total AS totalMinor,o.discount_total AS discountMinor,o.refund_total AS refundMinor,o.status,p.offer_name AS offerName FROM membership_purchases p JOIN orders o ON o.id=p.order_id WHERE p.tenant_id=? AND p.member_id=? AND p.rowid<=? ORDER BY p.created_at DESC,p.order_id DESC LIMIT ? OFFSET ?').all(tenant,row.id,snap.max,limit,offset);
   const total=db.prepare('SELECT count(*) AS n FROM membership_purchases p JOIN orders o ON o.id=p.order_id WHERE p.tenant_id=? AND p.member_id=? AND p.rowid<=?').get(tenant,row.id,snap.max).n;
   return send(res,200,{purchases,total,snapshot:snap.token});
  }
  if(!m[2]&&method==='GET')return send(res,200,{member:memberView(row,true)});
  if(!m[2]&&method==='PATCH'){
   db.exec('BEGIN IMMEDIATE');try{
   const latest=db.prepare('SELECT * FROM membership_members WHERE tenant_id=? AND id=?').get(tenant,row.id);
   const hasMobile=Object.hasOwn(b,'mobile'),hasEmail=Object.hasOwn(b,'email');
   const c=contact({firstName:b.firstName??latest.first_name,mobile:hasMobile?b.mobile:latest.mobile,email:hasEmail?b.email:latest.email},tenant);
   // Keep unchanged contact representations and member identifiers. Do not
   // silently resolve historical normalized collisions or rewrite IDs.
   if(!hasMobile||c.mobile===mobileForms(latest.mobile||'',tenant)[0])c.mobile=latest.mobile;
   if(!hasEmail)c.email=latest.email;
   if((c.mobile!==latest.mobile||c.email!==latest.email)&&duplicateContact(db,tenant,c,row.id))bad(409,'Contact details already registered');
   db.prepare('UPDATE membership_members SET first_name=?,mobile=?,email=?,active=? WHERE tenant_id=? AND id=?').run(c.firstName,c.mobile,c.email,b.active===undefined?latest.active:b.active===false?0:1,tenant,row.id);
   const result={member:memberView(db.prepare('SELECT * FROM membership_members WHERE tenant_id=? AND id=?').get(tenant,row.id),true)};db.exec('COMMIT');return send(res,200,result);
   }catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e}
  }
 }
 if(p==='/membership/offers'){
  if(method==='GET')return send(res,200,{offers:db.prepare('SELECT * FROM membership_offers WHERE tenant_id=? AND retired_at IS NULL ORDER BY name,id').all(tenant).map(offerView)});
  if(method==='POST'){const o=parseOffer(b),id=randomUUID();db.prepare('INSERT INTO membership_offers(id,tenant_id,name,type,value,active,starts_at,ends_at) VALUES(?,?,?,?,?,?,?,?)').run(id,tenant,o.name,o.type,o.value,o.active,o.start,o.end);return send(res,201,{offer:offerView(db.prepare('SELECT * FROM membership_offers WHERE id=?').get(id))})}
 }
 const o=/^\/membership\/offers\/([a-zA-Z0-9-]+)$/.exec(p);
 if(o){
  const row=db.prepare('SELECT * FROM membership_offers WHERE tenant_id=? AND id=? AND retired_at IS NULL').get(tenant,o[1]);if(!row)bad(404,'Offer not found');
  if(method==='DELETE'){db.prepare('UPDATE membership_offers SET active=0,retired_at=? WHERE tenant_id=? AND id=?').run(now(),tenant,row.id);return send(res,200,{ok:true})}
  if(method==='PATCH'){const v=parseOffer({...offerView(row),...b});db.prepare('UPDATE membership_offers SET name=?,type=?,value=?,active=?,starts_at=?,ends_at=? WHERE tenant_id=? AND id=?').run(v.name,v.type,v.value,v.active,v.start,v.end,tenant,row.id);return send(res,200,{offer:offerView(db.prepare('SELECT * FROM membership_offers WHERE id=?').get(row.id))})}
 }
 bad(404,'Not found');
}
export function resolveMembership(db,user,b,subtotal,partner=false){
 if(b.membership===undefined||b.membership===null)return null;
 const tenant=scope(user);pos(user,Boolean(b.membership?.offerId));ready(db,tenant);
 if(partner||(b.discountId&&b.membership?.offerId)||typeof b.membership!=='object'||!b.membership.memberId||Object.keys(b.membership).some(k=>!['memberId','offerId'].includes(k)))bad(400,'Membership cannot be combined with other discounts or partner orders');
 const member=db.prepare('SELECT * FROM membership_members WHERE tenant_id=? AND id=? AND active=1').get(tenant,String(b.membership.memberId));if(!member)bad(409,'Member is not available');
 const offer=b.membership.offerId?currentOffers(db,tenant).find(o=>o.id===b.membership.offerId):null;
 if(b.membership.offerId&&!offer)bad(409,'Member offer is not available');
 const discount=offer?offer.type==='percent'?Math.round(subtotal*offer.value/10000):Math.min(subtotal,offer.value):0;
 return {tenant,memberId:member.id,offer,discount};
}
export function snapshotMembership(db,orderId,m){
 if(m)db.prepare('INSERT INTO membership_purchases(order_id,tenant_id,member_id,offer_id,offer_name,offer_type,offer_value,discount_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(orderId,m.tenant,m.memberId,m.offer?.id||null,m.offer?.name||null,m.offer?.type||null,m.offer?.value||null,m.discount,now())
}
