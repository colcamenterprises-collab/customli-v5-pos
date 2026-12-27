import {deliveryLedger} from './delivery-fee-reporting.mjs';
import { buildProfitLoss } from './profit-loss.mjs';
import { suggestPurchase } from './stock-math.mjs';
import {readStockAttributionEvents,projectForStock,futureStockConsumption} from './stock-attribution.mjs';
import {procurementPackForRecommendation,procurementSourceHidden} from './stock-procurement.mjs';
import { definedRevenueSources, revenueActuals } from './close-revenue.mjs';

// V5 currently stores legacy checkout rows without tenant_id or location_id.
// Reuse the canonical per-location database only after proving it is dedicated.
// Shared or ambiguous databases deliberately fail closed; no caller-supplied tenant filter.
const scopedTables=['shifts','orders','order_items','refunds','shift_cash_movements','business_expenses',
  'sales_channels','order_item_cost_snapshots','shift_signoffs','food_ingredients','stock_settings',
  'stock_item_policies','stock_counts','stock_movements','stock_requisitions','stock_purchases',
  'stock_receipts','stock_variance_reviews','shift_reconciliations','daily_close_archives','kitchen_outbox'];
const fail=(status,message)=>{throw Object.assign(new Error(message),{status});};
const day=86400000, offset=7*3600000, maxDays=366;
const isMoney=n=>Number.isSafeInteger(n);
const isQty=n=>typeof n==='number'&&Number.isFinite(n);
const numberOrNull=n=>isQty(n)?n:null;
const iso=n=>new Date(n).toISOString();
const parse=(raw)=>{const t=Date.parse(raw);if(!Number.isFinite(t))fail(400,'Choose a valid reporting date.');return t;};
const tableColumns=(db,t)=>db.prepare('PRAGMA table_info('+t+')').all().map(c=>c.name);
const exists=(db,t)=>tableColumns(db,t).length>0;
function scopeProof(db,tenantId,locationId){
  if(!tenantId||!locationId)fail(403,'Verified restaurant scope is required.');
  if(process.env.PLATFORM_TENANT_ID&&process.env.PLATFORM_TENANT_ID!==tenantId||
     process.env.PLATFORM_LOCATION_ID&&process.env.PLATFORM_LOCATION_ID!==locationId)fail(403,'Restaurant scope mismatch.');
  if(!exists(db,'stock_settings'))fail(409,'Intelligence requires a verified dedicated restaurant database.');
  const settings=db.prepare('SELECT tenant_id,location_id,timezone,model,sales_enabled,counts_enabled,requisitions_enabled FROM stock_settings LIMIT 2').all();
  if(settings.length!==1||settings[0].tenant_id!==tenantId||settings[0].location_id!==locationId)
    fail(409,'Intelligence requires a verified dedicated restaurant database.');
  for(const table of scopedTables){
    const columns=tableColumns(db,table);
    for(const [column,value] of [['tenant_id',tenantId],['location_id',locationId]]){
      if(columns.includes(column)&&db.prepare('SELECT 1 FROM '+table+' WHERE '+column+' IS NOT NULL AND '+column+'<>? LIMIT 1').get(value))
        fail(409,'Intelligence cannot safely read this shared or ambiguous restaurant database.');
    }
  }
  if(settings[0].timezone!=='Asia/Bangkok')fail(422,'Intelligence reporting currently supports the existing V5 THB/Bangkok ledger only.');
  if(exists(db,'restaurant_setup')){
    const rows=db.prepare('SELECT organization_id,location_id,profile_json FROM restaurant_setup LIMIT 2').all();
    if(rows.length>1||rows.some(r=>r.organization_id!==tenantId||r.location_id!==locationId))fail(409,'Restaurant profile scope is ambiguous.');
    for(const row of rows){
      let profile;try{profile=JSON.parse(row.profile_json);}catch{fail(409,'Restaurant profile is invalid.');}
      if(profile.currency!=='THB'||profile.timezone!=='Asia/Bangkok')fail(422,'This ledger currency or time zone is not yet supported.');
    }
  }
  return settings[0];
}
function scopeFor(db,tenantId,locationId,table,alias){
  const columns=tableColumns(db,table), tests=[], args=[];
  // NULL is included only after scopeProof verifies the service-owned single scope.
  for(const [column,value] of [['tenant_id',tenantId],['location_id',locationId]]){
    if(columns.includes(column)){tests.push('('+alias+'.'+column+'=? OR '+alias+'.'+column+' IS NULL)');args.push(value);}
  }
  return {sql:tests.join(' AND ')||'1=1',args};
}
function findShift(db,tenantId,locationId,shiftId,priorTo,closedOnly=false,latestClosure=false){
  const sf=scopeFor(db,tenantId,locationId,'shifts','s');
  let sql='SELECT id,opened_at,closed_at FROM shifts s WHERE '+sf.sql+(closedOnly?' AND closed_at IS NOT NULL':'');
  const args=[...sf.args];
  if(shiftId){sql+=' AND id=?';args.push(shiftId);}
  if(priorTo){sql+=' AND opened_at<?';args.push(priorTo);}
  const ordering=closedOnly?(latestClosure?'closed_at DESC,opened_at DESC,id DESC':'opened_at DESC,id DESC'):'(closed_at IS NULL) DESC,opened_at DESC,id DESC';
  return db.prepare(sql+' ORDER BY '+ordering+' LIMIT 1').get(...args);
}
const exactClosed=(db,t,l,id,priorTo)=>findShift(db,t,l,id,priorTo,true);
const shiftMetadata=row=>row?{id:row.id,openedAt:row.opened_at,closedAt:row.closed_at,status:row.closed_at?'closed':'open',businessDate:iso(parse(row.opened_at)+offset).slice(0,10)}:null;

