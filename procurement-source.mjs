// Proof-of-concept only: do not deploy without route integration and owner-approved map.
// Keeps inventory/recipe identity unchanged while snapshotting a verified supplier offer.
import {purchasePackBase,toBase} from './stock-math.mjs';
const bad=message=>{throw Object.assign(new Error(message),{status:409})};
const units=new Set(['g','ml','each']);
const round=x=>Math.round((x+Number.EPSILON)*1e6)/1e6;
const positive=x=>Number.isFinite(Number(x))&&Number(x)>0;
const scopeOwns=(row,scope)=>row.tenant_id===scope.tenant||(row.tenant_id===null&&scope.allowLegacy===true&&scope.dedicatedTenant===scope.tenant);
const termFields=['name','brand','supplier_id','supplier_sku','supplier_product_name','supplier_url','pack_cost_minor','currency','pack_unit','pack_quantity','pack_type','units_per_pack','each_unit','each_quantity','base_unit'];
function assertRows(inventory,offer,scope) {
 if(!inventory||!offer||!scope?.tenant||!scope.location||!scopeOwns(inventory,scope)||!scopeOwns(offer,scope))bad('Offer and inventory item must belong to this restaurant');
 if(![true,1].includes(inventory.active)||![true,1].includes(offer.active))bad('Both inventory item and supplier offer must be active');
 if(!units.has(inventory.base_unit)||!units.has(offer.base_unit))bad('An inventory base unit is invalid');
 if(inventory.currency!==offer.currency)bad('Offer currency differs from inventory currency');
 if(!offer.id||!inventory.id)bad('Stable item IDs required');
 if(!Number.isSafeInteger(offer.pack_cost_minor)||offer.pack_cost_minor<0)bad('Supplier pack cost is invalid');
}
export function buildProcurementSnapshot(inventory,offer,mapping,scope) {
 assertRows(inventory,offer,scope);
 if(!mapping||mapping.inventory_item_id!==inventory.id||mapping.offer_item_id!==offer.id||mapping.tenant_id!==scope.tenant||mapping.location_id!==scope.location||
    mapping.verified!==true||typeof mapping.evidence!=='string'||mapping.evidence.trim().length<12)bad('Explicit reviewed item link required');
 if(!offer.supplier_sku||!offer.supplier_id)bad('Supplier offer requires a recorded SKU and supplier');
 const invPack=purchasePackBase(inventory),offerPack=purchasePackBase(offer);
 if(!positive(invPack)||!positive(offerPack))bad('Invalid recorded pack');
 let packFactor;
 if(mapping.conversion==='same-base'&&inventory.base_unit===offer.base_unit)packFactor=offerPack;
 else if(mapping.conversion==='retail-each'&&inventory.base_unit==='each'&&offer.pack_unit==='each'&&['g','ml'].includes(offer.base_unit)&&
    Number.isSafeInteger(offer.pack_quantity)&&offer.pack_quantity>0&&positive(offer.each_quantity)&&
    Number(mapping.confirmed_items_per_pack)===offer.pack_quantity)packFactor=offer.pack_quantity;
 else bad('Unit conversion is ambiguous; verify the physical retail unit before mapping');
 // Use supplier terms for presentation, inventory factor for all ledger quantities.
 // All mutable fields are captured once. New prices/different sizes do not reinterpret drafts/history.
 return Object.freeze({version:1,inventory_item_id:inventory.id,offer_item_id:offer.id,tenant_id:scope.tenant,location_id:scope.location,
  source_terms:Object.freeze(Object.fromEntries(termFields.map(key=>[key,offer[key]??null]))),
  inventory_terms:Object.freeze(Object.fromEntries(termFields.map(key=>[key,inventory[key]??null]))),
  inventory_base_unit:inventory.base_unit,offer_base_unit:offer.base_unit,pack_factor:packFactor,offer_pack_factor:offerPack,
  conversion:mapping.conversion,evidence:mapping.evidence,inventory_cost_pack_factor:invPack});
}
function quantity(n) {
 if(!Number.isFinite(Number(n))||Number(n)<0||Number(n)>1e9)bad('Invalid quantity');
 return Number(n);
}
export function requestBase(snapshot,packs) {
 const n=quantity(packs);if(!Number.isSafeInteger(n))bad('Enter a whole number of supplier packs');
 return round(n*snapshot.pack_factor);
}
export function receiptBase(snapshot,value,unit) {
 const qty=quantity(value);
 return unit==='purchase'?round(qty*snapshot.pack_factor):toBase(snapshot.inventory_terms,qty,unit);
}
export function costQuoteForActualReceipt(snapshot,paidMinor,purchasedBase) {
 // This computes proposed future price changes; it never writes to a recipe,
 // historical cost, or a catalogue row. Require explicit normal receipt review.
 if(!Number.isSafeInteger(paidMinor)||paidMinor<0||!positive(purchasedBase))bad('Actual paid amount and received quantity required');
 return {inventory_pack_cost_minor:Math.round(paidMinor/Number(purchasedBase)*snapshot.inventory_cost_pack_factor),
         offer_pack_cost_minor:Math.round(paidMinor/Number(purchasedBase)*snapshot.pack_factor)};
}
