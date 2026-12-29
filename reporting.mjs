import {createReviewedStockProjector} from './manual-stock-link-review.mjs';
import { createGrabSettlementReader } from "./grab-settlement-source.mjs";
import { randomUUID } from 'node:crypto';
import {deliveryLedger} from './delivery-fee-reporting.mjs';
import { buildProfitLoss } from './profit-loss.mjs';
import {verifyBusinessReportScope} from './business-report-scope.mjs';
import {shiftReportAccess,projectShiftSummary,reconcileProjectedBalance} from './shift-report-privacy.mjs';

let settlementReader;
const TZ_OFFSET = 7 * 60 * 60 * 1000; // Asia/Bangkok has no daylight-saving time.
const isLocalDateTime=s=>/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(s||''))&&Number.isFinite(Date.parse(s+'+07:00'))&&new Date(Date.parse(s+'+07:00')+TZ_OFFSET).toISOString().slice(0,16)===s;
const isDay = s => { if(!/^\d{4}-\d{2}-\d{2}$/.test(String(s||'')))return false;const [y,m,d]=s.split('-').map(Number);return new Date(Date.UTC(y,m-1,d)).toISOString().slice(0,10)===s; };
const ymd = d => new Date(d.getTime() + TZ_OFFSET).toISOString().slice(0, 10);
const asUtc = (date, end = false) => new Date(Date.parse(date + (end ? 'T00:00:00+07:00' : 'T00:00:00+07:00'))).toISOString();

