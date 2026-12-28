import {randomUUID,createHash,timingSafeEqual} from 'node:crypto';
import {appendFraudAudit} from './fraud-audit.mjs';

// Authorization, claim, delivery report and physical observation are separate facts.
// A consumed claim is NEVER returned twice, even if a reply was lost or printer failed.
const error=(status,message)=>{throw Object.assign(new Error(message),{status})};
const iso=()=>new Date().toISOString();
const hash=s=>createHash('sha256').update(s).digest('hex');
const scope=env=>({tenant:env.PLATFORM_TENANT_ID,location:env.PLATFORM_LOCATION_ID});
const enabled=env=>env.V5_DRAWER_CONTROL_ENABLED==='1';
const exact=(s,u)=>Boolean(s.tenant&&s.location&&u?.tenantId===s.tenant);
const drawerDevice=u=>u.drawerDevice||u.device;
const registered=(s,u)=>{const d=drawerDevice(u||{});return exact(s,u)&&!String(u.id||'').startsWith('device:')&&Boolean(d&&d.tenantId===s.tenant&&d.locationId===s.location&&d.mode==='POS'&&typeof d.id==='string'&&!d.id.startsWith('account:')&&d.id.length>0);};
const verifiedActor=u=>({...u,device:drawerDevice(u)});
const authorized=(s,u,type)=>registered(s,u)&&(u.role==='Owner'||(u.permissions?.has('applications.pos')&&u.permissions.has(type==='cash.sale'?'pos.order.create':'pos.cash.manage')));
const isUUID=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);
const validTime=x=>typeof x==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(x)&&Number.isFinite(Date.parse(x))&&new Date(x).toISOString()===x;
const hasTable=(db,t)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
const tx=(db,fn)=>{db.exec('SAVEPOINT fraud_drawer_tx');try{const v=fn();db.exec('RELEASE fraud_drawer_tx');return v}catch(e){db.exec('ROLLBACK TO fraud_drawer_tx; RELEASE fraud_drawer_tx');throw e}};
export function migrateDrawerControl(db){
 db.exec(`
 CREATE TABLE IF NOT EXISTS fraud_drawer_authorizations(
 id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL,
 actor_id TEXT NOT NULL,device_id TEXT NOT NULL,reference_id TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('cash.sale','money.in','money.out')),
 amount_minor INTEGER NOT NULL CHECK(amount_minor>0),created_at TEXT NOT NULL,expires_at TEXT NOT NULL,
 authorized_by TEXT,UNIQUE(tenant_id,location_id,kind,reference_id));
 CREATE TABLE IF NOT EXISTS fraud_drawer_claims(command_id TEXT PRIMARY KEY REFERENCES fraud_drawer_authorizations(id),
 claim_id TEXT NOT NULL UNIQUE,claimed_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS fraud_drawer_delivery_reports(command_id TEXT PRIMARY KEY REFERENCES fraud_drawer_authorizations(id),
 reported_at TEXT NOT NULL,outcome TEXT NOT NULL CHECK(outcome IN ('bytes_sent','uncertain')));
 CREATE TABLE IF NOT EXISTS fraud_drawer_sensor_events(
 tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,sensor_id TEXT NOT NULL,device_id TEXT NOT NULL,
 sequence INTEGER NOT NULL CHECK(sequence>0),kind TEXT NOT NULL CHECK(kind IN ('open','closed','heartbeat','disconnected')),
 state TEXT NOT NULL CHECK(state IN ('open','closed','unknown')),observed_at TEXT NOT NULL,received_at TEXT NOT NULL,
 payload_hash TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,sensor_id,sequence));
 CREATE TABLE IF NOT EXISTS fraud_drawer_print_permits(
 permit_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,actor_id TEXT NOT NULL,
 device_id TEXT NOT NULL,digest TEXT NOT NULL,expires_at TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS fraud_drawer_print_permits_expiry ON fraud_drawer_print_permits(expires_at);
 CREATE INDEX IF NOT EXISTS fraud_drawer_auth_scope_time ON fraud_drawer_authorizations(tenant_id,location_id,created_at);
 CREATE INDEX IF NOT EXISTS fraud_drawer_sensor_scope_time ON fraud_drawer_sensor_events(tenant_id,location_id,sensor_id,observed_at);
 `);
 for(const t of ['fraud_drawer_authorizations','fraud_drawer_claims','fraud_drawer_delivery_reports','fraud_drawer_sensor_events']){
  for(const op of ['UPDATE','DELETE'])db.exec(`CREATE TRIGGER IF NOT EXISTS ${t}_no_${op.toLowerCase()} BEFORE ${op} ON ${t} BEGIN SELECT RAISE(ABORT,'Drawer audit is append-only'); END`);
  // Prevent INSERT OR REPLACE from rewriting existing identities even when recursive triggers are disabled.
 }
 db.exec(`
 CREATE TRIGGER IF NOT EXISTS fraud_drawer_authorizations_no_replace BEFORE INSERT ON fraud_drawer_authorizations
 WHEN EXISTS(SELECT 1 FROM fraud_drawer_authorizations WHERE id=NEW.id OR
 (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND kind=NEW.kind AND reference_id=NEW.reference_id))
 BEGIN SELECT RAISE(ABORT,'Drawer audit is append-only'); END;
 CREATE TRIGGER IF NOT EXISTS fraud_drawer_claims_no_replace BEFORE INSERT ON fraud_drawer_claims
 WHEN EXISTS(SELECT 1 FROM fraud_drawer_claims WHERE command_id=NEW.command_id OR claim_id=NEW.claim_id)
 BEGIN SELECT RAISE(ABORT,'Drawer audit is append-only'); END;
 CREATE TRIGGER IF NOT EXISTS fraud_drawer_delivery_reports_no_replace BEFORE INSERT ON fraud_drawer_delivery_reports
 WHEN EXISTS(SELECT 1 FROM fraud_drawer_delivery_reports WHERE command_id=NEW.command_id)
 BEGIN SELECT RAISE(ABORT,'Drawer audit is append-only'); END;
 CREATE TRIGGER IF NOT EXISTS fraud_drawer_sensor_events_no_replace BEFORE INSERT ON fraud_drawer_sensor_events
 WHEN EXISTS(SELECT 1 FROM fraud_drawer_sensor_events WHERE tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND sensor_id=NEW.sensor_id AND sequence=NEW.sequence)
 BEGIN SELECT RAISE(ABORT,'Drawer audit is append-only'); END;`);
}
const authRow=(db,s,type,id)=>db.prepare('SELECT * FROM fraud_drawer_authorizations WHERE tenant_id=? AND location_id=? AND kind=? AND reference_id=?').get(s.tenant,s.location,type,id);
const authDto=r=>({commandId:r.id,expiresAt:r.expires_at,status:'authorized'});
export function drawerAuthorizationFor(db,user,type,referenceId,env=process.env){
 const s=scope(env);if(!enabled(env)||!authorized(s,user,type))return null;
 const r=authRow(db,s,type,referenceId);
 if(!r||r.device_id!==drawerDevice(user).id||r.actor_id!==user.id||Date.parse(r.expires_at)<=Date.now()||db.prepare('SELECT 1 FROM fraud_drawer_claims WHERE command_id=?').get(r.id))return null;
 return authDto(r);
}
// Only server-internal fresh-sale/immediate-movement transaction hooks call this.
// No HTTP endpoint creates an authorization from an arbitrary historic receipt.
export function issueDrawerCommand(db,user,{type,referenceId,shiftId},env=process.env){
 const s=scope(env);
 if(!enabled(env))return null;
 if(!['cash.sale','money.in','money.out'].includes(type))error(403,'Drawer event is not authorized');
 // Sales must still be recordable on browser/non-registered/offline-synchronizing clients.
 // No physical command is issued for an unverified device or missing permission.
 if(!authorized(s,user,type)){
  if(exact(s,user)&&(user.printLocationVerified||user.device?.tenantId===s.tenant&&user.device?.locationId===s.location&&user.device?.mode==='POS')){
   // A free recorded sale needs no drawer. Other committed transactions on an
   // unverified physical device remain explicitly unknown, not inferred opened.
   const amount=type==='cash.sale'?db.prepare("SELECT total-discount_total AS n FROM orders WHERE id=? AND shift_id=? AND payment_method='Cash'").get(referenceId,shiftId)?.n:db.prepare('SELECT amount AS n FROM shift_cash_movements WHERE id=? AND shift_id=?').get(referenceId,shiftId)?.n;
   if(Number.isSafeInteger(amount)&&amount>0)appendFraudAudit(db,user,{type:'drawer.authorization.unavailable',requestId:referenceId+':drawer-unavailable',shiftId,referenceId,revised:{kind:type},reason:'Registered drawer-capable POS device or grant unavailable',outcome:'unknown'},env);
  }
  return null;
 }
 if(!isUUID(referenceId)||!isUUID(shiftId))error(400,'Invalid drawer reference');
 return tx(db,()=>{
  const previous=authRow(db,s,type,referenceId);
  if(previous){if(previous.actor_id!==user.id||previous.device_id!==drawerDevice(user).id||previous.shift_id!==shiftId)error(409,'Drawer authorization conflicts with original event');return drawerAuthorizationFor(db,user,type,referenceId,env)}
  const shift=db.prepare('SELECT * FROM shifts WHERE id=? AND closed_at IS NULL').get(shiftId);
  if(!shift||shift.tenant_id&&shift.tenant_id!==s.tenant)error(409,'Original shift is unavailable for drawer operation');
  let amount,approvedBy=null;
  if(type==='cash.sale'){
   const sale=db.prepare('SELECT o.*,d.device_id FROM orders o JOIN device_order_links d ON d.order_id=o.id WHERE o.id=? AND o.shift_id=? AND d.device_id=?').get(referenceId,shiftId,user.device.id);
   if(!sale||sale.tenant_id&&sale.tenant_id!==s.tenant||sale.payment_method!=='Cash'||sale.status!=='paid'||!Number.isSafeInteger(sale.total-sale.discount_total)||!Number.isSafeInteger(sale.received)||sale.received<sale.total-sale.discount_total)error(409,'Saved cash sale is required');
   amount=sale.total-sale.discount_total;
   // Free/fully discounted items cannot authorize opening the drawer.
   if(amount<=0)return null;
   if(db.prepare('SELECT 1 FROM payment_corrections WHERE order_id=?').get(referenceId))error(409,'Payment corrections cannot open the drawer');
  }else{
   if(!hasTable(db,'fraud_money_movement_intents'))error(409,'Authorized immediate movement is required');
   const m=db.prepare(`SELECT m.*,i.actor_id,i.device_id,i.approved_by FROM shift_cash_movements m
    JOIN fraud_money_movement_intents i ON i.movement_id=m.id AND i.shift_id=m.shift_id
    WHERE i.tenant_id=? AND i.location_id=? AND i.actor_id=? AND i.device_id=? AND m.id=? AND m.shift_id=?`).get(s.tenant,s.location,user.id,user.device.id,referenceId,shiftId);
   if(!m||m.direction!==type.slice(6)||m.recorded_by!==user.id||!m.description?.trim()||!m.place?.trim()||!Number.isSafeInteger(m.amount)||m.amount<=0)error(409,'Authorized immediate money movement is required');
   amount=m.amount;approvedBy=m.approved_by||null;
  }
  const createdAt=iso(),expiresAt=new Date(Date.parse(createdAt)+45000).toISOString(),id=randomUUID();
  db.prepare('INSERT INTO fraud_drawer_authorizations(id,tenant_id,location_id,shift_id,actor_id,device_id,reference_id,kind,amount_minor,created_at,expires_at,authorized_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,s.tenant,s.location,shiftId,user.id,drawerDevice(user).id,referenceId,type,amount,createdAt,expiresAt,approvedBy);
  appendFraudAudit(db,verifiedActor(user),{type:'drawer.authorized',requestId:id+':authorize',shiftId,referenceId,original:null,revised:{commandId:id,kind:type,amountMinor:amount,expiresAt},authorizedBy:approvedBy,outcome:'recorded'},env);
  return {commandId:id,expiresAt,status:'authorized'};
 });
}
function ownCommand(db,s,user,id){
 if(!isUUID(id)||!registered(s,user))error(403,'Registered point of sale required');
 const r=db.prepare('SELECT * FROM fraud_drawer_authorizations WHERE tenant_id=? AND location_id=? AND id=? AND actor_id=? AND device_id=?').get(s.tenant,s.location,id,user.id,drawerDevice(user).id);
 if(!r||!authorized(s,user,r.kind))error(403,'Drawer authorization is unavailable');
 return r;
}
function printerAddress(env,s,deviceId){
 let a;try{a=JSON.parse(env.V5_DRAWER_PRINTER_BINDINGS_JSON||'[]')}catch{return null}
 if(!Array.isArray(a))return null;
 const hits=a.filter(x=>x?.tenantId===s.tenant&&x.locationId===s.location&&x.deviceId===deviceId&&typeof x.address==='string'&&/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(x.address));
 return hits.length===1?hits[0].address:null;
}
export function registerNativePrintPermit(db,user,bytes,env=process.env){
 // Additive response field for the paired new APK. Legacy browser printing is unchanged.
 const s=scope(env);if(!registered(s,user))return null;
 const id=randomUUID(),expiresAt=new Date(Date.now()+180000).toISOString();
 db.prepare('DELETE FROM fraud_drawer_print_permits WHERE expires_at<=?').run(iso());
 db.prepare('INSERT INTO fraud_drawer_print_permits(permit_id,tenant_id,location_id,actor_id,device_id,digest,expires_at) VALUES(?,?,?,?,?,?,?)').run(id,s.tenant,s.location,user.id,drawerDevice(user).id,hash(bytes),expiresAt);
 return id;
}
function usePrintPermit(db,user,b,env){
 const s=scope(env);if(!registered(s,user)||!isUUID(b?.permitId)||!/^[a-f0-9]{64}$/.test(b?.digest||''))error(403,'Authenticated receipt payload required');
 return tx(db,()=>{
  const r=db.prepare('SELECT * FROM fraud_drawer_print_permits WHERE permit_id=? AND tenant_id=? AND location_id=? AND actor_id=? AND device_id=? AND digest=? AND expires_at>?').get(b.permitId,s.tenant,s.location,user.id,drawerDevice(user).id,b.digest,iso());
  if(!r)error(409,'Receipt print permit is unavailable or expired');
  db.prepare('DELETE FROM fraud_drawer_print_permits WHERE permit_id=?').run(r.permit_id);
  return {permitted:true,permitId:r.permit_id};
 });
}
function claim(db,user,id,address,env){
 const s=scope(env);
 return tx(db,()=>{
  const a=ownCommand(db,s,user,id);
  const bound=printerAddress(env,s,a.device_id);if(!bound||bound!==address)error(403,'Owner-verified connected printer is required');
  if(Date.parse(a.expires_at)<=Date.now()||!db.prepare('SELECT 1 FROM shifts WHERE id=? AND closed_at IS NULL').get(a.shift_id))error(409,'Drawer authorization expired');
  if(db.prepare('SELECT 1 FROM fraud_drawer_claims WHERE command_id=?').get(a.id))error(409,'Drawer authorization was already consumed; do not retry');
  // A correction or cancellation after the authorization must never result in a new pulse.
  if(a.kind==='cash.sale'){
   const o=db.prepare('SELECT payment_method,status FROM orders WHERE id=? AND shift_id=?').get(a.reference_id,a.shift_id);
   if(!o||o.payment_method!=='Cash'||o.status!=='paid'||db.prepare('SELECT 1 FROM payment_corrections WHERE order_id=?').get(a.reference_id))error(409,'Original cash sale changed; drawer was not authorized');
  }
  const claimId=randomUUID(),claimedAt=iso();
  db.prepare('INSERT INTO fraud_drawer_claims(command_id,claim_id,claimed_at) VALUES(?,?,?)').run(a.id,claimId,claimedAt);
  appendFraudAudit(db,verifiedActor(user),{type:'drawer.command',requestId:a.id+':claim',shiftId:a.shift_id,referenceId:a.reference_id,revised:{commandId:a.id,claimId,kind:a.kind,amountMinor:a.amount_minor,physicalMovement:'unknown'},authorizedBy:a.authorized_by,outcome:'recorded'},env);
  return {commandId:a.id,claimId,expiresAt:a.expires_at,printerAddress:bound,permitted:true};
 });
}
function report(db,user,id,claimId,outcome,env){
 const s=scope(env);if(!['bytes_sent','uncertain'].includes(outcome)||!isUUID(claimId))error(400,'Invalid drawer delivery report');
 return tx(db,()=>{
  const a=ownCommand(db,s,user,id),c=db.prepare('SELECT * FROM fraud_drawer_claims WHERE command_id=? AND claim_id=?').get(id,claimId);
  if(!c)error(409,'Drawer command was not claimed');
  const prior=db.prepare('SELECT outcome FROM fraud_drawer_delivery_reports WHERE command_id=?').get(id);
  if(prior){if(prior.outcome!==outcome)error(409,'Drawer report conflicts with existing evidence');return {recorded:true,physicalMovement:'unknown'};}
  db.prepare('INSERT INTO fraud_drawer_delivery_reports(command_id,reported_at,outcome) VALUES(?,?,?)').run(id,iso(),outcome);
  appendFraudAudit(db,verifiedActor(user),{type:'drawer.command.reported',requestId:id+':report',shiftId:a.shift_id,referenceId:a.reference_id,revised:{commandId:id,delivery:outcome,physicalMovement:'unknown'},outcome:outcome==='bytes_sent'?'recorded':'unknown'},env);
  return {recorded:true,physicalMovement:'unknown'};
 });
}
// Root-managed per-sensor binding. Never use the browser user's credentials for
// independently observed hardware. The secret is a 32-byte random lowercase hex
// bearer stored on the sensor, only SHA-256 in this service configuration.
function bindings(env){
 const s=scope(env);if(!s.tenant||!s.location)return [];
 let v;try{v=JSON.parse(env.V5_DRAWER_SENSOR_BINDINGS_JSON||'[]')}catch{return []}
 if(!Array.isArray(v)||v.length>50)return [];
 const valid=v.filter(b=>b?.tenantId===s.tenant&&b.locationId===s.location&&typeof b.sensorId==='string'&&/^[A-Za-z0-9._-]{1,80}$/.test(b.sensorId)&&typeof b.deviceId==='string'&&b.deviceId.length>0&&b.deviceId.length<=160&&/^[a-f0-9]{64}$/.test(b.tokenHash)&&validTime(b.monitorFrom)&&Number.isSafeInteger(b.maxOpenSeconds)&&b.maxOpenSeconds>=10&&b.maxOpenSeconds<=600);
 if(valid.length!==v.length||new Set(valid.map(b=>b.sensorId)).size!==valid.length||new Set(valid.map(b=>b.deviceId)).size!==valid.length)return [];
 return valid;
}
export function drawerSensorRoute({db,p,method,b,req,res,send,env=process.env}){
 if(p!=='/fraud/drawer/sensor-events')return false;
 if(method!=='POST'||!enabled(env))error(404,'Not found');
 const s=scope(env),h=req.headers.authorization||'',token=typeof h==='string'&&h.startsWith('Bearer ')?h.slice(7):'';
 if(!/^[a-f0-9]{64}$/.test(token))error(403,'Sensor authorization is invalid');
 const cfg=bindings(env).find(x=>x.sensorId===b?.sensorId&&timingSafeEqual(Buffer.from(x.tokenHash,'hex'),Buffer.from(hash(token),'hex')));
 if(!cfg)error(403,'Sensor authorization is invalid');
 if(!Array.isArray(b.events)||b.events.length<1||b.events.length>200)error(400,'Supply 1–200 sensor events');
 const now=iso(),allowed=['sequence','kind','state','observedAt'];
 const rows=b.events.map(e=>{
  if(!e||Object.keys(e).some(k=>!allowed.includes(k))||!Number.isSafeInteger(e.sequence)||e.sequence<=0||!['open','closed','heartbeat','disconnected'].includes(e.kind)||!['open','closed','unknown'].includes(e.state)||!validTime(e.observedAt)||e.observedAt<cfg.monitorFrom||Date.parse(e.observedAt)>Date.now()+30000||e.kind==='open'&&e.state!=='open'||e.kind==='closed'&&e.state!=='closed'||e.kind==='disconnected'&&e.state!=='unknown')error(400,'Invalid sensor event');
  return {...e,payloadHash:hash(JSON.stringify([e.sequence,e.kind,e.state,e.observedAt]))};
 });
 return tx(db,()=>{
  const get=db.prepare('SELECT payload_hash FROM fraud_drawer_sensor_events WHERE tenant_id=? AND location_id=? AND sensor_id=? AND sequence=?');
  const add=db.prepare('INSERT INTO fraud_drawer_sensor_events(tenant_id,location_id,sensor_id,device_id,sequence,kind,state,observed_at,received_at,payload_hash) VALUES(?,?,?,?,?,?,?,?,?,?)');
  for(const e of rows){const old=get.get(s.tenant,s.location,cfg.sensorId,e.sequence);
   if(old){if(old.payload_hash!==e.payloadHash)error(409,'Sensor sequence conflicts with stored observation');continue}
   add.run(s.tenant,s.location,cfg.sensorId,cfg.deviceId,e.sequence,e.kind,e.state,e.observedAt,now,e.payloadHash);
  }
  return send(res,200,{accepted:rows.map(e=>e.sequence)});
 });
}
// Derived evidence-only exceptions; physical linkage is never inferred from the
// print/write command alone. Missing observation with disconnected/gapped sensor
// is monitoring unavailable, not proof of failure to physically open.
export function drawerExceptions(db,user,{from,to}={},env=process.env){
 const s=scope(env);
 if(!exact(s,user)||user.role!=='Owner'||!(user.printLocationVerified||registered(s,user)))error(403,'Verified owner location access required');
 const since=from||new Date(Date.now()-86400000).toISOString(),until=to||iso();
 if(!validTime(since)||!validTime(until)||since>until||Date.parse(until)-Date.parse(since)>32*86400000)error(400,'Select a valid period of up to 32 days');
 const out=[],cfgs=enabled(env)?bindings(env):[],commands=db.prepare(`SELECT a.*,c.claimed_at,r.outcome FROM fraud_drawer_authorizations a
 LEFT JOIN fraud_drawer_claims c ON c.command_id=a.id LEFT JOIN fraud_drawer_delivery_reports r ON r.command_id=a.id
 WHERE a.tenant_id=? AND a.location_id=? AND a.created_at>=? AND a.created_at<=? ORDER BY a.created_at LIMIT 5001`).all(s.tenant,s.location,since,until);
 const maxReached=commands.length>5000;commands.splice(5000);
 const emit=(id,type,severity,timestamp,description,fields={})=>out.push({id:'drawer:'+id,category:'cash_drawer',type,severity,status:'new',timestamp,shiftId:null,staffId:null,deviceId:null,description,...fields});
 const reference=(c)=>({shiftId:c.shift_id,staffId:c.actor_id,deviceId:c.device_id,evidence:{kind:'drawer_command',id:c.id,referenceId:c.reference_id},financialExposureMinor:c.amount_minor});
 for(const c of commands)if(Date.parse(c.expires_at)<Date.now()&&!c.claimed_at)emit(c.id+':not-claimed','drawer-command-not-claimed','warning',c.created_at,'Recorded cash event did not obtain a drawer command; physical movement unknown.',reference(c));else if(c.claimed_at&&(!c.outcome&&Date.now()-Date.parse(c.claimed_at)>45000||c.outcome==='uncertain'))emit(c.id+':delivery-unknown','drawer-command-uncertain','warning',c.claimed_at,'Drawer command consumed; delivery not confirmed. Do not repeat it.',reference(c));
 let partial=maxReached||!cfgs.length;
 for(const cfg of cfgs){
  // Include a bounded pre-window to match commands/open intervals across midnight.
  const start=new Date(Math.max(Date.parse(cfg.monitorFrom),Date.parse(since)-600000)).toISOString(),end=new Date(Math.min(Date.now(),Date.parse(until)+600000)).toISOString();
  const events=db.prepare(`SELECT * FROM fraud_drawer_sensor_events WHERE tenant_id=? AND location_id=? AND sensor_id=? AND observed_at>=? AND observed_at<=? ORDER BY sequence LIMIT 10001`).all(s.tenant,s.location,cfg.sensorId,start,end);
  if(events.length>10000){partial=true;continue}
  const candidates=db.prepare(`SELECT a.*,c.claimed_at FROM fraud_drawer_authorizations a JOIN fraud_drawer_claims c ON c.command_id=a.id WHERE a.tenant_id=? AND a.location_id=? AND a.device_id=? AND c.claimed_at>=? AND c.claimed_at<=? ORDER BY c.claimed_at LIMIT 5001`).all(s.tenant,s.location,cfg.deviceId,start,end);
  if(candidates.length>5000){partial=true;continue}
  const seen=new Set(),ambiguous=new Set(),sensorRef=e=>({deviceId:cfg.deviceId,evidence:{kind:'drawer_sensor',id:cfg.sensorId+':'+e.sequence}}),intervals=[];
  let prev=null,open=null,coverageStart=null,continuous=false;
  const inPeriod=e=>e.observed_at>=since&&e.observed_at<=until;
  for(const e of events){
   const time=Date.parse(e.observed_at),delay=Date.parse(e.received_at)-time;
   const gap=prev&&(e.sequence!==prev.sequence+1||time<Date.parse(prev.observed_at)||time-Date.parse(prev.observed_at)>90000);
   const clockOK=delay>=-30000&&delay<=30000;
   if(gap){if(inPeriod(e))emit(cfg.sensorId+':'+e.sequence+':gap','drawer-sensor-sequence-gap','high',e.observed_at,'Sensor sequence, time or communication gap. Physical history needs review.',sensorRef(e));continuous=false;coverageStart=null;open=null;partial=true}
   if(e.kind==='disconnected'||e.state==='unknown'||!clockOK){
    if(inPeriod(e)&&e.kind==='open')emit(cfg.sensorId+':'+e.sequence+':delayed-open','drawer-opening-delayed','high',e.observed_at,'Authenticated opening uploaded late; review its time and surrounding cash events.',sensorRef(e));
    if(inPeriod(e))emit(cfg.sensorId+':'+e.sequence+':connection','drawer-sensor-communication','warning',e.observed_at,'Sensor observation unavailable or delayed; physical timing is not independently confirmed.',sensorRef(e));
    continuous=false;coverageStart=null;open=null;partial=true;
   }else{
    if(!continuous){coverageStart=time;continuous=true}
    if(continuous&&coverageStart!==null)intervals.push([coverageStart,time]);
    if(e.kind==='open'){
     const matching=candidates.filter(c=>time>=Date.parse(c.claimed_at)-2000&&time-Date.parse(c.claimed_at)<=15000);
     const unclaimed=matching.filter(c=>!seen.has(c.id));
     // Multiple independent commands may overlap; ambiguity is not forced into a match.
     if(unclaimed.length===1){seen.add(unclaimed[0].id)}
     else if(inPeriod(e)){
      if(unclaimed.length>1)for(const c of unclaimed)ambiguous.add(c.id);
      const type=unclaimed.length>1?'drawer-opening-ambiguous':matching.length?'drawer-multiple-openings':'drawer-opening-without-command';
      emit(cfg.sensorId+':'+e.sequence+':'+type,type,'high',e.observed_at,type==='drawer-opening-ambiguous'?'Physical opening overlaps multiple authorized commands.':type==='drawer-multiple-openings'?'Additional physical opening after a matched command.':'Physical opening observed without a matching recent authorized command.',sensorRef(e));
     }
     open=e;
    }else if(e.state==='closed'&&open){
     if(time-Date.parse(open.observed_at)>cfg.maxOpenSeconds*1000&&inPeriod(open))emit(cfg.sensorId+':'+open.sequence+':long-open','drawer-open-too-long','warning',open.observed_at,'Drawer remained open beyond the configured threshold.',sensorRef(open));
     open=null;
    }
   }
   prev=e;
  }
  if(open&&prev&&Date.now()-Date.parse(prev.received_at)<90000&&Date.parse(prev.observed_at)-Date.parse(open.observed_at)>cfg.maxOpenSeconds*1000&&inPeriod(open))emit(cfg.sensorId+':'+open.sequence+':long-open','drawer-open-too-long','warning',open.observed_at,'Drawer remained open beyond the configured threshold.',sensorRef(open));
  if(!prev||Date.now()-Date.parse(prev.received_at)>90000||prev.state==='unknown'){
   partial=true;
   // Only live/current windows should carry an active communication alert.
   if(Date.now()-Date.parse(until)<120000)emit(cfg.sensorId+':offline:'+(prev?.sequence||0),'drawer-sensor-communication','high',prev?.received_at||cfg.monitorFrom,'No current authenticated sensor heartbeat; physical state unknown.',{deviceId:cfg.deviceId,evidence:{kind:'drawer_sensor',id:cfg.sensorId}});
  }
  for(const c of commands.filter(c=>c.device_id===cfg.deviceId&&!c.claimed_at)){
   const t=Date.parse(c.created_at);
   if(Date.now()-t<=60000||!intervals.some(([a,z])=>a<=t-2000&&z>=t+45000))continue;
   if(!events.some(e=>e.kind==='open'&&Date.parse(e.observed_at)>=t-2000&&Date.parse(e.observed_at)<=t+45000))
    emit(c.id+':missing-physical-open','drawer-missing-physical-open','high',c.created_at,'No physical opening was observed in the continuously covered period after the recorded cash event; drawer command was not claimed.',reference(c));
  }
  for(const c of candidates){
   const t=Date.parse(c.claimed_at);
   if(c.created_at<since||c.created_at>until||seen.has(c.id)||ambiguous.has(c.id)||Date.now()-t<=20000)continue;
   // Independent continuously observed coverage on both sides is required.
   // No alert claiming absence while observation was unknown/delayed.
   if(intervals.some(([a,z])=>a<=t-2000&&z>=t+15000))emit(c.id+':missing-physical-open','drawer-missing-physical-open','high',c.created_at,'No physical opening was observed in the covered interval around the recorded cash command.',reference(c));
  }
 }
 if(out.length>2000)partial=true;
 return {exceptions:out.sort((a,b)=>b.timestamp.localeCompare(a.timestamp)||a.id.localeCompare(b.id)).slice(0,2000),sources:[{id:'cash_drawer',status:!enabled(env)?'unavailable':partial?'partial':'available',detail:!enabled(env)?'Drawer controls not enabled.':!cfgs.length?'Command audit available; no independently authenticated physical sensor configured, so drawer position is unknown.':partial?'Sensor/sequence coverage is incomplete.':'Authenticated physical observation configured; command delivery is separate from movement.'}]};
}
export function drawerExceptionEvidence(db,user,{kind,id},env=process.env){
 const s=scope(env);
 if(!exact(s,user)||user.role!=='Owner'||!(user.printLocationVerified||registered(s,user)))error(403,'Verified owner location access required');
 if(kind==='drawer_command'&&isUUID(id)){
  const r=db.prepare(`SELECT a.id,a.kind,a.reference_id,a.shift_id,a.actor_id,a.device_id,a.amount_minor,a.created_at,a.expires_at,a.authorized_by,c.claimed_at,d.reported_at,d.outcome
   FROM fraud_drawer_authorizations a LEFT JOIN fraud_drawer_claims c ON c.command_id=a.id LEFT JOIN fraud_drawer_delivery_reports d ON d.command_id=a.id
   WHERE a.tenant_id=? AND a.location_id=? AND a.id=?`).get(s.tenant,s.location,id);
  if(!r)error(404,'Drawer command evidence not found');
  return {...r,physicalMovement:'unknown',note:'Claim and bytes sent are not physical movement. Review independent sensor observations separately.'};
 }
 if(kind==='drawer_sensor'&&typeof id==='string'&&id.length<=180){
  const match=id.match(/^([A-Za-z0-9._-]{1,80})(?::(\d+))?$/);if(!match)error(404,'Sensor evidence not found');
  const cfg=bindings(env).find(x=>x.sensorId===match[1]);
  const args=[s.tenant,s.location,match[1]];
  const q='SELECT sensor_id,device_id,sequence,kind,state,observed_at,received_at FROM fraud_drawer_sensor_events WHERE tenant_id=? AND location_id=? AND sensor_id=?';
  const r=match[2]?db.prepare(q+' AND sequence=?').get(...args,Number(match[2])):db.prepare(q+' ORDER BY sequence DESC LIMIT 1').get(...args);
  if(match[2]&&!r||!cfg&&!r)error(404,'Sensor observation not found');
  // Historical evidence remains readable within the original scope even after
  // a sensor has been removed, revoked or replaced.
  return {sensorId:match[1],deviceId:r?.device_id||cfg?.deviceId,monitorFrom:cfg?.monitorFrom||null,sensorConfigured:Boolean(cfg),observation:r||null,physicalMovement:r?.kind==='open'||r?.kind==='closed'?r.kind:'unknown'};
 }
 error(404,'Drawer evidence not found');
}
export function drawerRoute({db,p,method,b,url,user,res,send,env=process.env}){
 if(!p.startsWith('/fraud/drawer/'))return false;
 if(p==='/fraud/drawer/exceptions'&&method==='GET')return send(res,200,drawerExceptions(db,user,{from:url.searchParams.get('from')||undefined,to:url.searchParams.get('to')||undefined},env));
 if(p==='/fraud/drawer/print-permit'&&method==='POST')return send(res,200,usePrintPermit(db,user,b,env));
 if(!enabled(env))error(404,'Drawer control not enabled');
 if(p==='/fraud/drawer/claim'&&method==='POST'){
  try{return send(res,200,claim(db,user,b?.commandId,b?.printerAddress,env));}
  catch(e){if([400,403,409].includes(e.status)&&registered(scope(env),user))appendFraudAudit(db,verifiedActor(user),{type:'drawer.command.denied',requestId:randomUUID(),referenceId:isUUID(b?.commandId)?b.commandId:null,reason:'Drawer authorization denied',outcome:'denied'},env);throw e;}
 }
 if(p==='/fraud/drawer/report'&&method==='POST')return send(res,200,report(db,user,b?.commandId,b?.claimId,b?.outcome,env));
 error(404,'Not found');
}
