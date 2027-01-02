import {registerNativePrintPermit} from './drawer-control.mjs';
import {paymentRequest} from './print-payments.mjs';
import {randomUUID,randomBytes} from 'node:crypto';
import {audit,createDocuments,defaults,enqueuePrint,fail,hash,location,now,purposes,resolvePacking,sampleOrder,simplePacking,templates,validatePackingRule,validateTemplate,readPrintPolicy,validatePrintPolicy,receiptTemplateVersion,activeCustomerReceipt,publicCustomerReceipt,pinCurrentCustomerReceipt,activateCustomerReceipt,defaultPrintTemplate} from './print-model.mjs';
import {encodeDocument,normalizeAsset,renderDocument} from './print-render.mjs';
const owner=u=>{if(u.role!=='Owner')fail(403,'Only the Owner can change print settings.');};
const operator=u=>{if(!['Owner','Manager'].includes(u.role))fail(403,'Manager access is required.');};
const scopedDevice=(db,id,loc)=>{const d=db.prepare('SELECT * FROM printer_devices WHERE id=? AND location_id=?').get(id,loc);if(!d)fail(404,'Printer not found.');return d;};
export const assetsFor=(db,doc,loc)=>Object.fromEntries([doc.template.logoAsset,doc.template.paymentAsset].filter(Boolean).map(id=>{const a=db.prepare('SELECT data,width,height FROM receipt_assets WHERE id=? AND location_id=?').get(id,loc);if(!a)fail(409,'Template image is unavailable.');return[id,a];}));