export function migrateReporting(db) {
  const cols = t => db.prepare(`PRAGMA table_info(${t})`).all().map(x => x.name);
  if (!cols('orders').includes('discount_total')) db.exec('ALTER TABLE orders ADD COLUMN discount_total INTEGER NOT NULL DEFAULT 0 CHECK(discount_total>=0)');
  if (!cols('refunds').includes('payment_method')) db.exec('ALTER TABLE refunds ADD COLUMN payment_method TEXT');
  if (!cols('order_items').includes('category')) db.exec('ALTER TABLE order_items ADD COLUMN category TEXT');
  if (!cols('order_items').includes('discount_amount')) db.exec('ALTER TABLE order_items ADD COLUMN discount_amount INTEGER NOT NULL DEFAULT 0 CHECK(discount_amount>=0)');
  db.exec(`
    CREATE TABLE IF NOT EXISTS discounts(
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      amount INTEGER NOT NULL CHECK(amount>0), reason TEXT NOT NULL,
      created_at TEXT NOT NULL, staff_id TEXT NOT NULL REFERENCES users(id),
      approved_by TEXT NOT NULL REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_orders_shift_time ON orders(shift_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds(order_id);
    CREATE INDEX IF NOT EXISTS idx_refunds_item ON refunds(item_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_discounts_order ON discounts(order_id);
  `);
  const usersSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get()?.sql || '';
  if (!usersSql.includes("'Owner'")) {
    db.exec('PRAGMA foreign_keys=OFF');
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE users_reporting_new(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,role TEXT NOT NULL CHECK(role IN ('Cashier','Manager','Owner')),salt TEXT NOT NULL,password_hash TEXT NOT NULL,active INTEGER DEFAULT 1)`);
      db.exec('INSERT INTO users_reporting_new SELECT id,username,role,salt,password_hash,active FROM users');
      db.exec('DROP TABLE users');
      db.exec('ALTER TABLE users_reporting_new RENAME TO users');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    db.exec('PRAGMA foreign_keys=ON');
  }
}

function bounds(params, db) {
  if (params.get('shiftId')) return { shiftId: params.get('shiftId') };
  const period = params.get('period') || 'today';
  if (period === 'latest-shift') {
    const shift = db.prepare('SELECT id FROM shifts ORDER BY (closed_at IS NULL) DESC,opened_at DESC,id DESC LIMIT 1').get();
    return shift ? { shiftId:shift.id } : { from:'1970-01-01T00:00:00.000Z',to:'1970-01-01T00:00:00.000Z',shiftBasis:true };
  }

  const today = ymd(new Date());
  let from, to;
  if (period === 'custom') {
    const start=params.get('fromTime'),end=params.get('toTime');
    if(start||end){if(!isLocalDateTime(start)||!isLocalDateTime(end)||start>=end)throw Object.assign(new Error('Choose a valid start and end date and time.'),{status:400});return {from:new Date(start+'+07:00').toISOString(),to:new Date(end+'+07:00').toISOString(),shiftBasis:params.get('basis')==='shift'};}
    from = params.get('from'); to = params.get('to');
    if (!isDay(from) || !isDay(to) || from > to) throw Object.assign(new Error('Choose a valid date range.'), {status:400});
  } else if (period === 'yesterday') {
    const d = new Date(Date.parse(today + 'T00:00:00Z') - 86400000); from = to = d.toISOString().slice(0,10);
  } else if (period === '7d') {
    from = new Date(Date.parse(today + 'T00:00:00Z') - 6*86400000).toISOString().slice(0,10); to = today;
  } else if (period === 'month') { from = today.slice(0,7)+'-01'; to = today; }
  else if (period === 'lastMonth') {
    const d = new Date(Date.parse(today.slice(0,7)+'-01T00:00:00Z') - 86400000);
    from = d.toISOString().slice(0,7)+'-01'; to = d.toISOString().slice(0,10);
  } else if (period === 'today') from = to = today;
  else throw Object.assign(new Error('Choose a supported reporting period.'), {status:400});
  return {from:asUtc(from), to:asUtc(new Date(Date.parse(to+'T00:00:00Z')+86400000).toISOString().slice(0,10)),shiftBasis:params.get('basis')==='shift'};
}
const whereOrders = r => r.shiftId ? {sql:'o.shift_id=?',args:[r.shiftId]} : r.shiftBasis ? {sql:'o.shift_id IN (SELECT id FROM shifts WHERE opened_at>=? AND opened_at<?)',args:[r.from,r.to]} : {sql:'o.created_at>=? AND o.created_at<?',args:[r.from,r.to]};
const rows = (db, sql, args) => db.prepare(sql).all(...args);
const cents = n => Number(n || 0);
// Source identity stays distinct from the display subtotal. A single linked ID
// plus the exact same saved unlinked name/unit can be subtotalled for reading,
// but never treated as a stock mapping. Multiple linked IDs stay separate.
const reportSourceKey=(id,name,unit,reviewedSource)=>JSON.stringify(id?(reviewedSource?['reviewed',id,unit,reviewedSource]:['id',id,unit]):['unlinked',name,unit]);
function ingredientUsageRows(sourceMap){
 const groups=new Map();
 for(const [key,source] of sourceMap){
  const group=JSON.stringify([source.name,source.unit]);const list=groups.get(group)||[];list.push({key,source});groups.set(group,list);
 }
 const result=[];
 function row(entries,distinct=false){
  const first=entries[0].source,linked=entries.filter(e=>e.source.ingredient_id),unlinked=entries.filter(e=>!e.source.ingredient_id);
  const lineQty=new Map();for(const {source} of entries)for(const [lineId,qty] of source.lines)lineQty.set(lineId,qty);
  const linkedQuantity=linked.reduce((n,e)=>n+e.source.quantity_used,0),unlinkedQuantity=unlinked.reduce((n,e)=>n+e.source.quantity_used,0);
  const linkedIds=new Set(linked.map(e=>e.source.ingredient_id)),reviewedQuantity=entries.reduce((n,e)=>n+(e.source.reviewed?e.source.quantity_used:0),0),hasReviewed=entries.some(e=>e.source.reviewed);
  const source_rows=entries.map(({source})=>({ingredient_id:source.ingredient_id,name:source.name,unit:source.unit,quantity_used:source.quantity_used,items_count:[...source.lines.values()].reduce((n,v)=>n+v,0),...(source.reviewed?{original_ingredient_id:null,original_name:source.reviewedSource,review_event_ids:[...source.reviewEvents].slice(0,20),review_event_count:source.reviewEvents.size}: {})}));
  result.push({id:'ingredient-usage:'+JSON.stringify(entries.map(e=>e.key).sort()),ingredient_id:linkedIds.size===1&&!unlinked.length?linked[0].source.ingredient_id:null,
   name:first.name,unit:first.unit,quantity_used:linkedQuantity+unlinkedQuantity,items_count:[...lineQty.values()].reduce((n,v)=>n+v,0),
   identity_status:linked.length&&unlinked.length?'mixed':linked.length?(distinct?'linked_distinct':hasReviewed?'reviewed':'linked'):'unlinked',
   linked_quantity_used:linkedQuantity,unlinked_quantity_used:unlinkedQuantity,...(hasReviewed?{reviewed_quantity_used:reviewedQuantity}:{}),source_rows});
 }
 for(const entries of groups.values()){
  if(new Set(entries.filter(e=>e.source.ingredient_id).map(e=>e.source.ingredient_id)).size>1){
   const identities=new Map();for(const e of entries){const id=e.source.ingredient_id??null,list=identities.get(id)||[];list.push(e);identities.set(id,list);}
   for(const group of identities.values())row(group,true);
  }else row(entries);
 }
 return result.sort((a,b)=>a.name.localeCompare(b.name)||a.unit.localeCompare(b.unit)||a.id.localeCompare(b.id));
}
const headers = (res, status, data) => { res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}); res.end(JSON.stringify(data)); };
function csv(res, filename, data) {
  const esc = x => '"' + String(x ?? '').replaceAll('"','""') + '"';
  const body = [data.columns.map(esc).join(','), ...data.rows.map(r=>data.columns.map(k=>esc(r[k])).join(','))].join('\r\n');
  res.writeHead(200, {'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="${filename}"`,'Cache-Control':'no-store'});
  res.end('\uFEFF'+body);
}
// Build the aggregate here so users with the sales grant do not need receipt/refund detail.
function overviewActivity(filter, shifts, orders, refunds) {
  const hour = 3600000, day = 24 * hour;
  let start = Date.parse(filter.from), end = Date.parse(filter.to);
  if (filter.shiftId || filter.shiftBasis) {
    if (shifts.length) {
      start = Math.min(...shifts.map(s => Date.parse(s.opened_at)));
      end = Math.max(...shifts.map(s => s.closed_at ? Date.parse(s.closed_at) : Date.now()));
    }
  }
  const events = [...orders.map(o => [Date.parse(o.created_at), cents(o.subtotal)+cents(o.delivery_fee_minor)-cents(o.discount_total)]),
    ...refunds.map(r => [Date.parse(r.created_at), -cents(r.amount)])];
  for (const [time] of events) {
    if (!Number.isFinite(time)) continue;
    start = Number.isFinite(start) ? Math.min(start,time) : time;
    end = Number.isFinite(end) ? Math.max(end,time+1) : time+1;
  }
  const hourly = Boolean(filter.shiftId) || end-start <= 48*hour;
  const interval = hourly ? hour : day;
  const bucket = time => Math.floor((time+TZ_OFFSET)/interval)*interval-TZ_OFFSET;
  const values = new Map();
  if (Number.isFinite(start) && Number.isFinite(end)) {
    const first=bucket(start);
    if ((end-first)/interval <= 400) for(let t=first;t<end;t+=interval) values.set(t,0);
  }
  for(const [time,value] of events) if(Number.isFinite(time)) {
    const key=bucket(time);
    values.set(key,(values.get(key)||0)+value);
  }
  return {granularity:hourly?'hour':'day',has_activity:events.length>0,
    buckets:[...values].sort(([a],[b])=>a-b).map(([time,value])=>({start_at:new Date(time).toISOString(),value}))};
}