// Dedicated owner-scoped shift picker (open and closed). The cursor is a shift ID in this
// same proven location, never a caller-supplied timestamp/tenant or data fallback.
export function listIntelligenceShifts({db,user,tenantId,locationId,limit=100,before}){
  if(user?.role!=='Owner'||user.tenantId!==tenantId||user.device)fail(403,'Restaurant owner access is required.');
  scopeProof(db,tenantId,locationId);
  if(!Number.isInteger(limit)||limit<1||limit>100)fail(400,'Choose up to 100 shifts.');
  const sf=scopeFor(db,tenantId,locationId,'shifts','s');
  let sql='SELECT id,opened_at,closed_at FROM shifts s WHERE '+sf.sql;
  const args=[...sf.args];
  if(before!==undefined){
    if(typeof before!=='string'||!/^[A-Za-z0-9._-]{1,128}$/.test(before))fail(400,'Invalid shift cursor.');
    const anchor=findShift(db,tenantId,locationId,before);
    if(!anchor)fail(404,'Shift not found.');
    const open=anchor.closed_at===null?1:0;
    sql+=' AND ((closed_at IS NULL)<? OR ((closed_at IS NULL)=? AND (opened_at<? OR (opened_at=? AND id<?))))';
    args.push(open,open,anchor.opened_at,anchor.opened_at,anchor.id);
  }
  const rows=db.prepare(sql+' ORDER BY (closed_at IS NULL) DESC,opened_at DESC,id DESC LIMIT ?').all(...args,limit+1);
  const page=rows.slice(0,limit);
  return {timezone:'Asia/Bangkok',shifts:page.map(shiftMetadata),nextCursor:rows.length>limit?page[page.length-1].id:null};
}
function periodFor({db,tenantId,locationId,period='latest-shift',shiftId,fromTime,toTime,now=new Date(),closedOnly=false}){
  if(shiftId||period==='latest-shift'){
    const row=findShift(db,tenantId,locationId,shiftId,undefined,closedOnly,closedOnly&&!shiftId);
    if(!row&&shiftId)fail(404,closedOnly?'Closed shift not found.':'Shift not found.');
    const status=row?(row.closed_at?'closed':'open'):null;
    return {key:shiftId?'shift':'latest-shift',label:shiftId?(status==='open'?'Selected open shift':'Selected closed shift'):(closedOnly?'Latest closed shift':'Latest shift'),
      shiftId:row?.id??null,fromTime:row?.opened_at??null,toTime:row?.closed_at??null,timezone:'Asia/Bangkok',empty:!row,basis:'shift-opening-date',
      businessDate:shiftMetadata(row)?.businessDate??null,status,shiftCount:row?1:0,closedShiftCount:status==='closed'?1:0,openShiftCount:status==='open'?1:0,
      latestShift:shiftMetadata(findShift(db,tenantId,locationId)),latestClosedShift:shiftMetadata(exactClosed(db,tenantId,locationId)),closedOnly};
  }
  const current=+now;if(!Number.isFinite(current))fail(400,'Invalid reporting time.');
  const midnight=Math.floor((current+offset)/day)*day-offset;
  const localNow=new Date(current+offset);
  const monthStart=Date.UTC(localNow.getUTCFullYear(),localNow.getUTCMonth(),1)-offset;
  let start,end,label;
  switch(period){
    case 'today':start=midnight;end=midnight+day;label='Today';break;
    case 'yesterday':start=midnight-day;end=midnight;label='Yesterday';break;
    case '7d':start=midnight-6*day;end=midnight+day;label='Last 7 days';break;
    case 'month':start=monthStart;end=midnight+day;label='Month to date';break;
    case 'lastMonth':start=Date.UTC(localNow.getUTCFullYear(),localNow.getUTCMonth()-1,1)-offset;end=monthStart;label='Last month';break;
    case 'custom':start=parse(fromTime);end=parse(toTime);label='Custom period';break;
    default:fail(400,'Choose a supported reporting period.');
  }
  // V5 financial reports group by opening business date, not by sale clock.
  if(start>=end||end-start>maxDays*day)fail(400,'Choose a reporting period of at most 366 days.');
  if((start+offset)%day!==0||(end+offset)%day!==0)fail(400,'Choose whole local business dates for intelligence reporting.');
  const from=iso(start),to=iso(end),sf=scopeFor(db,tenantId,locationId,'shifts','s');
  const count=db.prepare('SELECT count(*) AS n,sum(CASE WHEN closed_at IS NOT NULL THEN 1 ELSE 0 END) AS closed FROM shifts s WHERE '+sf.sql+' AND opened_at>=? AND opened_at<?').get(...sf.args,from,to);
  const closed=count.closed??0;
  return {key:period,label,shiftId:null,fromTime:from,toTime:to,timezone:'Asia/Bangkok',empty:count.n===0,basis:'shift-opening-date',
    businessDate:null,status:null,shiftCount:count.n,closedShiftCount:closed,openShiftCount:count.n-closed,
    latestShift:shiftMetadata(findShift(db,tenantId,locationId)),latestClosedShift:shiftMetadata(exactClosed(db,tenantId,locationId))};
}
export function resolveIntelligencePeriod(input){
  scopeProof(input.db,input.tenantId,input.locationId);
  return periodFor(input);
}
const metricLabels={
  revenueMinor:['Net sales','minor'],grossRevenueMinor:['Gross sales','minor'],orders:['Paid order count','count'],
  avgOrderMinor:['Average net order value','minor'],cogsMinor:['Recipe COGS','minor'],
  grossProfitMinor:['Gross profit','minor'],netProfitMinor:['Operating profit','minor'],knownProfitMinor:['Profit after recorded costs only','minor'],
  grossMargin:['Gross margin','ratio'],netMarginRatio:['Operating margin','ratio'],
  discountMinor:['Discounts','minor'],refundMinor:['Refunds','minor'],cashVarianceMinor:['Recorded closing cash variance','minor'],
  receiptVariance:['Staff receipt count discrepancy','count'],marketplaceFeesMinor:['Marketplace fees','minor'],
  incompleteReports:['Missing required reports','count']
};
function metric(id,value,source,status){
  const [label,unit]=metricLabels[id];
  return {id,label,value:isQty(value)?value:null,unit,source,status:value==null?'missing':status||'available'};
}
const sources=[
  {id:'profit-loss',label:'Profit & loss / recorded sales',path:'/reports/profit-loss'},
  {id:'orders',label:'Paid and refunded receipts',path:'/reports?type=transactions'},
  {id:'shift-review',label:'Shift cash and submitted staff form',path:'/shift-reconciliation'},
  {id:'stock',label:'Submitted stock count variance snapshots',path:'/stock-control/variance'},
  {id:'purchase',label:'Purchasing list, consumption and open purchases',path:'/stock-control/purchases'},
  {id:'menu',label:'Sale-time item and recipe snapshots',path:'/reports?type=items'},
  {id:'kitchen-failures',label:'Kitchen delivery outbox',path:'/kds-outbox'},
  {id:'print-failures',label:'Print delivery failures',path:'/print/state'}
];
const statusOf=(map,id)=>map.find(m=>m.id===id);
const safeRatio=(n,d)=>n!=null&&d>0?n/d:null;
function shiftFilter(p,alias='s'){
  if(p.empty)return {sql:'0=1',args:[]};
  return p.shiftId?{sql:alias+'.id=?',args:[p.shiftId]}:
    {sql:alias+'.opened_at>=? AND '+alias+'.opened_at<?',args:[p.fromTime,p.toTime]};
}
function selectedShifts(db,t,l,p){
  const a=scopeFor(db,t,l,'shifts','s'),b=shiftFilter(p);
  return db.prepare('SELECT s.id,s.opened_at,s.closed_at,s.opening_cash,s.closing_cash,s.expected_cash,s.variance FROM shifts s WHERE '+a.sql+' AND '+b.sql+' ORDER BY s.opened_at').all(...a.args,...b.args);
}
function orderRows(db,t,l,p){
  const a=scopeFor(db,t,l,'shifts','s'),b=scopeFor(db,t,l,'orders','o'),f=shiftFilter(p);
  return db.prepare("SELECT o.id,o.shift_id,o.subtotal,o.total,o.discount_total,o.payment_method,o.channel_id FROM orders o JOIN shifts s ON s.id=o.shift_id WHERE "+a.sql+' AND '+b.sql+' AND '+f.sql+" AND o.status IN ('paid','refunded')").all(...a.args,...b.args,...f.args);
}
function financial(input,p){
  const {db,tenantId:t,locationId:l,user,settlementReader}=input;
  if(p.empty)return {metrics:Object.keys(metricLabels).filter(id=>!['cashVarianceMinor','receiptVariance','incompleteReports'].includes(id)).map(id=>metric(id,null,'profit-loss')),channels:[],issues:[{code:p.key==='latest-shift'?(p.closedOnly?'no_closed_shift':'no_shift_recorded'):'no_shift_in_period',count:1}],orders:[]};
  const filter=p.shiftId?{shiftId:p.shiftId}:{from:p.fromTime,to:p.toTime,shiftBasis:true};
  // This existing canonical service preserves refunded-item production COGS, actual
  // marketplace fees, personal expenses, and unreconciled operating-cost evidence.
  const pl=buildProfitLoss({db,user,tenantId:t,locationId:l,filter,settlementReader});
  const orders=orderRows(db,t,l,p);
  const shifts=selectedShifts(db,t,l,p);
  // No selected shift is distinct from a verified shift with zero sales.
  if(!shifts.length&&!orders.length)return {
    metrics:Object.keys(metricLabels).filter(id=>!['cashVarianceMinor','receiptVariance','incompleteReports'].includes(id)).map(id=>metric(id,null,'profit-loss')),
    channels:[],issues:[...pl.issues,{code:'no_shift_in_period',count:1}],orders:[]
  };
  const sales=pl.sales, cost=pl.costs, net=sales.net_minor;
  const grossProfit=isMoney(cost.cogs_minor)?net-cost.cogs_minor:null;
  const profit=pl.result.profit_minor;
  const metrics=[
    metric('revenueMinor',net,'profit-loss'),metric('grossRevenueMinor',sales.gross_minor,'profit-loss'),
    metric('orders',orders.length,'orders'),metric('avgOrderMinor',orders.length?Math.round(net/orders.length):null,'profit-loss'),
    metric('cogsMinor',cost.cogs_minor,'profit-loss'),metric('grossProfitMinor',grossProfit,'profit-loss'),
    metric('netProfitMinor',profit,'profit-loss'),metric('knownProfitMinor',pl.result.known_profit_minor,'profit-loss',profit===null?'partial':'available'),metric('grossMargin',safeRatio(grossProfit,net),'profit-loss'),
    metric('netMarginRatio',safeRatio(profit,net),'profit-loss'),metric('discountMinor',sales.discount_minor,'profit-loss'),
    metric('refundMinor',sales.refund_minor,'profit-loss'),metric('marketplaceFeesMinor',cost.marketplace_fee_minor,'profit-loss')
  ];
  return {metrics,channels:sales.channels.map(c=>({id:c.id,label:c.name,revenueMinor:c.net_minor,source:'profit-loss'})),issues:pl.issues,orders,deliveryFeeMinor:sales.delivery_fee_minor,deliveryFeeRefundMinor:sales.delivery_fee_refund_minor,deliveryFeeNetMinor:(sales.delivery_fee_minor||0)-(sales.delivery_fee_refund_minor||0)};
}
function previousPeriod(input,p){
  if(p.empty)return null;
  if(p.shiftId){
    const prev=exactClosed(input.db,input.tenantId,input.locationId,null,p.fromTime);
    if(!prev)return null;
    return {...periodFor({...input,shiftId:prev.id,period:'latest-shift',closedOnly:true}),label:'Previous closed shift'};
  }
  const start=parse(p.fromTime),end=parse(p.toTime),len=end-start;
  return {...periodFor({...input,shiftId:undefined,period:'custom',fromTime:iso(start-len),toTime:p.fromTime}),label:'Previous equal-length period'};
}
function compare(current,previous){
  if(!previous)return [];
  return current.filter(m=>['revenueMinor','orders','avgOrderMinor','grossRevenueMinor','grossProfitMinor','netProfitMinor','grossMargin','netMarginRatio','discountMinor','refundMinor'].includes(m.id))
    .map(m=>{
      const prior=statusOf(previous.metrics,m.id),valid=m.status==='available'&&prior?.status==='available';
      return {id:m.id,label:m.label,currentValue:m.value,previousValue:prior?.value??null,deltaValue:valid?m.value-prior.value:null,
        unit:m.unit,source:m.source,status:valid?'available':'missing'};
    });
}
function refundRows(db,t,l,p){
  const a=scopeFor(db,t,l,'shifts','s'),b=scopeFor(db,t,l,'orders','o'),c=scopeFor(db,t,l,'refunds','r'),f=shiftFilter(p);
  const itemRefunds=db.prepare("SELECT r.order_id,r.item_id,r.quantity,r.amount,r.payment_method,o.channel_id FROM refunds r JOIN orders o ON o.id=r.order_id JOIN shifts s ON s.id=o.shift_id WHERE "+a.sql+' AND '+b.sql+' AND '+c.sql+' AND '+f.sql+" AND o.status IN ('paid','refunded')").all(...a.args,...b.args,...c.args,...f.args);
  return [...itemRefunds,...deliveryLedger(db,t,l).refundRows(a.sql+' AND '+b.sql+' AND '+f.sql,[...a.args,...b.args,...f.args])];
}
function lines(db,t,l,p){
  const a=scopeFor(db,t,l,'shifts','s'),b=scopeFor(db,t,l,'orders','o'),c=scopeFor(db,t,l,'order_items','i'),d=scopeFor(db,t,l,'order_item_cost_snapshots','k'),f=shiftFilter(p);
  return db.prepare("SELECT i.id,i.product_id,i.name,i.price,i.quantity,i.discount_amount,k.complete,k.per_item_cost_minor,k.order_item_id,k.components_json,k.reason,o.created_at sale_created_at FROM order_items i JOIN orders o ON o.id=i.order_id JOIN shifts s ON s.id=o.shift_id LEFT JOIN order_item_cost_snapshots k ON k.order_item_id=i.id AND "+d.sql+" WHERE "+a.sql+' AND '+b.sql+' AND '+c.sql+' AND '+f.sql+" AND o.status IN ('paid','refunded')").all(...d.args,...a.args,...b.args,...c.args,...f.args);
}
function menuFor(rows,refunds,netSales){
  const refundMap=new Map(),returnedQty=new Map();
  for(const r of refunds){refundMap.set(r.item_id,(refundMap.get(r.item_id)||0)+r.amount);returnedQty.set(r.item_id,(returnedQty.get(r.item_id)||0)+r.quantity);}
  const map=new Map();
  for(const row of rows){
    const key=row.product_id||'historical:'+row.name;
    const item=map.get(key)||{id:key,label:row.name,quantity:0,refundedQuantity:0,revenueMinor:0,cogsMinor:0,grossProfitMinor:null,marginRatio:null,wastageMinor:null,status:'available',source:'menu'};
    item.quantity+=row.quantity;item.refundedQuantity+=returnedQty.get(row.id)||0;item.revenueMinor+=row.price*row.quantity-(row.discount_amount||0)-(refundMap.get(row.id)||0);
    if(row.complete===1&&isMoney(row.per_item_cost_minor)&&row.per_item_cost_minor>=0&&item.cogsMinor!==null)
      item.cogsMinor+=row.per_item_cost_minor*row.quantity;
    else{item.cogsMinor=null;item.status='partial';}
    map.set(key,item);
  }
  const all=[...map.values()],balanced=netSales!=null&&all.reduce((n,x)=>n+x.revenueMinor,0)===netSales;
  for(const item of all){
    if(!balanced){item.revenueMinor=null;item.status='partial';}
    if(item.revenueMinor!==null&&item.cogsMinor!==null){
      item.grossProfitMinor=item.revenueMinor-item.cogsMinor;
      item.marginRatio=safeRatio(item.grossProfitMinor,item.revenueMinor);
    }
  }
  return {items:all.sort((a,b)=>b.quantity-a.quantity||String(a.id).localeCompare(String(b.id))),balanced};
}
function isArchived(db,t,l,id){
  return exists(db,'daily_close_archives')&&Boolean(db.prepare('SELECT 1 FROM daily_close_archives WHERE tenant_id=? AND location_id=? AND shift_id=?').get(t,l,id));
}
const missingItem=(id,label,source,reason)=>({id,label,source,reason});
function paymentReview(db,t,l,shifts,orders,refunds,settings){
  const results=[],missing=[];
  for(const shift of shifts){
    if(!shift.closed_at)continue;
    const cash=shift.closing_cash!=null&&shift.expected_cash!=null&&isMoney(shift.variance)?shift.variance:null;
    let receiptVariance=null,revenueVarianceMinor=null,channelDifferences=[];
    const submitted=!isArchived(db,t,l,shift.id)&&db.prepare("SELECT payload_json FROM shift_reconciliations WHERE tenant_id=? AND location_id=? AND shift_id=? AND status='submitted'").get(t,l,shift.id);
    if(submitted){
      let payload;try{payload=JSON.parse(submitted.payload_json);}catch{}
      // Canonical source groups resolve partner before tender; never add both.
      const actualOrders=orders.filter(o=>o.shift_id===shift.id);
      const ids=new Set(actualOrders.map(o=>o.id));
      const actualRefunds=refunds.filter(r=>ids.has(r.order_id));
      let actual,staff;
      if(payload?.sources&&typeof payload.sources==='object'&&!Array.isArray(payload.sources)){
        staff=payload.sources;
        const definitions=definedRevenueSources(db,shift.id),present=new Set(definitions.map(d=>d.id));
        for(const [id,entry] of Object.entries(staff))if(!present.has(id))definitions.push({id,label:entry?.label});
        actual=revenueActuals(definitions,actualOrders,actualRefunds);
      }else if(payload?.methods&&typeof payload.methods==='object'&&!Array.isArray(payload.methods)){
        staff=payload.methods;actual=Object.create(null);
        for(const o of actualOrders){const v=actual[o.payment_method]??={minor:0,count:0};v.minor+=o.total-o.discount_total;v.count++;}
        for(const r of actualRefunds){const v=actual[r.payment_method]??={minor:0,count:0};v.minor-=r.amount;}
      }
      if(staff&&actual&&Object.values(staff).every(v=>isMoney(v?.count)&&v.count>=0&&isMoney(v?.minor))){
        const keys=[...new Set([...Object.keys(staff),...Object.keys(actual)])];
        if(keys.every(key=>Object.hasOwn(staff,key)||!(actual[key]?.count||actual[key]?.minor))){
          channelDifferences=keys.map(key=>({id:key,receiptVariance:(staff[key]?.count??0)-(actual[key]?.count??0),revenueVarianceMinor:(staff[key]?.minor??0)-(actual[key]?.minor??0)}));
          receiptVariance=channelDifferences.reduce((n,x)=>n+Math.abs(x.receiptVariance),0);
          revenueVarianceMinor=channelDifferences.reduce((n,x)=>n+Math.abs(x.revenueVarianceMinor),0);
        }
      }
    }
    if(settings.sales_enabled&&(!submitted||receiptVariance===null))missing.push(missingItem('sales-form:'+shift.id,'Missing or incomplete staff sales form','shift-review','Required submitted receipt and revenue evidence is unavailable.'));
    if(cash===null)missing.push(missingItem('cash:'+shift.id,'Missing closing cash evidence','shift-review','Recorded closing cash or expected amount is absent.'));
    results.push({shiftId:shift.id,cashVarianceMinor:cash,receiptVariance,revenueVarianceMinor,channelDifferences,status:cash!==null||receiptVariance!==null?'available':'missing',source:'shift-review'});
  }
  return {results,missing};
}
function stockFor(db,t,l,shifts,settings){
  const result=[],missing=[];
  const ingredientScope=scopeFor(db,t,l,'food_ingredients','i');
  for(const shift of shifts){
    if(!shift.closed_at)continue;
    const counts=db.prepare("SELECT id,schedule_id FROM stock_counts WHERE tenant_id=? AND location_id=? AND shift_id=? AND status='submitted'").all(t,l,shift.id)
      .filter(c=>c.schedule_id!=null||!isArchived(db,t,l,shift.id));
    if(settings.counts_enabled&&settings.model!=='disabled'&&!counts.length)missing.push(missingItem('stock-form:'+shift.id,'Missing submitted stock count','stock','No active submitted count for closed shift.'));
    for(const count of counts){
      const rows=db.prepare('SELECT e.item_id,e.quantity_base,i.name,i.base_unit,v.calculation_json FROM stock_count_entries e JOIN food_ingredients i ON i.id=e.item_id LEFT JOIN stock_variance_snapshots v ON v.count_id=e.count_id AND v.item_id=e.item_id WHERE e.count_id=? AND '+ingredientScope.sql).all(count.id,...ingredientScope.args);
      for(const row of rows){
        let calc;try{calc=JSON.parse(row.calculation_json);}catch{}
        const valid=calc&&['within_tolerance','outside_tolerance'].includes(calc.status)&&isQty(calc.expected)&&isQty(calc.difference)&&isQty(row.quantity_base)&&Math.abs(row.quantity_base-calc.expected-calc.difference)<1e-6;
        result.push({id:row.item_id,label:row.name,shiftId:shift.id,countId:count.id,unit:row.base_unit,
          expected:valid?calc.expected:null,actual:numberOrNull(row.quantity_base),variance:valid?calc.difference:null,
          status:valid?calc.status:'incomplete',source:'stock'});
        if(!valid)missing.push(missingItem('stock:'+count.id+':'+row.item_id,'Incomplete stock variance: '+row.name,'stock','No complete verified opening, usage and movement snapshot.'));
      }
    }
  }
  return {result,missing};
}
function purchasingFor(db,t,l,p,shift,periodRows,now){
  if(!shift||p.empty)return {rows:[],missing:[missingItem('purchasing','Purchasing evidence unavailable','purchase','No closed shift with recorded stock.') ]};
  // Recommendations describe latest verified closing count and are not orders.
  // Explicitly withhold if snapshot is stale relative to latest actual shift or
  // inventory has changed since count; no guessing forecast/lead time/pack size.
  const sf=scopeFor(db,t,l,'food_ingredients','i');
  const policies=db.prepare("SELECT i.*,p.par_base FROM stock_item_policies p JOIN food_ingredients i ON i.id=p.item_id WHERE p.tenant_id=? AND p.location_id=? AND p.requisition_enabled=1 AND i.active=1 AND "+sf.sql).all(t,l,...sf.args);
  const rows=[],missing=[];
  const latest=exactClosed(db,t,l),stockScope={tenant:t,location:l},activations=readStockAttributionEvents(db,stockScope),projected=projectForStock(periodRows,stockScope);
  for(const item of policies){
    if(procurementSourceHidden(db,stockScope,item.id))continue;
    const counts=!isArchived(db,t,l,shift.id)?db.prepare("SELECT c.submitted_at,e.quantity_base FROM stock_counts c JOIN stock_count_entries e ON e.count_id=c.id WHERE c.tenant_id=? AND c.location_id=? AND c.shift_id=? AND c.status='submitted' AND c.schedule_id IS NULL AND e.item_id=?").all(t,l,shift.id,item.id):[];
    const count=counts.length===1?counts[0]:null;
    const onHand=count&&isQty(count.quantity_base)?count.quantity_base:null;
    let packSize=null;try{packSize=procurementPackForRecommendation(db,stockScope,item);}catch{}
    // Lead time field is not present in today's purchasing schema. A configured
    // par-based suggestion is permitted, but explicitly labeled not a forecast.
    const leadTimeDays=isQty(item.lead_time_days)&&item.lead_time_days>=0?item.lead_time_days:null;
    const unitsVerified=projected.every(row=>{
      try{return JSON.parse(row.components_json).filter(c=>c.ingredient_id===item.id).every(c=>c.stock_unit===item.base_unit);}catch{return false;}
    });
    const usage=periodRows.length&&periodRows.every(x=>x.order_item_id)&&unitsVerified?futureStockConsumption(periodRows,item.id,stockScope,{intervalFrom:p.fromTime,intervalTo:p.toTime,activations}).quantity:null;
    const historicalDays=p.shiftId?null:Math.ceil((parse(p.toTime)-parse(p.fromTime))/day);
    const demandPerDay=usage==null||!historicalDays?null:usage/historicalDays;
    const forecastDemand=leadTimeDays!==null&&demandPerDay!==null&&historicalDays>=7&&parse(p.toTime)<=+now?demandPerDay*leadTimeDays:null;
    const inbound=db.prepare("SELECT COALESCE(SUM(l.purchased_base-l.received_base-l.rejected_base),0) quantity FROM stock_purchase_lines l JOIN stock_purchases p ON p.id=l.purchase_id WHERE p.tenant_id=? AND p.location_id=? AND p.status IN ('purchased','partially_received') AND l.item_id=?").get(t,l,item.id).quantity;
    const moved=count&&db.prepare('SELECT 1 FROM stock_movements WHERE tenant_id=? AND location_id=? AND item_id=? AND created_at>? LIMIT 1').get(t,l,item.id,count.submitted_at);
    const newSales=count&&db.prepare("SELECT 1 FROM orders WHERE created_at>? AND status IN ('paid','refunded') LIMIT 1").get(count.submitted_at);
    const current=count&&latest?.id===shift.id&&!moved&&!newSales&&+now-Date.parse(count.submitted_at)<2*day;
    const target=isQty(item.par_base)&&item.par_base>=0?Math.max(item.par_base,forecastDemand??0):null;
    const suggestion=current&&target!==null&&onHand!==null&&inbound>=0&&packSize? suggestPurchase({onHand,target,inbound,packBase:packSize}):null;
    rows.push({id:item.id,label:item.name,unit:item.base_unit,packSize,onHand,forecastDemand,leadTimeDays,
      historicalUsage:usage,historicalDailyUsage:demandPerDay,openOrderQty:numberOrNull(inbound),recommendedPacks:suggestion?.packs??null,
      status:suggestion?'available':'missing',basis:forecastDemand===null?'configured_par_only':'historical_consumption_lead_time',source:'purchase'});
    if(!suggestion)missing.push(missingItem('purchase:'+item.id,'Purchasing needs review: '+item.name,'purchase','Current count, par, pack or inbound evidence is incomplete.'));
  }
  if(rows.some(r=>r.leadTimeDays===null))missing.push(missingItem('lead-time','Demand forecast needs supplier lead times','purchase','Configured par suggestions are not lead-time forecasts.'));
  return {rows,missing};
}
function operationalFailures(db,t,l,p){
  const failures=[],missing=[],a=scopeFor(db,t,l,'shifts','s'),b=scopeFor(db,t,l,'orders','o'),f=shiftFilter(p);
  const printTables=['print_jobs','native_auto_jobs'].filter(table=>exists(db,table));
  // Printer routing uses a legacy service-local location UUID, deliberately
  // different from the platform location UUID. Its own singleton marker is
  // required in addition to the dedicated platform database scope proof.
  let printLocation=null;
  if(printTables.length){
    const local=exists(db,'print_location')?db.prepare('SELECT id FROM print_location LIMIT 2').all():[];
    if(local.length===1&&typeof local[0].id==='string'&&local[0].id.length>0){
      const loc=local[0].id;
      const ambiguous=printTables.some(table=>{
        const cols=tableColumns(db,table);
        if(!cols.includes('location_id')||db.prepare('SELECT 1 FROM '+table+' WHERE location_id IS NULL OR location_id<>? LIMIT 1').get(loc))return true;
        return cols.includes('tenant_id')&&Boolean(db.prepare('SELECT 1 FROM '+table+' WHERE tenant_id IS NOT NULL AND tenant_id<>? LIMIT 1').get(t));
      });
      if(!ambiguous)printLocation=loc;
    }
    if(!printLocation)missing.push(missingItem('print-scope','Print failure coverage unavailable','print-failures','Printer location ownership could not be verified. No printer records were included.'));
  }
  for(const [table,source,label] of [['kitchen_outbox','kitchen-failures','Kitchen ticket delivery failed'],['print_jobs','print-failures','Print delivery needs review'],['native_auto_jobs','print-failures','Native print needs review']]){
    const columns=tableColumns(db,table),isPrint=table!=='kitchen_outbox';
    if(!columns.includes('id')||!columns.includes('order_id')||!columns.includes('status')||isPrint&&!printLocation)continue;
    // Actual print IDs are local. Only an exact local marker may match; no
    // fallback, no arbitrary alias, no join to unverified order histories.
    const locationFilter=isPrint?'j.location_id=?':'1=1';
    const tenantFilter=columns.includes('tenant_id')?'(j.tenant_id=? OR j.tenant_id IS NULL)':'1=1';
    const args=[...a.args,...b.args,...f.args,...(isPrint?[printLocation]:[]),...(columns.includes('tenant_id')?[t]:[])];
    const rows=db.prepare("SELECT j.id,j.status AS delivery_status FROM "+table+" j JOIN orders o ON o.id=j.order_id JOIN shifts s ON s.id=o.shift_id WHERE "+a.sql+' AND '+b.sql+' AND '+f.sql+' AND '+locationFilter+' AND '+tenantFilter+" AND j.status IN ('failed','uncertain') ORDER BY j.id LIMIT 200").all(...args);
    failures.push(...rows.map(r=>({id:table+':'+r.id,label,status:r.delivery_status,source})));
  }
  return {failures,missing};
}
export function buildIntelligenceSnapshot(input){
  const {db,user,tenantId:t,locationId:l,now=new Date()}=input;
  if(user?.role!=='Owner'||user.tenantId!==t||user.device)fail(403,'Restaurant owner access is required.');
  const settings=scopeProof(db,t,l),p=periodFor(input);
  const current=financial(input,p),previous=previousPeriod(input,p);
  const previousFinancial=previous?financial(input,previous):null;
  // A prior closed shift/range with no paid/refunded receipts is not a useful
  // comparison baseline. Do not imply 0 sales growth or an audited zero.
  const comparisons=compare(current.metrics,previousFinancial?.orders.length?previousFinancial:null);
  const missing=current.issues.map(i=>{
    if(i.code==='no_shift_recorded')return missingItem('finance:'+i.code,'No shifts recorded','profit-loss','This location has no recorded shift. Open or select a shift to see recorded sales.');
    if(i.code==='open_shift')return missingItem('finance:'+i.code,'Shift is still open','profit-loss','Sales and available recipe costs are recorded so far. Final profit and closing checks are not complete until the shift closes.');
    if(i.code==='no_closed_shift')return missingItem('finance:'+i.code,'No closed shift recorded','profit-loss','This location has no closed shift yet. Select a business date to view recorded activity from an open shift.');
    if(i.code==='no_shift_in_period')return missingItem('finance:'+i.code,'No shifts opened in selected dates','profit-loss','This location has no shift opening date within the selected period. Overnight shifts belong to their opening business date. Choose a different date range or an exact shift.');
    return missingItem('finance:'+i.code,i.code.replaceAll('_',' '),'profit-loss','Recorded financial report flags '+i.count+' affected record(s).');
  });
  if(!comparisons.length&&!p.empty)missing.push(missingItem('comparison','Previous comparison unavailable','profit-loss','No paid or refunded receipts were found in the comparable previous closed shift or period.'));
  if(p.empty)return {period:p,currency:'THB',deliveryFeeMinor:null,deliveryFeeRefundMinor:null,metrics:[...current.metrics,metric('cashVarianceMinor',null,'shift-review'),metric('receiptVariance',null,'shift-review'),metric('incompleteReports',null,'shift-review')],comparisons,channels:[],menu:[],stock:[],purchasing:[],paymentVariances:[],incompleteReports:[],failures:[],missing,sources};
  const shifts=selectedShifts(db,t,l,p),refunds=refundRows(db,t,l,p),saleLines=lines(db,t,l,p);
  const revenue=statusOf(current.metrics,'revenueMinor')?.value;
  const menu=menuFor(saleLines,refunds.filter(r=>r.refund_kind!=='delivery_fee'),revenue==null?revenue:revenue-(current.deliveryFeeNetMinor||0));
  if(!menu.balanced)missing.push(missingItem('menu-balance','Menu revenue does not reconcile','menu','Item revenue has been withheld because allocated discounts/refunds do not equal reported sales.'));
  const payment=paymentReview(db,t,l,shifts,current.orders,refunds,settings);
  const stock=stockFor(db,t,l,shifts,settings);
  const selectedLatest=[...shifts].reverse().find(s=>s.closed_at);
  const purchasing=selectedLatest&&settings.requisitions_enabled&&settings.model!=='disabled'?purchasingFor(db,t,l,p,selectedLatest,saleLines,now):{rows:[],missing:[]};
  const delivery=operationalFailures(db,t,l,p);
  missing.push(...payment.missing,...stock.missing,...purchasing.missing,...delivery.missing);
  const vals=(key)=>payment.results.length&&payment.results.every(r=>r[key]!==null)?payment.results.reduce((sum,r)=>sum+Math.abs(r[key]),0):null;
  const metrics=[...current.metrics,metric('cashVarianceMinor',vals('cashVarianceMinor'),'shift-review'),metric('receiptVariance',vals('receiptVariance'),'shift-review'),
    metric('incompleteReports',shifts.some(s=>s.closed_at)?payment.missing.filter(x=>x.id.startsWith('sales-form:')).length+stock.missing.filter(x=>x.id.startsWith('stock-form:')).length:null,'shift-review')];
  return {period:p,currency:'THB',deliveryFeeMinor:current.deliveryFeeMinor??null,deliveryFeeRefundMinor:current.deliveryFeeRefundMinor??null,metrics,comparisons,channels:current.channels,menu:menu.items,stock:stock.result,purchasing:purchasing.rows,
    paymentVariances:payment.results,incompleteReports:missing.filter(x=>x.id.startsWith('sales-form:')||x.id.startsWith('stock-form:')),failures:delivery.failures,missing,sources};
}