// Customer variant management is a Dashboard Owner operation, independently
// verified against the authenticated platform location. The print UUID is a
// different service-local identifier and is never accepted from the client.
function verifiedReceiptScope(db,user,loc){
 if(!user)return false;
 const tenantId=process.env.PLATFORM_TENANT_ID,platformLocation=process.env.PLATFORM_LOCATION_ID;
 if(tenantId||platformLocation){
  const validDevice=user.device?.tenantId===tenantId&&user.device?.locationId===platformLocation;
  if(!tenantId||!platformLocation||user.tenantId!==tenantId||!(validDevice||user.printLocationVerified===true||user.intelligenceLocationVerified===true))return false;
 }
 // Standalone isolated tests have no platform identity configured; actual HTTP
 // requires central authentication before entering this handler.
 const local=db.prepare('SELECT id FROM print_location LIMIT 2').all();
 return local.length===1&&local[0].id===loc;
}
function requireReceiptScope(db,user,loc){
 if(!verifiedReceiptScope(db,user,loc))fail(403,'Verified restaurant location required.');
}
// Read-only native automatic activity projection; never exposes job/order/installation IDs,
// leases, snapshots or manual history. Unbound/ambiguous scope is explicitly unavailable.
function nativePrintActivity(db,user,loc){
 const tenantId=process.env.PLATFORM_TENANT_ID,platformLocation=process.env.PLATFORM_LOCATION_ID;
 if(!tenantId||!platformLocation||user?.device||!verifiedReceiptScope(db,user,loc)||
    !(user.role==='Owner'||user.role==='Manager'&&user.permissions?.has?.('administration.printers')))return {available:false,jobs:[]};
 try{
  const rows=db.prepare('SELECT id,purpose,status,created_at FROM native_auto_jobs WHERE location_id=? ORDER BY rowid DESC LIMIT 100').all(loc);
  return {available:true,jobs:rows.map(r=>({
    rowKey:hash(['native-print-activity/v1',tenantId,platformLocation,loc,r.id]),
    purpose:['customer','kitchen','cashier'].includes(r.purpose)?r.purpose:'unknown',
    status:['queued','printing','sent','uncertain','skipped'].includes(r.status)?r.status:'unknown',
    createdAt:typeof r.created_at==='string'&&Number.isFinite(Date.parse(r.created_at))?new Date(r.created_at).toISOString():null
  }))};
 }catch{return {available:false,jobs:[]};}
}
// Preserve legacy printer read/normal print routes when an older deployment has
// not configured a platform location; all new variant operations still fail closed.
function requireConfiguredReceiptScope(db,user,loc){if(process.env.PLATFORM_LOCATION_ID)requireReceiptScope(db,user,loc);}
function canManageCustomerTemplates(db,user,loc){
 return user?.role==='Owner'&&!user.device&&verifiedReceiptScope(db,user,loc);
}
function customerOwner(db,user,loc){
 if(!canManageCustomerTemplates(db,user,loc))fail(403,'Verified restaurant owner access is required to manage customer receipts.');
}
function verifyTemplateAssets(db,loc,config){
 for(const id of [config.logoAsset,config.paymentAsset].filter(Boolean))if(!db.prepare('SELECT 1 FROM receipt_assets WHERE id=? AND location_id=?').get(id,loc))fail(400,'Upload the image for this location.');
}
function savePrintTemplate(db,loc,user,input){
 owner(user);
 if(!input?.config||typeof input.config!=='object'||Array.isArray(input.config))fail(400,'Choose a receipt design.');
 const isCustomer=input.config.purpose==='customer';
 if(isCustomer)customerOwner(db,user,loc);
 const config=validateTemplate(isCustomer?{...input.config,checkboxes:input.config.checkboxes??true,receiptLayoutVersion:3}:input.config);
 if(isCustomer&&!config.name)fail(400,'Enter a receipt template name.');
 verifyTemplateAssets(db,loc,config);
 db.exec('BEGIN IMMEDIATE');
 try{
  const previous=input.id?db.prepare('SELECT * FROM receipt_templates WHERE id=? AND location_id=? AND active=1').get(input.id,loc):null;
  if(input.id&&!previous)fail(404,'Template not found.');
  if(previous&&previous.version!==input.expectedVersion)fail(409,'This template changed. Reload before saving.');
  if(previous&&previous.purpose!==config.purpose)fail(400,'Duplicate a template to change its purpose.');
  if(isCustomer){
   if(db.prepare("SELECT 1 FROM receipt_templates WHERE location_id=? AND purpose='customer' AND active=1 AND lower(name)=lower(?) AND id<>? LIMIT 1").get(loc,config.name,previous?.id||''))fail(409,'A receipt with this name already exists.');
   // Pin the pre-save version, including where the old deployment had no
   // explicit selection. Never change an existing active selection.
   pinCurrentCustomerReceipt(db,loc,user.id);
  }
  const id=previous?.id||randomUUID(),version=(previous?.version||0)+1;
  if(previous)db.prepare('UPDATE receipt_templates SET name=?,version=? WHERE id=? AND location_id=?').run(config.name,version,id,loc);
  else db.prepare('INSERT INTO receipt_templates(id,location_id,purpose,name,version) VALUES(?,?,?,?,?)').run(id,loc,config.purpose,config.name,version);
  db.prepare('INSERT INTO receipt_template_versions(template_id,version,location_id,config,actor_id,created_at) VALUES(?,?,?,?,?,?)').run(id,version,loc,JSON.stringify(config),user.id,now());
  audit(db,loc,user.id,'template.saved',{id,version});db.exec('COMMIT');
  return {id,version,config};
 }catch(e){db.exec('ROLLBACK');throw e;}
}
function explicitReceiptVersion(db,loc,b,purpose){
 const hasId=b?.templateId!==undefined,hasVersion=b?.templateVersion!==undefined;
 if(hasId!==hasVersion)fail(400,'Choose an exact saved template and version.');
 if(!hasId)return null;
 if(purpose!=='customer')fail(400,'Choose a customer receipt design.');
 return receiptTemplateVersion(db,loc,b.templateId,b.templateVersion,purpose);
}
// Extra privacy boundary for the new explicit receipt/version preview of real
// data. Do not alter normal legacy receipt retrieval or cash/checkout paths.
function verifyExplicitOrderScope(db,orderId){
 const tenant=process.env.PLATFORM_TENANT_ID,loc=process.env.PLATFORM_LOCATION_ID;
 if(!tenant&&!loc)return;
 if(!tenant||!loc)fail(403,'Verified restaurant location required.');
 const columns=table=>db.prepare('PRAGMA table_info('+table+')').all().map(x=>x.name);
 let legacy=false;
 for(const [table,alias] of [['orders','o'],['shifts','s']]){
  const fields=columns(table);
  const marked=['tenant_id','location_id'].filter(c=>fields.includes(c));
  if(!marked.length){legacy=true;continue;}
  const sql='SELECT '+marked.map(c=>alias+'.'+c).join(',')+' FROM orders o JOIN shifts s ON s.id=o.shift_id WHERE o.id=?';
  const row=db.prepare(sql).get(orderId);if(!row)fail(404,'Receipt not found.');
  for(const column of marked){
   if(row[column]==null){legacy=true;continue;}
   if(row[column]!== (column==='tenant_id'?tenant:loc))fail(404,'Receipt not found.');
  }
 }
 if(legacy){
  // Existing V5 rows may predate tenant columns. Use only a verified
  // dedicated database, never a general unscoped/shared fallback.
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stock_settings'").get())fail(409,'Receipt ownership could not be verified.');
  const settings=db.prepare('SELECT tenant_id,location_id FROM stock_settings LIMIT 2').all();
  if(settings.length!==1||settings[0].tenant_id!==tenant||settings[0].location_id!==loc)fail(409,'Receipt ownership could not be verified.');
  for(const table of ['orders','shifts','order_items']){
   const fields=columns(table);
   for(const [column,expected] of [['tenant_id',tenant],['location_id',loc]])
    if(fields.includes(column)&&db.prepare('SELECT 1 FROM '+table+' WHERE '+column+' IS NOT NULL AND '+column+'<>? LIMIT 1').get(expected))
     fail(409,'Receipt ownership could not be verified.');
  }
 }
 // Explicit order retrieval must not include a foreign-tagged item belonging
 // to an otherwise scoped order.
 for(const [column,expected] of [['tenant_id',tenant],['location_id',loc]]){
  if(columns('order_items').includes(column)&&db.prepare('SELECT 1 FROM order_items WHERE order_id=? AND '+column+' IS NOT NULL AND '+column+'<>? LIMIT 1').get(orderId,expected))fail(404,'Receipt not found.');
 }
}

