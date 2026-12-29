// Owner Home business overview; read-only dedicated location projection.
import {deliveryLedger} from './delivery-fee-reporting.mjs';
import {buildProfitLoss} from './profit-loss.mjs';
import {tableExists,verifyBusinessReportScope,verifiedBusinessLocale} from './business-report-scope.mjs';
const fail=(status,message)=>{throw Object.assign(Error(message),{status})};
const field=(status,value,reason)=>({status,value,...(reason?{reason}:{})});
const missing=reason=>field('unavailable',null,reason);
const DAY=86400000,OFFSET=7*3600000;
const day=t=>{const n=Date.parse(t);if(!Number.isFinite(n))fail(409,'Invalid recorded date.');return new Date(n+OFFSET).toISOString().slice(0,10)};
const hour=t=>{const n=Date.parse(t);if(!Number.isFinite(n))fail(409,'Invalid recorded sale time.');return new Date(n+OFFSET).toISOString().slice(0,13)+':00'};
const plus=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*DAY).toISOString().slice(0,10);
const bound=d=>new Date(Date.parse(d+'T00:00:00+07:00')).toISOString();
const monthStart=(d,n=0)=>{const [y,m]=d.slice(0,7).split('-').map(Number);return new Date(Date.UTC(y,m-1+n,1)).toISOString().slice(0,10)};
const int=(v,positive=false)=>{if(!Number.isSafeInteger(v)||(positive?v<=0:v<0))fail(409,'Recorded financial values require review.');return v};
const add=(a,b)=>{const n=a+b;if(!Number.isSafeInteger(n))fail(409,'Recorded financial values require review.');return n};
const saleRow=()=>({netSales:0,grossSales:0,refunds:0,totalOrders:0});
const apply=(v,gross,refund,discount,count)=>{v.grossSales=add(v.grossSales,gross);v.refunds=add(v.refunds,refund);v.netSales=add(v.netSales,gross-discount-refund);v.totalOrders=add(v.totalOrders,count)};
const safeUnknown=()=>({netSales:null,grossSales:null,refunds:null,totalOrders:null});
const amount=v=>Number.isSafeInteger(v)&&v>=0?v:null;
function memberCount(db,scope,env,locationCount){
 if(locationCount!==1)return missing('Membership count is not verified across all locations.');
 try{
  const scopes=JSON.parse(env.V5_MEMBERSHIP_ACTIVATION_SCOPE||'[]');
  if(!Array.isArray(scopes))return missing('Membership is not activated.');
  const tenantScopes=scopes.filter(x=>x?.tenantId===scope.tenantId),matches=tenantScopes.filter(x=>x.locationId===scope.locationId);
  if(matches.length!==1||new Set(tenantScopes.map(x=>x.country||'')).size!==1||!tableExists(db,'membership_settings')||!tableExists(db,'membership_members'))return missing('Membership is not activated.');
  const settings=db.prepare('SELECT enabled FROM membership_settings WHERE tenant_id=?').get(scope.tenantId);
  if(settings?.enabled!==1)return missing('Membership is not activated.');
  return field('available',int(db.prepare('SELECT COUNT(*) AS n FROM membership_members WHERE tenant_id=? AND active=1').get(scope.tenantId).n),'Current active members, not registrations in the selected period.');
 }catch{return missing('Membership count unavailable.')}
}
function expenseProjection(db,start,end){
 if(!['business_expenses','shift_cash_movements','shift_expense_reviews'].every(t=>tableExists(db,t)))return missing('Expense ledger is unavailable.');
 try{
  const external=db.prepare(`SELECT e.receipt_date AS business_day,e.amount_minor,e.classification,
   CASE WHEN e.classification='business' AND EXISTS (SELECT 1 FROM shift_cash_movements m JOIN shifts s ON s.id=m.shift_id JOIN shift_expense_reviews r ON r.movement_id=m.id WHERE m.direction='out' AND r.classification='business' AND m.amount=e.amount_minor AND date(s.opened_at,'+7 hours') BETWEEN date(e.receipt_date,'-3 days') AND date(e.receipt_date,'+3 days')) THEN 1 ELSE 0 END AS overlap
   FROM business_expenses e WHERE e.receipt_date>=? AND e.receipt_date<?`).all(start,end);
  const movement=db.prepare(`SELECT substr(datetime(s.opened_at,'+7 hours'),1,10) AS business_day,m.amount AS amount_minor,r.classification
   FROM shift_cash_movements m JOIN shifts s ON s.id=m.shift_id LEFT JOIN shift_expense_reviews r ON r.movement_id=m.id WHERE m.direction='out' AND s.opened_at>=? AND s.opened_at<?`).all(bound(start),bound(end));
  let total=0,known=0,held=0;const months=new Map();
  for(const row of [...external,...movement]){
   const month=row.business_day.slice(0,7);let item=months.get(month);if(!item){item={total:0,known:0,held:0};months.set(month,item);}
   const n=int(row.amount_minor,true);
   if(row.classification==='personal'||row.classification==='transfer')continue;
   if(row.classification!=='business'||row.overlap===1){held++;item.held++;continue;}
   total=add(total,n);item.total=add(item.total,n);known++;item.known++;
  }
  // Historical finance migration completeness is not proved by a native sum.
  // Recorded business expenses are a known subtotal, never declared final.
  return {status:'partial',value:known?total:null,reason:'Known classified business outflows; historical migration and held accounting overlaps may be incomplete.',months,held};
 }catch{return missing('Expense ledger could not be verified.')}
}
function shiftBalance(db,ledger){
 try{
  const days=db.prepare("SELECT DISTINCT date(opened_at,'+7 hours') AS d FROM shifts WHERE date(opened_at,'+7 hours') IS NOT NULL ORDER BY d DESC LIMIT 5").all();
  if(!days.length)return field('unknown',[],'No recorded trading dates.');
  let incomplete=Boolean(db.prepare("SELECT 1 FROM shifts WHERE date(opened_at,'+7 hours') IS NULL LIMIT 1").get());
  const uuid=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
  const timestamp=v=>{if(typeof v!=='string'||!Number.isFinite(Date.parse(v)))return null;const iso=new Date(Date.parse(v)).toISOString();return iso};
  const value=days.map(({d})=>{
   const shifts=db.prepare("SELECT id,opened_at,closed_at,opening_cash,closing_cash,expected_cash,variance FROM shifts WHERE date(opened_at,'+7 hours')=? ORDER BY opened_at,id").all(d);
   const exact=shifts.filter(s=>uuid(s.id)&&timestamp(s.opened_at)&&day(s.opened_at)===d);let invalid=exact.length!==shifts.length,open=false,sum=0,differences=0,closedDates=[];
   for(const s of exact){
    if(s.closed_at==null){open=true;continue;}
    const closedAt=timestamp(s.closed_at);if(!closedAt||Date.parse(s.closed_at)<Date.parse(s.opened_at)){invalid=true;continue;}
    closedDates.push(closedAt);
    try{
     const sales=db.prepare("SELECT COALESCE(SUM(total-discount_total),0) AS n FROM orders WHERE shift_id=? AND status IN ('paid','refunded') AND payment_method='Cash'").get(s.id).n;
     const refunds=db.prepare("SELECT COALESCE(SUM(r.amount),0) AS n FROM ("+ledger.refundSource+") r JOIN orders o ON o.id=r.order_id WHERE o.shift_id=? AND o.status IN ('paid','refunded') AND r.payment_method='Cash'").get(s.id).n;
     const movements=db.prepare("SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END),0) AS n FROM shift_cash_movements WHERE shift_id=?").get(s.id).n;
     if(!Number.isSafeInteger(movements))throw Error('Invalid movements');
     const expected=add(add(int(s.opening_cash),int(sales))-int(refunds),movements),variance=int(s.closing_cash)-expected;
     if(!Number.isSafeInteger(variance)||s.expected_cash!=null&&s.expected_cash!==expected||s.variance!=null&&s.variance!==variance)throw Error('Close evidence differs');
     sum=add(sum,variance);if(variance!==0)differences++;
    }catch{invalid=true;}
   }
   const complete=!invalid&&!open&&exact.length===shifts.length&&closedDates.length===shifts.length;
   if(!complete)incomplete=true;
   const shiftIds=exact.map(s=>s.id),openedDates=exact.map(s=>timestamp(s.opened_at)).sort();
   return {date:d,shiftId:complete&&shifts.length===1?shiftIds[0]:null,shiftIds,shiftCount:shifts.length,openedAt:openedDates[0]??null,closedAt:complete?closedDates.sort().at(-1):null,status:complete?(differences?'difference':'balanced'):open?'partial':'unavailable',variance:complete?sum:null,shiftDifferenceCount:complete?differences:null};
  });
  return field(incomplete?'partial':'available',value,incomplete?'One or more trading dates contain open or incomplete closing evidence.':undefined);
 }catch{return missing('Shift balancing evidence unavailable.')}
}
export function buildBusinessOverview({db,user,tenantId,locationId,period,settlementReader,env=process.env,clock=Date.now}){
 if(user?.role!=='Owner')fail(403,'Owner access is required.');
 if(!['day','month','year'].includes(period))fail(400,'Choose day, month or year.');
 const scope=verifyBusinessReportScope({db,user,tenantId,locationId});
 const locale=verifiedBusinessLocale(db,scope);
 // Explicitly not a global currency/timezone assumption. Other certified
 // profile locales require financial/ledger parity before figures are shown.
 if(!locale)fail(409,'Restaurant currency and business timezone are not verified for this report.');
 const locationCount=user.businessLocationCount;
 if(!Number.isInteger(locationCount)||locationCount<1)fail(409,'Business location coverage could not be verified.');
 const coverage=locationCount===1?{status:'available',scope:'business'}:{status:'partial',scope:'location',reason:'Only the selected location is included; other business locations are not aggregated.'};
 const at=clock();if(!Number.isFinite(at))fail(503,'Report time unavailable.');
 const today=new Date(at+OFFSET).toISOString().slice(0,10),startDate=period==='day'?today:period==='month'?monthStart(today):today.slice(0,4)+'-01-01',endDateExclusive=plus(today,1);
 const from=bound(startDate),to=bound(endDateExclusive),range={startDate,endDateExclusive,today,basis:'shift-opening-date',timezone:locale.timezone};
 const ledger=deliveryLedger(db,tenantId,locationId);
 if(db.prepare("SELECT 1 FROM orders o LEFT JOIN shifts s ON s.id=o.shift_id WHERE o.status IN ('paid','refunded') AND s.id IS NULL LIMIT 1").get())fail(409,'Sales without a verified shift require review.');
 const shifts=db.prepare('SELECT id,opened_at,closed_at FROM shifts WHERE opened_at>=? AND opened_at<?').all(from,to);
 const shiftDays=new Map(shifts.map(x=>[x.id,day(x.opened_at)]));
 const saleSql="s.opened_at>=? AND s.opened_at<? AND o.status IN ('paid','refunded')";
 const orders=db.prepare("SELECT o.id,o.shift_id,o.created_at,o.channel_id,o.payment_method,o.subtotal,o.discount_total,"+ledger.fee('o')+" AS delivery_fee_minor FROM orders o JOIN shifts s ON s.id=o.shift_id WHERE "+saleSql).all(from,to);
 const refunds=db.prepare("SELECT r.order_id,r.amount,o.shift_id,o.created_at,o.channel_id,o.payment_method FROM ("+ledger.refundSource+") r JOIN orders o ON o.id=r.order_id JOIN shifts s ON s.id=o.shift_id WHERE "+saleSql).all(from,to);
 const catalog=new Map(db.prepare('SELECT id,name FROM sales_channels').all().map(c=>[c.id,c.name]));
 const total=saleRow(),buckets=new Map(),channelRows=new Map(),key=d=>period==='year'?d.slice(0,7):d;
 if(period!=='day')for(const s of shifts)if(!buckets.has(key(day(s.opened_at))))buckets.set(key(day(s.opened_at)),saleRow());
 const activityBucket=o=>{const k=period==='day'?hour(o.created_at):key(shiftDays.get(o.shift_id));if(!buckets.has(k))buckets.set(k,saleRow());return buckets.get(k)};
 const channel=o=>{const id=o.channel_id||'in-store';let c=channelRows.get(id);if(!c){c={id,name:catalog.get(id)||(id==='in-store'?'In-store':'Unknown channel'),...saleRow()};channelRows.set(id,c)}return c};
 for(const o of orders){
  const gross=add(int(o.subtotal),int(o.delivery_fee_minor)),discount=int(o.discount_total);
  const bucket=activityBucket(o);for(const v of [total,bucket,channel(o)])apply(v,gross,0,discount,1);
 }
 for(const r of refunds){const refund=int(r.amount,true),bucket=activityBucket(r);for(const v of [total,bucket,channel(r)])apply(v,0,refund,0,0);}
 const any=shifts.length>0,open=shifts.some(x=>x.closed_at==null),saleStatus=!any?'unknown':open?'partial':'available';
 const reason=!any?'No recorded shifts for this business date range.':open?'Open shifts included; figures are recorded to date.':undefined;
 const scalar=k=>field(saleStatus,any?total[k]:null,reason);
 const trend=[];
 if(period==='day'){for(const [date,v] of [...buckets.entries()].sort((a,b)=>a[0].localeCompare(b[0])))trend.push({date,...v});if(!trend.length)trend.push({date:startDate,...(any?saleRow():safeUnknown())});}
 else for(let d=startDate;d<endDateExclusive;d=period==='year'?monthStart(d,1):plus(d,1))trend.push({date:key(d),...(buckets.get(key(d))||safeUnknown())});
 const expensePeriod=expenseProjection(db,startDate,endDateExclusive);
 const sixStart=monthStart(today,-5),six=expenseProjection(db,sixStart,endDateExclusive),monthRows=[];
 for(let i=0;i<6;i++){const d=monthStart(sixStart,i),month=d.slice(0,7),monthEnd=plus(monthStart(d,1),-1),m=six.months?.get(month);monthRows.push({month,monthEnd,throughDate:monthEnd>today?today:monthEnd,status:six.status==='unavailable'?'unavailable':'partial',total:m?.known?m.total:null});}
 let cogs=missing('Financial recipe cost evidence unavailable.'),pnl=missing('Profit and loss evidence unavailable.');
 try{
  const p=buildProfitLoss({db,user,tenantId,locationId,filter:{from,to,shiftBasis:true},settlementReader});
  if(p.currency!==locale.currency||p.sales.net_minor!==total.netSales||p.sales.gross_minor!==total.grossSales||p.sales.refund_minor!==total.refunds)throw Error('Financial basis mismatch');
  const cost=amount(p.costs.cogs_minor),op=Number.isSafeInteger(p.costs.shift_expense_minor)&&Number.isSafeInteger(p.costs.business_expense_minor)?add(p.costs.shift_expense_minor,p.costs.business_expense_minor):null;
  cogs=field(!any?'unknown':cost===null||open?'partial':'available',any?cost:null,!any?'No recorded shifts.':cost===null?'Sale-time prepared recipe costing is incomplete.':open?'Open shifts included.':undefined);
  pnl=field('partial',{netSales:any?total.netSales:null,cogs:any?cost:null,grossProfit:any&&cost!==null?total.netSales-cost:null,operatingExpenses:op,marketplaceFees:amount(p.costs.marketplace_fee_minor),knownProfit:any&&Number.isSafeInteger(p.result.known_profit_minor)?p.result.known_profit_minor:null,netProfit:null},'Known financial figures only; historical expenses, wage and settlement evidence require verification before final net profit.');
 }catch{/* Never replace incomplete P&L with a guess. */}
 return {period,range,currency:locale.currency,scope:{tenantId,locationId},coverage,trendBasis:period==='day'?'order-hour-refunds-original-sale':'shift-opening-date',metrics:{netSales:scalar('netSales'),grossSales:scalar('grossSales'),refunds:scalar('refunds'),totalOrders:scalar('totalOrders'),averageOrderValue:field(!any||!total.totalOrders?'unknown':saleStatus,any&&total.totalOrders?Math.round(total.netSales/total.totalOrders):null,!total.totalOrders?'No completed orders.':reason),members:memberCount(db,scope,env,locationCount),cogs,averageOrderTime:missing('Exact received-to-ready kitchen timestamps for the selected range are unavailable.'),expenses:field(expensePeriod.status,expensePeriod.value,expensePeriod.reason),profitLoss:field(pnl.status,null,pnl.reason)},
  trend:field(saleStatus,trend,reason),channels:field(saleStatus,[...channelRows.values()].sort((a,b)=>b.netSales-a.netSales||a.id.localeCompare(b.id)),reason),expenses:field(six.status,monthRows,six.reason),shiftBalance:shiftBalance(db,ledger),profitLoss:pnl};
}
export function handleBusinessOverview({db,user,url,method,res,send,tenantId,locationId,settlementReader,env=process.env}){
 if(method!=='GET')return send(res,405,{message:'Business overview is read-only.'});
 if([...url.searchParams.keys()].some(k=>k!=='period')||url.searchParams.getAll('period').length!==1)return send(res,400,{message:'Choose day, month or year.'});
 try{return send(res,200,buildBusinessOverview({db,user,tenantId,locationId,period:url.searchParams.get('period'),settlementReader,env}));}catch(e){return send(res,e.status||503,{message:e.status?e.message:'Business overview unavailable.'});}
}