function overviewTenders(db, orders, refunds) {
  const grabIds = new Set(db.prepare("SELECT id,name FROM sales_channels WHERE kind='partner'").all()
    .filter(c=>/\bgrab(?:[\s-]*food)?\b/i.test(c.name)).map(c=>c.id));
  const grab = grabIds.size ? {net:0} : null;
  const totals = {grab, cash:{net:0}, qr:{net:0}};
  const apply = (method,channel,amount) => {
    if (method==='Cash') totals.cash.net+=amount;
    if (method==='QR') totals.qr.net+=amount;
    if (grab && grabIds.has(channel)) grab.net+=amount;
  };
  for(const o of orders) apply(o.payment_method,o.channel_id,cents(o.subtotal)+cents(o.delivery_fee_minor)-cents(o.discount_total));
  for(const r of refunds) apply(r.payment_method,r.sale_channel_id,-cents(r.amount));
  return totals;
}

const reports = new Set(['overview','items','modifiers','ingredients','transactions','discounts','refunds','payments','shifts','channels']);
const reportPermission = new Map([['overview','reporting.sales'],['channels','reporting.sales'],['items','reporting.items'],['modifiers','reporting.items'],['ingredients','reporting.items'],['transactions','reporting.transactions'],['discounts','reporting.discounts'],['refunds','reporting.refunds'],['payments','reporting.payments'],['shifts','reporting.shifts']]);

