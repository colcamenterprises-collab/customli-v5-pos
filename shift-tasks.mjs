import {randomUUID} from 'node:crypto';

const scope=user=>{
 const tenant=process.env.PLATFORM_TENANT_ID,location=process.env.PLATFORM_LOCATION_ID;
 if(!tenant||!location||user.tenantId!==tenant||user.device?.locationId&&user.device.locationId!==location)return null;
 return {tenant,location};
};
const text=(value,max)=>typeof value==='string'&&value.trim().length<=max?value.trim():'';
const canReview=user=>user.role==='Owner'||user.permissions?.has('operations.closing.review');
export function migrateShiftTasks(db){
 db.exec(`CREATE TABLE IF NOT EXISTS shift_task_batches(
  tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, shift_id TEXT NOT NULL REFERENCES shifts(id),
  created_by TEXT NOT NULL, created_at TEXT NOT NULL, reviewed_by TEXT, reviewer_name TEXT, reviewed_at TEXT, PRIMARY KEY(tenant_id,location_id,shift_id));
 CREATE TABLE IF NOT EXISTS shift_task_items(
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, location_id TEXT NOT NULL, shift_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL, task TEXT NOT NULL, assignee_id TEXT NOT NULL, assignee_name TEXT NOT NULL,
  outcome TEXT CHECK(outcome IN ('done','not_done')), note TEXT,
  FOREIGN KEY(tenant_id,location_id,shift_id) REFERENCES shift_task_batches(tenant_id,location_id,shift_id));
 CREATE TABLE IF NOT EXISTS shift_task_walkarounds(tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),notes TEXT NOT NULL,PRIMARY KEY(tenant_id,location_id,shift_id));`);
 if(!db.prepare("PRAGMA table_info(shift_task_batches)").all().some(c=>c.name==='review_notes'))db.exec("ALTER TABLE shift_task_batches ADD COLUMN review_notes TEXT NOT NULL DEFAULT ''");
}
const walkaround=(db,s,id)=>db.prepare('SELECT notes FROM shift_task_walkarounds WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,id)?.notes||'';
export function shiftTasksFor(db,user,shiftId){
 const s=scope(user);
 if(!s||!canReview(user)||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shift_task_batches'").get())return null;
 const batch=db.prepare('SELECT * FROM shift_task_batches WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,shiftId);
 if(!batch)return null;
 const items=db.prepare('SELECT id,task,assignee_id,assignee_name,outcome,note FROM shift_task_items WHERE tenant_id=? AND location_id=? AND shift_id=? ORDER BY sort_order').all(s.tenant,s.location,shiftId);
 return {createdAt:batch.created_at,reviewedAt:batch.reviewed_at,reviewedBy:batch.reviewed_by,reviewerName:batch.reviewer_name,walkaroundNotes:walkaround(db,s,shiftId),reviewNotes:batch.review_notes,items};
}
export async function handleShiftTasks(url,method,res,db,user,body,send){
 const path=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');
 if(path!=='/shift-tasks'&&!path.startsWith('/shift-tasks/'))return false;
 const reply=(status,data)=>send(res,status,data);
 const error=(status,message)=>reply(status,{message});
 const s=scope(user),parts=path.split('/').filter(Boolean);
 if(!s||!canReview(user))return error(403,'Shift checklist access is required.');
 if(parts.length===1&&method==='GET'){
  const shifts=db.prepare(`SELECT s.id,s.opened_at,s.closed_at,b.created_at,b.reviewed_at FROM shifts s
   LEFT JOIN shift_task_batches b ON b.shift_id=s.id AND b.tenant_id=? AND b.location_id=?
   ORDER BY s.closed_at IS NOT NULL,s.opened_at DESC LIMIT 100`).all(s.tenant,s.location);
  const recentNames=db.prepare('SELECT assignee_name AS name FROM shift_task_items WHERE tenant_id=? AND location_id=? GROUP BY lower(assignee_name) ORDER BY max(rowid) DESC LIMIT 25').all(s.tenant,s.location).map(row=>row.name);
  return reply(200,{shifts,recentNames,timezone:db.prepare('SELECT timezone FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)?.timezone||'Asia/Bangkok'});
 }
 if(parts.length!==2&&!(parts.length===3&&['review','walkaround'].includes(parts[2])))return error(404,'Shift checklist not found.');
 const shift=db.prepare('SELECT id,opened_at,closed_at FROM shifts WHERE id=?').get(parts[1]);
 if(!shift)return error(404,'Shift not found.');
 const current=shiftTasksFor(db,user,shift.id);
 if(method==='GET'&&parts.length===2)return reply(200,{shift,checklist:current,walkaroundNotes:walkaround(db,s,shift.id)});
 if(method!=='POST')return error(405,'Use the checklist form to save.');
 if(parts[2]==='walkaround'){
  if(user.role!=='Owner')return error(403,'Only owners can save walkaround notes.');
  if(shift.closed_at||current)return error(409,'Walkaround notes are locked after assignment or shift close.');
  if(typeof body?.notes!=='string'||body.notes.length>1000)return error(400,'Use up to 1,000 characters.');
  const notes=body.notes.trim();
  db.prepare('INSERT INTO shift_task_walkarounds(tenant_id,location_id,shift_id,notes) VALUES(?,?,?,?) ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET notes=excluded.notes').run(s.tenant,s.location,shift.id,notes);
  return reply(200,{notes});
 }
 const now=new Date().toISOString();
 if(parts.length===2){
  if(user.role!=='Owner')return error(403,'Only owners can assign tasks.');
  if(shift.closed_at||current)return error(409,'Tasks must be assigned once, while the shift is open.');
  if(!Array.isArray(body?.items)||!body.items.length||body.items.length>50)return error(400,'Enter 1–50 tasks.');
  if(body?.walkaroundNotes!==undefined&&(typeof body.walkaroundNotes!=='string'||body.walkaroundNotes.length>1000))return error(400,'Use up to 1,000 characters for walkaround notes.');
  const rows=body.items.map(row=>({task:text(row?.task,240),assigneeName:text(row?.assigneeName,120)}));
  if(rows.some(row=>!row.task||!row.assigneeName))return error(400,'Enter a task and assignee on every row.');
  db.exec('BEGIN IMMEDIATE');try{
   if(db.prepare('SELECT closed_at FROM shifts WHERE id=?').get(shift.id)?.closed_at||shiftTasksFor(db,user,shift.id)){db.exec('ROLLBACK');return error(409,'This shift is closed or already has a checklist.');}
   db.prepare('INSERT INTO shift_task_batches(tenant_id,location_id,shift_id,created_by,created_at) VALUES(?,?,?,?,?)').run(s.tenant,s.location,shift.id,user.id,now);
   if(typeof body.walkaroundNotes==='string')db.prepare('INSERT INTO shift_task_walkarounds(tenant_id,location_id,shift_id,notes) VALUES(?,?,?,?) ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET notes=excluded.notes').run(s.tenant,s.location,shift.id,body.walkaroundNotes.trim());
   const insert=db.prepare('INSERT INTO shift_task_items(id,tenant_id,location_id,shift_id,sort_order,task,assignee_id,assignee_name) VALUES(?,?,?,?,?,?,?,?)');
   rows.forEach((row,i)=>insert.run(randomUUID(),s.tenant,s.location,shift.id,i,row.task,'',row.assigneeName));
   db.exec('COMMIT');
  }catch(e){db.exec('ROLLBACK');throw e}
  return reply(201,{checklist:shiftTasksFor(db,user,shift.id)});
 }
 if(!current)return error(404,'No tasks were assigned.');
 if(!shift.closed_at||current.reviewedAt)return error(409,'Only an unreviewed, closed shift can be signed off.');
 if(body?.reviewNotes!==undefined&&(typeof body.reviewNotes!=='string'||body.reviewNotes.length>1000))return error(400,'Use up to 1,000 characters for review notes.');
 const rows=Array.isArray(body?.items)?body.items:[];
 const proposed=new Map(rows.map(row=>[row?.id,{outcome:row?.outcome,note:text(row?.note,500)}]));
 if(rows.length!==current.items.length||proposed.size!==rows.length||current.items.some(row=>{
  const choice=proposed.get(row.id);return !choice||!['done','not_done'].includes(choice.outcome)||choice.outcome==='not_done'&&!choice.note;
 }))return error(400,'Check every task. Add a reason for tasks not done.');
 db.exec('BEGIN IMMEDIATE');try{
  const update=db.prepare('UPDATE shift_task_items SET outcome=?,note=? WHERE id=? AND tenant_id=? AND location_id=? AND shift_id=?');
  for(const [id,row] of proposed)update.run(row.outcome,row.note,id,s.tenant,s.location,shift.id);
  db.prepare('UPDATE shift_task_batches SET reviewed_by=?,reviewer_name=?,reviewed_at=?,review_notes=? WHERE tenant_id=? AND location_id=? AND shift_id=?').run(user.id,text(user.displayName||user.username,120)||null,now,text(body?.reviewNotes,1000),s.tenant,s.location,shift.id);
  db.exec('COMMIT');
 }catch(e){db.exec('ROLLBACK');throw e}
 return reply(200,{checklist:shiftTasksFor(db,user,shift.id)});
}
