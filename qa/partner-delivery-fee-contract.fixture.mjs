// Architecture fixture ONLY. No production/runtime imports or mutation. Run node qa/partner-delivery-fee-contract.fixture.mjs.
import assert from 'node:assert/strict';
const Money=(n)=>Number.isSafeInteger(n)&&n>=0;
const items=[5000,5000], quote={standard:900,charged:500,discount:1000,tax:0,tenant:'fixture-a',currency:'THB',revision:'1',intake:'fixture-intake'};
function charge(q,expected,enabled=true){
  assert(enabled);
  for(const n of [q.standard,q.charged,q.discount,q.tax])assert(Money(n));
  assert(q.tenant==='fixture-a'&&q.currency==='THB'&&q.revision==='1'&&q.tax===0);
  const subtotal=items.reduce((a,b)=>a+b,0);
  assert(q.discount<=subtotal);
  const due=subtotal-q.discount+q.charged+q.tax;
  assert(Money(due)&&due===expected);
  return Object.freeze({subtotal,discount:q.discount,fee:q.charged,standardFee:q.standard,due,foodRevenue:subtotal-q.discount,feeRevenue:q.charged,netRevenue:due-q.tax});
}
const paid=charge(quote,9500), refunded={food:[0,0],fee:0};
assert.deepEqual(paid,{subtotal:10000,discount:1000,fee:500,standardFee:900,due:9500,foodRevenue:9000,feeRevenue:500,netRevenue:9500});
assert.equal(10000-paid.due,500); // Cash change
assert.equal(paid.subtotal-paid.discount,9000); // current report's item-only result is 500 short
assert.equal(paid.due-(paid.subtotal-paid.discount),500);
function refund(state,kind,n,index=0){
  assert(Money(n)&&n>0);
  const next={food:[...state.food],fee:state.fee};
  if(kind==='fee'){assert(next.fee+n<=paid.fee);next.fee+=n;}
  else {assert(next.food[index]+n<=4500);next.food[index]+=n;}
  return next;
}
const balance=(s)=>paid.due-s.food[0]-s.food[1]-s.fee;
let a=refund(refunded,'fee',500);assert.equal(balance(a),9000);
assert.throws(()=>refund(a,'fee',1));a=refund(a,'food',4500,0);assert.equal(balance(a),4500);
a=refund(a,'food',4500,1);assert.equal(balance(a),0);
let b=refund(refunded,'food',4500,0);b=refund(b,'food',4500,1);assert.equal(balance(b),500);
assert.equal(balance(refund(b,'fee',500)),0);assert.throws(()=>refund(b,'food',1,0));
for(const x of [{charged:-1},{charged:1.5},{charged:501},{tenant:'fixture-b'},{currency:'USD'},{revision:'2'},{tax:1},{discount:10001}])assert.throws(()=>charge({...quote,...x},9500));
assert.throws(()=>charge(quote,9500,false));
assert.equal(charge({...quote,charged:0},9000).due,9000); // zero fee baseline
console.log('PASS illustrative charge, mismatch, refunds, scope and rejection contract; not runtime support');