export function handleReporting(url, method, res, db, user) {
  const p = url.pathname.replace(/^\/(?:v5|v5-test)\/api(?=\/|$)/,'');
  if (!p.startsWith('/reports')) return false;
  if (method !== 'GET') { headers(res,405,{message:'This report is read-only.'}); return true; }
  if (p === '/reports/profit-loss') {
    if (user.role !== 'Owner') { headers(res,403,{message:'Profit and loss is owner-only.'}); return true; }
    try {
      const filter=!url.searchParams.has('shiftId')&&url.searchParams.get('period')==='latest-shift'?{latest:true}:bounds(url.searchParams,db);
      headers(res,200,buildProfitLoss({db,user,tenantId:process.env.PLATFORM_TENANT_ID,locationId:process.env.PLATFORM_LOCATION_ID,filter,settlementReader:settlementReader??=createGrabSettlementReader({dir:process.env.V5_DATA_DIR||'/var/lib/customli-v5',scope:{tenantId:process.env.PLATFORM_TENANT_ID,locationId:process.env.PLATFORM_LOCATION_ID,currency:'THB'}})}));
    } catch (e) {
      headers(res,e.status||500,{message:e.status?e.message:'Unable to calculate profit and loss.'});
    }
    return true;
  }
  const type=url.searchParams.get('type')||'overview';
  if (!reports.has(type)) { headers(res,400,{message:'Choose a report type.'}); return true; }
  if (type==='shifts'&&(!['Owner','Manager'].includes(user.role)||user.device||user.role==='Manager'&&(!(user.permissions instanceof Set)||!user.permissions.has('applications.dashboard')))) { headers(res,403,{message:'Shift reports require management access.'}); return true; }
  if (user.role !== 'Owner' && !(user.permissions instanceof Set && user.permissions.has(reportPermission.get(type)))) { headers(res,403,{message:'You do not have permission to view this report.'}); return true; }
  if (p.endsWith('/export') && user.role !== 'Owner' && !user.permissions.has('reporting.export')) { headers(res,403,{message:'You do not have permission to export reports.'}); return true; }
  // Shift reports are a separate permission/data boundary. Do not run the
  // general receipt report and then send unrestricted shift rows or CSV.
  if(type==='shifts'){
    try{
      const scope=verifyBusinessReportScope({db,user,tenantId:process.env.PLATFORM_TENANT_ID,locationId:process.env.PLATFORM_LOCATION_ID});
      const access=shiftReportAccess(user),filter=bounds(url.searchParams,db),args=filter.shiftId?[filter.shiftId]:[filter.from,filter.to];
      const where=filter.shiftId?'s.id=?':'s.opened_at>=? AND s.opened_at<?';
      let selected;
      const count="(SELECT COUNT(*) FROM orders o WHERE o.shift_id=s.id AND o.status IN ('paid','refunded')) AS order_count";
      if(access.financial){
        const ledger=deliveryLedger(db,scope.tenantId,scope.locationId);
        selected=rows(db,`SELECT s.*, ${count}, (SELECT COALESCE(SUM(o.total-o.discount_total),0) FROM orders o WHERE o.shift_id=s.id AND o.status IN ('paid','refunded') AND o.payment_method='Cash') AS cash_sales,(SELECT COALESCE(SUM(o.total-o.discount_total),0) FROM orders o WHERE o.shift_id=s.id AND o.status IN ('paid','refunded') AND o.payment_method='QR') AS qr_sales,(SELECT COALESCE(SUM(r.amount),0) FROM (${ledger.refundSource}) r WHERE r.payment_method='Cash' AND r.order_id IN (SELECT id FROM orders WHERE shift_id=s.id AND status IN ('paid','refunded'))) AS cash_refunds,(SELECT COALESCE(SUM(r.amount),0) FROM (${ledger.refundSource}) r WHERE r.payment_method='QR' AND r.order_id IN (SELECT id FROM orders WHERE shift_id=s.id AND status IN ('paid','refunded'))) AS qr_refunds,(SELECT COALESCE(SUM(amount),0) FROM shift_cash_movements m WHERE m.shift_id=s.id AND direction='in') AS money_in,(SELECT COALESCE(SUM(amount),0) FROM shift_cash_movements m WHERE m.shift_id=s.id AND direction='out') AS money_out,(SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END),0) FROM shift_cash_movements m WHERE m.shift_id=s.id) AS net_movements FROM shifts s WHERE ${where} ORDER BY s.opened_at DESC,s.id DESC`,args).map(s=>{
          const expected=Number(s.opening_cash)+Number(s.cash_sales)-Number(s.cash_refunds)+Number(s.net_movements),variance=s.closing_cash===null?null:Number(s.closing_cash)-expected;
          return projectShiftSummary(reconcileProjectedBalance({...s,expected_cash:expected,variance,status:s.closed_at==null?'open':variance===0?'balanced':'difference'},s),access);
        });
      }else selected=rows(db,'SELECT s.id,s.opened_at,s.closed_at,'+count+' FROM shifts s WHERE '+where+' ORDER BY s.opened_at DESC,s.id DESC',args).map(s=>projectShiftSummary(s,access));
      if(p.endsWith('/export')){
        const columns=['id','opened_at','closed_at','order_count',...(access.financial?['opening_cash','money_in','money_out','net_movements','expected_cash','closing_cash','variance','balance_status']:[]),...(access.financial&&access.sales?['cash_sales','qr_sales']:[]),...(access.financial&&access.refunds?['cash_refunds','qr_refunds']:[])];
        const moneyColumns=new Set(['opening_cash','money_in','money_out','net_movements','expected_cash','closing_cash','variance','cash_sales','qr_sales','cash_refunds','qr_refunds']);
        // Legacy CSV column names are retained for existing consumers. Every
        // authorized monetary column is major currency units; JSON remains minor.
        // Missing/restricted or invalid currency values stay blank, never 0 or NaN.
        csv(res,'v5-shifts.csv',{columns,rows:selected.map(s=>Object.fromEntries(columns.map(k=>[k,moneyColumns.has(k)?(Number.isSafeInteger(s[k])?s[k]/100:null):s[k]])))});
      }else headers(res,200,{filter,scope:{tenantId:scope.tenantId,locationId:scope.locationId},permissions:access.permissions,data:selected});
    }catch(e){headers(res,e.status||500,{message:e.status?e.message:'Shift reports could not be loaded.'});}
    return true;
  }
  try {
    const filter=bounds(url.searchParams, db), w=whereOrders(filter), args=w.args;
    const ledger=deliveryLedger(db);
    const completed = `(${w.sql}) AND o.status IN ('paid','refunded')`;
    const orders = rows(db,`SELECT o.*,${ledger.fee('o')} AS delivery_fee_minor,s.opened_at AS shift_opened_at FROM orders o LEFT JOIN shifts s ON s.id=o.shift_id WHERE ${completed} ORDER BY o.created_at DESC`,args);
    const adjustmentWhere=filter.shiftId?{sql:'o.shift_id=?',args:[filter.shiftId]}:filter.shiftBasis?{sql:'o.shift_id IN (SELECT id FROM shifts WHERE opened_at>=? AND opened_at<?)',args:[filter.from,filter.to]}:{sql:'r.created_at>=? AND r.created_at<?',args:[filter.from,filter.to]};
    const refunds = rows(db,`SELECT r.*,o.receipt_number,o.created_at AS sale_at,o.payment_method AS sale_method,o.channel_id AS sale_channel_id,oi.name AS product_name,u.username AS approver FROM refunds r JOIN orders o ON o.id=r.order_id JOIN order_items oi ON oi.id=r.item_id LEFT JOIN users u ON u.username=r.approved_by WHERE ${adjustmentWhere.sql} ORDER BY r.created_at DESC`,adjustmentWhere.args);
    refunds.push(...ledger.refundRows(adjustmentWhere.sql,adjustmentWhere.args));
    refunds.sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));
    const discountWhere=filter.shiftId?{sql:'o.shift_id=?',args:[filter.shiftId]}:filter.shiftBasis?{sql:'o.shift_id IN (SELECT id FROM shifts WHERE opened_at>=? AND opened_at<?)',args:[filter.from,filter.to]}:{sql:'d.created_at>=? AND d.created_at<?',args:[filter.from,filter.to]};
    const discounts = rows(db,`SELECT d.*,o.receipt_number,st.username AS staff,ap.username AS approver,GROUP_CONCAT(DISTINCT oi.name) AS related_products FROM discounts d JOIN orders o ON o.id=d.order_id LEFT JOIN order_items oi ON oi.order_id=o.id LEFT JOIN users st ON st.id=d.staff_id LEFT JOIN users ap ON ap.id=d.approved_by WHERE ${discountWhere.sql} GROUP BY d.id ORDER BY d.created_at DESC`,discountWhere.args);
    const gross=orders.reduce((s,o)=>s+cents(o.subtotal)+cents(o.delivery_fee_minor),0), discount=orders.reduce((s,o)=>s+cents(o.discount_total),0), refund=refunds.reduce((s,r)=>s+cents(r.amount),0), net=gross-discount-refund;
    if(type==='modifiers'){
      const available=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='order_item_modifiers'").get();
      const choices=available?rows(db,`
        WITH selected AS (
          SELECT oi.id,oi.quantity,MIN(oi.quantity,COALESCE((SELECT SUM(r.quantity) FROM refunds r WHERE r.item_id=oi.id),0)) AS refunded
          FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE ${completed}
        )
        SELECT m.option_id,m.group_id,m.group_name,m.option_name,
          SUM(m.quantity*s.quantity) AS gross_quantity,
          SUM(m.quantity*s.refunded) AS refunded_quantity,
          SUM(m.quantity*(s.quantity-s.refunded)) AS net_quantity,
          SUM(m.quantity*(s.quantity-s.refunded)*m.price_minor) AS listed_value_minor
        FROM selected s JOIN order_item_modifiers m ON m.order_item_id=s.id
        GROUP BY m.option_id,m.group_id,m.group_name,m.option_name
        ORDER BY net_quantity DESC,m.group_name,m.option_name`,args).map(row=>({
          ...row,kind:/^(?:no(?:\s|$)|x\s+no\s+)/i.test(row.option_name.trim())?'Removal':'Option'
        })):[];
      if(p.endsWith('/export')){
        csv(res,'v5-modifiers.csv',{
          columns:['group_name','option_name','kind','gross_quantity','refunded_quantity','net_quantity','listed_add_on_value_before_discounts'],
          rows:choices.map(row=>({...row,listed_add_on_value_before_discounts:row.listed_value_minor/100}))
        });
      }else headers(res,200,{filter,data:{available,choices}});
      return true;
    }
    const itemRows=rows(db,`SELECT oi.product_id,oi.name,COALESCE(oi.category,'Category unavailable') AS category, SUM(oi.quantity) AS gross_quantity, SUM(oi.price*oi.quantity) AS gross_revenue, COALESCE(SUM(oi.discount_amount),0) AS discount_allocated, COALESCE(SUM((SELECT SUM(r.quantity) FROM refunds r WHERE r.item_id=oi.id)),0) AS refunded_quantity, COALESCE(SUM((SELECT SUM(r.amount) FROM refunds r WHERE r.item_id=oi.id)),0) AS refunded_value FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE ${completed} GROUP BY oi.product_id,oi.name,category ORDER BY gross_revenue DESC`,args).map(i=>({...i,net_quantity:i.gross_quantity-i.refunded_quantity,discount_allocated:Number(i.discount_allocated||0),net_revenue:i.gross_revenue-Number(i.discount_allocated||0)-i.refunded_value}));
    // Older databases can still run sales reports before the cost snapshot migration is present.
    const hasCostSnapshots=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='order_item_cost_snapshots'").get();
    const costColumns=hasCostSnapshots?'c.per_item_cost_minor,c.complete,c.components_json':"NULL AS per_item_cost_minor,0 AS complete,'[]' AS components_json";
    const costJoin=hasCostSnapshots?'LEFT JOIN order_item_cost_snapshots c ON c.order_item_id=oi.id':'';
    const saleLines=rows(db,`SELECT oi.id,oi.product_id,oi.name,COALESCE(oi.category,'Category unavailable') AS category,oi.quantity,COALESCE((SELECT SUM(r.quantity) FROM refunds r WHERE r.item_id=oi.id),0) AS refunded_quantity,${costColumns} FROM order_items oi JOIN orders o ON o.id=oi.order_id ${costJoin} WHERE ${completed} ORDER BY o.created_at,oi.id`,args);
    const costByItem=new Map(),ingredientMap=new Map();
    let uncostedLines=0,stockIncompleteLines=0,quantityIncompleteLines=0,unlinkedLines=0,snapshotIncompleteLines=0,refundedUnits=0,reviewedLines=0;
    const projector=type==='ingredients'?createReviewedStockProjector(db):null;
    for(const line of saleLines){
      const key=[line.product_id||'',line.name,line.category].join('|'),item=costByItem.get(key)||{known_cogs_minor:0,cogs_complete:true};
      const netQty=Math.max(0,Number(line.quantity||0)-Number(line.refunded_quantity||0));
      if(!line.complete||line.per_item_cost_minor===null){item.cogs_complete=false;uncostedLines++;}
      else item.known_cogs_minor+=Number(line.per_item_cost_minor)*netQty;
      costByItem.set(key,item);
      // A financial refund does not put cooked food back in stock. Report the
      // recipe-based quantity for the original sale; measured returns are stock movements.
      const soldQty=Number(line.quantity||0);
      refundedUnits+=soldQty-netQty;
      let components=[];
      try{if(projector){const projected=projector(line.id,line.components_json||'[]');components=projected.components;if(projected.reviewed.length)reviewedLines++;}
       else {components=JSON.parse(line.components_json||'[]');if(!Array.isArray(components))components=[];}}catch{components=[];}
      const perLine=new Map();let physicalLines=0,quantityIncomplete=false,unlinked=false;
      const snapshotIncomplete=!line.complete;
      for(const c of components){
        if(!c||typeof c!=='object'){quantityIncomplete=true;continue;}
        if(c.line_type==='packaging')continue;
        physicalLines++;
        const name=String(c.name||'').trim(),amount=c.stock_base_per_item,unit=c.stock_unit;
        // stock_base_per_item is already a base amount. Never guess a conversion
        // from a display unit or combine a unitless amount with a valid estimate.
        if(!name||!['g','ml','each'].includes(unit)||!Number.isFinite(amount)||amount<0&&c.line_type!=='modifier'){quantityIncomplete=true;continue;}
        const ingredient_id=typeof c.ingredient_id==='string'&&c.ingredient_id.trim()?c.ingredient_id:null;
        if(!ingredient_id)unlinked=true;
        const reviewed=typeof c.stock_review_event_id==='string',reviewedSource=reviewed?String(c.source_name||name):null;
        const key=reportSourceKey(ingredient_id,name,unit,reviewedSource),entry=perLine.get(key)||{ingredient_id,name,unit,quantity_used:0,reviewed,reviewedSource,reviewEvents:new Set()};
        if(reviewed)entry.reviewEvents.add(c.stock_review_event_id);
        entry.name=name;entry.quantity_used+=amount;perLine.set(key,entry);
      }
      for(const [key,component] of perLine){
        // A deduction cannot offset a different stock ID, even if names match.
        if(component.quantity_used < -1e-6){quantityIncomplete=true;continue;}
        const entry=ingredientMap.get(key)||{...component,quantity_used:0,lines:new Map(),reviewEvents:new Set()};
        for(const id of component.reviewEvents)entry.reviewEvents.add(id);
        entry.name=component.name;entry.quantity_used+=Math.max(0,component.quantity_used)*soldQty;entry.lines.set(line.id,soldQty);ingredientMap.set(key,entry);
      }
      quantityIncomplete=quantityIncomplete||!physicalLines;
      if(quantityIncomplete)quantityIncompleteLines++;
      if(unlinked)unlinkedLines++;
      if(snapshotIncomplete)snapshotIncompleteLines++;
      if(quantityIncomplete||unlinked||snapshotIncomplete)stockIncompleteLines++;
    }
    for(const item of itemRows){const c=costByItem.get([item.product_id||'',item.name,item.category].join('|'))||{known_cogs_minor:0,cogs_complete:false};item.known_cogs_minor=c.known_cogs_minor;item.cogs_complete=c.cogs_complete;item.cogs_minor=c.cogs_complete?c.known_cogs_minor:null;}
    const ingredientRows=ingredientUsageRows(ingredientMap);
    const costSummary={costed_lines:saleLines.length-uncostedLines,uncosted_lines:uncostedLines,cogs_complete:uncostedLines===0,known_cogs_minor:itemRows.reduce((n,i)=>n+i.known_cogs_minor,0),cogs_minor:uncostedLines===0?itemRows.reduce((n,i)=>n+i.known_cogs_minor,0):null};
    const channelSummary=Object.values(orders.reduce((map,o)=>{const id=o.channel_id||'in-store';const row=map[id]||(map[id]={channel_id:id,orders:0,gross_sales:0,delivery_fee_minor:0,delivery_fee_refund_minor:0,discounts:0,refunds:0,net_sales:0});row.orders++;row.delivery_fee_minor+=cents(o.delivery_fee_minor);row.gross_sales+=cents(o.subtotal)+cents(o.delivery_fee_minor);row.discounts+=cents(o.discount_total);row.net_sales+=cents(o.subtotal)+cents(o.delivery_fee_minor)-cents(o.discount_total);return map},{}));
    for(const r of refunds){const id=r.sale_channel_id||'in-store';let row=channelSummary.find(x=>x.channel_id===id);if(!row&&r.refund_kind==='delivery_fee'){row={channel_id:id,orders:0,gross_sales:0,discounts:0,refunds:0,net_sales:0};channelSummary.push(row)}if(row){row.refunds+=cents(r.amount);if(r.refund_kind==='delivery_fee')row.delivery_fee_refund_minor=(row.delivery_fee_refund_minor||0)+cents(r.amount);row.net_sales-=cents(r.amount)}}
    for(const row of channelSummary)row.name=db.prepare('SELECT name FROM sales_channels WHERE id=?').get(row.channel_id)?.name||row.channel_id;
    const paymentTotals={Cash:{count:0,total:0},QR:{count:0,total:0}};
    const paymentKey=o=>o.payment_method==='Partner'?(db.prepare('SELECT name FROM sales_channels WHERE id=?').get(o.channel_id)?.name||o.channel_id||'Delivery partner'):o.payment_method||'Other';
    for(const o of orders){const key=paymentKey(o),v=paymentTotals[key]||(paymentTotals[key]={count:0,total:0});v.count++;v.total+=cents(o.total)-cents(o.discount_total)}
    for(const r of refunds){const key=r.payment_method||'Other';const v=paymentTotals[key]||(paymentTotals[key]={count:0,total:0});v.refunds=(v.refunds||0)+cents(r.amount)}
    const partnerTotal=Object.entries(paymentTotals).filter(([k])=>k!=='Cash'&&k!=='QR').reduce((n,[,v])=>n+v.total,0);
    const shiftRows=rows(db,`SELECT s.*, (SELECT COALESCE(SUM(o.total-o.discount_total),0) FROM orders o WHERE o.shift_id=s.id AND o.status IN ('paid','refunded') AND o.payment_method='Cash') AS cash_sales,(SELECT COALESCE(SUM(o.total-o.discount_total),0) FROM orders o WHERE o.shift_id=s.id AND o.status IN ('paid','refunded') AND o.payment_method='QR') AS qr_sales,(SELECT COALESCE(SUM(r.amount),0) FROM (${ledger.refundSource}) r WHERE r.payment_method='Cash' AND r.order_id IN (SELECT id FROM orders WHERE shift_id=s.id)) AS cash_refunds,(SELECT COALESCE(SUM(r.amount),0) FROM (${ledger.refundSource}) r WHERE r.payment_method='QR' AND r.order_id IN (SELECT id FROM orders WHERE shift_id=s.id)) AS qr_refunds,(SELECT COALESCE(SUM(amount),0) FROM shift_cash_movements m WHERE m.shift_id=s.id AND direction='in') AS money_in,(SELECT COALESCE(SUM(amount),0) FROM shift_cash_movements m WHERE m.shift_id=s.id AND direction='out') AS money_out,(SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END),0) FROM shift_cash_movements m WHERE m.shift_id=s.id) AS net_movements FROM shifts s WHERE ${filter.shiftId?'s.id=?':'s.opened_at>=? AND s.opened_at<?'} ORDER BY s.opened_at DESC`,filter.shiftId?[filter.shiftId]:args).map(s=>({...s,expected_cash:Number(s.opening_cash)+Number(s.cash_sales)-Number(s.cash_refunds)+Number(s.net_movements),variance:s.closing_cash===null?null:Number(s.closing_cash)-(Number(s.opening_cash)+Number(s.cash_sales)-Number(s.cash_refunds)+Number(s.net_movements))}));
    if(p.endsWith('/export')) {
      const map={channels:{columns:['name','orders','gross_sales','delivery_fee','delivery_fee_refunds','discounts','refunds','net_sales'],rows:channelSummary.map(c=>({...c,gross_sales:c.gross_sales/100,delivery_fee:(c.delivery_fee_minor||0)/100,delivery_fee_refunds:(c.delivery_fee_refund_minor||0)/100,discounts:c.discounts/100,refunds:c.refunds/100,net_sales:c.net_sales/100}))},transactions:{columns:['receipt_number','created_at','shift_id','channel_id','partner_reference','partner_item_discount','partner_order_discount','status','payment_method','subtotal','delivery_fee_minor','discount_total','refund_total','total'],rows:orders.map(o=>({...o,subtotal:o.subtotal/100,delivery_fee_minor:o.delivery_fee_minor/100,discount_total:o.discount_total/100,partner_item_discount:(o.partner_item_discount||0)/100,partner_order_discount:(o.partner_order_discount||0)/100,refund_total:o.refund_total/100,total:(o.total-o.discount_total-o.refund_total)/100}))},
      items:{columns:['product_id','name','category','gross_quantity','refunded_quantity','net_quantity','cogs_minor','known_cogs_minor','cogs_complete','gross_revenue','discount_allocated','refunded_value','net_revenue'],rows:itemRows.map(i=>({...i,cogs_minor:i.cogs_minor===null?'':i.cogs_minor/100,known_cogs_minor:i.known_cogs_minor/100,gross_revenue:i.gross_revenue/100,discount_allocated:i.discount_allocated/100,refunded_value:i.refunded_value/100,net_revenue:i.net_revenue/100}))},
      ingredients:{columns:['ingredient_id','name','quantity_used','unit','items_count','identity_status','linked_quantity_used','unlinked_quantity_used','reviewed_quantity_used','source_rows_json'],rows:ingredientRows.map(r=>({...r,source_rows_json:JSON.stringify(r.source_rows)}))},
      discounts:{columns:['receipt_number','created_at','amount','reason','related_products','staff','approver'],rows:discounts.map(d=>({...d,amount:d.amount/100}))},
      refunds:{columns:['receipt_number','created_at','product_name','quantity','amount','reason','approver','payment_method'],rows:refunds.map(r=>({...r,amount:r.amount/100}))},
      payments:{columns:['method','count','payment_total','refund_adjustments'],rows:Object.entries(paymentTotals).map(([method,v])=>({method,count:v.count,payment_total:(v.total||0)/100,refund_adjustments:(v.refunds||0)/100}))},
      shifts:{columns:['id','opened_at','closed_at','opening_cash','cash_sales','qr_sales','cash_refunds','qr_refunds','money_in','money_out','net_movements','expected_cash','closing_cash','variance'],rows:shiftRows.map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,typeof v==='number'&&/cash|sales|refunds|movements|variance/.test(k)?v/100:v])))}}[type];
      csv(res,`v5-${type}.csv`,map); return true;
    }
    let data;
    if(type==='overview') data={timezone:'Asia/Bangkok',gross_sales:gross,delivery_fee_minor:orders.reduce((s,o)=>s+cents(o.delivery_fee_minor),0),delivery_fee_refund_minor:refunds.filter(r=>r.refund_kind==='delivery_fee').reduce((s,r)=>s+cents(r.amount),0),discounts:discount,refunds:refund,net_sales:net,total_orders:orders.length,average_order_value:orders.length?Math.round(net/orders.length):0,cash_sales:paymentTotals.Cash.total,qr_sales:paymentTotals.QR.total,partner_sales:partnerTotal,channel_summary:channelSummary,tenders:overviewTenders(db,orders,refunds),activity:overviewActivity(filter,shiftRows,orders,refunds)};
    else if(type==='channels')data=channelSummary;else if(type==='transactions') data=orders;
    else if(type==='items') data=itemRows;
    else if(type==='ingredients') data=ingredientRows;
    else if(type==='discounts') data=discounts;
    else if(type==='refunds') data=refunds.map(({sale_channel_id,...r})=>r);
    else if(type==='payments') data={methods:paymentTotals,corrections:rows(db,`SELECT pc.*,o.receipt_number FROM payment_corrections pc JOIN orders o ON o.id=pc.order_id WHERE ${filter.shiftId?'o.shift_id=?':filter.shiftBasis?'o.shift_id IN (SELECT id FROM shifts WHERE opened_at>=? AND opened_at<?)':'pc.created_at>=? AND pc.created_at<?'} ORDER BY pc.created_at DESC`,args)};
    else data=shiftRows;
    if(type==='ingredients'){
      headers(res,200,{filter,data,usage_coverage:{sale_lines:saleLines.length,incomplete_lines:stockIncompleteLines,unlinked_lines:unlinkedLines,quantity_incomplete_lines:quantityIncompleteLines,snapshot_incomplete_lines:snapshotIncompleteLines,...(reviewedLines?{reviewed_lines:reviewedLines}:{}),refunded_units_included:refundedUnits,basis:'sale_time_recipe_estimate'}});
    }else headers(res,200,{filter,data});
    return true;
  } catch(e) { headers(res,e.status||500,{message:e.status?e.message:'Reports could not be loaded. Refresh and try again.'}); return true; }
}
