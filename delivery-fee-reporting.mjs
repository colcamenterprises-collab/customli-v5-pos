// Read-only additive charge ledger. No fee product, no data rewrites.
// A missing table is valid for legacy databases; once a charge exists, require
// the trusted, dedicated restaurant scope and supported THB/no-tax contract.
const exists=(db,name)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const literal=value=>"'"+String(value).replaceAll("'","''")+"'";
const fail=()=>{throw Object.assign(new Error('Delivery charge ledger or scope could not be verified.'),{status:409});};
export function deliveryLedger(db,tenantId=process.env.PLATFORM_TENANT_ID,locationId=process.env.PLATFORM_LOCATION_ID) {
 const charges=exists(db,'order_delivery_charges'), refunds=exists(db,'order_delivery_charge_refunds');
 if(charges!==refunds)fail();
 if(!charges)return {fee:()=> '0',refundRows:()=>[],refundSource:"SELECT order_id,amount,payment_method,created_at FROM refunds"};
 const has=!!db.prepare('SELECT 1 FROM order_delivery_charges LIMIT 1').get();
 if(has&&(!tenantId||!locationId))fail();
 const scoped=t=>`${t}.tenant_id=${literal(tenantId)} AND ${t}.location_id=${literal(locationId)}`;
 if(db.prepare(`SELECT 1 FROM order_delivery_charges c LEFT JOIN orders o ON o.id=c.order_id WHERE NOT (${scoped('c')}) OR c.tenant_id IS NULL OR c.location_id IS NULL OR c.currency IS NOT 'THB' OR c.tax_minor IS NOT 0 OR typeof(c.charged_minor)!='integer' OR c.charged_minor<0 OR o.id IS NULL OR o.total!=o.subtotal+c.charged_minor LIMIT 1`).get())fail();
 if(db.prepare(`SELECT 1 FROM order_delivery_charge_refunds r LEFT JOIN order_delivery_charges c ON c.order_id=r.order_id WHERE c.order_id IS NULL OR NOT (${scoped('r')}) OR r.tenant_id IS NULL OR r.location_id IS NULL OR r.tenant_id!=c.tenant_id OR r.location_id!=c.location_id OR typeof(r.amount_minor)!='integer' OR r.amount_minor<=0 OR r.payment_method NOT IN ('Cash','QR') LIMIT 1`).get())fail();
 if(db.prepare(`SELECT 1 FROM order_delivery_charges c WHERE COALESCE((SELECT SUM(r.amount_minor) FROM order_delivery_charge_refunds r WHERE r.order_id=c.order_id),0)>c.charged_minor LIMIT 1`).get())fail();
 const fee=o=>`COALESCE((SELECT c.charged_minor FROM order_delivery_charges c WHERE c.order_id=${o}.id AND ${scoped('c')}),0)`;
 // Caller supplies only trusted SQL fragments with the same sale/refund time basis.
 const refundRows=(where,args)=>db.prepare(`SELECT r.id,r.order_id,NULL AS item_id,NULL AS quantity,r.amount_minor AS amount,r.payment_method,r.reason,r.requested_by,r.approved_by,r.created_at,o.receipt_number,o.created_at AS sale_at,o.payment_method AS sale_method,o.payment_method AS original_method,o.channel_id AS sale_channel_id,o.channel_id,'Delivery fee' AS product_name,'Delivery fee' AS item_name,'delivery_fee' AS refund_kind FROM order_delivery_charge_refunds r JOIN order_delivery_charges c ON c.order_id=r.order_id JOIN orders o ON o.id=r.order_id JOIN shifts s ON s.id=o.shift_id WHERE ${scoped('c')} AND ${scoped('r')} AND o.status IN ('paid','refunded') AND (${where})`).all(...args);
 const refundSource=`SELECT order_id,amount,payment_method,created_at FROM refunds UNION ALL SELECT r.order_id,r.amount_minor AS amount,r.payment_method,r.created_at FROM order_delivery_charge_refunds r JOIN order_delivery_charges c ON c.order_id=r.order_id WHERE ${scoped('c')} AND ${scoped('r')}`;
 return {fee,refundRows,refundSource};
}
