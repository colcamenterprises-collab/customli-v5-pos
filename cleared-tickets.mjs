import {randomUUID} from 'node:crypto';
import {recordTicketClear} from './ticket-journal.mjs';

const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const text=(v,max,required=false)=>{if(typeof v!=='string'||v.length>max||(required&&!v.trim()))fail(400,'Invalid ticket text');return v};
const amount=v=>{if(v!==null&&(!Number.isSafeInteger(v)||Math.abs(v)>100000000000))fail(400,'Invalid ticket amount');return v};
export function migrateClearedTickets(db){
 db.exec(`CREATE TABLE IF NOT EXISTS cleared_ticket_audit(
 id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL,
 request_id TEXT NOT NULL, ticket_id TEXT NOT NULL, actor_id TEXT NOT NULL, actor_name TEXT NOT NULL,
 device_id TEXT, client_device_id TEXT NOT NULL, shift_id TEXT REFERENCES shifts(id),
 created_at TEXT NOT NULL, snapshot TEXT NOT NULL, total_minor INTEGER,
 UNIQUE(tenant_id,location_id,actor_id,request_id));
 CREATE INDEX IF NOT EXISTS cleared_ticket_scope_shift ON cleared_ticket_audit(tenant_id,location_id,shift_id,created_at);
 CREATE TRIGGER IF NOT EXISTS cleared_ticket_no_replace BEFORE INSERT ON cleared_ticket_audit
 WHEN EXISTS(SELECT 1 FROM cleared_ticket_audit WHERE id=NEW.id OR (tenant_id=NEW.tenant_id AND location_id=NEW.location_id AND actor_id=NEW.actor_id AND request_id=NEW.request_id))
 BEGIN SELECT RAISE(ABORT,'Cleared ticket audit is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS cleared_ticket_no_update BEFORE UPDATE ON cleared_ticket_audit
 BEGIN SELECT RAISE(ABORT,'Cleared ticket audit is immutable'); END;
 CREATE TRIGGER IF NOT EXISTS cleared_ticket_no_delete BEFORE DELETE ON cleared_ticket_audit
 BEGIN SELECT RAISE(ABORT,'Cleared ticket audit is immutable'); END;`);
}
export function normalizeSnapshot(s,{allowEmpty=false,requireLineId=false}={}){
 if(!s||!Array.isArray(s.items)||!allowEmpty&&!s.items.length||s.items.length>500)fail(400,'A cleared ticket must contain items');
 if(!uuid(s.ticketId)||!uuid(s.clientDeviceId))fail(400,'Invalid ticket or device reference');
 if(s.expectedShiftId!==null&&!uuid(s.expectedShiftId))fail(400,'Invalid shift');
 const items=s.items.map(x=>{
  if(!x||!Number.isSafeInteger(x.quantity)||x.quantity<1||x.quantity>10000||!Array.isArray(x.modifiers)||x.modifiers.length>100)fail(400,'Invalid ticket items');
  if((requireLineId||x.lineId!==undefined)&&!uuid(x.lineId))fail(400,'Invalid ticket line reference');
  return {...(x.lineId!==undefined?{lineId:x.lineId}:{}),productId:text(x.productId,100,true),name:text(x.name,300,true),quantity:x.quantity,unitPriceMinor:amount(x.unitPriceMinor),itemDiscountMinor:amount(x.itemDiscountMinor),instructions:text(x.instructions,2000),modifiers:x.modifiers.map(m=>{
   if(!Number.isSafeInteger(m.quantity)||m.quantity<1||m.quantity>10000)fail(400,'Invalid modifier quantity');
   return {optionId:text(m.optionId,100,true),name:text(m.name,300),quantity:m.quantity,priceMinor:amount(m.priceMinor)};
  })};
 });
 return {ticketId:s.ticketId,clientDeviceId:s.clientDeviceId,expectedShiftId:s.expectedShiftId,items,channelId:text(s.channelId,100,true),mode:text(s.mode,80),table:text(s.table,100),partnerReference:text(s.partnerReference,100),discountLabel:text(s.discountLabel,300),subtotalMinor:amount(s.subtotalMinor),discountMinor:amount(s.discountMinor),totalMinor:amount(s.totalMinor)};
}
function scopeFor(user,env){
 const tenantId=env.PLATFORM_TENANT_ID,locationId=env.PLATFORM_LOCATION_ID;
 if(!tenantId||!locationId||user.tenantId!==tenantId)fail(403,'Ticket audit scope is unavailable');
 if(user.device?(user.device.mode!=='POS'||user.device.tenantId!==tenantId||user.device.locationId!==locationId):user.printLocationVerified!==true)fail(403,'Verified POS location is required');
 return {tenantId,locationId};
}
export function readClearedTickets(db,scope,{shiftId=null,limit=100,offset=0}={}){
 if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='cleared_ticket_audit' AND type='table'").get())return {rows:[],count:0,totalMinor:0,unpricedCount:0,byShift:[],limit,offset};
 const clause='tenant_id=? AND location_id=?'+(shiftId?' AND shift_id=?':'');
 const params=[scope.tenantId,scope.locationId,...(shiftId?[shiftId]:[])];
 const stats=db.prepare(`SELECT count(*) count,coalesce(sum(total_minor),0) totalMinor,sum(total_minor IS NULL) unpricedCount FROM cleared_ticket_audit WHERE ${clause}`).get(...params);
 const byShift=db.prepare(`SELECT shift_id AS shiftId,count(*) count,coalesce(sum(total_minor),0) totalMinor,sum(total_minor IS NULL) unpricedCount FROM cleared_ticket_audit WHERE ${clause} GROUP BY shift_id ORDER BY max(created_at) DESC`).all(...params);
 const rows=db.prepare(`SELECT * FROM cleared_ticket_audit WHERE ${clause} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`).all(...params,limit,offset).map(({snapshot,...row})=>({...row,snapshot:JSON.parse(snapshot)}));
 return {...stats,unpricedCount:stats.unpricedCount||0,rows,byShift,limit,offset};
}
export function handleClearedTickets({db,p,method,b,user,url,res,send,getShift,env=process.env}){
 if(p!=='/cleared-tickets')return false;
 const scope=scopeFor(user,env);
 if(method==='GET'){
  if(user.role!=='Owner')fail(403,'Cleared tickets require owner access');
  const shiftId=url.searchParams.get('shiftId'),limit=Number(url.searchParams.get('limit')||100),offset=Number(url.searchParams.get('offset')||0);
  if((shiftId&&!uuid(shiftId))||!Number.isInteger(limit)||limit<1||limit>200||!Number.isInteger(offset)||offset<0||offset>10000000)fail(400,'Invalid audit filter');
  send(res,200,readClearedTickets(db,scope,{shiftId,limit,offset}));return true;
 }
 if(method!=='POST')fail(405,'Ticket audit records cannot be changed or deleted');
 if(!['Owner','Manager','Cashier'].includes(user.role))fail(403,'POS staff access required');
 if(!uuid(b?.requestId))fail(400,'Invalid capture reference');
 const snapshot=normalizeSnapshot(b.snapshot),encoded=JSON.stringify(snapshot);
 const previousRequestId=b.previousRequestId??null;if(previousRequestId!==null&&!uuid(previousRequestId))fail(400,'Invalid previous ticket revision');
 db.exec('BEGIN IMMEDIATE');
 try{
  const existing=db.prepare('SELECT id,snapshot,created_at,device_id,client_device_id FROM cleared_ticket_audit WHERE tenant_id=? AND location_id=? AND actor_id=? AND request_id=?').get(scope.tenantId,scope.locationId,user.id,b.requestId);
  if(existing){if(existing.snapshot!==encoded||existing.device_id!==(user.device?.id||null)||existing.client_device_id!==snapshot.clientDeviceId)fail(409,'Capture reference belongs to a different ticket');const journal=db.prepare('SELECT request_payload FROM pos_ticket_journal WHERE tenant_id=? AND location_id=? AND actor_id=? AND request_id=?').get(scope.tenantId,scope.locationId,user.id,b.requestId);if(journal&&JSON.parse(journal.request_payload).previousRequestId!==previousRequestId)fail(409,'Capture reference belongs to a different ticket revision');db.exec('COMMIT');send(res,200,{id:existing.id,recorded:true,createdAt:existing.created_at});return true;}
  const shift=getShift();
  if((shift?.id||null)!==snapshot.expectedShiftId)fail(409,'Shift changed. Refresh the shift before clearing this ticket.');
  const id=randomUUID(),createdAt=new Date().toISOString();
  db.prepare(`INSERT INTO cleared_ticket_audit(id,tenant_id,location_id,request_id,ticket_id,actor_id,actor_name,device_id,client_device_id,shift_id,created_at,snapshot,total_minor) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,scope.tenantId,scope.locationId,b.requestId,snapshot.ticketId,user.id,user.username||user.id,user.device?.id||null,snapshot.clientDeviceId,shift?.id||null,createdAt,encoded,snapshot.totalMinor);
  recordTicketClear(db,user,{requestId:b.requestId,snapshot,shiftId:shift?.id||null,previousRequestId},env);
  db.exec('COMMIT');send(res,201,{id,recorded:true,createdAt});return true;
 }catch(e){db.exec('ROLLBACK');throw e;}
}
