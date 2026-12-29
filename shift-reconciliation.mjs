import {randomUUID} from 'node:crypto';
import {verifyBusinessReportScope} from './business-report-scope.mjs';
import {manageDailyClose,migrateDailyCloseArchives} from './daily-close-owner.mjs';
import {definedRevenueSources,revenueActuals} from './close-revenue.mjs';
const deliveryFeeRefunds=(db,shiftId,s)=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='order_delivery_charge_refunds'").get()?db.prepare('SELECT r.order_id,r.payment_method,r.amount_minor AS amount,o.channel_id FROM order_delivery_charge_refunds r JOIN order_delivery_charges c ON c.order_id=r.order_id AND c.tenant_id=r.tenant_id AND c.location_id=r.location_id JOIN orders o ON o.id=r.order_id AND o.tenant_id=r.tenant_id WHERE o.shift_id=? AND r.tenant_id=? AND r.location_id=?').all(shiftId,s.tenant,s.location):[];

const fail=(status,message)=>{throw Object.assign(new Error(message),{status})};
const send=(res,status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data))};
const permitted=(user,key)=>user.permissions?user.permissions.has(key):['Owner','Manager'].includes(user.role);
const financialReportAllowed=(user,s)=>!user.device&&user.tenantId===s.tenant&&user.onboardingLocationId===s.location&&(user.role==='Owner'||user.role==='Manager'&&user.permissions instanceof Set&&user.permissions.has('applications.dashboard')&&user.permissions.has('operations.closing.financial'));
const scope=user=>{const tenant=user.tenantId||process.env.PLATFORM_TENANT_ID,location=user.device?.locationId||process.env.PLATFORM_LOCATION_ID;if(!tenant||!location||process.env.PLATFORM_TENANT_ID&&tenant!==process.env.PLATFORM_TENANT_ID||process.env.PLATFORM_LOCATION_ID&&location!==process.env.PLATFORM_LOCATION_ID)fail(403,'A restaurant location is required.');return {tenant,location}};
const integer=(value,label)=>{if(!Number.isSafeInteger(value)||value<0||value>1e11)fail(400,'Enter a valid '+label+'.');return value};
const count=value=>{if(!Number.isSafeInteger(value)||value<0||value>1e7)fail(400,'Enter a valid receipt count.');return value};
const summary=(db,shiftId,sources,s)=>{
 const shift=db.prepare('SELECT * FROM shifts WHERE id=?').get(shiftId);
 const orders=db.prepare("SELECT id,channel_id,payment_method,total,discount_total FROM orders WHERE shift_id=? AND status IN ('paid','refunded')").all(shiftId);
 const refunds=[...db.prepare('SELECT r.order_id,r.payment_method,r.amount,o.channel_id FROM refunds r JOIN orders o ON o.id=r.order_id WHERE o.shift_id=?').all(shiftId),...deliveryFeeRefunds(db,shiftId,s)];
 const channels={},methods={};
 for(const o of orders){const channel=o.channel_id||'in-store',method=o.payment_method;channels[channel]??={count:0,minor:0};methods[method]??={count:0,minor:0};channels[channel].count++;methods[method].count++;channels[channel].minor+=o.total-o.discount_total;methods[method].minor+=o.total-o.discount_total}
 for(const r of refunds){const channel=channels[r.channel_id||'in-store'];if(!channel)continue;channel.minor-=r.amount;methods[r.payment_method]??={count:0,minor:0};methods[r.payment_method].minor-=r.amount}
 const movement=db.prepare("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END),0) minor FROM shift_cash_movements WHERE shift_id=?").get(shiftId).minor;
 const cashSales=orders.filter(o=>o.payment_method==='Cash').reduce((n,o)=>n+o.total-o.discount_total,0);
 const cashRefunds=refunds.filter(r=>r.payment_method==='Cash').reduce((n,r)=>n+r.amount,0);
 return {channels,methods,...(sources?{sources:revenueActuals(sources,orders,refunds)}:{}),openingCashMinor:shift.opening_cash,cashSalesMinor:cashSales,cashRefundsMinor:cashRefunds,movementsMinor:movement,expectedCashBeforeBankingMinor:shift.opening_cash+cashSales-cashRefunds+movement,closingCashMinor:shift.closing_cash};
};

