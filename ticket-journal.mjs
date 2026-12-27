import {randomUUID} from 'node:crypto';
import {appendFraudAudit} from './fraud-audit.mjs';
import {normalizeSnapshot} from './cleared-tickets.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const safeReason=v=>{if(v==null)return null;if(typeof v!=='string'||v.length>300)fail(400,'Invalid ticket reason');return v.trim()||null};
export function ticketJournalEnabled(user,env=process.env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 return Boolean(env.V5_TICKET_JOURNAL_ENABLED==='1'&&tenantId&&locationId&&user?.tenantId===tenantId&&(
 user.device?(user.device.mode==='POS'&&user.device.tenantId===tenantId&&user.device.locationId===locationId):user.printLocationVerified===true));
}
function scope(user,env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 if(!tenantId||!locationId||user?.tenantId!==tenantId||!(user.device?(user.device.mode==='POS'&&user.device.tenantId===tenantId&&user.device.locationId===locationId):user.printLocationVerified===true))fail(403,'Verified POS location is required');
 if(!['Owner','Manager','Cashier'].includes(user.role))fail(403,'POS staff access required');
 return {tenantId,locationId,actorId:user.id,deviceId:user.device?.id||null};
}
export function migrateTicketJournal(db){
 db.exec(`CREATE TABLE IF NOT EXISTS pos_ticket_journal(
 seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,
 ticket_id TEXT NOT NULL,actor_id TEXT NOT NULL,device_id TEXT,client_device_id TEXT NOT NULL,shift_id TEXT,
 request_id TEXT NOT NULL,event_type TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('open','empty','paid','closed_shift')),
 created_at TEXT NOT NULL,snapshot TEXT NOT NULL,request_payload TEXT NOT NULL,order_id TEXT,
 UNIQUE(tenant_id,location_id,actor_id,request_id));
 CREATE INDEX IF NOT EXISTS ticket_journal_ticket ON pos_ticket_journal(tenant_id,location_id,ticket_id,seq DESC);
 CREATE INDEX IF NOT EXISTS ticket_journal_shift ON pos_ticket_journal(tenant_id,location_id,shift_id,state);
 CREATE TRIGGER IF NOT EXISTS ticket_journal_no_replace BEFORE INSERT ON pos_ticket_journal WHEN EXISTS(SELECT 1 FROM pos_ticket_journal WHERE seq=NEW.seq OR id=NEW.id OR (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND request_id=NEW.request_id)) BEGIN SELECT RAISE(ABORT,'Ticket journal is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS ticket_journal_no_update BEFORE UPDATE ON pos_ticket_journal BEGIN SELECT RAISE(ABORT,'Ticket journal is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS ticket_journal_no_delete BEFORE DELETE ON pos_ticket_journal BEGIN SELECT RAISE(ABORT,'Ticket journal is immutable'); END;`);
}
const latest=(db,s,id)=>db.prepare('SELECT * FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND ticket_id=? ORDER BY seq DESC LIMIT 1').get(s.tenantId,s.locationId,id);
function requireSameOrigin(s,row,snapshot){
 if(!row)return;
 if(row.actor_id!==s.actorId||row.device_id!==s.deviceId||row.client_device_id!==snapshot.clientDeviceId)fail(403,'Ticket belongs to another staff member or device');
}
function withTx(db,fn){
 const outer=db.isTransaction;if(!outer)db.exec('BEGIN IMMEDIATE');
 try{const value=fn();if(!outer)db.exec('COMMIT');return value}catch(e){if(!outer&&db.isTransaction)db.exec('ROLLBACK');throw e}
}
// lineId is generated at cart insertion, not derived from user-editable notes.
function classify(previous,next){
 if(!previous)return 'ticket.opened';
 const current=new Map(next.items.map(x=>[x.lineId,x]));
 let removed=false,reduced=false;
 for(const line of previous.items){
  const n=current.get(line.lineId);
  if(!n||n.productId!==line.productId)removed=true;
  else if(n.quantity<line.quantity)reduced=true;
 }
 return removed?'ticket.item_removed':reduced?'ticket.quantity_reduced':'ticket.updated';
}
function record(db,s,user,event,env){
 const old=event.previous,original=event.original??(old?{...JSON.parse(old.snapshot),observedBy:old.actor_id,observedDeviceId:old.device_id}:null);
 const id=randomUUID(),createdAt=new Date().toISOString(),snapshot=JSON.stringify(event.snapshot);
 appendFraudAudit(db,user,{type:event.type,requestId:event.requestId,shiftId:event.shiftId,referenceId:event.snapshot.ticketId,clientDeviceId:event.snapshot.clientDeviceId,deviceTimestamp:event.deviceTimestamp||null,original,revised:event.revised??event.snapshot,reason:event.reason,outcome:'recorded'},env);
 db.prepare(`INSERT INTO pos_ticket_journal(id,tenant_id,location_id,ticket_id,actor_id,device_id,client_device_id,shift_id,request_id,event_type,state,created_at,snapshot,request_payload,order_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,s.tenantId,s.locationId,event.snapshot.ticketId,s.actorId,s.deviceId,event.snapshot.clientDeviceId,event.shiftId,event.requestId,event.type,event.state,createdAt,snapshot,event.payload,event.orderId||null);
 return {id,recorded:true,createdAt,eventType:event.type,state:event.state};
}
function replay(db,s,requestId,payload){
 const row=db.prepare('SELECT * FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND actor_id=? AND request_id=?').get(s.tenantId,s.locationId,s.actorId,requestId);
 if(!row)return null;
 if(row.request_payload!==payload||row.device_id!==s.deviceId)fail(409,'Capture reference belongs to another operation');
 return {id:row.id,recorded:true,createdAt:row.created_at,eventType:row.event_type,state:row.state};
}
const deviceTime=v=>{if(v==null)return null;if(typeof v!=='string'||v.length>40||!Number.isFinite(Date.parse(v)))fail(400,'Invalid device timestamp');return new Date(v).toISOString()};
function validated(body,allowEmpty){
 const snapshot=normalizeSnapshot(body,{allowEmpty,requireLineId:true});
 const lineIds=new Set(snapshot.items.map(x=>x.lineId));
 if(lineIds.size!==snapshot.items.length)fail(400,'Duplicate ticket line');
 return snapshot;
}
export function handleTicketJournal({db,p,method,b,user,res,send,getShift,env=process.env}){
 if(!['/ticket-journal','/ticket-journal/status'].includes(p))return false;
 const s=scope(user,env);
 if(p==='/ticket-journal/status'){
  if(method!=='POST'||!uuid(b?.ticketId)||!uuid(b?.clientDeviceId))fail(400,'Invalid ticket recovery reference');
  const row=latest(db,s,b.ticketId);
  if(!row){send(res,200,{state:'unknown'});return true}
  const first=db.prepare('SELECT * FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND ticket_id=? ORDER BY seq LIMIT 1').get(s.tenantId,s.locationId,b.ticketId);
  requireSameOrigin(s,first,b);send(res,200,{state:row.state});return true;
 }
 if(method!=='POST')fail(405,'Ticket journal cannot be read or changed by staff');
 if(!uuid(b?.requestId)||!['checkpoint','payment_cancel','exit','resume'].includes(b.action))fail(400,'Invalid ticket operation');
 const snapshot=validated(b.snapshot,b.action==='checkpoint'),reason=safeReason(b.reason),deviceTimestamp=deviceTime(b.deviceTimestamp);
 const previousRequestId=b.previousRequestId??null;if(previousRequestId!==null&&!uuid(previousRequestId))fail(400,'Invalid previous ticket revision');
 const allowLate=b.allowLate===true&&b.action==='checkpoint';
 const payload=JSON.stringify({action:b.action,snapshot,reason,deviceTimestamp,previousRequestId,allowLate});
 const result=withTx(db,()=>{
  const existing=replay(db,s,b.requestId,payload);if(existing)return existing;
  const shift=getShift(),shiftId=shift?.id||null,previous=latest(db,s,snapshot.ticketId);
  const first=previous?db.prepare('SELECT * FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND ticket_id=? ORDER BY seq LIMIT 1').get(s.tenantId,s.locationId,snapshot.ticketId):null;
  requireSameOrigin(s,first,snapshot);
  // Locally queued positive observations that arrive after payment or shift
  // close remain late, unverified evidence. Never reopen or adjust the sale.
  const oldShift=snapshot.expectedShiftId&&snapshot.expectedShiftId!==shiftId?db.prepare('SELECT id,closed_at FROM shifts WHERE id=?').get(snapshot.expectedShiftId):null;
  const terminal=previous&&['paid','closed_shift'].includes(previous.state)||oldShift?.closed_at;
  if(terminal&&allowLate){
   if(!snapshot.items.length||!snapshot.expectedShiftId||previous&&previous.shift_id!==null&&previous.shift_id!==snapshot.expectedShiftId)fail(409,'Late ticket shift does not match');
   if(previousRequestId!==null&&!db.prepare('SELECT 1 FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND ticket_id=? AND actor_id=? AND request_id=?').get(s.tenantId,s.locationId,snapshot.ticketId,s.actorId,previousRequestId))fail(409,'Late ticket revision is unavailable');
   if(previous&&previous.state==='empty')fail(409,'Ticket was already cleared');
   return record(db,s,user,{type:'ticket.late_sync',requestId:b.requestId,shiftId:snapshot.expectedShiftId,snapshot,previous,deviceTimestamp,reason:'Client checkpoint synchronized after payment or shift closure',state:previous?.state==='paid'?'paid':'closed_shift',payload},env);
  }
  if(!ticketJournalEnabled(user,env))fail(403,'Ticket journal is not enabled for this POS');
  if(shiftId!==snapshot.expectedShiftId)fail(409,'Original shift changed; refresh before editing this ticket');
  requireSameOrigin(s,previous,snapshot);
  if((previous?.request_id??null)!==previousRequestId)fail(409,'Ticket changed on another POS view; recover original ticket');
  if(previous&&previous.state!=='open')fail(409,'Ticket is no longer open; start a new ticket');
  if(previous&&previous.shift_id!==null&&previous.shift_id!==shiftId)fail(409,'Ticket belongs to another shift');
  if(!previous&&!snapshot.items.length)fail(400,'Missing original ticket');
  if(b.action!=='checkpoint'&&!previous)fail(409,'Record the original ticket before this action');
  // Every state change is a checkpoint, regardless of how a client labels it. A caller
  // cannot hide a quantity reduction under the non-destructive action names.
  if(b.action!=='checkpoint'&&JSON.stringify(JSON.parse(previous.snapshot))!==JSON.stringify(snapshot))fail(409,'Record ticket changes before this action');
  const type=b.action==='checkpoint'?classify(previous?JSON.parse(previous.snapshot):null,snapshot):({payment_cancel:'ticket.payment_cancelled',exit:'ticket.exit_attempted',resume:'ticket.reopened'})[b.action];
  return record(db,s,user,{type,requestId:b.requestId,shiftId,snapshot,previous,deviceTimestamp,reason,state:snapshot.items.length?'open':'empty',payload},env);
 });
 send(res,201,result);return true;
}
// Called in the existing Clear All transaction, including callers on the compatible
// old client. Never mark the old table without also writing the central event.
export function recordTicketClear(db,user,{requestId,snapshot,shiftId,previousRequestId=null},env=process.env){
 const s=scope(user,env),previous=latest(db,s,snapshot.ticketId);requireSameOrigin(s,previous,snapshot);
 if(previous&&(previous.state!=='open'||previous.shift_id!==null&&previous.shift_id!==shiftId))fail(409,'Ticket is no longer open');
 if(previous&&(previous.request_id!==previousRequestId||previous.snapshot!==JSON.stringify(snapshot)))fail(409,'Ticket changed on another POS view; recover original ticket');
 const payload=JSON.stringify({action:'clear',snapshot,previousRequestId});
 const existing=replay(db,s,requestId,payload);if(existing)return existing;
 return record(db,s,user,{type:'ticket.cleared',requestId,shiftId,snapshot,previous,original:{...snapshot,observedBy:s.actorId,observedDeviceId:s.deviceId},revised:{...snapshot,items:[],subtotalMinor:0,discountMinor:0,totalMinor:0},reason:'Clear All',state:'empty',payload},env);
}
// Called only after a successfully recorded order in its existing transaction.
// Old clients omit the linkage; new clients cannot claim other staff/device tickets.
export function recordTicketPayment(db,user,{ticketId,clientDeviceId,shiftId,orderId,amountMinor,requestId},env=process.env){
 if(ticketId==null&&clientDeviceId==null)return null;
 if(!uuid(ticketId)||!uuid(clientDeviceId)||!uuid(orderId))fail(400,'Invalid paid ticket linkage');
 const s=scope(user,env),previous=latest(db,s,ticketId),link={ticketId,clientDeviceId};
 requireSameOrigin(s,previous,link);
 if(previous&&(previous.state!=='open'||previous.shift_id!==null&&previous.shift_id!==shiftId))fail(409,'Ticket is no longer payable');
 const snapshot=previous?JSON.parse(previous.snapshot):{ticketId,clientDeviceId,expectedShiftId:shiftId,items:[],subtotalMinor:null,discountMinor:null,totalMinor:amountMinor};
 const payload=JSON.stringify({action:'paid',ticketId,orderId,amountMinor});
 return record(db,s,user,{type:'ticket.paid',requestId,shiftId,snapshot,previous,state:'paid',payload,orderId,revised:{orderId,amountMinor,ticketId,journalWasPresent:Boolean(previous),journalTotalMatches:previous?JSON.parse(previous.snapshot).totalMinor===amountMinor:null}},env);
}
// Called atomically inside shift close. Latest open drafts on every terminal are
// retained as exceptions, not auto-deleted or represented as confirmed lost sales.
export function recordUnpaidTicketsAtShiftClose(db,user,shiftId,env=process.env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 if(!tenantId||!locationId||!db.prepare("SELECT 1 FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND shift_id=? AND state='open' LIMIT 1").get(tenantId,locationId,shiftId))return 0;
 const s=scope(user,env);
 const rows=db.prepare(`SELECT j.* FROM pos_ticket_journal j WHERE tenant_id=? AND location_id=? AND shift_id=? AND state='open'
 AND seq=(SELECT max(k.seq) FROM pos_ticket_journal k WHERE k.tenant_id=j.tenant_id AND k.location_id=j.location_id AND k.ticket_id=j.ticket_id)`).all(s.tenantId,s.locationId,shiftId);
 for(const previous of rows){
  const snapshot=JSON.parse(previous.snapshot),requestId='ticket-shift-close:'+previous.ticket_id,payload=JSON.stringify({action:'shift_close',ticketId:previous.ticket_id,shiftId});
  // Actor is the authenticated shift closer; original observer identity stays in
  // central event's original; journal row still retains the original client reference.
  record(db,s,user,{type:'ticket.unpaid_at_shift_close',requestId,shiftId,snapshot,previous,state:'closed_shift',payload,reason:'Unpaid ticket present at shift close'},env);
 }
 return rows.length;
}
