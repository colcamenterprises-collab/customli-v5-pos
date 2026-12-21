// Reconcile already-normalized, source-confirmed settlement evidence. Never estimate fees.
const minor = x => Number.isSafeInteger(x);
const count = x => minor(x) && x >= 0;
const id = x => typeof x === 'string' && !!x.trim() && x === x.trim();
const day = x => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x)
  && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0,10) === x;
const types = new Set(['order','payout','adjustment']);
const components = ['grossMinor','merchantDiscountMinor','refundMinor','partnerCreditMinor','feesMinor','feeTaxMinor'];

export function reconcileGrabSettlement({tenantId,locationId,currency='THB',orders=[],financeRows=[]}={}) {
  if (!id(tenantId) || !id(locationId) || !/^[A-Z]{3}$/.test(currency)) throw new TypeError('Valid settlement scope required');
  const scoped = x => x?.tenantId === tenantId && x?.locationId === locationId;
  const errors=[], unmatched=[], payouts=[], adjustments=[], output=[];
  const exact = new Map(), short = new Map(), byId = new Map(), matches = new Map();
  const add=(map,key,value)=>map.set(key,[...(map.get(key)||[]),value]);
  const shortKey=(ref,date)=>JSON.stringify([ref,date]);
  for (const o of orders.filter(scoped)) if (id(o.id)) add(byId,o.id,o);
  for (const o of orders.filter(scoped)) {
    if (!id(o.id) || byId.get(o.id)?.length !== 1 || !count(o.grossMinor) || !count(o.netMinor)) {
      errors.push({orderId:id(o.id)?o.id:null,reason:'invalid_or_duplicate_pos_order'});
      continue;
    }
    const row={orderId:o.id,status:'unreconciled',posGrossMinor:o.grossMinor,posNetMinor:o.netMinor,
      statement:null,netDifferenceMinor:null,grossDifferenceMinor:null};
    output.push(row);
    if (id(o.reference)) add(exact,o.reference,row);
    if (id(o.shortReference||o.reference) && day(o.serviceDate)) add(short,shortKey(o.shortReference||o.reference,o.serviceDate),row);
  }
  const rowIds = new Map();
  for (const f of financeRows.filter(scoped)) if (id(f.id)) add(rowIds,f.id,f);
  for (const f of financeRows.filter(scoped)) {
    const err = reason => errors.push({financeId:id(f.id)?f.id:null,reason});
    if (!id(f.id) || rowIds.get(f.id)?.length!==1) { err('invalid_or_duplicate_finance_id'); continue; }
    if (f.currency!==currency || !types.has(f.type)) { err('invalid_currency_or_type'); continue; }
    if (f.type!=='order') {
      if (!day(f.postedDate)||!minor(f.amountMinor)) {err('invalid_posting');continue;}
      const row={id:f.id,postedDate:f.postedDate,amountMinor:f.amountMinor,
        reference:id(f.reference)?f.reference:null};
      (f.type==='payout'?payouts:adjustments).push(row);
      continue;
    }
    if (!id(f.reference) || !['stable','short'].includes(f.referenceKind)
      || (f.referenceKind==='short'&&!day(f.serviceDate))) {err('invalid_reference');continue;}
    const list=f.referenceKind==='stable' ? exact.get(f.reference):short.get(shortKey(f.reference,f.serviceDate));
    if (list?.length!==1) {
      unmatched.push({financeId:f.id,reason:list?.length?'ambiguous_reference':'no_pos_match'});
      continue;
    }
    if (f.referenceKind==='short' && f.grossMinor!==list[0].posGrossMinor) {
      unmatched.push({financeId:f.id,reason:'short_reference_gross_mismatch'});
      continue;
    }
    add(matches,list[0].orderId,f);
  }
  for (const o of output) {
    const linked=matches.get(o.orderId)||[];
    if(linked.length!==1) {
      if(linked.length) for(const f of linked) errors.push({financeId:f.id,orderId:o.orderId,reason:'duplicate_order_evidence'});
      continue;
    }
    const f=linked[0];
    if (!components.every(k=>count(f[k])) || !minor(f.netMinor)) {
      errors.push({financeId:f.id,orderId:o.orderId,reason:'missing_or_invalid_amount'});continue;
    }
    // BigInt prevents loss of integer precision even for individually safe input components.
    const [g,d,r,c,fee,tax]=components.map(k=>BigInt(f[k]));
    if (g-d-r+c-fee-tax!==BigInt(f.netMinor)) {
      errors.push({financeId:f.id,orderId:o.orderId,reason:'statement_does_not_balance'});continue;
    }
    const netDiff=BigInt(f.netMinor)-BigInt(o.posNetMinor);
    if(!minor(Number(netDiff))) { errors.push({financeId:f.id,orderId:o.orderId,reason:'difference_out_of_range'});continue; }
    o.status='reconciled';
    o.statement={id:f.id,netMinor:f.netMinor,...Object.fromEntries(components.map(k=>[k,f[k]]))};
    // Net difference includes fees; booking variance compares before fees.
    const preFee=g-d-r+c-BigInt(o.posNetMinor);
    o.netDifferenceMinor=Number(netDiff);
    o.grossDifferenceMinor=f.grossMinor-o.posGrossMinor;
    o.preFeeDifferenceMinor=minor(Number(preFee))?Number(preFee):null;
  }
  return {orders:output,unmatched,errors,payouts,adjustments};
}
