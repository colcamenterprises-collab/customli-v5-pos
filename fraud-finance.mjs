import {randomUUID,createHash} from 'node:crypto';
const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const now=()=>new Date().toISOString();
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const key=v=>typeof v==='string'&&/^[A-Za-z0-9_.:-]{8,100}$/.test(v)?v:fail(400,'A stable request identifier is required');
const text=(v,max=200)=>typeof v==='string'&&v.trim()&&v.trim().length<=max?v.trim():fail(400,'Enter a valid reason or description');
const minor=(v,max=100000000)=>Number.isSafeInteger(v)&&v>=0&&v<=max?v:fail(400,'Enter a valid amount');
const atomic=(db,fn)=>{db.exec('SAVEPOINT fraud_finance');try{const x=fn();db.exec('RELEASE fraud_finance');return x}catch(e){db.exec('ROLLBACK TO fraud_finance');db.exec('RELEASE fraud_finance');throw e}};
export const financeScope=(env=process.env)=>({tenant:env.PLATFORM_TENANT_ID||'',location:env.PLATFORM_LOCATION_ID||''});
export function fraudFinanceEnabled(env=process.env){
 const s=financeScope(env),configured=Boolean(s.tenant&&s.location&&env.V5_FRAUD_FINANCE_SCOPE===s.tenant+'/'+s.location);if(configured&&env.V5_FRAUD_FINANCE_CURRENCY!=='THB')fail(503,'Scoped financial controls require an explicitly verified THB denomination policy');return configured;
}
function scope(user,env,deviceRequired=false){
 const s=financeScope(env);
 if(!fraudFinanceEnabled(env)||user?.tenantId!==s.tenant||typeof user?.id!=='string'||!user.id)fail(403,'Financial control scope unavailable');
 if(user.device){if(user.device.tenantId!==s.tenant||user.device.locationId!==s.location||user.device.mode!=='POS'||!user.device.id)fail(403,'Use the assigned POS at this location')}
 else if(deviceRequired||!(user.onboardingLocationId===s.location||user.printLocationVerified===true))fail(403,'Verified location or POS is required');
 return s;
}
function owner(user){if(user.role!=='Owner')fail(403,'Owner access required')}
function openShift(db,s,shiftId){
 const row=db.prepare('SELECT * FROM shifts WHERE id=? AND tenant_id=? AND closed_at IS NULL').get(shiftId,s.tenant);
 if(db.prepare('SELECT 1 FROM orders WHERE shift_id=? AND (tenant_id IS NULL OR tenant_id<>?) LIMIT 1').get(shiftId,s.tenant))fail(409,'Scoped shift contains unattributed sales; review before using financial controls');
 if(!row||db.prepare('SELECT COUNT(*) n FROM shifts WHERE closed_at IS NULL').get().n!==1)fail(409,'Original scoped shift is not open');return row;
}
function immutable(db,table){
 db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable financial record'); END;
 CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'Immutable financial record'); END;`);
}
export function migrateFraudFinance(db,env=process.env){
 db.exec(`
 CREATE TABLE IF NOT EXISTS fraud_finance_policy(
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,staff_cash_movements INTEGER NOT NULL CHECK(staff_cash_movements IN(0,1)),approval_threshold_minor INTEGER NOT NULL CHECK(approval_threshold_minor>=0),require_money_in_photo INTEGER NOT NULL CHECK(require_money_in_photo IN(0,1)),refunds_enabled INTEGER NOT NULL CHECK(refunds_enabled IN(0,1)),version INTEGER NOT NULL CHECK(version>=1),PRIMARY KEY(tenant_id,location_id));
 CREATE TABLE IF NOT EXISTS fraud_sale_attribution(
 order_id TEXT PRIMARY KEY REFERENCES orders(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),staff_id TEXT NOT NULL,device_id TEXT,original_method TEXT NOT NULL,amount_minor INTEGER NOT NULL CHECK(amount_minor>=0),created_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS fraud_payment_corrections(
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,order_id TEXT NOT NULL REFERENCES orders(id),shift_id TEXT NOT NULL,actor_id TEXT NOT NULL,device_id TEXT,original_staff_id TEXT,original_created_at TEXT NOT NULL,previous_method TEXT NOT NULL,new_method TEXT NOT NULL,amount_minor INTEGER NOT NULL,original_received INTEGER,original_change INTEGER,revised_received INTEGER NOT NULL,revised_change INTEGER NOT NULL,reason TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,request_id));
 CREATE TABLE IF NOT EXISTS fraud_money_movement_intents(
 movement_id TEXT PRIMARY KEY REFERENCES shift_cash_movements(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL,actor_id TEXT NOT NULL,device_id TEXT NOT NULL,request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,approved_by TEXT,created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,request_id));
 CREATE TABLE IF NOT EXISTS fraud_shift_openings(
 shift_id TEXT PRIMARY KEY REFERENCES shifts(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,actor_id TEXT NOT NULL,device_id TEXT NOT NULL,request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,opening_minor INTEGER NOT NULL,prior_retained_minor INTEGER,reason TEXT,created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,request_id));
 CREATE TABLE IF NOT EXISTS fraud_shift_cash_counts(
 shift_id TEXT PRIMARY KEY REFERENCES shifts(id),tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,actor_id TEXT NOT NULL,device_id TEXT,request_id TEXT NOT NULL,payload_hash TEXT NOT NULL,denominations_json TEXT NOT NULL,counted_minor INTEGER NOT NULL,banked_minor INTEGER NOT NULL,retained_minor INTEGER NOT NULL,expected_minor INTEGER NOT NULL,variance_minor INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(tenant_id,location_id,request_id));`);
 for(const [table,pk,repeat] of [['fraud_sale_attribution','order_id',false],['fraud_payment_corrections','id',true],['fraud_money_movement_intents','movement_id',true],['fraud_shift_cash_counts','shift_id',true],['fraud_shift_openings','shift_id',true]]){
  immutable(db,table);
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM ${table} WHERE ${pk}=NEW.${pk}${repeat?' OR (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND request_id=NEW.request_id)':''}) BEGIN SELECT RAISE(ABORT,'Immutable financial record already exists'); END;`);
 }
 // Existing cash-movement payload and supporting receipt become permanent once a
 // scoped immutable intent exists. Historical legacy records are unaffected.
 for(const [table,column] of [['shift_cash_movements','id'],['shift_movement_receipts','movement_id']]){
  for(const op of ['UPDATE','DELETE'])db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_fraud_no_${op.toLowerCase()} BEFORE ${op} ON ${table} WHEN EXISTS(SELECT 1 FROM fraud_money_movement_intents WHERE movement_id=OLD.${column}) BEGIN SELECT RAISE(ABORT,'Immutable committed cash movement'); END;`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_fraud_no_replace BEFORE INSERT ON ${table} WHEN EXISTS(SELECT 1 FROM fraud_money_movement_intents WHERE movement_id=NEW.${column}) BEGIN SELECT RAISE(ABORT,'Immutable committed cash movement'); END;`);
 }
 // Prevent an accidental config downgrade even on the compatible binary.
 // Older binaries do not know these durable markers: protected release
 // controller must independently require a compatible rollback before activation.
 const markers=['fraud_finance_policy','fraud_sale_attribution','fraud_payment_corrections','fraud_money_movement_intents','fraud_shift_cash_counts','fraud_shift_openings'],s=financeScope(env);
 for(const name of markers){
  if(db.prepare('SELECT 1 FROM '+name+' LIMIT 1').get()&&(!fraudFinanceEnabled(env)||db.prepare('SELECT 1 FROM '+name+' WHERE tenant_id<>? OR location_id<>? LIMIT 1').get(s.tenant,s.location)))fail(503,'Existing financial control records require their exact configured compatible scope');
 }
}
const defaults=()=>({staffCashMovements:false,approvalThresholdMinor:0,requireMoneyInPhoto:false,refundsEnabled:false,version:0});
function policy(db,s){
 const r=db.prepare('SELECT * FROM fraud_finance_policy WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location);
 const p=r?{staffCashMovements:!!r.staff_cash_movements,approvalThresholdMinor:r.approval_threshold_minor,requireMoneyInPhoto:!!r.require_money_in_photo,refundsEnabled:!!r.refunds_enabled,version:r.version}:defaults();
 // Mutable policy projection must agree with its independently append-only
 // latest event. A deleted or changed row cannot silently grant cash access.
 const event=db.prepare("SELECT revised_json FROM fraud_audit_events WHERE tenant_id=? AND location_id=? AND event_type='finance.policy.changed' ORDER BY sequence DESC LIMIT 1").get(s.tenant,s.location);
 if(r||event){let v;try{v=event&&JSON.parse(event.revised_json)}catch{}if(!r||!v||Object.keys(p).some(k=>p[k]!==v[k]))fail(503,'Financial policy does not match its audit evidence')}
 return p;
}
export function fraudRefundsAllowed(db,env=process.env){return !fraudFinanceEnabled(env)||policy(db,financeScope(env)).refundsEnabled}
function mustAudit(audit,db,user,event,env){
 if(typeof audit!=='function')fail(503,'Financial audit unavailable');
 return audit(db,user,event,env);
}
export function recordFraudSale(db,user,sale,audit,env=process.env){
 if(!fraudFinanceEnabled(env))return;
 const s=scope(user,env,true);openShift(db,s,sale.shiftId);
 const row=db.prepare('SELECT created_at,total,discount_total,payment_method,tenant_id,shift_id FROM orders WHERE id=?').get(sale.id);
 if(!row||row.shift_id!==sale.shiftId||row.tenant_id!==s.tenant||row.payment_method!==sale.paymentMethod)fail(409,'Sale attribution does not match');
 db.prepare('INSERT INTO fraud_sale_attribution(order_id,tenant_id,location_id,shift_id,staff_id,device_id,original_method,amount_minor,created_at) VALUES(?,?,?,?,?,?,?, ?,?)').run(sale.id,s.tenant,s.location,sale.shiftId,user.id,user.device.id,row.payment_method,row.total-row.discount_total,row.created_at);
 mustAudit(audit,db,user,{type:'payment.recorded',requestId:'sale:'+sale.requestId,shiftId:sale.shiftId,referenceId:sale.id,revised:{currency:'THB',paymentMethod:row.payment_method,amountMinor:row.total-row.discount_total,channelId:sale.channelId},outcome:'recorded'},env);
 if(row.discount_total)mustAudit(audit,db,user,{type:'discount.applied',requestId:'discount:'+sale.requestId,shiftId:sale.shiftId,referenceId:sale.id,original:{valueMinor:row.total},revised:{currency:'THB',valueMinor:row.total-row.discount_total,discountMinor:row.discount_total},reason:sale.discountReason||'Configured discount',authorizedBy:sale.discountApprover||user.id,outcome:'recorded'},env);
}
function setPolicy(db,s,user,b,audit,env){
 owner(user);const previous=policy(db,s);
 if(b.version!==previous.version)fail(409,'Settings changed; refresh');
 if(typeof b.staffCashMovements!=='boolean'||typeof b.requireMoneyInPhoto!=='boolean'||typeof b.refundsEnabled!=='boolean')fail(400,'Invalid financial settings');
 // Physical cash refund integration requires separate accepted release; no unsafe setting.
 if(b.refundsEnabled)fail(409,'Refunds remain restricted until the independent refund and drawer control is verified');
 const revised={staffCashMovements:b.staffCashMovements,approvalThresholdMinor:minor(b.approvalThresholdMinor),requireMoneyInPhoto:b.requireMoneyInPhoto,refundsEnabled:false,version:previous.version+1};
 return atomic(db,()=>{
  db.prepare('INSERT INTO fraud_finance_policy(tenant_id,location_id,staff_cash_movements,approval_threshold_minor,require_money_in_photo,refunds_enabled,version) VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id) DO UPDATE SET staff_cash_movements=excluded.staff_cash_movements,approval_threshold_minor=excluded.approval_threshold_minor,require_money_in_photo=excluded.require_money_in_photo,refunds_enabled=excluded.refunds_enabled,version=excluded.version').run(s.tenant,s.location,+revised.staffCashMovements,revised.approvalThresholdMinor,+revised.requireMoneyInPhoto,0,revised.version);
  mustAudit(audit,db,user,{type:'finance.policy.changed',requestId:'finance.policy:'+key(b.requestId),original:previous,revised,authorizedBy:user.id,outcome:'recorded'},env);return revised;
 });
}
function jpeg(raw,required){
 if(raw==null||raw===''){if(required)fail(400,'A receipt photograph is required');return null}
 if(typeof raw!=='string'||raw.length>480000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(raw))fail(400,'Invalid receipt photo');
 const x=Buffer.from(raw.slice(23),'base64');if(x.length<100||x.length>350000||x[0]!==255||x[1]!==216||x[x.length-2]!==255||x[x.length-1]!==217)fail(400,'Receipt photo must be JPEG under 350 KB');return x;
}
function movement(db,s,user,b,audit,drawer,env){
 const requestId=key(b.requestId),direction=b.direction;
 if(!['in','out'].includes(direction))fail(400,'Select Money In or Money Out');
 const amount=minor(b.amountMinor);if(amount===0)fail(400,'Enter an amount greater than zero');
 const reason=text(b.reason),place=text(b.place),shiftId=String(b.shiftId||'');const raw=b.receiptPhoto;
 // Check previous replay before current policy. Never issue a second command.
 const photo=jpeg(raw,false);
 const digest=hash({direction,amount,reason,place,shiftId,photo:photo&&createHash('sha256').update(photo).digest('hex')});
 return atomic(db,()=>{
  const prior=db.prepare('SELECT * FROM fraud_money_movement_intents WHERE tenant_id=? AND location_id=? AND request_id=?').get(s.tenant,s.location,requestId);
  if(prior){if(prior.actor_id!==user.id||prior.device_id!==user.device.id||prior.payload_hash!==digest)fail(409,'Movement request already used');return {id:prior.movement_id,shiftId,direction,amountMinor:amount,replayed:true,drawerAuthorization:null}}
  openShift(db,s,shiftId);const p=policy(db,s);
  if(user.role!=='Owner'&&(!p.staffCashMovements||!user.permissions?.has('pos.cash.manage')||amount>p.approvalThresholdMinor))fail(403,'Owner approval required for this cash movement');
  if(!photo&&(direction==='out'||p.requireMoneyInPhoto))fail(400,'A receipt photograph is required');
  if(typeof drawer!=='function')fail(503,'Cash drawer authorization unavailable');
  const id=randomUUID(),at=now(),approvedBy=user.role==='Owner'?user.id:null;
  db.prepare('INSERT INTO shift_cash_movements(id,shift_id,direction,amount,description,place,recorded_by,created_at,tenant_id) VALUES(?,?,?,?,?,?,?,?,?)').run(id,shiftId,direction,amount,reason,place,user.id,at,s.tenant);
  if(photo)db.prepare('INSERT INTO shift_movement_receipts(movement_id,image_jpeg,uploaded_by,created_at) VALUES(?,?,?,?)').run(id,photo,user.id,at);
  db.prepare('INSERT INTO fraud_money_movement_intents(movement_id,tenant_id,location_id,shift_id,actor_id,device_id,request_id,payload_hash,approved_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,shiftId,user.id,user.device.id,requestId,digest,approvedBy,at);
  mustAudit(audit,db,user,{type:'cash.movement',requestId:'cash.movement:'+requestId,shiftId,referenceId:id,revised:{currency:'THB',direction,amountMinor:amount,place,receiptAttached:!!photo},reason,authorizedBy:approvedBy,outcome:'recorded'},env);
  const drawerAuthorization=drawer(db,user,{type:direction==='in'?'money.in':'money.out',referenceId:id,shiftId},env);
  return {id,shiftId,direction,amountMinor:amount,replayed:false,drawerAuthorization};
 });
}
function correction(db,s,user,b,audit,env,getOrder){
 owner(user);const requestId=key(b.requestId),orderId=String(b.orderId||''),method=b.paymentMethod,reason=text(b.reason),expected=b.expectedPaymentMethod;
 if(!['Cash','QR','Partner'].includes(method)||!['Cash','QR','Partner'].includes(expected)||method===expected)fail(400,'Choose a different valid payment method');
 const digest=hash({orderId,method,reason,expected});
 return atomic(db,()=>{
  const prior=db.prepare('SELECT * FROM fraud_payment_corrections WHERE tenant_id=? AND location_id=? AND request_id=?').get(s.tenant,s.location,requestId);
  if(prior){if(prior.actor_id!==user.id||prior.payload_hash!==digest)fail(409,'Correction request already used');const current=getOrder(prior.order_id);if(!current||current.payment_method!==prior.new_method)fail(409,'Original correction was recorded; receipt has subsequently changed. Refresh it.');return current}
  const o=db.prepare('SELECT * FROM orders WHERE id=? AND tenant_id=?').get(orderId,s.tenant);
  if(!o)fail(404,'Scoped receipt not found');
  openShift(db,s,o.shift_id);
  if(o.status!=='paid'||o.refund_total!==0)fail(409,'Refunded or cancelled receipts require separate financial review');
  if(o.payment_method!==expected)fail(409,'Payment method changed; refresh the receipt');
  // Partner requires a genuine original channel/order identity. Never synthesize a Grab reference.
  if(method==='Partner'&&(!o.partner_reference||!db.prepare("SELECT id FROM sales_channels WHERE id=? AND kind='partner'").get(o.channel_id)))fail(409,'Original delivery partner reference is required');
  const a=db.prepare('SELECT * FROM fraud_sale_attribution WHERE order_id=? AND tenant_id=? AND location_id=?').get(orderId,s.tenant,s.location);
  if(!a)fail(409,'Original staff attribution unavailable; use owner reconciliation for a historical receipt');
  const amount=minor(o.total-o.discount_total),id=randomUUID(),at=now();
  db.prepare('INSERT INTO fraud_payment_corrections(id,tenant_id,location_id,request_id,payload_hash,order_id,shift_id,actor_id,device_id,original_staff_id,original_created_at,previous_method,new_method,amount_minor,original_received,original_change,revised_received,revised_change,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,requestId,digest,orderId,o.shift_id,user.id,user.device?.id||null,a.staff_id,a.created_at,o.payment_method,method,amount,o.received,o.change_due,amount,0,reason,at);
  db.prepare('INSERT INTO payment_corrections(id,order_id,previous_method,new_method,reason,created_at,approved_by,tenant_id) VALUES(?,?,?,?,?,?,?,?)').run(id,orderId,o.payment_method,method,reason,at,user.username,s.tenant);
  db.prepare('UPDATE orders SET payment_method=?,received=?,change_due=0 WHERE id=? AND tenant_id=?').run(method,amount,orderId,s.tenant);
  db.prepare('INSERT INTO manager_approvals(id,manager_id,requester_id,action,order_id,created_at) VALUES(?,?,?,?,?,?)').run(randomUUID(),user.id,user.id,'payment_correction',orderId,at);
  mustAudit(audit,db,user,{type:'payment.corrected',requestId:'payment.correction:'+requestId,shiftId:o.shift_id,referenceId:orderId,original:{paymentMethod:o.payment_method,amountMinor:amount,receivedMinor:o.received,changeMinor:o.change_due,staffId:a.staff_id,createdAt:a.created_at,originalMethod:a.original_method},revised:{currency:'THB',paymentMethod:method,amountMinor:amount,receivedMinor:amount,changeMinor:0},reason,authorizedBy:user.id,outcome:'recorded'},env);
  return getOrder(orderId);
 });
}
// The previous retained cash is independent of the cashier's new declaration.
function openFraudShift(db,s,user,b,audit,env){
 if(typeof b.openingCash!=='number'||!Number.isFinite(b.openingCash))fail(400,'Enter the opening cash amount');
 const requestId=key(b.requestId),opening=minor(Math.round(b.openingCash*100));
 const reason=b.reason===undefined||b.reason===''?null:text(b.reason);
 const digest=hash({opening,reason});
 return atomic(db,()=>{
  const prior=db.prepare('SELECT * FROM fraud_shift_openings WHERE tenant_id=? AND location_id=? AND request_id=?').get(s.tenant,s.location,requestId);
  if(prior){if(prior.actor_id!==user.id||prior.device_id!==user.device.id||prior.payload_hash!==digest)fail(409,'Opening request already used');return {shift:openShift(db,s,prior.shift_id),replayed:true}}
  if(db.prepare('SELECT 1 FROM shifts WHERE closed_at IS NULL LIMIT 1').get())fail(409,'A shift is already open');
  const last=db.prepare('SELECT f.retained_minor FROM fraud_shift_cash_counts f JOIN shifts s ON s.id=f.shift_id WHERE f.tenant_id=? AND f.location_id=? AND s.tenant_id=f.tenant_id AND s.closed_at IS NOT NULL ORDER BY s.closed_at DESC,s.id DESC LIMIT 1').get(s.tenant,s.location);
  const retained=last?.retained_minor??null,exception=retained===null||opening!==retained;
  if(exception&&(user.role!=='Owner'||!reason))fail(403,'Owner must verify the starting cash and provide a reason');
  const id=randomUUID(),at=now();
  db.prepare('INSERT INTO shifts(id,opened_at,opening_cash,tenant_id) VALUES(?,?,?,?)').run(id,at,opening,s.tenant);
  db.prepare('INSERT INTO fraud_shift_openings(shift_id,tenant_id,location_id,actor_id,device_id,request_id,payload_hash,opening_minor,prior_retained_minor,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,user.id,user.device.id,requestId,digest,opening,retained,reason,at);
  mustAudit(audit,db,user,{type:'shift.opened',requestId:'finance.open:'+requestId,shiftId:id,referenceId:id,original:{priorRetainedMinor:retained},revised:{currency:'THB',openingCashMinor:opening},reason,authorizedBy:exception?user.id:null,outcome:'recorded'},env);
  return {shift:openShift(db,s,id),replayed:false};
 });
}
export async function fraudFinanceRoute({db,p,method,b,user,res,send,getShift,getOrder,audit,issueDrawerCommand,env=process.env}){
 if(!fraudFinanceEnabled(env))return false;
 if(!['/fraud-finance/policy','/shift/cash-movements','/payment-corrections','/shift/open'].includes(p))return false;
 if(['POST','PATCH'].includes(method)&&(!b||typeof b!=='object'||Array.isArray(b)))fail(400,'Invalid financial request');
 const s=scope(user,env,p==='/shift/cash-movements'||p==='/shift/open');
 if(p==='/shift/open'&&method==='POST'){const x=openFraudShift(db,s,user,b,audit,env);send(res,x.replayed?200:201,{shift:x.shift});return true}
 if(p==='/fraud-finance/policy'&&method==='GET'){owner(user);send(res,200,policy(db,s));return true}
 if(p==='/fraud-finance/policy'&&method==='PATCH'){send(res,200,setPolicy(db,s,user,b,audit,env));return true}
 if(p==='/shift/cash-movements'&&method==='POST'){
  const photo=jpeg(b?.receiptPhoto,false);
  if(photo){
   // Verify the complete image decodes, not merely JPEG magic bytes.
   // Bound compressed file size (jpeg()) and pixel count before decode.
   try{const {default:sharp}=await import('sharp');const image=sharp(photo,{limitInputPixels:2000000,failOn:'error'});const meta=await image.metadata();if(meta.format!=='jpeg'||!meta.width||!meta.height||meta.width*meta.height>2000000)throw Error('invalid JPEG');await image.resize(1,1,{fit:'fill'}).raw().toBuffer()}catch{fail(400,'Receipt photograph could not be decoded as a valid JPEG')}
  }
  // Asynchronous decode precedes all financial writes. movement() rechecks
  // open shift, scope, policy, and idempotency in its atomic savepoint.
  const x=movement(db,s,user,b,audit,issueDrawerCommand,env);send(res,x.replayed?200:201,x);return true}
 if(p==='/shift/cash-movements'&&method==='GET'){
  const shift=getShift();if(!shift){send(res,200,{movements:[]});return true}openShift(db,s,shift.id);
  const rows=db.prepare('SELECT m.id,m.direction,m.amount,m.description,m.place,m.created_at,m.recorded_by,(r.movement_id IS NOT NULL) receipt_attached FROM shift_cash_movements m JOIN fraud_money_movement_intents i ON i.movement_id=m.id LEFT JOIN shift_movement_receipts r ON r.movement_id=m.id WHERE i.tenant_id=? AND i.location_id=? AND i.shift_id=? ORDER BY m.created_at,m.id').all(s.tenant,s.location,shift.id);
  if(user.role!=='Owner'&&!user.permissions?.has('pos.cash.manage'))fail(403,'Cash movement permission required');
  // Never expose an aggregate expected cash balance to cashier. These are explicit cash movements only.
  send(res,200,{movements:rows});return true;
 }
 if(p==='/payment-corrections'&&method==='POST'){send(res,200,correction(db,s,user,b,audit,env,getOrder));return true}
 fail(404,'Financial route not found');
}
export const THB_DENOMINATIONS=[100000,50000,10000,5000,2000,1000,500,200,100,50,25];
export function validateFraudClose(db,user,shift,b,env=process.env){
 if(!fraudFinanceEnabled(env))return null;
 if(!b||typeof b!=='object'||typeof b.closingCash!=='number'||!Number.isFinite(b.closingCash))fail(400,'Enter the counted closing cash amount');
 const s=scope(user,env,true);openShift(db,s,shift.id);
 if(b.shiftId!==shift.id)fail(409,'Original shift changed');
 if(b.movements?.length)fail(409,'Record each Money In or Money Out before closing; do not submit a second copy');
 if(!b.denominations||Array.isArray(b.denominations)||typeof b.denominations!=='object'||Object.keys(b.denominations).length!==THB_DENOMINATIONS.length)fail(400,'Enter every cash denomination including zero counts');
 const denominations={};let counted=0;
 for(const d of THB_DENOMINATIONS){const count=b.denominations[d];if(!Number.isSafeInteger(count)||count<0||count>100000)fail(400,'Enter a whole count for every denomination');denominations[d]=count;counted+=d*count}
 if(!Number.isSafeInteger(counted)||counted>100000000||Math.round(Number(b.closingCash)*100)!==counted)fail(400,'Counted cash does not match denominations');
 const banked=minor(b.cashBankedMinor),retained=minor(b.cashRetainedMinor);if(banked+retained!==counted)fail(400,'Cash banked and retained must equal counted cash');
 return {s,requestId:key(b.requestId),denominations,counted,banked,retained,netMovements:db.prepare("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END),0) n FROM shift_cash_movements WHERE shift_id=? AND tenant_id=?").get(shift.id,s.tenant).n};
}
export function recordFraudClose(db,user,shift,close,expected,audit,env=process.env){
 if(!close)return;
 const {s,requestId,denominations,counted,banked,retained}=close,at=now();
 db.prepare('INSERT INTO fraud_shift_cash_counts(shift_id,tenant_id,location_id,actor_id,device_id,request_id,payload_hash,denominations_json,counted_minor,banked_minor,retained_minor,expected_minor,variance_minor,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(shift.id,s.tenant,s.location,user.id,user.device.id,requestId,hash({denominations,banked,retained}),JSON.stringify(denominations),counted,banked,retained,expected,counted-expected,at);
 mustAudit(audit,db,user,{type:'shift.closed',requestId:'finance.close:'+requestId,shiftId:shift.id,referenceId:shift.id,original:{openingCashMinor:shift.opening_cash,openedAt:shift.opened_at},revised:{currency:'THB',countedMinor:counted,bankedMinor:banked,retainedMinor:retained,expectedMinor:expected,varianceMinor:counted-expected,denominations},outcome:'recorded'},env);
}

// A lost HTTP response may be replayed even after opening a later shift. Never
// close the current shift from a previous logical request.
export function fraudCloseReplay(db,user,b,env=process.env){
 if(!fraudFinanceEnabled(env))return null;
 if(!b||typeof b!=='object'||typeof b.closingCash!=='number'||!Number.isFinite(b.closingCash))fail(400,'Enter the counted closing cash amount');
 const s=scope(user,env,true),requestId=key(b.requestId);
 const row=db.prepare('SELECT * FROM fraud_shift_cash_counts WHERE tenant_id=? AND location_id=? AND request_id=?').get(s.tenant,s.location,requestId);
 if(!row)return null;
 if(row.actor_id!==user.id||row.device_id!==user.device.id||row.shift_id!==b.shiftId||b.movements?.length||typeof b.denominations!=='object'||Object.keys(b.denominations||{}).length!==THB_DENOMINATIONS.length)fail(409,'Shift close request already used');
 const denominations=Object.fromEntries(THB_DENOMINATIONS.map(d=>[d,b.denominations[d]]));
 if(row.payload_hash!==hash({denominations,banked:b.cashBankedMinor,retained:b.cashRetainedMinor})||Math.round(Number(b.closingCash)*100)!==row.counted_minor)fail(409,'Shift close request already used');
 const shift=db.prepare('SELECT * FROM shifts WHERE id=? AND tenant_id=? AND closed_at IS NOT NULL').get(row.shift_id,s.tenant);
 if(!shift)fail(409,'Original shift closure unavailable');return shift;
}