export function migrateShiftReconciliation(db){migrateDailyCloseArchives(db);db.exec(`CREATE TABLE IF NOT EXISTS shift_reconciliations(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,shift_id TEXT NOT NULL REFERENCES shifts(id),status TEXT NOT NULL CHECK(status IN ('draft','submitted')),actor_id TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,submitted_at TEXT,UNIQUE(tenant_id,location_id,shift_id));
 CREATE TABLE IF NOT EXISTS shift_reconciliation_audit(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,location_id TEXT NOT NULL,reconciliation_id TEXT NOT NULL REFERENCES shift_reconciliations(id),actor_id TEXT NOT NULL,action TEXT NOT NULL,previous_json TEXT NOT NULL,next_json TEXT NOT NULL,created_at TEXT NOT NULL);`)}
const audit=(db,s,user,r,action,previous,next)=>db.prepare('INSERT INTO shift_reconciliation_audit(id,tenant_id,location_id,reconciliation_id,actor_id,action,previous_json,next_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(randomUUID(),s.tenant,s.location,r,user.id,action,JSON.stringify(previous??null),JSON.stringify(next??null),new Date().toISOString());

export function handleShiftReconciliation(url,method,res,db,user,body){
 const path=url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');if(!path.startsWith('/shift-reconciliation'))return false;
 try{
  const s=scope(user),parts=path.slice('/shift-reconciliation'.length).split('/').filter(Boolean),shiftId=parts[0];
  if(['PUT','POST'].includes(method)&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_settings'").get()){const settings=db.prepare('SELECT sales_enabled FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location);if(settings&&!settings.sales_enabled)fail(409,'Sales reconciliation is disabled for this location.')}
  if(parts[1]!=='manage'&&!permitted(user,'operations.closing.reconcile')&&!(method==='GET'&&permitted(user,'operations.closing.financial')))fail(403,'Closing reconciliation is not assigned to your account.');
  const timezone=(()=>{
   if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_settings'").get()||!db.prepare('PRAGMA table_info(stock_settings)').all().some(c=>c.name==='timezone'))return 'Asia/Bangkok';
   const value=db.prepare('SELECT timezone FROM stock_settings WHERE tenant_id=? AND location_id=?').get(s.tenant,s.location)?.timezone;
   try{return new Intl.DateTimeFormat('en',{timeZone:value||'Asia/Bangkok'}).resolvedOptions().timeZone}catch{return 'Asia/Bangkok'}
  })();
  if(method==='GET'&&!shiftId){if(!financialReportAllowed(user,s))fail(403,'Financial reconciliation access is required.');verifyBusinessReportScope({db,user,tenantId:process.env.PLATFORM_TENANT_ID,locationId:process.env.PLATFORM_LOCATION_ID});return send(res,200,{reconciliations:db.prepare(`SELECT r.id,r.shift_id,CASE WHEN a.shift_id IS NULL THEN r.status ELSE 'archived' END AS status,r.actor_id,CASE WHEN json_valid(r.payload_json) THEN json_extract(r.payload_json,'$.completedBy') END AS completed_by,r.created_at,r.updated_at,r.submitted_at,s.opened_at,s.closed_at FROM shift_reconciliations r JOIN shifts s ON s.id=r.shift_id LEFT JOIN daily_close_archives a ON a.tenant_id=r.tenant_id AND a.location_id=r.location_id AND a.shift_id=r.shift_id WHERE r.tenant_id=? AND r.location_id=? ORDER BY s.opened_at DESC,r.created_at DESC LIMIT 200`).all(s.tenant,s.location).map(row=>({...row,timezone}))})}
  const shift=db.prepare('SELECT id,opened_at,closed_at,opening_cash,closing_cash FROM shifts WHERE id=?').get(shiftId);if(!shift)fail(404,'Shift not found.');
  const existing=()=>db.prepare('SELECT * FROM shift_reconciliations WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,shiftId);
  const archived=db.prepare('SELECT 1 FROM daily_close_archives WHERE tenant_id=? AND location_id=? AND shift_id=?').get(s.tenant,s.location,shiftId);
  if(archived)fail(404,'This Daily Sales & Stock form has been archived.');
  if(parts[1]==='manage'&&(parts.length===2||parts.length===3&&parts[2]==='archive'&&method==='POST')){
   const record=existing();
   return send(res,200,manageDailyClose(db,s,user,shift,record,parts.length===3?'DELETE':method==='PATCH'?'PATCH':'',body,(action,previous,next)=>audit(db,s,user,record.id,action,previous,next)));
  }
  const available=()=>({timezone,openingCashMinor:shift.opening_cash,shiftClosed:Boolean(shift.closed_at),channels:db.prepare('SELECT id,name FROM sales_channels WHERE active=1 ORDER BY is_default DESC,name').all(),methods:[...new Set([...db.prepare('SELECT DISTINCT name FROM (SELECT payment_method AS name FROM orders WHERE shift_id=? UNION SELECT r.payment_method AS name FROM refunds r JOIN orders o ON o.id=r.order_id WHERE o.shift_id=?) ORDER BY name').all(shiftId,shiftId).map(x=>x.name),...deliveryFeeRefunds(db,shiftId,s).map(x=>x.payment_method)])].sort().map(name=>({name})),revenueSources:definedRevenueSources(db,shiftId)});
  const differences=(actual,input)=>Object.fromEntries([...new Set([...Object.keys(actual),...Object.keys(input)])].map(id=>[id,{receipts:(input[id]?.count??0)-(actual[id]?.count??0),minor:(input[id]?.minor??0)-(actual[id]?.minor??0)}]));
  if(method==='GET'&&!parts[1]){
   const row=existing(),payload=row?JSON.parse(row.payload_json):null;
   if(payload?.sources)delete payload.cashMinor;
   return send(res,200,{reconciliation:row?{...row,payload,payload_json:undefined}:null,available:available()});
  }
  if(method==='GET'&&parts[1]==='report'){
   if(!financialReportAllowed(user,s))fail(403,'Financial reconciliation access is required.');verifyBusinessReportScope({db,user,tenantId:process.env.PLATFORM_TENANT_ID,locationId:process.env.PLATFORM_LOCATION_ID});
   const row=existing();if(!row||row.status!=='submitted')fail(404,'Submitted reconciliation not found.');
   const staff=JSON.parse(row.payload_json);
   const sourceDefinitions=staff.sources?definedRevenueSources(db,shiftId):null;
   if(sourceDefinitions){const current=new Set(sourceDefinitions.map(x=>x.id));for(const [id,entry] of Object.entries(staff.sources))if(!current.has(id))sourceDefinitions.push({id,label:entry.label})}
   const system=summary(db,shiftId,sourceDefinitions,s);
   const comparison=staff.sources?{sourceDifference:differences(system.sources,staff.sources)}:{channelDifference:differences(system.channels,staff.channels),paymentDifference:differences(system.methods,staff.methods)};
   return send(res,200,{staff,system,...comparison,shift:{id:shift.id,opened_at:shift.opened_at,closed_at:shift.closed_at,timezone},cashDifferenceMinor:(staff.cashMinor??0)+(staff.sources?0:(staff.bankMinor||0))-system.expectedCashBeforeBankingMinor,actorId:row.actor_id,submittedAt:row.submitted_at,updatedAt:row.updated_at});
  }
  if(method==='PUT'||method==='POST'&&parts[1]==='submit'){
   const b=body||{},old=existing(),posting=method==='POST';
   if(old?.status==='submitted'){
    if(posting)return send(res,200,{reconciliation:{id:old.id,status:'submitted',submittedAt:old.submitted_at}});
    fail(409,'Submitted reconciliation is immutable.');
   }
   const configured=available(),prior=old?JSON.parse(old.payload_json):null;
   const entries=(source,keys)=>{
    if(!source||typeof source!=='object'||Array.isArray(source)||Object.keys(source).some(k=>!keys.has(k)))fail(400,'Choose configured sales sources.');
    return Object.fromEntries(Object.entries(source).map(([k,v])=>[k,{count:count(v?.count),minor:integer(v?.minor,'sales total')}]));
   };
   let sales;
   if(Object.hasOwn(b,'sources')){
    if(posting&&(!shift.closed_at||shift.closing_cash==null))fail(409,'Close the shift in POS first.');

    if(prior&&!prior.sources&&(prior.bankMinor||prior.bankReference||prior.notes||Object.keys(prior.channels||{}).length||Object.keys(prior.methods||{}).length))fail(409,'Finish the existing draft before using the new form.');
    const sourceLabels=new Map(configured.revenueSources.map(({id,label})=>[id,label]));
    const amounts=entries(b.sources,sourceLabels);
    if(posting&&configured.revenueSources.some(({id})=>!Object.hasOwn(amounts,id)))fail(409,'Fill in every sales source.');
    const banked=b.bankMinor??prior?.bankMinor;
    if(posting&&b.formVersion===2&&banked==null)fail(409,'Enter the actual cash banked, including 0 if none.');
    const refunds=b.reportedRefunds??prior?.reportedRefunds??[];
   if(!Array.isArray(refunds)||refunds.length>50)fail(400,'Enter up to 50 refunds.');
   const reportedRefunds=refunds.map(row=>{
    if(!row||Array.isArray(row)||typeof row!=='object')fail(400,'Enter valid refund details.');
    const {amountMinor,receiptNumber='',reason=''}=row;
    if(typeof receiptNumber!=='string'||receiptNumber.length>80||typeof reason!=='string'||reason.length>240)fail(400,'Keep refund receipt numbers and reasons short.');
    return {amountMinor:amountMinor==null?null:integer(amountMinor,'refund amount'),receiptNumber:receiptNumber.trim(),reason:reason.trim()};
   }).filter(row=>row.amountMinor!=null||row.receiptNumber||row.reason);
   if(posting&&reportedRefunds.some(row=>!row.amountMinor||!row.receiptNumber||!row.reason))fail(400,'Enter the amount, receipt number and reason for every refund.');
   const completedBy=String(user.displayName||user.username||'').trim().slice(0,120);
   sales={completedBy,reportedRefunds,sources:Object.fromEntries(Object.entries(amounts).map(([id,entry])=>[id,{...entry,label:sourceLabels.get(id)}])),...(banked==null?{}:{bankMinor:integer(banked,'banked cash')})};
   }else{
    if(prior?.sources)fail(409,'Refresh to use the current Daily Sales form.');
    const channels=entries(b.channels||{},new Set(configured.channels.map(c=>c.id)));
    const methods=entries(b.methods||{},new Set(configured.methods.map(m=>m.name)));
    if(posting&&(configured.channels.some(c=>!Object.hasOwn(channels,c.id))||configured.methods.some(m=>!Object.hasOwn(methods,m.name))))fail(409,'Enter the independent totals for every channel and payment method.');
    sales={channels,methods,bankMinor:integer(b.bankMinor??0,'banked cash'),bankReference:String(b.bankReference||'').trim().slice(0,120),notes:String(b.notes||'').trim().slice(0,1000)};
   }
   const payload={...sales,cashMinor:sales.sources?(shift.closed_at?shift.closing_cash:null):b.cashMinor==null&&!posting?null:integer(b.cashMinor,'cash count')};
   const id=old?.id||randomUUID(),at=new Date().toISOString(),status=posting?'submitted':'draft';
   db.exec('BEGIN IMMEDIATE');try{
    db.prepare(`INSERT INTO shift_reconciliations(id,tenant_id,location_id,shift_id,status,actor_id,payload_json,created_at,updated_at,submitted_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tenant_id,location_id,shift_id) DO UPDATE SET status=excluded.status,actor_id=excluded.actor_id,payload_json=excluded.payload_json,updated_at=excluded.updated_at,submitted_at=excluded.submitted_at`).run(id,s.tenant,s.location,shiftId,status,user.id,JSON.stringify(payload),old?.created_at||at,at,posting?at:null);
    audit(db,s,user,id,posting?'submitted':'draft_saved',prior,payload);
    db.exec('COMMIT');
   }catch(e){db.exec('ROLLBACK');throw e}
   return send(res,200,{reconciliation:{id,status,submittedAt:posting?at:null}});
  }
  fail(405,'This reconciliation action is unavailable.');
 }catch(e){send(res,e.status||500,{message:e.status?e.message:'Reconciliation could not complete this request.'})}return true;
}
