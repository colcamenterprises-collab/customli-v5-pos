// Positive fees are an additive charge domain; never a fake product.
// Current callers remain unarmed until coordinated financial + device gates pass.
import {randomUUID} from 'node:crypto';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const safeMoney=n=>Number.isSafeInteger(n)&&n>=0;
const LIMIT=10000000;
const amount=n=>safeMoney(n)&&n<=LIMIT;
const str=(x,max=100)=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=max;
const scopeOK=s=>str(s?.tenant)&&str(s?.location);
const inTx=db=>{if(!db.isTransaction)fail(409,'Delivery charge requires the active order transaction')};
const time=()=>new Date().toISOString();
export function migrateDeliveryCharges(db){
 db.exec(`CREATE TABLE IF NOT EXISTS partner_intake_fee_terms(
 intake_id TEXT PRIMARY KEY REFERENCES partner_intake_requests(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 currency TEXT NOT NULL CHECK(currency='THB'),standard_minor INTEGER NOT NULL CHECK(standard_minor>=0 AND standard_minor<=10000000),
 charged_minor INTEGER NOT NULL CHECK(charged_minor>0 AND charged_minor<=10000000),tax_minor INTEGER NOT NULL CHECK(tax_minor=0),
 pricing_revision TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS order_delivery_charges(
 order_id TEXT PRIMARY KEY REFERENCES orders(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 intake_id TEXT NOT NULL UNIQUE REFERENCES partner_intake_fee_terms(intake_id),
 partner_venue_id TEXT NOT NULL,partner_qr_id TEXT NOT NULL,currency TEXT NOT NULL CHECK(currency='THB'),
 standard_minor INTEGER NOT NULL CHECK(standard_minor>=0 AND standard_minor<=10000000),
 charged_minor INTEGER NOT NULL CHECK(charged_minor>0 AND charged_minor<=10000000),
 tax_minor INTEGER NOT NULL CHECK(tax_minor=0),pricing_revision TEXT NOT NULL,created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS order_delivery_charge_refunds(
 id TEXT PRIMARY KEY,order_id TEXT NOT NULL REFERENCES order_delivery_charges(order_id),
 tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
 amount_minor INTEGER NOT NULL CHECK(amount_minor>0 AND amount_minor<=10000000),
 payment_method TEXT NOT NULL CHECK(payment_method IN ('Cash','QR')),reason TEXT NOT NULL,
 requested_by TEXT NOT NULL,approved_by TEXT NOT NULL,idempotency_key TEXT NOT NULL,created_at TEXT NOT NULL,
 UNIQUE(tenant_id,location_id,idempotency_key));
 CREATE INDEX IF NOT EXISTS order_delivery_charge_refunds_order ON order_delivery_charge_refunds(order_id,created_at);
 CREATE INDEX IF NOT EXISTS order_delivery_charge_scope ON order_delivery_charges(tenant_id,location_id,order_id);
 `);
 for(const name of ['partner_intake_fee_terms','order_delivery_charges','order_delivery_charge_refunds']){
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${name}_immutable_u BEFORE UPDATE ON ${name} BEGIN SELECT RAISE(ABORT,'Delivery charge history is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS ${name}_immutable_d BEFORE DELETE ON ${name} BEGIN SELECT RAISE(ABORT,'Delivery charge history is immutable'); END;`);
 }
}
export function deliveryFeePolicy(s,{integrated=false,env=process.env}={}){
 if(!integrated||!scopeOK(s))return null;
 // Dedicated explicit trusted scope; no input fields, implicit currency/tax or wildcard.
 try{
  const entries=JSON.parse(env.V5_PARTNER_DELIVERY_FEE_SCOPE||'[]');
  if(!Array.isArray(entries))return null;
  const matches=entries.filter(x=>x?.tenantId===s.tenant&&x.locationId===s.location);
  if(matches.length!==1)return null;
  const p=matches[0];
  if(p.currency!=='THB'||p.taxPolicy!=='explicit-zero-tax'||!amount(p.standardMinor)||!str(p.pricingRevision,100))return null;
  return {currency:'THB',taxMinor:0,standardMinor:p.standardMinor,pricingRevision:p.pricingRevision};
 }catch{return null}
}
function intake(db,s,id){
 if(!scopeOK(s)||!str(id))fail(400,'Invalid delivery request');
 const a=db.prepare('SELECT * FROM partner_intake_requests WHERE id=? AND tenant_id=? AND location_id=?').get(id,s.tenant,s.location);
 if(!a)fail(404,'Delivery request not found');
 return a;
}
const sameTerms=(t,p,a)=>t&&p&&t.currency===p.currency&&t.tax_minor===p.taxMinor&&t.standard_minor===p.standardMinor&&t.pricing_revision===p.pricingRevision&&t.charged_minor===a.fee_minor;
const venueCheck=(db,s,a)=>{
 const v=db.prepare('SELECT v.* FROM partner_venues v JOIN partner_qr q ON q.venue_id=v.id AND q.tenant_id=v.tenant_id AND q.location_id=v.location_id JOIN partner_scan_sessions sc ON sc.venue_id=v.id AND sc.qr_id=q.id AND sc.tenant_id=v.tenant_id AND sc.location_id=v.location_id WHERE v.tenant_id=? AND v.location_id=? AND v.id=? AND q.id=? AND sc.id=? AND v.active=1 AND q.active=1 AND sc.expires_at>?').get(s.tenant,s.location,a.venue_id,a.qr_id,a.scan_id,time());
 if(!v||v.name!==a.venue_name||v.address!==a.address_snapshot||v.delivery_fee_minor!==a.fee_minor)fail(409,'Delivery fee or venue changed; request needs review');
};
function verifyIntake(db,s,a){
 if(!amount(a.fee_minor)||!safeMoney(a.food_minor)||!safeMoney(a.total_minor)||a.total_minor!==a.food_minor+a.fee_minor)fail(409,'Delivery total changed');
 venueCheck(db,s,a);
}
export function captureDeliveryFeeTerms(db,s,intakeId,opts={}){
 inTx(db);
 const a=intake(db,s,intakeId);if(a.fee_minor===0)return null;
 if(a.status!=='pending')fail(409,'Delivery fee must be captured at request creation');
 verifyIntake(db,s,a);
 const policy=deliveryFeePolicy(s,opts);if(!policy)fail(409,'Delivery fee settlement unavailable');
 const existing=db.prepare('SELECT * FROM partner_intake_fee_terms WHERE intake_id=? AND tenant_id=? AND location_id=?').get(a.id,s.tenant,s.location);
 if(existing){if(!sameTerms(existing,policy,a))fail(409,'Delivery fee terms changed');return existing;}
 db.prepare('INSERT INTO partner_intake_fee_terms(intake_id,tenant_id,location_id,currency,standard_minor,charged_minor,tax_minor,pricing_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(a.id,s.tenant,s.location,policy.currency,policy.standardMinor,a.fee_minor,policy.taxMinor,policy.pricingRevision,time());
 return db.prepare('SELECT * FROM partner_intake_fee_terms WHERE intake_id=?').get(a.id);
}
export function resolveDeliveryCharge(db,s,intakeId,opts={}){
 const a=intake(db,s,intakeId);if(a.fee_minor===0)return null;
 if(a.status!=='held')fail(409,'Delivery request unavailable');
 verifyIntake(db,s,a);
 const p=deliveryFeePolicy(s,opts),t=db.prepare('SELECT * FROM partner_intake_fee_terms WHERE intake_id=? AND tenant_id=? AND location_id=?').get(a.id,s.tenant,s.location);
 if(!sameTerms(t,p,a))fail(409,'Delivery fee requires a verified current quote');
 return {a,t};
}
export function snapshotDeliveryCharge(db,s,intakeId,orderId,opts={}){
 inTx(db);
 const resolved=resolveDeliveryCharge(db,s,intakeId,opts);if(!resolved)return null;
 const {a,t}=resolved;
 const o=db.prepare('SELECT * FROM orders WHERE id=? AND tenant_id=?').get(orderId,s.tenant);
 if(!o||o.status!=='paid'||o.channel_id!==a.channel_id||o.shift_id!==a.claim_shift_id||o.subtotal!==a.food_minor||o.discount_total!==0||o.tax!==0||o.total!==o.subtotal+t.charged_minor||o.total!==a.total_minor||!['Cash','QR'].includes(o.payment_method)||!safeMoney(o.received)||o.received<o.total||o.change_due!==o.received-o.total||(o.payment_method==='QR'&&o.received!==o.total))fail(409,'Delivery sale does not match trusted quote');
 db.prepare('INSERT INTO order_delivery_charges(order_id,tenant_id,location_id,intake_id,partner_venue_id,partner_qr_id,currency,standard_minor,charged_minor,tax_minor,pricing_revision,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(o.id,s.tenant,s.location,a.id,a.venue_id,a.qr_id,t.currency,t.standard_minor,t.charged_minor,t.tax_minor,t.pricing_revision,o.created_at);
 return t;
}
export function deliveryChargeProjection(db,orderId,s){
 if(!scopeOK(s))return {};
 const c=db.prepare('SELECT * FROM order_delivery_charges WHERE order_id=? AND tenant_id=? AND location_id=?').get(orderId,s.tenant,s.location);
 if(!c)return {};
 const refund=db.prepare('SELECT COALESCE(SUM(amount_minor),0) AS n FROM order_delivery_charge_refunds WHERE order_id=? AND tenant_id=? AND location_id=?').get(orderId,s.tenant,s.location).n;
 return {delivery_fee_minor:c.charged_minor,delivery_fee_standard_minor:c.standard_minor,delivery_fee_tax_minor:c.tax_minor,delivery_fee_refunded_minor:refund};
}
// Caller must run authenticated, authorized refund and manager approval in same transaction.
// Integrated gate is required on runtime, but do not require new-order activation policy
// when refunding a genuinely recorded fee after a venue/policy change.
export function recordDeliveryChargeRefund(db,s,{orderId,shiftId,amountMinor,paymentMethod,reason,requestedBy,approvedBy,idempotencyKey}, {integrated=false,now=time}={}){
 inTx(db);
 if(!integrated||!scopeOK(s))fail(409,'Delivery fee refund unavailable');
 if(!str(orderId)||!str(shiftId)||!str(requestedBy)||!str(approvedBy)||!str(idempotencyKey)||!str(reason,500)||!amount(amountMinor)||amountMinor===0||!['Cash','QR'].includes(paymentMethod))fail(400,'Invalid delivery fee refund');
 const c=db.prepare('SELECT * FROM order_delivery_charges WHERE order_id=? AND tenant_id=? AND location_id=?').get(orderId,s.tenant,s.location);
 if(!c)fail(404,'Delivery charge not found');
 const o=db.prepare('SELECT o.*,s.closed_at FROM orders o JOIN shifts s ON s.id=o.shift_id WHERE o.id=? AND o.tenant_id=? AND s.id=? AND (s.tenant_id=? OR s.tenant_id IS NULL)').get(orderId,s.tenant,shiftId,s.tenant);
 if(!o)fail(404,'Sale not found');
 const old=db.prepare('SELECT * FROM order_delivery_charge_refunds WHERE tenant_id=? AND location_id=? AND idempotency_key=?').get(s.tenant,s.location,idempotencyKey);
 if(old){if(old.order_id!==orderId||old.amount_minor!==amountMinor||old.payment_method!==paymentMethod||old.reason!==reason||old.requested_by!==requestedBy)fail(409,'Refund identifier already used');return {event:old,replayed:true}}
 if(o.closed_at||o.status!=='paid')fail(409,'Refund requires original open shift and remaining sale balance');
 const fee=db.prepare('SELECT COALESCE(SUM(amount_minor),0) AS n FROM order_delivery_charge_refunds WHERE order_id=? AND tenant_id=? AND location_id=?').get(orderId,s.tenant,s.location).n;
 const food=db.prepare('SELECT COALESCE(SUM(amount),0) AS n FROM refunds WHERE order_id=?').get(orderId).n;
 if(!safeMoney(fee)||!safeMoney(food)||o.refund_total!==fee+food||!safeMoney(o.total)||!safeMoney(o.discount_total)||o.total-o.discount_total<o.refund_total+amountMinor||fee+amountMinor>c.charged_minor)fail(409,'Refund exceeds remaining charge or order amount');
 const id=randomUUID(),createdAt=now();
 db.prepare('INSERT INTO order_delivery_charge_refunds(id,order_id,tenant_id,location_id,amount_minor,payment_method,reason,requested_by,approved_by,idempotency_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,orderId,s.tenant,s.location,amountMinor,paymentMethod,reason,requestedBy,approvedBy,idempotencyKey,createdAt);
 const r=db.prepare("UPDATE orders SET refund_total=refund_total+?,status=CASE WHEN refund_total+?=total-discount_total THEN 'refunded' ELSE 'paid' END WHERE id=? AND tenant_id=? AND refund_total=? AND status='paid'").run(amountMinor,amountMinor,orderId,s.tenant,o.refund_total);
 if(r.changes!==1)fail(409,'Refund changed; retry');
 return {event:db.prepare('SELECT * FROM order_delivery_charge_refunds WHERE id=?').get(id),replayed:false};
}
export function deliveryChargeRefundTotal(db,s,shiftId,method){
 if(!scopeOK(s))return 0;
 const r=db.prepare('SELECT COALESCE(SUM(r.amount_minor),0) AS n FROM order_delivery_charge_refunds r JOIN order_delivery_charges c ON c.order_id=r.order_id AND c.tenant_id=r.tenant_id AND c.location_id=r.location_id JOIN orders o ON o.id=c.order_id AND o.tenant_id=c.tenant_id WHERE r.tenant_id=? AND r.location_id=? AND o.shift_id=? AND r.payment_method=?').get(s.tenant,s.location,shiftId,method);
 return r.n;
}
