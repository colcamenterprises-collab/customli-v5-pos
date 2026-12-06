const basePayments=[{id:'payment:Cash',label:'Cash'},{id:'payment:QR',label:'QR'}];
const channelLabel=name=>/^(grab food|grabfood)$/i.test(name)?'Grab':name;

export function definedRevenueSources(db,shiftId){
 const channels=db.prepare(`SELECT id,name FROM sales_channels c WHERE is_default=0 AND
  (active=1 OR EXISTS(SELECT 1 FROM orders o WHERE o.shift_id=? AND o.channel_id=c.id AND o.status IN ('paid','refunded')))
  ORDER BY CASE lower(name) WHEN 'grab' THEN 0 WHEN 'grabfood' THEN 0 WHEN 'online' THEN 1 ELSE 2 END,name`).all(shiftId);
 const baseExtra=db.prepare(`SELECT DISTINCT o.payment_method AS name FROM orders o LEFT JOIN sales_channels c ON c.id=o.channel_id
  WHERE o.shift_id=? AND o.status IN ('paid','refunded') AND (c.is_default=1 OR c.id IS NULL) AND o.payment_method NOT IN ('Cash','QR')
  ORDER BY name`).all(shiftId);
 return [...basePayments,...channels.map(c=>({id:'channel:'+c.id,label:channelLabel(c.name)})),
  ...baseExtra.map(m=>({id:'payment:'+m.name,label:m.name}))];
}

export function revenueActuals(definitions,orders,refunds){
 const known=new Set(definitions.map(r=>r.id));
 const rows=new Map();
 const ordersById=new Map();
 for(const order of orders){
  const channel='channel:'+order.channel_id;
  const id=known.has(channel)?channel:'payment:'+order.payment_method;
  const bucket=rows.get(id)||{count:0,minor:0};
  bucket.count++;
  bucket.minor+=order.total-order.discount_total;
  rows.set(id,bucket);
  ordersById.set(order.id,id);
 }
 for(const refund of refunds){
  const id=ordersById.get(refund.order_id);
  if(id!==undefined)rows.get(id).minor-=refund.amount;
 }
 return Object.fromEntries(rows);
}
