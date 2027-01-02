import {randomUUID,randomBytes,createHash} from 'node:crypto';
import QRCode from 'qrcode';
import {baseChannel,channelFor} from './sales-channels.mjs';
import {deliveryFeePolicy} from './partner-delivery-charges.mjs';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const now=()=>new Date().toISOString();
const token=()=>randomBytes(24).toString('base64url');
const hash=v=>createHash('sha256').update(v).digest('hex');
const text=(v,max,required=false)=>{if(v==null)v='';if(typeof v!=='string'||v.trim().length>max||required&&!v.trim())fail(400,'Invalid venue field');return v.trim()};
const flag=v=>{if(typeof v!=='boolean')fail(400,'Expected true or false');return Number(v)};
const numeric=(v,min,max,integer=false)=>{if(v===null||v==='')return null;if(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max||integer&&!Number.isSafeInteger(v))fail(400,'Invalid venue number');return v};
const scope=()=>{const tenant=process.env.PLATFORM_TENANT_ID,location=process.env.PLATFORM_LOCATION_ID;if(!tenant||!location)fail(503,'Partner service unavailable');return {tenant,location}};
const owner=(user,s)=>{if(user?.role!=='Owner'||user.device||user.tenantId!==s.tenant||user.onboardingLocationId!==s.location)fail(403,'Owner access is required')};
const avail=s=>{try{const a=JSON.parse(process.env.V5_PARTNERS_ACTIVATION_SCOPE||'[]');return Array.isArray(a)&&a.filter(x=>x?.tenantId===s.tenant&&x.locationId===s.location).length===1}catch{return false}};
const save=(db,fn)=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}};
export function migratePartners(db){
 db.exec([
 'CREATE TABLE IF NOT EXISTS partner_settings(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),PRIMARY KEY(tenant_id,location_id))',
 'CREATE TABLE IF NOT EXISTS partner_venues(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,name TEXT NOT NULL,code TEXT NOT NULL,contact_name TEXT NOT NULL,phone TEXT NOT NULL,address TEXT NOT NULL,latitude REAL,longitude REAL,notes TEXT NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)),delivery_fee_minor INTEGER NOT NULL CHECK(delivery_fee_minor>=0),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,code),UNIQUE(tenant_id,location_id,id))',
 'CREATE TABLE IF NOT EXISTS partner_qr(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,venue_id TEXT NOT NULL,token TEXT NOT NULL UNIQUE,active INTEGER NOT NULL CHECK(active IN(0,1)),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,id),FOREIGN KEY(tenant_id,location_id,venue_id) REFERENCES partner_venues(tenant_id,location_id,id))',
 'CREATE TABLE IF NOT EXISTS partner_scan_sessions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,venue_id TEXT NOT NULL,qr_id TEXT NOT NULL,session_hash TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,FOREIGN KEY(tenant_id,location_id,venue_id) REFERENCES partner_venues(tenant_id,location_id,id),FOREIGN KEY(tenant_id,location_id,qr_id) REFERENCES partner_qr(tenant_id,location_id,id))',
 'CREATE TABLE IF NOT EXISTS partner_order_attribution(order_id TEXT PRIMARY KEY REFERENCES orders(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,venue_id TEXT NOT NULL,qr_id TEXT NOT NULL,scan_id TEXT NOT NULL REFERENCES partner_scan_sessions(id),venue_name TEXT NOT NULL,venue_code TEXT NOT NULL,address_snapshot TEXT NOT NULL,delivery_fee_minor INTEGER NOT NULL,total_minor INTEGER NOT NULL CHECK(total_minor>=0),created_at TEXT NOT NULL,FOREIGN KEY(tenant_id,location_id,venue_id) REFERENCES partner_venues(tenant_id,location_id,id),FOREIGN KEY(tenant_id,location_id,qr_id) REFERENCES partner_qr(tenant_id,location_id,id))',
 'CREATE INDEX IF NOT EXISTS partner_scan_report_idx ON partner_scan_sessions(tenant_id,location_id,venue_id,created_at)',
 'CREATE INDEX IF NOT EXISTS partner_order_report_idx ON partner_order_attribution(tenant_id,location_id,venue_id,created_at)'
 ].join(';'));
}
const prefix=()=>process.env.V5_API_PREFIX||'/v5/api';
const orderingEnabled=(db,s)=>{
 try {
  if(!avail(s)||!['/v5/api','/v5-test/api'].includes(prefix()))return false;
  const grants=JSON.parse(process.env.V5_PARTNER_INTAKE_SCOPE||'[]').filter(x=>x?.tenantId===s.tenant&&x.locationId===s.location);
  if(grants.length!==1)return false;const g=grants[0];
  const id=typeof g.channelId==='string'&&g.channelId?g.channelId:baseChannel,c=channelFor(db,id);
  return !!c&&c.kind==='direct'&&(id===baseChannel||c.tenant_id===s.tenant);
 }catch{return false}
};
const settings=(db,s)=>{const enabled=avail(s)&&Boolean(db.prepare('SELECT enabled FROM partner_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)?.enabled);const orderingAvailable=enabled&&orderingEnabled(db,s);return {available:avail(s),enabled,orderingAvailable,positiveFeesAvailable:orderingAvailable&&Boolean(deliveryFeePolicy(s,{integrated:true}))}};
const ensure=(db,s)=>{if(!settings(db,s).enabled)fail(409,'Partners is not enabled')};
const venue=(db,s,id)=>{const v=db.prepare('SELECT * FROM partner_venues WHERE tenant_id=? AND location_id=? AND id=?').get(s.tenant,s.location,id);if(!v)fail(404,'Partner venue not found');return v};
const qr=(db,s,id)=>{const q=db.prepare('SELECT * FROM partner_qr WHERE tenant_id=? AND location_id=? AND id=?').get(s.tenant,s.location,id);if(!q)fail(404,'Partner QR not found');return q};
const vv=v=>({id:v.id,name:v.name,code:v.code,contactName:v.contact_name,phone:v.phone,address:v.address,latitude:v.latitude,longitude:v.longitude,notes:v.notes,active:Boolean(v.active),deliveryFeeMinor:v.delivery_fee_minor,createdAt:v.created_at,updatedAt:v.updated_at});
const qv=q=>({id:q.id,venueId:q.venue_id,token:q.token,active:Boolean(q.active),createdAt:q.created_at,updatedAt:q.updated_at});
const venueInput=(b,old)=>{const v={...old,...b};const code=text(v.code,48,true).toUpperCase();if(!/^[A-Z0-9_-]+$/.test(code))fail(400,'Use letters, numbers, hyphens or underscores for code');const lat=numeric(v.latitude??null,-90,90),long=numeric(v.longitude??null,-180,180);if((lat===null)!==(long===null))fail(400,'Enter both coordinates or neither');return {name:text(v.name,120,true),code,contactName:text(v.contactName,100),phone:text(v.phone,40),address:text(v.address,500),latitude:lat,longitude:long,notes:text(v.notes,1000),active:flag(v.active??true),fee:numeric(v.deliveryFeeMinor??0,0,10000000,true)??0}};
const stamp=value=>{if(!value||typeof value!=='string'||!/^\d{4}-\d\d-\d\dT/.test(value)||!Number.isFinite(Date.parse(value)))fail(400,'Use an ISO date-time range');return new Date(value).toISOString()};
export function handlePartners({db,p,method,b,user,url,res,send}){
 const s=scope();owner(user,s);b=b||{};const args=[s.tenant,s.location];
 if(p==='/partners/settings'){
  if(method==='GET')return send(res,200,settings(db,s));
  if(method==='PUT'){const on=flag(b.enabled);if(on&&!avail(s))fail(409,'Partner activation requires a verified ordering environment');db.prepare('INSERT INTO partner_settings(tenant_id,location_id,enabled) VALUES(?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET enabled=excluded.enabled').run(...args,on);return send(res,200,settings(db,s))}
 }
 ensure(db,s);
 if(p==='/partners/venues'){
  if(method==='GET')return send(res,200,{venues:db.prepare('SELECT * FROM partner_venues WHERE tenant_id=? AND location_id=? ORDER BY name,id LIMIT 1000').all(...args).map(vv)});
  if(method==='POST'){const a=venueInput(b,{}),id=randomUUID(),n=now();save(db,()=>{if(db.prepare('SELECT 1 FROM partner_venues WHERE tenant_id=? AND location_id=? AND code=?').get(...args,a.code))fail(409,'Venue code already used');db.prepare('INSERT INTO partner_venues(id,tenant_id,location_id,name,code,contact_name,phone,address,latitude,longitude,notes,active,delivery_fee_minor,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,...args,a.name,a.code,a.contactName,a.phone,a.address,a.latitude,a.longitude,a.notes,a.active,a.fee,n,n)});return send(res,201,{venue:vv(venue(db,s,id))})}
 }
 let m=p.match(/^\/partners\/venues\/([^/]+)$/);
 if(m&&['PATCH','DELETE'].includes(method)){const id=m[1],old=venue(db,s,id),a=venueInput(method==='DELETE'?{active:false}:b,vv(old)),n=now();save(db,()=>{if(db.prepare('SELECT 1 FROM partner_venues WHERE tenant_id=? AND location_id=? AND code=? AND id<>?').get(...args,a.code,id))fail(409,'Venue code already used');db.prepare('UPDATE partner_venues SET name=?,code=?,contact_name=?,phone=?,address=?,latitude=?,longitude=?,notes=?,active=?,delivery_fee_minor=?,updated_at=? WHERE tenant_id=? AND location_id=? AND id=?').run(a.name,a.code,a.contactName,a.phone,a.address,a.latitude,a.longitude,a.notes,a.active,a.fee,n,...args,id);if(!a.active)db.prepare('UPDATE partner_qr SET active=0,updated_at=? WHERE tenant_id=? AND location_id=? AND venue_id=?').run(n,...args,id)});return send(res,200,{venue:vv(venue(db,s,id))})}
 m=p.match(/^\/partners\/venues\/([^/]+)\/qr$/);
 if(m){const v=venue(db,s,m[1]);if(method==='GET')return send(res,200,{codes:db.prepare('SELECT * FROM partner_qr WHERE tenant_id=? AND location_id=? AND venue_id=? ORDER BY created_at DESC,id LIMIT 1000').all(...args,v.id).map(qv)});if(method==='POST'){if(!v.active)fail(409,'Venue is inactive');const id=randomUUID(),n=now();db.prepare('INSERT INTO partner_qr(id,tenant_id,location_id,venue_id,token,active,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id,...args,v.id,token(),1,n,n);return send(res,201,{code:qv(qr(db,s,id))})}}
 m=p.match(/^\/partners\/qr\/([^/]+)\/link$/);
 if(m&&method==='GET'){
  if(!settings(db,s).orderingAvailable)fail(409,'Partner ordering is unavailable');
  const q=qr(db,s,m[1]),v=venue(db,s,q.venue_id);if(!q.active||!v.active)fail(409,'Partner link is inactive');
  if(v.delivery_fee_minor>0&&!settings(db,s).positiveFeesAvailable)fail(409,'Delivery fee accounting is unavailable');
  const link='https://customli.io'+prefix()+'/partner-intake/page#'+q.token;
  const {modules}=QRCode.create(link,{errorCorrectionLevel:'M'});
  const matrix=Array.from({length:modules.size},(_,r)=>Array.from({length:modules.size},(_,c)=>Boolean(modules.get(r,c))));
  return send(res,200,{url:link,qr:matrix});
 }
 m=p.match(/^\/partners\/qr\/([^/]+)$/);
 if(m&&method==='PATCH'){const q=qr(db,s,m[1]),active=flag(b.active);if(active&&!venue(db,s,q.venue_id).active)fail(409,'Venue is inactive');db.prepare('UPDATE partner_qr SET active=?,updated_at=? WHERE tenant_id=? AND location_id=? AND id=?').run(active,now(),...args,q.id);return send(res,200,{code:qv(qr(db,s,q.id))})}
 if(p==='/partners/reports'&&method==='GET'){const from=stamp(url.searchParams.get('from')),to=stamp(url.searchParams.get('to'));if(to<=from)fail(400,'Enter a valid date range');const rows=db.prepare('SELECT v.id AS venueId,v.name,(SELECT COUNT(*) FROM partner_scan_sessions x WHERE x.tenant_id=v.tenant_id AND x.location_id=v.location_id AND x.venue_id=v.id AND x.created_at>=? AND x.created_at<?) AS scans,(SELECT COUNT(*) FROM partner_order_attribution a WHERE a.tenant_id=v.tenant_id AND a.location_id=v.location_id AND a.venue_id=v.id AND a.created_at>=? AND a.created_at<?) AS orders,(SELECT COALESCE(SUM(a.total_minor),0) FROM partner_order_attribution a WHERE a.tenant_id=v.tenant_id AND a.location_id=v.location_id AND a.venue_id=v.id AND a.created_at>=? AND a.created_at<?) AS totalMinor FROM partner_venues v WHERE v.tenant_id=? AND v.location_id=? ORDER BY v.name').all(from,to,from,to,from,to,...args);return send(res,200,{rows})}
 fail(404,'Partner route not found');
}
// Internal-only boundary: no public scan route or checkout caller in current V5.
// Future ordering integration must supply a server-generated session secret and enforce
// expiry, trusted scope, delivery lock, server pricing, and atomic order attribution.
export function beginPartnerScan(db,qrToken,sessionSecret){
 const s=scope();ensure(db,s);
 if(!/^[A-Za-z0-9_-]{32}$/.test(qrToken)||typeof sessionSecret!=='string'||sessionSecret.length<32||sessionSecret.length>128)fail(404,'Partner link unavailable');
 const q=db.prepare('SELECT * FROM partner_qr WHERE tenant_id=? AND location_id=? AND token=? AND active=1').get(s.tenant,s.location,qrToken);if(!q)fail(404,'Partner link unavailable');
 const v=venue(db,s,q.venue_id);if(!v.active)fail(404,'Partner link unavailable');
 return save(db,()=>{const secret=hash(sessionSecret),prior=db.prepare('SELECT * FROM partner_scan_sessions WHERE session_hash=?').get(secret);const t=now();if(prior){if(prior.tenant_id!==s.tenant||prior.location_id!==s.location||prior.qr_id!==q.id||prior.expires_at<=t)fail(409,'Partner session expired or changed');return {venueName:v.name,address:v.address,deliveryFeeMinor:v.delivery_fee_minor,expiresAt:prior.expires_at}}const expiry=new Date(Date.now()+12*3600000).toISOString();db.prepare('INSERT INTO partner_scan_sessions(id,tenant_id,location_id,venue_id,qr_id,session_hash,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),s.tenant,s.location,v.id,q.id,secret,t,expiry);return {venueName:v.name,address:v.address,deliveryFeeMinor:v.delivery_fee_minor,expiresAt:expiry}})
}

export function resolvePartnerContext(db,sessionSecret){
 const s=scope();ensure(db,s);
 if(typeof sessionSecret!=='string'||sessionSecret.length<32||sessionSecret.length>128)fail(404,'Partner session unavailable');
 const scan=db.prepare('SELECT * FROM partner_scan_sessions WHERE tenant_id=? AND location_id=? AND session_hash=? AND expires_at>?').get(s.tenant,s.location,hash(sessionSecret),now());
 if(!scan)fail(404,'Partner session unavailable');
 const q=qr(db,s,scan.qr_id),v=venue(db,s,scan.venue_id);
 if(!q.active||!v.active||q.venue_id!==v.id)fail(409,'Partner is inactive');
 return Object.freeze({tenantId:s.tenant,locationId:s.location,scanId:scan.id,venueId:v.id,qrId:q.id,name:v.name,code:v.code,address:v.address,deliveryFeeMinor:v.delivery_fee_minor,expiresAt:scan.expires_at});
}
// Call only inside the future authenticated ordering adapter's sale transaction,
// after re-resolving the context and enforcing its address and fee in pricing.
// Does not create an order, alter payment, or trust client monetary fields.
export function snapshotPartnerAttribution(db,sessionSecret,orderId){
 if(!db.isTransaction)fail(409,'Partner attribution requires an order transaction');
 const ctx=resolvePartnerContext(db,sessionSecret),s=scope();
 const order=db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);
 if(!order||order.tenant_id!==s.tenant||order.status!=='paid'||!Number.isSafeInteger(order.total)||order.total<0||typeof order.created_at!=='string'||!Number.isFinite(Date.parse(order.created_at))||Date.parse(order.created_at)>Date.now()+1000||Date.parse(order.created_at)<Date.now()-60000)fail(409,'Trusted newly recorded partner order required');
 const scan=db.prepare('SELECT created_at FROM partner_scan_sessions WHERE id=?').get(ctx.scanId);
 if(order.created_at<scan.created_at)fail(409,'Order predates partner scan');
 db.prepare('INSERT INTO partner_order_attribution(order_id,tenant_id,location_id,venue_id,qr_id,scan_id,venue_name,venue_code,address_snapshot,delivery_fee_minor,total_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(order.id,s.tenant,s.location,ctx.venueId,ctx.qrId,ctx.scanId,ctx.name,ctx.code,ctx.address,ctx.deliveryFeeMinor,order.total,order.created_at);
}
