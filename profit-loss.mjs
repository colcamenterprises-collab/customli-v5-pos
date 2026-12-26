import {deliveryLedger} from './delivery-fee-reporting.mjs';
import {reconcileGrabSettlement} from './grab-settlement.mjs';
const localDay=t=>new Date(Date.parse(t)+7*3600000).toISOString().slice(0,10);
const sum=(list,key)=>list.reduce((total,row)=>total+Number(row[key]||0),0);
const money=()=>({gross_minor:0,discount_minor:0,refund_minor:0,net_minor:0,delivery_fee_minor:0,delivery_fee_refund_minor:0});
const bucket=(map,id,base)=>{if(!map.has(id))map.set(id,base);return map.get(id);};
const holdCategories=new Set(['food & beverage','packaging & disposables','equipment','bank & merchant fees']);
const clean=v=>String(v||'').trim().toLowerCase();

export function buildProfitLoss({db,user,tenantId,locationId,filter,settlementReader}) {
 if(!tenantId||!locationId||user.tenantId!==tenantId)throw Object.assign(new Error('Restaurant owner scope is required.'),{status:403});
 // The POS gateway binds this database to one configured tenant and location.
 // Its legacy checkout has no tenant column writes. Only include untagged rows
 // when there is no evidence this database mixes tenants.
 const scopedTables=['shifts','orders','order_items','refunds','shift_cash_movements','business_expenses','sales_channels','order_item_cost_snapshots','shift_signoffs'];
 const columns=new Map(scopedTables.map(t=>[t,new Set(db.prepare('PRAGMA table_info('+t+')').all().map(c=>c.name))]));
 const mixed=scopedTables.some(t=>[['tenant_id',tenantId],['location_id',locationId]].some(([column,value])=>
   columns.get(t).has(column)&&db.prepare('SELECT 1 FROM '+t+' WHERE '+column+' IS NOT NULL AND '+column+'<>? LIMIT 1').get(value)));
 const hasSettings=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='stock_settings'").get();
 const configured=hasSettings?db.prepare('SELECT tenant_id,location_id FROM stock_settings LIMIT 2').all():[];
 const allowLegacy=!mixed&&configured.length===1&&configured[0].tenant_id===tenantId&&configured[0].location_id===locationId;
 const tenantLiteral="'"+tenantId.replaceAll("'","''")+"'",locationLiteral="'"+locationId.replaceAll("'","''")+"'";
 const scope=(table,alias)=>{
   const c=columns.get(table);
   if(!c.has('tenant_id')&&!allowLegacy)return '0=1';
   return [['tenant_id',tenantLiteral],['location_id',locationLiteral]].filter(([column])=>c.has(column))
     .map(([column,value])=>'('+alias+'.'+column+'='+value+(allowLegacy?' OR '+alias+'.'+column+' IS NULL':'')+')').join(' AND ')||'1=1';
 };
 const issues=new Map();
 const issue=(code,count=1)=>{if(count)issues.set(code,(issues.get(code)||0)+count);};
 if(!allowLegacy)issue('legacy_scope_unverified');
 if(filter.latest){
   const latest=db.prepare('SELECT id FROM shifts s WHERE '+scope('shifts','s')+' ORDER BY (closed_at IS NULL) DESC,opened_at DESC,id DESC LIMIT 1').get();
   filter=latest?{shiftId:latest.id}:{from:'1970-01-01T00:00:00.000Z',to:'1970-01-01T00:00:00.000Z',shiftBasis:true};
 }
 const exact=!!filter.shiftId;
 const shiftBounds=exact?'s.id=?':'s.opened_at>=? AND s.opened_at<?';
 const range=exact?[filter.shiftId]:[filter.from,filter.to];
 const shifts=db.prepare('SELECT id,opened_at,closed_at FROM shifts s WHERE '+scope('shifts','s')+' AND '+shiftBounds).all(...range);
 if(exact&&!shifts.length)throw Object.assign(new Error('Shift not found.'),{status:404});
 const shiftBasis=exact||filter.shiftBasis;
 const picked=shiftBasis?shiftBounds:'o.created_at>=? AND o.created_at<?';
 const saleWhere=scope('shifts','s')+' AND '+scope('orders','o')+" AND o.status IN ('paid','refunded') AND "+picked;
 const ledger=deliveryLedger(db,tenantId,locationId);
 const orders=db.prepare('SELECT o.*,'+ledger.fee('o')+' AS delivery_fee_minor,s.closed_at AS shift_closed_at FROM orders o JOIN shifts s ON s.id=o.shift_id WHERE '+saleWhere).all(...range);
 const refunds=db.prepare('SELECT r.order_id,r.amount,r.payment_method,o.payment_method AS original_method,o.channel_id FROM refunds r JOIN orders o ON o.id=r.order_id JOIN shifts s ON s.id=o.shift_id WHERE '+scope('refunds','r')+' AND '+scope('orders','o')+' AND '+scope('shifts','s')+" AND o.status IN ('paid','refunded') AND "+(shiftBasis?shiftBounds:'r.created_at>=? AND r.created_at<?')).all(...range);
 refunds.push(...ledger.refundRows(scope('orders','o')+' AND '+scope('shifts','s')+' AND '+(shiftBasis?shiftBounds:'r.created_at>=? AND r.created_at<?'),range));
 const channels=new Map(), tenders=new Map();
 const catalog=new Map(db.prepare('SELECT c.id,c.name,c.kind FROM sales_channels c WHERE '+scope('sales_channels','c')).all().map(o=>[o.id,o]));
 const channel=(id,method)=>{const key=id||'in-store', c=catalog.get(key);return bucket(channels,key,{id:key,name:c?.name||(key==='in-store'?'In-store':'Unknown channel'),kind:c?.kind||(key==='in-store'&&method!=='Partner'?'direct':'unknown'),...money(),fee_minor:0,fee_status:'not_applicable',net_after_fees_minor:0});};
 const tender=id=>bucket(tenders,id||'Unknown',{name:id||'Unknown',booked_gross_minor:0,booked_net_minor:0,...money()});
 for(const o of orders){
   const t=tender(o.payment_method);
   for(const line of [channel(o.channel_id,o.payment_method),t]){line.gross_minor+=o.subtotal+o.delivery_fee_minor;line.delivery_fee_minor+=o.delivery_fee_minor;line.discount_minor+=o.discount_total||0;}
   t.booked_gross_minor+=o.total??o.subtotal;
 }
 for(const r of refunds)for(const t of [channel(r.channel_id,r.original_method),tender(r.payment_method||r.original_method)]){t.refund_minor+=r.amount;if(r.refund_kind==='delivery_fee')t.delivery_fee_refund_minor+=r.amount;}
 for(const t of channels.values())t.net_minor=t.gross_minor-t.discount_minor-t.refund_minor;
 for(const t of tenders.values()){
   t.booked_net_minor=t.booked_gross_minor-t.discount_minor-t.refund_minor;
   t.net_minor=t.booked_net_minor;
 }
 const isGrab=t=>t.kind==='partner'&&/\bgrab(?:[\s-]*food)?\b/i.test(t.name);
 const grabChannels=[...channels.values()].filter(isGrab);
 let market=null, settlementRead=null, unmatchedOrders=0, posting={payout_count:0,payout_minor:null,adjustment_count:0,adjustment_minor:null};
 if((grabChannels.length||!exact)&&settlementReader&&allowLegacy&&(exact||filter.from<filter.to)){
   const today=new Date().toISOString();
   const reportStart=filter.from||shifts[0]?.opened_at;
   const reportEnd=filter.to?new Date(Date.parse(filter.to)-1).toISOString():(shifts[0]?.closed_at||today);
   if(reportStart&&reportEnd)settlementRead=settlementReader({tenantId,locationId,postingFrom:localDay(reportStart),postingTo:localDay(reportEnd)});
   if(settlementRead?.status==='ready'){
     // Search all Grab candidates, not just displayed orders; a short code can
     // recur on the same source calendar date across two shifts.
     const candidates=db.prepare("SELECT o.id,o.created_at,o.subtotal,o.discount_total,o.partner_reference,c.name AS channel_name,"+
       "COALESCE((SELECT SUM(r.amount) FROM refunds r WHERE r.order_id=o.id AND "+scope('refunds','r')+"),0) AS refund_total "+
       "FROM orders o JOIN shifts s ON s.id=o.shift_id JOIN sales_channels c ON c.id=o.channel_id "+
       "WHERE o.status IN ('paid','refunded') AND c.kind='partner' AND "+scope('orders','o')+' AND '+scope('shifts','s')+' AND '+scope('sales_channels','c')).all();
     const validGrabIds=new Set([...catalog.values()].filter(isGrab).map(c=>c.name));
     // Restrict candidates by configured Grab channel in SQL result via name.
     const reconciled=reconcileGrabSettlement({tenantId,locationId,orders:candidates
       .filter(o=>validGrabIds.has(o.channel_name)).map(o=>({id:o.id,tenantId,locationId,reference:o.partner_reference,serviceDate:localDay(o.created_at),grossMinor:o.subtotal,netMinor:o.subtotal-(o.discount_total||0)-o.refund_total})),
       financeRows:settlementRead.financeRows});
     market=new Map(reconciled.orders.map(m=>[m.orderId,m]));
     // Provider statement dates have no clock time. Surface missing orders
     // only when a full calendar-day posting window is actually selected.
     if(!shiftBasis&&filter.from.slice(11,19)==='17:00:00'&&filter.to.slice(11,19)==='17:00:00'){
       const daysById=new Map(settlementRead.financeRows.filter(r=>r.type==='order').map(r=>[r.id,r.serviceDate]));
       unmatchedOrders=reconciled.unmatched.filter(r=>daysById.get(r.financeId)>=localDay(reportStart)&&daysById.get(r.financeId)<=localDay(reportEnd)).length;
       issue('marketplace_unmatched_statement',unmatchedOrders);
     }
     if(!exact){
       posting={payout_count:reconciled.payouts.length,payout_minor:reconciled.payouts.length?sum(reconciled.payouts,'amountMinor'):null,
         adjustment_count:reconciled.adjustments.length,adjustment_minor:reconciled.adjustments.length?sum(reconciled.adjustments,'amountMinor'):null};
       issue('marketplace_adjustments_review',reconciled.adjustments.length);
     }
   }
 }
 let knownMarketFees=0;
 for(const t of channels.values()){
   if(t.kind==='partner'||t.kind==='unknown'||orders.some(o=>(o.channel_id||'in-store')===t.id&&o.payment_method==='Partner')){
     const selected=orders.filter(o=>(o.channel_id||'in-store')===t.id);
     // In a transaction-time report a refund can be in a later period than
     // its original sale. Do not equate partial POS activity to payout net.
     const refundOnly=refunds.some(r=>(r.channel_id||'in-store')===t.id&&!selected.some(o=>o.id===r.order_id));
     const matches=isGrab(t)&&market?selected.map(o=>market.get(o.id)):selected.map(()=>null);
     const verified=matches.filter(m=>m?.status==='reconciled');
     const difference=verified.filter(m=>m.grossDifferenceMinor!==0||m.preFeeDifferenceMinor!==0).length;
     const fees=verified.reduce((n,m)=>n+m.statement.feesMinor+m.statement.feeTaxMinor,0);
     knownMarketFees+=fees;
     t.known_fee_minor=fees;
     t.matched_orders=verified.length;
     const missing=matches.length-verified.length;
     t.fee_status=!missing&&verified.length&&!refundOnly?'verified':'pending';
     t.fee_minor=t.fee_status==='verified'?fees:null;
     t.net_after_fees_minor=t.fee_status==='verified'&&!difference?t.net_minor-fees:null;
     t.statement_net_minor=t.fee_status==='verified'?verified.reduce((n,m)=>n+m.statement.netMinor,0):null;
     issue('marketplace_fees_pending',t.fee_status==='pending'?missing||1:0);
     issue('marketplace_amount_difference',difference);
     if(t.fee_status==='verified'&&!shiftBasis&&t.statement_net_minor!==t.net_minor-fees)issue('marketplace_period_difference');
   }else t.net_after_fees_minor=t.net_minor;
 }
 const top=money();
 for(const t of channels.values())for(const key of Object.keys(top))top[key]+=t[key];
 const costTable=columns.get('order_item_cost_snapshots').size>0;
 const snapshotJoin=costTable?'LEFT JOIN order_item_cost_snapshots c ON c.order_item_id=i.id AND '+scope('order_item_cost_snapshots','c'):'';
 const itemLines=db.prepare('SELECT o.id AS order_id,i.quantity,'+(costTable?'c.complete,c.per_item_cost_minor':'0 AS complete,NULL AS per_item_cost_minor')+' FROM order_items i JOIN orders o ON o.id=i.order_id JOIN shifts s ON s.id=o.shift_id '+snapshotJoin+' WHERE '+scope('order_items','i')+' AND '+saleWhere).all(...range);
 let knownCogs=0, missingCogs=0;
 const hasLines=new Set();
 for(const l of itemLines){
   hasLines.add(l.order_id);
   // Refunding a charge is not a stock return. Retain prepared item cost.
   if(l.complete!==1||!Number.isSafeInteger(l.per_item_cost_minor)||l.per_item_cost_minor<0||!Number.isSafeInteger(l.quantity)||l.quantity<1)missingCogs++;
   else knownCogs+=l.per_item_cost_minor*l.quantity;
 }
 missingCogs+=orders.filter(o=>!hasLines.has(o.id)).length;
 issue('recipe_cost_incomplete',missingCogs);
 issue('open_shift',new Set([...shifts.filter(s=>!s.closed_at).map(s=>s.id),...orders.filter(o=>!o.shift_closed_at).map(o=>o.shift_id)]).size);
 issue('tax_review',orders.filter(o=>o.tax!==0).length);
 // Exact shifts have no allocation of dated rent, bank costs or invoices.
 // Period reports pick these once by receipt date, not once per shift.
 // Potential overlaps are a property of the expense and scoped ledger,
 // not of the report window. Use the shift's opening business date, including
 // the three days on either side of the external receipt, even outside this
 // report. Only the external rows in this report and the original in-period
 // till movements affect its totals. Same amount is evidence for REVIEW, not
 // proof of a duplicate; there is no reviewed shift-to-expense link in V5.
 const overlapExists="EXISTS (SELECT 1 FROM shift_cash_movements om JOIN shifts os ON os.id=om.shift_id "+
   "JOIN shift_expense_reviews ore ON ore.movement_id=om.id WHERE om.direction='out' AND ore.classification='business' "+
   "AND om.amount=e.amount_minor AND "+scope('shift_cash_movements','om')+" AND "+scope('shifts','os')+
   " AND date(os.opened_at,'+7 hours') BETWEEN date(e.receipt_date,'-3 days') AND date(e.receipt_date,'+3 days'))";
 const external=exact||filter.from===filter.to?[]:db.prepare(
   "SELECT e.*,e.receipt_date AS business_day,CASE WHEN e.classification='business' AND "+overlapExists+
   " THEN 1 ELSE 0 END AS possible_overlap FROM business_expenses e WHERE "+scope('business_expenses','e')+
   " AND e.receipt_date BETWEEN ? AND ?").all(localDay(filter.from),localDay(new Date(Date.parse(filter.to)-1).toISOString()));
 if(!exact&&(filter.from.slice(11,19)!=='17:00:00'||filter.to.slice(11,19)!=='17:00:00')&&external.length)issue('date_only_expenses',external.length);
 const movementWhere=shiftBasis?shiftBounds:'m.created_at>=? AND m.created_at<?';
 const movements=db.prepare("SELECT m.id,m.amount AS amount_minor,m.place AS supplier,m.description,COALESCE(r.category,'') AS category,r.classification,substr(datetime(s.opened_at,'+7 hours'),1,10) AS business_day FROM shift_cash_movements m JOIN shifts s ON s.id=m.shift_id LEFT JOIN shift_expense_reviews r ON r.movement_id=m.id WHERE m.direction='out' AND "+scope('shift_cash_movements','m')+' AND '+scope('shifts','s')+' AND '+movementWhere).all(...range);
 const groups=new Map();
 let shiftExpense=0,businessExpense=0,personal=0,excluded=0;
 for(const [source,list] of [['shift',movements],['business',external]])for(const row of list){
   const category=row.category||'Unclassified';
   let treatment='operating';
   if(row.classification==='personal'){treatment='personal';personal+=row.amount_minor;}
   else if(row.classification==='transfer'){treatment='transfer';}
   else if(row.classification!=='business'){treatment='review';issue('unreviewed_drawer_outflow');}
   else if(holdCategories.has(clean(category))||!row.category||/\btax\b|vat|withholding/i.test(row.description||'')){treatment='review';issue('expense_accounting_review');}
   else if(source==='business'&&row.possible_overlap===1){treatment='review';issue('possible_expense_overlap');}
   else if(source==='shift')shiftExpense+=row.amount_minor;
   else businessExpense+=row.amount_minor;
   if(treatment==='review')excluded+=row.amount_minor;
   const g=bucket(groups,JSON.stringify([source,category,treatment]),{source,category,treatment,amount_minor:0,count:0});
   g.amount_minor+=row.amount_minor;g.count++;
 }
 // Signed-off labour is evidence, not automatically additional wages:
 // it may already have been booked in either expense source.
 const laborShifts=new Set([...shifts.map(s=>s.id),...orders.map(o=>o.shift_id)]);
 const signoffs=columns.get('shift_signoffs').size&&laborShifts.size?db.prepare(
   'SELECT l.shift_id,l.labor_cost_minor FROM shift_signoffs l JOIN shifts s ON s.id=l.shift_id WHERE '+scope('shifts','s')+' AND '+scope('shift_signoffs','l')
 ).all().filter(r=>laborShifts.has(r.shift_id)&&Number.isSafeInteger(r.labor_cost_minor)&&r.labor_cost_minor>=0):[];
 const labor={signed_off_cost_minor:signoffs.length?sum(signoffs,'labor_cost_minor'):null,signed_off_shifts:signoffs.length,
   missing_shifts:laborShifts.size-signoffs.length,booked_payroll_minor:sum([...groups.values()].filter(g=>g.treatment==='operating'&&clean(g.category)==='staff & payroll'),'amount_minor')};
 issue('labor_wages_unverified',signoffs.filter(l=>l.labor_cost_minor>0).length);
 issue('labor_wage_evidence_missing',labor.missing_shifts);
 const known=top.net_minor-knownCogs-knownMarketFees-shiftExpense-businessExpense;
 const pending=[...channels.values()].some(c=>c.fee_status==='pending');
 return {currency:'THB',scope:{shift_id:filter.shiftId||null,from:filter.from||shifts[0]?.opened_at||null,to:filter.to||shifts[0]?.closed_at||null,basis:shiftBasis?'shift':'transaction',business_expenses_allocated:!exact},
   settlement:{source_status:settlementRead?.status||'not_configured',unmatched_orders:unmatchedOrders,...posting},status:issues.size?'provisional':'complete',issues:[...issues].map(([code,count])=>({code,count})),sales:{...top,delivery_fee_minor:sum(orders,'delivery_fee_minor'),delivery_fee_refund_minor:sum(refunds.filter(r=>r.refund_kind==='delivery_fee'),'amount'),channels:[...channels.values()],tenders:[...tenders.values()]},
   costs:{cogs_minor:missingCogs?null:knownCogs,known_cogs_minor:knownCogs,marketplace_fee_minor:pending?null:knownMarketFees,known_marketplace_fee_minor:knownMarketFees,shift_expense_minor:shiftExpense,business_expense_minor:businessExpense,personal_minor:personal,excluded_minor:excluded},
   result:{known_profit_minor:known,profit_minor:issues.size?null:known},labor,cash:{recorded_cash_sales_net_minor:tenders.get('Cash')?.net_minor||0,recorded_drawer_outflows_minor:sum(movements,'amount_minor'),recorded_cash_less_outflows_minor:(tenders.get('Cash')?.net_minor||0)-sum(movements,'amount_minor')},expenses:[...groups.values()]};
}
