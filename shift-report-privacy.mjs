// Explicit field projection for management shift reports, not a general POS role grant.
// A financial reconciliation grant and separate report grants are independent.
const has=(u,key)=>u?.permissions instanceof Set&&u.permissions.has(key);
export function canReadShiftFinancial(user){return !user?.device&&(user?.role==='Owner'||user?.role==='Manager'&&has(user,'applications.dashboard')&&has(user,'reporting.shifts')&&has(user,'operations.closing.financial'))}
export function shiftReportAccess(user){
 const owner=!user?.device&&user?.role==='Owner',manager=!user?.device&&user?.role==='Manager';
 const financial=canReadShiftFinancial(user),sales=owner||manager&&has(user,'reporting.sales');
 const transactions=owner||manager&&has(user,'reporting.transactions');
 const refunds=owner||manager&&financial&&has(user,'reporting.refunds');
 const items=owner||manager&&has(user,'reporting.items');
 const profitability=owner||manager&&financial&&has(user,'reporting.profitability');
 const permission=(v)=>v?'available':'restricted';
 return {owner,financial,sales,transactions,refunds,items,profitability,permissions:{financial:permission(financial),sales:permission(sales),transactions:transactions?(financial?'available':'partial'):'restricted',refunds:permission(refunds),items:permission(items),profitability:permission(profitability)}};
}
const pick=(value,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(value||{},k)).map(k=>[k,value[k]]));
export function publicShiftIdentity(shift){return shift?pick(shift,['id','opened_at','closed_at']):null}
export function projectShiftSummary(row,a){
 if(a.owner)return {...row};
 const out={...publicShiftIdentity(row),...pick(row,['order_count'])};
 out.status=row.closed_at==null?'open':'closed';
 if(a.financial){Object.assign(out,pick(row,['opening_cash','closing_cash','expected_cash','variance','money_in','money_out','net_movements','balance_status','recorded_expected_cash','recorded_variance','recomputed_expected_cash','recomputed_variance']));out.status=row.status||out.status;}
 if(a.sales)Object.assign(out,pick(row,['gross_sales','discounts','net_sales','delivery_fee_minor','qr_sales',...(a.financial?['cash_sales']:[])]));
 if(a.refunds)Object.assign(out,pick(row,['refunds','delivery_fee_refund_minor','qr_refunds','cash_refunds']));
 if(a.financial&&a.sales)out.tenders=Object.fromEntries(Object.entries(row.tenders||{}).map(([k,v])=>[k,a.refunds?v:pick(v,['orders','gross','discounts','received','net'])]));
 if(a.profitability){Object.assign(out,pick(row,['costs_available','costed_lines','items_to_cost','known_cogs_minor','cogs_minor','profitability_available','prime_cost_minor']));if(a.sales)Object.assign(out,pick(row,['labor_cost_pct','sales_per_labor_hour','prime_cost_pct']));}
 if(row.signoff)out.signoff=pick(row.signoff,['shift_id','staff_count','staff_hours','incident','follow_up','finalized_at','updated_at','version',...(a.financial?['incident_notes','follow_up_notes']:[]),...(a.profitability?['labor_cost_minor']:[])]);
 else if(Object.hasOwn(row,'signoff'))out.signoff=null;
 return out;
}
export function projectShiftDetail(data,a){
 const out={timezone:data.timezone,shift:projectShiftSummary(data.shift,a),permissions:a.permissions,
  receipts:a.transactions?(data.receipts||[]).map(r=>a.financial?r:pick(r,['id','receipt_number','created_at','mode','status'])):null,
  movements:a.financial?data.movements:null,refunds:a.refunds?data.refunds:null,
  items:a.items?(data.items||[]).map(r=>a.sales?r:pick(r,['name','quantity'])):null,
  costs_available:a.profitability?data.costs_available:null,cogs_minor:a.profitability?data.cogs_minor:null,
  gross_margin_minor:a.profitability&&a.sales?data.gross_margin_minor:null,
  note:a.profitability&&a.sales?data.note:null};
 if(Object.hasOwn(data,'cleared_tickets')&&a.financial)out.cleared_tickets=data.cleared_tickets;
 return out;
}
// Preserve recorded close evidence and never label a conflicting recalculation balanced.
export function reconcileProjectedBalance(row,recorded){
 if(recorded.closed_at==null)return row;
 const expected=Number.isSafeInteger(row.expected_cash)?row.expected_cash:null,variance=Number.isSafeInteger(row.variance)?row.variance:null;
 if(recorded.closing_cash==null||expected===null||variance===null||recorded.expected_cash!=null&&recorded.expected_cash!==expected||recorded.variance!=null&&recorded.variance!==variance)return {...row,expected_cash:null,variance:null,status:'unavailable',balance_status:'review_required',recorded_expected_cash:recorded.expected_cash??null,recorded_variance:recorded.variance??null,recomputed_expected_cash:expected,recomputed_variance:variance};
 return {...row,balance_status:'recorded_ledger_verified'};
}
