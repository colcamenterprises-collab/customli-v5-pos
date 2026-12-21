import test from 'node:test';
import assert from 'node:assert/strict';
import {reconcileGrabSettlement} from '../grab-settlement.mjs';
const scope={tenantId:'t',locationId:'l',currency:'THB'};
const order={...scope,id:'pos',reference:'long-full-id',shortReference:'GF-123',serviceDate:'2026-12-20',grossMinor:10000,netMinor:8500};
const stmt={...scope,type:'order',id:'finance',reference:'long-full-id',referenceKind:'stable',grossMinor:10000,
 merchantDiscountMinor:1000,refundMinor:500,partnerCreditMinor:200,feesMinor:3000,feeTaxMinor:210,netMinor:5490};
const run=(financeRows, orders=[order])=>reconcileGrabSettlement({...scope,orders,financeRows});
test('stable reference reconciles actual fees, tax and merchant-funded reductions independently',()=>{
 const r=run([stmt]); assert.equal(r.orders[0].statement.feesMinor,3000);
 assert.equal(r.orders[0].preFeeDifferenceMinor,200);
 assert.equal(r.orders[0].netDifferenceMinor,-3010);
 assert.equal(r.orders[0].status,'reconciled');
});
test('short reference must be unique, date and gross-correlated',()=>{
 const f={...stmt,reference:'GF-123',referenceKind:'short',serviceDate:order.serviceDate};
 assert.equal(run([f]).orders[0].status,'reconciled');
 assert.equal(run([f],[order,{...order,id:'another'}]).unmatched[0].reason,'ambiguous_reference');
 assert.equal(run([{...f,serviceDate:'2026-12-21'}]).unmatched[0].reason,'no_pos_match');
 assert.equal(run([f],[{...order,grossMinor:10001}]).unmatched[0].reason,'short_reference_gross_mismatch');
});
test('wrong scope is excluded and currency mismatch is explicit',()=>{
 const r=run([{...stmt,tenantId:'other'},{...stmt,locationId:'other'},{...stmt,currency:'USD'}]);
 assert.equal(r.orders[0].statement,null); assert.equal(r.errors.length,1);
 assert.equal(r.errors[0].reason,'invalid_currency_or_type');
});
test('duplicate IDs and competing records cannot create two sales',()=>{
 assert.equal(run([stmt,stmt]).orders[0].status,'unreconciled');
 const r=run([stmt,{...stmt,id:'another'}]);assert.equal(r.orders[0].status,'unreconciled');
 assert.equal(r.errors[0].reason,'duplicate_order_evidence');
});
test('missing or unbalanced fees never yield a zero or an estimate',()=>{
 assert.equal(run([{...stmt,feeTaxMinor:null}]).errors[0].reason,'missing_or_invalid_amount');
 assert.equal(run([{...stmt,netMinor:5491}]).errors[0].reason,'statement_does_not_balance');
 assert.equal(run([]).orders[0].statement,null);
});
test('payout and adjustments stay outside order economics',()=>{
 const r=run([{...scope,id:'pay',type:'payout',postedDate:'2026-12-23',amountMinor:5490},
 {...scope,id:'charge',type:'adjustment',postedDate:'2026-12-23',amountMinor:-500},stmt]);
 assert.equal(r.orders.length,1); assert.equal(r.orders[0].statement.netMinor,5490);
 assert.equal(r.payouts[0].amountMinor,5490); assert.equal(r.adjustments[0].amountMinor,-500);
});