const safeDevice=d=>{const {token_hash,pair_hash,agent_session,...row}=d;return {...row,profile:JSON.parse(d.profile),paired:Boolean(token_hash),status:d.revoked?'Revoked':!token_hash?'Needs pairing':!d.last_seen||Date.now()-Date.parse(d.last_seen)>45000?'Disconnected':'Connected'};};
function profile(input){const p={language:String(input.language||'escpos'),transport:String(input.transport||'network'),width:Number(input.width||80),height:Number(input.height||0),dpi:Number(input.dpi||203),media:input.media||'continuous',gap:Number(input.gap||2),cutter:Boolean(input.cutter),model:String(input.model||'Uncertified').slice(0,100),firmware:String(input.firmware||'').slice(0,100),rotation:0};
 if(![p.width,p.height,p.dpi,p.gap].every(Number.isFinite)||!Number.isInteger(p.width)||!Number.isInteger(p.height)||!['escpos','zpl','tspl'].includes(p.language)||!['network','usb','bluetooth'].includes(p.transport)||![203,300].includes(p.dpi)||p.width<30||p.width>110||p.height<0||p.height>200||!['continuous','gap','black-mark'].includes(p.media)||p.gap<0||p.gap>10)fail(400,'Check printer capabilities and media.');
 if(p.language==='escpos'?![58,80].includes(p.width)||p.height!==0||p.media!=='continuous':p.height<20||p.media==='continuous')fail(400,'Choose the correct receipt paper or adhesive label media.');return p;
}
function expire(db,loc){const expired=db.prepare("SELECT id FROM print_jobs WHERE location_id=? AND status='printing' AND lease_until<?").all(loc,now());for(const j of expired){db.prepare("UPDATE print_jobs SET status='uncertain',last_error='Printer stopped responding. Check the paper before reprinting.' WHERE id=?").run(j.id);db.prepare("UPDATE print_job_attempts SET status='uncertain' WHERE job_id=? AND status='printing'").run(j.id);audit(db,loc,'system','lease.expired',{},j.id);}}
export async function agentRoute({db,p,method,b,req,res,send}){
 const loc=location(db);if(p==='/print-agent/pair'&&method==='POST'){const code=String(b.code||'');if(code.length!==48)fail(401,'Pairing code is invalid or expired.');const d=db.prepare('SELECT * FROM printer_devices WHERE location_id=? AND pair_hash=? AND pair_expires>? AND revoked=0').get(loc,hash(code),now());if(!d)fail(401,'Pairing code is invalid or expired.');const token=randomBytes(32).toString('hex');db.prepare('UPDATE printer_devices SET token_hash=?,pair_hash=NULL,pair_expires=NULL,agent_session=NULL,agent_expires=NULL WHERE id=?').run(hash(token),d.id);audit(db,loc,d.id,'device.paired');return send(res,200,{deviceId:d.id,token,profile:JSON.parse(d.profile),locationId:loc});}
 const token=(req.headers.authorization||'').replace(/^Bearer /,''),d=db.prepare('SELECT * FROM printer_devices WHERE token_hash=? AND location_id=? AND revoked=0').get(hash(token),loc);if(!d)fail(401,'Pair this printer again.');
 const session=String(req.headers['x-print-session']||'');if(!/^[a-f0-9-]{36}$/i.test(session))fail(400,'Start a valid printer session.');
 if(d.agent_session&&d.agent_session!==session&&d.agent_expires>now())fail(409,'Another gateway is controlling this printer.');
 db.prepare('UPDATE printer_devices SET agent_session=?,agent_expires=?,last_seen=? WHERE id=?').run(session,new Date(Date.now()+30000).toISOString(),now(),d.id);expire(db,loc);
 if(p==='/print-agent/heartbeat'&&method==='POST')return send(res,200,{ok:true,profile:JSON.parse(d.profile)});
 if(p==='/print-agent/claim'&&method==='POST'){
 if(db.prepare("SELECT 1 FROM print_jobs WHERE printer_id=? AND status IN ('printing','uncertain')").get(d.id))return send(res,200,{job:null,attention:'Check the previous job before printing again.'});
 const j=db.prepare("SELECT * FROM print_jobs WHERE location_id=? AND printer_id=? AND status='queued' AND (next_attempt IS NULL OR next_attempt<=?) ORDER BY rowid LIMIT 1").get(loc,d.id,now());if(!j)return send(res,200,{job:null});
 const lease=randomUUID(),changed=db.prepare("UPDATE print_jobs SET status='printing',lease_token=?,lease_until=?,attempts=attempts+1 WHERE id=? AND status='queued'").run(lease,new Date(Date.now()+90000).toISOString(),j.id);if(!changed.changes)return send(res,200,{job:null});
 db.prepare('INSERT INTO print_job_attempts(id,job_id,lease_token,created_at,status,error) VALUES(?,?,?,?,?,NULL)').run(randomUUID(),j.id,lease,now(),'printing');
 try{const doc=JSON.parse(j.snapshot),bytes=await encodeDocument(doc,JSON.parse(d.profile),assetsFor(db,doc,loc));return send(res,200,{job:{id:j.id,lease,hash:j.content_hash,bytes:bytes.toString('base64'),profile:JSON.parse(d.profile)}});}catch(e){db.prepare("UPDATE print_jobs SET status='failed',last_error=? WHERE id=?").run(e.status?e.message:'Document could not be rendered.',j.id);db.prepare("UPDATE print_job_attempts SET status='failed',error=? WHERE lease_token=?").run(e.message,lease);throw e;}
 }
 const match=p.match(/^\/print-agent\/jobs\/([^/]+)\/complete$/);if(match&&method==='POST'){
 const j=db.prepare('SELECT * FROM print_jobs WHERE id=? AND location_id=? AND printer_id=?').get(match[1],loc,d.id);if(!j||j.lease_token!==b.lease)fail(409,'Print claim is no longer valid.');
 if(j.status!=='printing'){const prior=db.prepare('SELECT status FROM print_job_attempts WHERE job_id=? AND lease_token=?').get(j.id,b.lease);if(prior&&prior.status===b.status)return send(res,200,{ok:true});fail(409,'This job needs review.');}
 if(!['sent','confirmed','failed','uncertain'].includes(b.status))fail(400,'Invalid print result.');
 if(b.status==='confirmed'&&(b.evidence!=='device-completion'||!JSON.parse(d.profile).completionEvidence))fail(400,'Confirmation requires device completion evidence.');
 if(b.status==='failed'&&b.bytesSent!==false)fail(400,'An interrupted write must be marked uncertain.');
 const status=b.status,error=b.status==='sent'?'Bytes sent; paper output has not been confirmed.':String(b.error||'').slice(0,300);
 const retry=status==='failed'&&j.attempts<3;db.prepare('UPDATE print_jobs SET status=?,last_error=?,next_attempt=?,completed_at=? WHERE id=?').run(retry?'queued':status,error,retry?new Date(Date.now()+1000*2**j.attempts).toISOString():null,status==='confirmed'?now():null,j.id);
 db.prepare('UPDATE print_job_attempts SET status=?,error=? WHERE lease_token=?').run(status,error,b.lease);audit(db,loc,d.id,'job.'+status,{evidence:b.evidence||null},j.id);return send(res,200,{ok:true});
 }fail(404,'Printer action not found.');
}
export async function printRoute({db,p,method,b,user,res,send,getOrder}){
 const loc=location(db);expire(db,loc);const post=method==='POST';
 if(p==='/print/native-printer'&&post){
  const installation=user.device?.installationId;
  if(user.device?.mode!=='POS'||typeof installation!=='string'||!/^[a-zA-Z0-9-]{16,80}$/.test(installation))fail(403,'Open printer setup on the POS tablet');
  const name=String(b?.name||'').trim(),width=Number(b?.width);
  if(!name||name.length>90||![58,80].includes(width))fail(400,'Choose a printer name and paper width');
  db.prepare('INSERT INTO native_printers(location_id,installation_id,name,width,updated_at,actor_id) VALUES(?,?,?,?,?,?) ON CONFLICT(location_id,installation_id) DO UPDATE SET name=excluded.name,width=excluded.width,updated_at=excluded.updated_at,actor_id=excluded.actor_id').run(loc,installation,name,width,now(),user.id);
  audit(db,loc,user.id,'native.printer.saved',{installation,width});
  return send(res,200,{saved:true});
 }
 if(p==='/print/native-jobs'&&post){
  const installation=user.device?.installationId;
  if(user.device?.mode!=='POS'||!installation)fail(403,'Use the POS tablet for automatic printing.');
  const time=now();
  if(b?.action==='complete'){
   if(!['sent','uncertain'].includes(b.status))fail(400,'Choose a print result.');
   const job=db.prepare('SELECT * FROM native_auto_jobs WHERE id=? AND location_id=? AND installation_id=? AND lease=?').get(String(b.id),loc,installation,String(b.lease));
   if(!job)fail(409,'This print attempt is unavailable.');
   if(job.status===b.status)return send(res,200,{ok:true});
   if(job.status!=='printing')fail(409,'Check this print before reprinting.');
   db.prepare('UPDATE native_auto_jobs SET status=? WHERE id=? AND status=?').run(b.status,job.id,'printing');
   audit(db,loc,user.id,'native.auto.'+b.status,{orderId:job.order_id,purpose:job.purpose});
   return send(res,200,{ok:true});
  }
  if(b?.action!=='claim')fail(400,'Choose a printer action.');
  const width=Number(b.paperWidth);if(![58,80].includes(width))fail(400,'Choose the printer paper width.');
  db.prepare("UPDATE native_auto_jobs SET status='uncertain' WHERE location_id=? AND status='printing' AND started_at<?").run(loc,new Date(Date.now()-180000).toISOString());
  db.prepare('INSERT OR IGNORE INTO native_print_owner(location_id,installation_id,last_seen) VALUES(?,?,?)').run(loc,installation,time);
  const owner=db.prepare('SELECT * FROM native_print_owner WHERE location_id=?').get(loc);
  if(owner.installation_id!==installation&&owner.last_seen>new Date(Date.now()-60000).toISOString())return send(res,200,{job:null});
  db.prepare('UPDATE native_print_owner SET installation_id=?,last_seen=? WHERE location_id=?').run(installation,time,loc);
  if(db.prepare("SELECT 1 FROM native_auto_jobs WHERE location_id=? AND status='printing'").get(loc))return send(res,200,{job:null});
  const job=db.prepare("SELECT * FROM native_auto_jobs WHERE location_id=? AND status='queued' ORDER BY rowid LIMIT 1").get(loc);
  if(!job)return send(res,200,{job:null});
  const policy=readPrintPolicy(db,loc);
  if(!policy.auto[job.purpose]||policy.printerAssignments[job.purpose]){
   db.prepare("UPDATE native_auto_jobs SET status='skipped' WHERE id=? AND status='queued'").run(job.id);
   return send(res,200,{job:null});
  }
  const lease=randomUUID(),changed=db.prepare("UPDATE native_auto_jobs SET status='printing',installation_id=?,lease=?,started_at=? WHERE id=? AND status='queued'").run(installation,lease,time,job.id);
  if(!changed.changes)return send(res,200,{job:null});
  try{
   const document=JSON.parse(job.snapshot);document.template={...document.template,width};
   const bytes=await encodeDocument(document,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'},assetsFor(db,document,loc));
   const printPermit=registerNativePrintPermit(db,user,bytes);
   return send(res,200,{job:{id:job.id,lease,orderId:job.order_id,receiptNumber:document.order.receipt_number,purpose:job.purpose,base64:bytes.toString('base64'),...(printPermit?{printPermit}:{})}});
  }catch(error){db.prepare("UPDATE native_auto_jobs SET status='uncertain' WHERE id=?").run(job.id);throw error;}
 }
 if((p==='/print/native-receipt'||p==='/print/native-test')&&post){
  const sample=p==='/print/native-test';
  // Local Android Bluetooth printing is a device action, not a gateway job.
  // Return the same saved Receipt Studio ESC/POS raster bytes; never say paper printed.
  if(!['Owner','Manager','Cashier'].includes(user.role))fail(403,'Sign in as POS staff.');
  const orderId=String(b?.orderId||''),paperWidth=Number(b?.paperWidth),purpose=String(b?.purpose||'customer');
  if(!['kitchen','customer','cashier'].includes(purpose))fail(400,'Choose a receipt type.');
  if((!sample&&!/^[0-9a-f-]{36}$/i.test(orderId))||![58,80].includes(paperWidth))fail(400,'Choose a saved receipt and 58 or 80 mm paper.');
  if(purpose==='customer')requireConfiguredReceiptScope(db,user,loc);
  if(b?.templateId!==undefined||b?.templateVersion!==undefined)customerOwner(db,user,loc);
  const requested=explicitReceiptVersion(db,loc,b,purpose);
  if(requested&&!sample)verifyExplicitOrderScope(db,orderId);
  const o=sample?sampleOrder():getOrder(orderId);
  if(!o)fail(404,'Receipt not found.');
  if(!['paid','refunded'].includes(o.status))fail(409,'Only paid receipts can be printed.');
  const t=requested||defaultPrintTemplate(db,loc,purpose);
  if(!t)fail(409,'Set up a customer receipt template first.');
  const config={...t.config,width:paperWidth};
  const [document]=createDocuments(o,config,simplePacking(o),{batchId:'NATIVE-DEVICE',templateId:t.id,templateVersion:t.version});
  if(!document)fail(422,'Unable to render receipt.');
  const bytes=await encodeDocument(document,{language:'escpos',transport:'bluetooth',width:paperWidth,height:0,dpi:203,media:'continuous'},assetsFor(db,document,loc));
  if(bytes.length>600000)fail(422,'Receipt is too large for the printer.');
  audit(db,loc,user.id,'native.payload.prepared',{receiptId:orderId,width:paperWidth,bytes:bytes.length});
  const printPermit=registerNativePrintPermit(db,user,bytes);
  return send(res,200,{format:'escpos',base64:bytes.toString('base64'),bytes:bytes.length,receiptNumber:o.receipt_number,templateId:t.id,templateVersion:t.version,paperWidth,purpose,printed:false,...(printPermit?{printPermit}:{})});
 }
 if(p==='/print/policy'&&method==='GET')return send(res,200,readPrintPolicy(db,loc));
 if(p==='/print/policy'&&post){owner(user);const config=validatePrintPolicy(b,db,loc);db.prepare('INSERT INTO print_policies(location_id,config,updated_at,actor_id) VALUES(?,?,?,?) ON CONFLICT(location_id) DO UPDATE SET config=excluded.config,updated_at=excluded.updated_at,actor_id=excluded.actor_id').run(loc,JSON.stringify(config),now(),user.id);audit(db,loc,user.id,'policy.updated',config);return send(res,200,config);}
 if(p==='/print/payment-request'&&post)return paymentRequest({db,b,user,res,send});
 if(p==='/print/available-printers'&&method==='GET')return send(res,200,db.prepare("SELECT id,name FROM printer_devices WHERE location_id=? AND revoked=0 AND json_extract(profile,'$.language')='escpos'").all(loc));
 if(p==='/print/state'&&method==='GET'){operator(user);requireConfiguredReceiptScope(db,user,loc);return send(res,200,{locationId:loc,policy:readPrintPolicy(db,loc),nativePrinters:db.prepare('SELECT installation_id AS installationId,name,width,updated_at AS updatedAt FROM native_printers WHERE location_id=? ORDER BY updated_at DESC').all(loc),scope:'This deployment serves one location. Separate databases are required for separate locations.',canManageTemplates:canManageCustomerTemplates(db,user,loc),activeReceipt:publicCustomerReceipt(activeCustomerReceipt(db,loc)),defaults:purposes.map(defaults),templates:templates(db,loc),devices:db.prepare('SELECT * FROM printer_devices WHERE location_id=? ORDER BY rowid').all(loc).map(safeDevice),routes:db.prepare('SELECT * FROM printer_routes WHERE location_id=?').all(loc).map(r=>({...r,filters:JSON.parse(r.filters)})),jobs:db.prepare('SELECT id,batch_id,order_id,printer_id,purpose,status,attempts,last_error,parent_id,created_at,completed_at FROM print_jobs WHERE location_id=? ORDER BY rowid DESC LIMIT 100').all(loc),events:db.prepare('SELECT * FROM print_events WHERE location_id=? ORDER BY id DESC LIMIT 50').all(loc),packingRules:db.prepare('SELECT * FROM packing_rules WHERE location_id=?').all(loc).map(r=>({...r,config:JSON.parse(r.config)})),nativeActivity:nativePrintActivity(db,user,loc),hardwareCertified:false});}
 if(p==='/print/receipt'&&post){
  // Compatibility with the old editor: only version its legacy customer
  // design. Never rewrite kitchen/cashier/delivery defaults or print policy.
  customerOwner(db,user,loc);
  const current=templates(db,loc).find(t=>t.purpose==='customer');
  if(!current||current.version!==b.expectedVersion)fail(409,'Receipt changed. Reload before saving.');
  const result=savePrintTemplate(db,loc,user,{id:current.id,expectedVersion:b.expectedVersion,config:{...b.config,purpose:'customer',name:current.config.name||current.name}});
  return send(res,200,{template:{...result,name:result.config.name,purpose:'customer'},activeReceipt:publicCustomerReceipt(activeCustomerReceipt(db,loc))});
 }
 if(p==='/print/templates'&&post)return send(res,200,savePrintTemplate(db,loc,user,b));
 if(p==='/print/receipt-selection'&&post){
  customerOwner(db,user,loc);
  db.exec('BEGIN IMMEDIATE');
  let target;
  try{target=activateCustomerReceipt(db,loc,b,user.id);db.exec('COMMIT');}catch(error){db.exec('ROLLBACK');throw error;}
  return send(res,200,{activeReceipt:publicCustomerReceipt(target)});
 }
 if(p==='/print/assets'&&post){owner(user);const a=await normalizeAsset(b.data),id=randomUUID();db.prepare('INSERT INTO receipt_assets(id,location_id,data,width,height,created_at) VALUES(?,?,?,?,?,?)').run(id,loc,a.data,a.width,a.height,now());audit(db,loc,user.id,'asset.created',{id});return send(res,201,{id,width:a.width,height:a.height});}
 if(['/print/preview','/print/preview-batch'].includes(p)&&post){
  operator(user);
  if(b?.templateId!==undefined||b?.templateVersion!==undefined)requireReceiptScope(db,user,loc);
  const saved=explicitReceiptVersion(db,loc,b,'customer');
  if(saved&&(b.config||p!=='/print/preview'))fail(400,'Preview either a saved receipt or an unsaved design.');
  let config=saved?saved.config:validateTemplate(b.config);
  if(b.paperWidth!==undefined){
   if(config.purpose!=='customer'||![58,80].includes(b.paperWidth))fail(400,'Choose supported receipt paper.');
   config={...config,width:b.paperWidth};
  }
  if(saved&&b.orderId)verifyExplicitOrderScope(db,b.orderId);
  const o=b.orderId?getOrder(b.orderId):sampleOrder();if(!o)fail(404,'Order not found.');
  if(config.purpose==='payment'&&!b.orderId)o.status='unpaid';
  const packing=b.orderId?resolvePacking(db,o):simplePacking(o),meta={batchId:'PREVIEW',...(saved?{templateId:saved.id,templateVersion:saved.version}:{})};
  const documents=p==='/print/preview-batch'?[...createDocuments(o,config.purpose==='summary_label'?config:templates(db,loc).find(t=>t.purpose==='summary_label').config,packing,{batchId:'PREVIEW'}),...createDocuments(o,config.purpose==='package_label'?config:templates(db,loc).find(t=>t.purpose==='package_label').config,packing,{batchId:'PREVIEW'})]:createDocuments(o,config,packing,meta),previews=[];
  for(const d of documents){const r=await renderDocument(d,assetsFor(db,d,loc));previews.push({image:'data:image/png;base64,'+r.png.toString('base64'),width:r.width,height:r.height});}
  return send(res,200,{previews,packageCount:packing.units.length,sample:!b.orderId,...(saved?{templateId:saved.id,templateVersion:saved.version}:{}),paperWidth:config.width});
 }
 if(p==='/print/devices'&&post){owner(user);const name=String(b.name||'').trim(),physicalKey=String(b.physicalKey||'').trim().toLowerCase();if(!name||name.length>80||!physicalKey||physicalKey.length>150)fail(400,'Enter a printer name and its unique address or serial number.');const pr=profile(b.profile||{}),id=randomUUID();if(db.prepare('SELECT 1 FROM printer_devices WHERE location_id=? AND physical_key=?').get(loc,physicalKey))fail(409,'This physical printer is already registered. Re-pair its existing entry.');db.prepare('INSERT INTO printer_devices(id,location_id,name,physical_key,profile) VALUES(?,?,?,?,?)').run(id,loc,name,physicalKey,JSON.stringify(pr));audit(db,loc,user.id,'device.created',{id});return send(res,201,{id});}
 const deviceAction=p.match(/^\/print\/devices\/([^/]+)\/(pair|revoke)$/);if(deviceAction&&post){owner(user);const d=scopedDevice(db,deviceAction[1],loc);if(deviceAction[2]==='revoke'){db.prepare('UPDATE printer_devices SET revoked=1,token_hash=NULL,pair_hash=NULL,agent_session=NULL,agent_expires=NULL WHERE id=?').run(d.id);audit(db,loc,user.id,'device.revoked',{id:d.id});return send(res,200,{ok:true});}const code=randomBytes(24).toString('hex');db.prepare('UPDATE printer_devices SET revoked=0,token_hash=NULL,pair_hash=?,pair_expires=?,agent_session=NULL,agent_expires=NULL WHERE id=?').run(hash(code),new Date(Date.now()+600000).toISOString(),d.id);audit(db,loc,user.id,'device.pairing_requested',{id:d.id});return send(res,200,{code,expiresIn:600});}
 if(p==='/print/routes'&&post){owner(user);const d=scopedDevice(db,b.printerId,loc),t=templates(db,loc).find(t=>t.id===b.templateId);if(!t)fail(400,'Select a template.');if(!['sale.completed','order.revised','order.accepted','kitchen.ready','packing.started','packing.verified','manual'].includes(b.trigger))fail(400,'Choose when to print.');if(t.purpose==='payment'&&b.trigger!=='manual')fail(400,'Payment requests must be explicitly requested for unpaid orders.');const pr=JSON.parse(d.profile);if(t.purpose.endsWith('label')!==(pr.language!=='escpos'))fail(400,'Select the correct receipt or label printer.');if(t.config.width>pr.width||t.purpose.endsWith('label')&&t.config.height!==pr.height)fail(400,'Template dimensions must match the selected media.');if(b.backupId){const backup=scopedDevice(db,b.backupId,loc);if(backup.id===d.id||JSON.stringify(JSON.parse(backup.profile))!==JSON.stringify(pr))fail(400,'Choose a different backup with matching media and capabilities.');}
 const filters={channels:Array.isArray(b.filters?.channels)?b.filters.channels.map(String).slice(0,40):[],products:Array.isArray(b.filters?.products)?b.filters.products.map(String).slice(0,100):[],categories:Array.isArray(b.filters?.categories)?b.filters.categories.map(String).slice(0,100):[],station:String(b.filters?.station||'').slice(0,80)};
 if(t.purpose!=='kitchen'&&(filters.products.length||filters.categories.length||filters.station))fail(400,'Item routing applies to kitchen tickets. Expo and summary labels contain the complete order.');
 const id=b.id||randomUUID();if(b.id&&!db.prepare('SELECT 1 FROM printer_routes WHERE id=? AND location_id=?').get(id,loc))fail(404,'Route not found.');db.prepare('INSERT INTO printer_routes(id,location_id,printer_id,template_id,trigger,filters,backup_id,active) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET printer_id=excluded.printer_id,template_id=excluded.template_id,trigger=excluded.trigger,filters=excluded.filters,backup_id=excluded.backup_id,active=excluded.active').run(id,loc,d.id,t.id,b.trigger,JSON.stringify(filters),b.backupId||null,b.active===false?0:1);audit(db,loc,user.id,'route.saved',{id});return send(res,200,{id});}
 if(p==='/print/packing-rules'&&post){owner(user);const config=validatePackingRule(db,b.productId,b.config);db.prepare('INSERT INTO packing_rules(product_id,location_id,config) VALUES(?,?,?) ON CONFLICT(product_id) DO UPDATE SET config=excluded.config').run(b.productId,loc,JSON.stringify(config));audit(db,loc,user.id,'packing_rule.saved',{productId:b.productId});return send(res,200,{ok:true});}
 if(p==='/print/test'&&post){operator(user);const d=scopedDevice(db,b.printerId,loc),t=b.templateVersion!==undefined?(customerOwner(db,user,loc),explicitReceiptVersion(db,loc,b,'customer')):templates(db,loc).find(t=>t.id===b.templateId);if(!t)fail(400,'Select a template.');if(t.purpose==='customer')requireConfiguredReceiptScope(db,user,loc);const order=sampleOrder();order.id='test-'+randomUUID();order.receipt_number='TEST';if(t.purpose==='payment')order.status='unpaid';const batchId=randomUUID(),documents=createDocuments(order,t.config,simplePacking(order),{batchId,templateId:t.id,templateVersion:t.version});for(const doc of documents)await encodeDocument(doc,JSON.parse(d.profile),assetsFor(db,doc,loc));db.prepare('INSERT INTO print_batches(id,location_id,order_id,revision,event_key,created_at) VALUES(?,?,?,?,?,?)').run(batchId,loc,order.id,1,batchId,now());for(const doc of documents){const id=randomUUID(),snapshot=JSON.stringify(doc);db.prepare('INSERT INTO print_jobs(id,location_id,batch_id,order_id,revision,printer_id,purpose,snapshot,content_hash,dedupe_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,loc,batchId,order.id,1,d.id,t.purpose,snapshot,hash(snapshot),id,now());}audit(db,loc,user.id,'test.queued',{batchId});return send(res,201,{batchId});}
 if(p==='/print/order'&&post){operator(user);const order=getOrder(b.orderId);if(!order)fail(404,'Order not found.');if(!['manual','packing.started'].includes(b.event))fail(400,'Choose a supported print action.');return send(res,201,{batchId:enqueuePrint(db,order,b.event,user.id)});}
 const jobAction=p.match(/^\/print\/jobs\/([^/]+)\/(confirm|skip|reprint|preview|retry|backup)$/);if(jobAction&&post){operator(user);const j=db.prepare('SELECT * FROM print_jobs WHERE id=? AND location_id=?').get(jobAction[1],loc);if(!j)fail(404,'Print job not found.');const action=jobAction[2];if(action==='preview'){const doc=JSON.parse(j.snapshot),r=await renderDocument(doc,assetsFor(db,doc,loc));return send(res,200,{image:'data:image/png;base64,'+r.png.toString('base64')});}const reason=String(b.reason||'').trim();if(reason.length<3||reason.length>300)fail(400,'Enter a reason for this action.');if(j.status==='printing')fail(409,'Wait for this printer attempt to finish.');if(action==='confirm'&&!['sent','uncertain','confirmed'].includes(j.status))fail(409,'Confirm a sent or uncertain job only after checking the paper.');
 if(action==='reprint'||action==='backup'){if(!['sent','confirmed','uncertain','failed','skipped'].includes(j.status))fail(409,'Resolve this job before making a duplicate.');let target=j.printer_id;if(action==='backup'){if(j.status!=='failed'||!db.prepare("SELECT 1 FROM print_job_attempts WHERE job_id=? AND status='failed'").get(j.id))fail(409,'Backup is only safe for a failed attempt that sent no bytes.');const route=db.prepare('SELECT backup_id FROM printer_routes WHERE printer_id=? AND location_id=? AND backup_id IS NOT NULL AND active=1').get(j.printer_id,loc);if(!route)fail(409,'Configure a compatible backup first.');target=route.backup_id;}const key=String(b.idempotencyKey||'');if(!/^[a-f0-9-]{36}$/i.test(key))fail(400,'Provide a unique reprint request.');const existing=db.prepare('SELECT id FROM print_jobs WHERE dedupe_key=?').get(loc+':reprint:'+key);if(existing)return send(res,200,existing);const id=randomUUID(),doc=JSON.parse(j.snapshot);if(b.format==='current'){const t=templates(db,loc).find(t=>t.id===doc.templateId);if(!t)fail(409,'The current template is unavailable.');doc.template=t.config;doc.templateVersion=t.version;}doc.reprint=(b.format==='current'?'NEW LAYOUT · ':'ORIGINAL · ')+reason;const snapshot=JSON.stringify(doc);db.prepare('INSERT INTO print_jobs(id,location_id,batch_id,order_id,revision,printer_id,purpose,snapshot,content_hash,dedupe_key,parent_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,loc,j.batch_id,j.order_id,j.revision,target,j.purpose,snapshot,hash(snapshot),loc+':reprint:'+key,j.id,now());if(j.status==='uncertain')db.prepare("UPDATE print_jobs SET status='skipped',last_error=? WHERE id=?").run('Replaced by explicit reprint '+id,j.id);audit(db,loc,user.id,'job.'+action,{reason,replacement:id,format:b.format==='current'?'current':'original'},j.id);return send(res,201,{id});}
 if(action==='retry'&&j.status!=='failed')fail(409,'Only a definite failure can be retried.');db.prepare('UPDATE print_jobs SET status=?,next_attempt=NULL,completed_at=? WHERE id=?').run(action==='confirm'?'confirmed':action==='skip'?'skipped':'queued',action==='confirm'?now():null,j.id);audit(db,loc,user.id,'job.'+action,{reason},j.id);return send(res,200,{ok:true});}
 if(p==='/print/verify'&&post){operator(user);const o=getOrder(b.orderId);if(!o)fail(404,'Order not found.');const packing=resolvePacking(db,o),ids=b.unitIds;if(!Array.isArray(ids)||new Set(ids).size!==ids.length||ids.some(id=>!packing.units.some(u=>u.id===id)))fail(400,'Select valid packages.');for(const id of ids)db.prepare('INSERT OR IGNORE INTO packing_verifications(id,location_id,order_id,revision,unit_id,actor_id,created_at,exception) VALUES(?,?,?,?,?,?,?,?)').run(randomUUID(),loc,o.id,packing.revision,id,user.id,now(),String(b.exception||'').slice(0,300));audit(db,loc,user.id,'packing.verified',{orderId:o.id,unitIds:ids});const count=db.prepare('SELECT COUNT(*) n FROM packing_verifications WHERE location_id=? AND order_id=? AND revision=?').get(loc,o.id,packing.revision).n;if(count===packing.units.length)enqueuePrint(db,o,'packing.verified',user.id);return send(res,200,{verified:count,total:packing.units.length});}
 if(p==='/print/packing'&&post){operator(user);const o=getOrder(b.orderId);if(!o)fail(404,'Order not found.');return send(res,200,resolvePacking(db,o));}
 fail(404,'Print action not found.');
}
