import {resolvePartnerIntakeSale} from './partner-intake.mjs';
// No payment/refund or mutation; this quote uses the same current claim,
// tenant/location, trusted catalogue, totals and zero/positive fee gate as checkout.
export function resolveHeldQuote(db,user,body) {
 if(!Object.hasOwn(body||{},'partnerIntakeId'))return null;
 const shift=db.prepare('SELECT * FROM shifts WHERE id=? AND closed_at IS NULL').get(String(body.expectedShiftId||''));
 const result=resolvePartnerIntakeSale(db,user,body,shift);
 const a=result?.a;
 if(!a||![a.food_minor,a.fee_minor,a.total_minor].every(n=>Number.isSafeInteger(n)&&n>=0)||a.food_minor+a.fee_minor!==a.total_minor)throw Object.assign(new Error('Partner quote total invalid'),{status:409});
 return {foodMinor:a.food_minor,feeMinor:a.fee_minor,totalMinor:a.total_minor};
}
