import {resolveMembership} from './membership.mjs';
import {templates,location} from './print-model.mjs';
import {readDisplayLanguagePolicy} from './language-policy.mjs';
import {resolveHeldQuote} from './partner-held-quote.mjs';
import {deliveryFeePresentation} from './delivery-fee-presentation.mjs';
// Customer snapshots contain no staff, cash drawer, cost or account fields.
export function customerDisplay({db,bad,priceOrderLine,channelFor,priceFor,getOrder,migrate=true}) {
 if(migrate)db.exec(`CREATE TABLE IF NOT EXISTS customer_displays(pos_device_id TEXT PRIMARY KEY,location_id TEXT NOT NULL,revision INTEGER NOT NULL,payload TEXT NOT NULL,updated_at TEXT NOT NULL)`);
 const blank=()=>{const profile=db.prepare("SELECT profile_json FROM restaurant_setup WHERE id='primary'").get(),config=templates(db,location(db)).find(t=>t.purpose==='customer')?.config||{},asset=config.logoAsset?db.prepare('SELECT data FROM receipt_assets WHERE id=? AND location_id=?').get(config.logoAsset,location(db)):null;const logo=/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(asset?.data||'')?asset.data:'';return {items:[],subtotal:0,discount:0,total:0,state:'waiting',branding:{name:config.businessName||(profile?JSON.parse(profile.profile_json).restaurantName:'')||'Customli',logo}};};
 return ({user,p,method,b,url,res,send})=>{
  if(p!=='/display'&&p!=='/display/revision')return false;
  const d=user.device;if(!d||!['POS','CDS'].includes(d.mode))bad(403,'Use a registered POS or customer display');
  if(p==='/display/revision'){if(d.mode!=='POS'||method!=='GET')bad(403,'POS access is required');send(res,200,{revision:db.prepare('SELECT revision FROM customer_displays WHERE pos_device_id=?').get(d.id)?.revision||0});return true;}
  if(method==='GET'){
   if(d.mode!=='CDS')bad(403,'Customer display access is required');
   const requested=url.searchParams.get('posDeviceId');if(requested&&requested!==d.posDeviceId)bad(403,'This POS is not assigned to your display');
   const row=db.prepare('SELECT * FROM customer_displays WHERE pos_device_id=? AND location_id=?').get(d.posDeviceId||'',d.locationId);
   const snapshot=row?JSON.parse(row.payload):blank();
   // Only the assigned customer display receives localized names for its
   // CURRENT visible items; do not publish the full menu, product IDs, or
   // translation data from another restaurant. Old snapshots remain valid.
   let scope=null;try{scope=readDisplayLanguagePolicy(db,user)}catch{}
   const translated=scope&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='menu_translations'").get();
   const lookup=translated?db.prepare(`SELECT mt.locale,mt.translated_name AS label FROM menu_translations mt
     JOIN products p ON p.id=mt.entity_id AND p.active=1 AND p.name=mt.source_name
     WHERE mt.tenant_id=? AND mt.location_id=? AND mt.kind='product' AND mt.entity_id=? AND mt.source_name=? AND mt.translated_name<>''`):null;
   const items=(snapshot.items||[]).map(({productId,name,quantity,unitPrice})=>{
    const labels=lookup&&typeof productId==='string'?Object.fromEntries(lookup.all(scope.tenantId,scope.locationId,productId,name).filter(r=>scope.languagePolicy.enabledLocales.includes(r.locale)&&r.locale!=='en').map(r=>[r.locale,r.label])):{};
    return {name,quantity,unitPrice,...(Object.keys(labels).length?{localizedNames:labels}:{})};
   });
   send(res,200,{...snapshot,items,updatedAt:row?.updated_at||null,stale:!!row&&Date.now()-Date.parse(row.updated_at)>90000});return true;
  }
  if(method!=='POST'||d.mode!=='POS')bad(403,'Only a registered POS can update its customer display');
  if(!Number.isSafeInteger(b.revision)||b.revision<1)bad(400,'A display revision is required');
  let snapshot=blank();
  if(b.orderId){
   const o=getOrder(String(b.orderId));
   // Bind the completion snapshot to a receipt previously submitted by this device.
   const link=db.prepare('SELECT 1 FROM device_order_links WHERE order_id=? AND device_id=?').get(String(b.orderId),d.id);
   if(!o||!link)bad(404,'Receipt is not available on this device');
   const fee=deliveryFeePresentation(o);
   snapshot={...snapshot,...(fee?{deliveryFeeMinor:fee.fee}:{}),state:'recorded',items:o.items.map(x=>({productId:x.product_id||null,name:x.name,quantity:x.quantity,unitPrice:x.price})),subtotal:o.subtotal,discount:o.discount_total,total:o.total-o.discount_total,receiptNumber:o.receipt_number,paymentMethod:o.payment_method};
  }else if(Array.isArray(b.items)&&b.items.length){
   if(b.items.length>100)bad(400,'Too many display items');
   const channel=channelFor(db,b.channelId||'in-store');if(!channel)bad(400,'Choose an active sales channel');
   const items=b.items.map(line=>{const product=db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(String(line.productId));if(!product)bad(400,'An item is unavailable');const priced=priceOrderLine(db,line,product);const base=priceFor(db,product.id,channel.id);if(!Number.isSafeInteger(base))bad(400,'Sales channel price is unavailable');return {productId:product.id,name:product.name,quantity:Number(line.quantity),unitPrice:base+priced.price-product.price};});
   const subtotal=items.reduce((sum,x)=>sum+x.unitPrice*x.quantity,0),held=resolveHeldQuote(db,user,b);
   if(held&&held.foodMinor!==subtotal)bad(409,'Partner quote total changed');
   const membership=resolveMembership(db,user,b,subtotal,channel.kind==='partner');
   let discount=membership?.discount||0;
   if(b.discountId){const rule=db.prepare('SELECT * FROM discount_catalog WHERE id=? AND active=1').get(String(b.discountId));if(!rule)bad(400,'Discount is unavailable');if(user.role==='Cashier'&&rule.access_mode!=='cashier')bad(403,'This discount requires approval');discount=rule.kind==='percent'?Math.round(subtotal*rule.value/10000):Math.min(subtotal,rule.value);}
   if(channel.kind==='partner'){discount=Number(b.partnerDiscountMinor||0);if(!Number.isSafeInteger(discount)||discount<0||discount>subtotal)bad(400,'Check the delivery discount');}
   snapshot={...snapshot,items,subtotal,discount,...(held?.feeMinor?{deliveryFeeMinor:held.feeMinor}:{}),total:subtotal-discount+(held?.feeMinor||0),state:'order'};
  }
  const prior=db.prepare('SELECT revision FROM customer_displays WHERE pos_device_id=?').get(d.id);if(prior&&prior.revision>=b.revision)bad(409,'The display has a newer update. Refresh and retry.');
  db.prepare(`INSERT INTO customer_displays(pos_device_id,location_id,revision,payload,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(pos_device_id) DO UPDATE SET location_id=excluded.location_id,revision=excluded.revision,payload=excluded.payload,updated_at=excluded.updated_at WHERE excluded.revision>customer_displays.revision`).run(d.id,d.locationId,b.revision,JSON.stringify(snapshot),new Date().toISOString());
  send(res,200,{ok:true});return true;
 };
}
