import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaults,simplePacking,createDocuments} from '../print-model.mjs';
import {renderDocument,encodeDocument} from '../print-render.mjs';
import {deliveryFeePresentation,heldFeeAllowed} from '../delivery-fee-presentation.mjs';
import {receiptText} from '../receipt-language.mjs';
const order={id:'fee-fixture',receipt_number:'123',created_at:'2026-12-26T03:00:00Z',status:'paid',payment_method:'Cash',channel_id:'online-direct',mode:'Delivery',subtotal:10000,total:10500,discount_total:0,tax:0,refund_total:150,received:11000,change_due:500,delivery_fee_minor:500,delivery_fee_standard_minor:900,delivery_fee_tax_minor:0,delivery_fee_refunded_minor:150,items:[{id:'i',product_id:'p',name:'Fixture Burger',price:10000,quantity:1,modifiers:[],instructions:''}]};
const doc=(o,p,width=58,locale='en')=>createDocuments(o,{...defaults(p),width,...(p==='customer'?{receiptLayoutVersion:3,receiptLocale:locale}:{})},simplePacking(o),{templateId:'fixture',templateVersion:2})[0];
const tokens=s=>[...s.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(m=>m[1]).join(' ');
test('exact server projection and gate; reject malformed or guessed fee',()=>{
 assert.deepEqual(deliveryFeePresentation(order),{fee:500,refunded:150,foodRefunded:0,remaining:350,due:10500,net:10350});
 assert.equal(deliveryFeePresentation({...order,delivery_fee_minor:undefined}),null);
 assert.equal(heldFeeAllowed({payable:true,deliveryFeeMinor:500}),false);
 assert.equal(heldFeeAllowed({payable:true,deliveryFeeMinor:500,feeAccountingEnabled:true}),true);
 assert.equal(heldFeeAllowed({payable:true,deliveryFeeMinor:0}),true);
 assert.equal(heldFeeAllowed({payable:true,deliveryFeeMinor:-1,feeAccountingEnabled:true}),false);
 assert.throws(()=>deliveryFeePresentation({...order,total:10000}),/Invalid delivery fee/);
 assert.throws(()=>deliveryFeePresentation({...order,delivery_fee_refunded_minor:501}),/Invalid delivery fee/);
});
test('positive fee and refund appear as separate financial rows; 58/80 thermal bytes; no fake menu item',async()=>{
 for(const width of [58,80]) for(const locale of ['en','th']){
  const d=doc(order,'customer',width,locale),r=await renderDocument(d),text=tokens(r.svg);
  assert(text.includes(receiptText(locale,'Delivery fee')),text);
  assert(text.includes(receiptText(locale,'Delivery fee refunded')),text);
  for(const amount of ['THB 100.00','THB 5.00','THB 105.00','THB 1.50','THB 103.50','THB 110.00'])assert(text.includes(amount),amount+' missing '+text);
  assert(!text.includes('THB 9.00'),'standard fee must not be booked or printed');
  assert.equal(d.order.items.length,1);assert.equal(d.packing.lines.length,1);
  assert.equal(r.width,width===58?384:576);
  const bytes=await encodeDocument(d,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});assert(bytes.length>1000);
 }
 for(const p of ['cashier','payment','delivery']){
  const q=p==='payment'?{...order,status:'unpaid',refund_total:0,delivery_fee_refunded_minor:0}:order;
  const {svg}=await renderDocument(doc(q,p,80));const text=tokens(svg);
  assert(text.includes('Delivery fee'));assert(text.includes('THB 105.00'));assert(!text.includes('THB 9.00'));
 }
 const kitchen=tokens((await renderDocument(doc(order,'kitchen',80))).svg);assert(!kitchen.includes('Delivery fee'));assert(!kitchen.includes('THB 5.00'));
});
test('legacy missing fee and additive zero fee give identical rendering; queued snapshot remains immutable',async()=>{
 const {delivery_fee_minor,delivery_fee_standard_minor,delivery_fee_tax_minor,delivery_fee_refunded_minor,...raw}=order;
 const legacy={...raw,total:10000,refund_total:0,received:10000,change_due:0};
 for(const width of [58,80])for(const p of ['customer','cashier','kitchen']){
  const original=doc(legacy,p,width),same=doc({...legacy,delivery_fee_minor:0,delivery_fee_tax_minor:0,delivery_fee_refunded_minor:0},p,width);
  const a=await renderDocument(original),b=await renderDocument(same);assert.equal(a.svg,b.svg);assert.deepEqual(a.png,b.png);
 }
 const source=structuredClone(order),queued=doc(source,'customer');source.delivery_fee_refunded_minor=500;assert.equal(queued.order.delivery_fee_refunded_minor,150);
});
