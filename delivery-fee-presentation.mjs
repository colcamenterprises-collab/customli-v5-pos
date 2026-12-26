// Read-only presentation of a server-supplied immutable charge projection.
// Legacy orders (no positive fee snapshot) retain their exact original output.
export function deliveryFeePresentation(order){
 if(order?.delivery_fee_minor===undefined||order.delivery_fee_minor===null||order.delivery_fee_minor===0)return null;
 const fee=order.delivery_fee_minor,tax=order.delivery_fee_tax_minor,refunded=order.delivery_fee_refunded_minor;
 const ints=[fee,tax,refunded,order.subtotal,order.total,order.discount_total,order.refund_total];
 if(ints.some(x=>!Number.isSafeInteger(x)||x<0)||fee<=0||tax!==0||refunded>fee||order.total!==order.subtotal+fee||order.discount_total>order.subtotal||order.refund_total<refunded||order.refund_total>order.total-order.discount_total||order.refund_total-refunded>order.subtotal-order.discount_total)throw Object.assign(new Error('Invalid delivery fee receipt snapshot'),{status:409});
 return {fee,refunded,foodRefunded:order.refund_total-refunded,remaining:fee-refunded,due:order.total-order.discount_total,net:order.total-order.discount_total-order.refund_total};
}
// A positive fee is accepted solely from the server's explicitly armed payable
// queue response. Financial approval still belongs to the checkout endpoint.
export function heldFeeAllowed(row){
 return Boolean(row?.payable&&Number.isSafeInteger(row.deliveryFeeMinor)&&row.deliveryFeeMinor>=0&&(row.deliveryFeeMinor===0||row.feeAccountingEnabled===true));
}
