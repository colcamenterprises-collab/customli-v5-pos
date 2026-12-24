import assert from 'node:assert/strict';
import {test} from 'node:test';
import {writeFile,mkdir} from 'node:fs/promises';
import {defaults,validateTemplate,sampleOrder,simplePacking,createDocuments} from '../print-model.mjs';
import {renderDocument,encodeDocument} from '../print-render.mjs';
import sharp from 'sharp';
const order={...sampleOrder(),created_at:'2026-12-24T00:00:00Z',receipt_number:'1234',status:'paid',payment_method:'Cash',received:40000,change_due:10500,discount_total:500,tax:200,refund_total:100,supplied:{},
 items:[{id:'p1',product_id:'p1',name:'Name',price:12000,quantity:2,modifiers:[{name:'Signature',quantity:1,priceMinor:1000}],instructions:'ไม่ใส่หัวหอม'},{id:'p2',product_id:'p2',name:'เฟรนช์ฟรายส์',price:6000,quantity:1,modifiers:[]}]};
const template={...defaults('customer'),receiptLayoutVersion:3,fontSize:22,businessName:'FIXTURE RESTAURANT',signoff:true,checkboxes:true,header:'ยินดีต้อนรับ',footer:'ขอบคุณที่ใช้บริการ',marketingUrl:'https://example.com'};
const doc=(t,o=order)=>createDocuments(o,t,simplePacking(o),{batchId:'FIXTURE',templateId:'fixture',templateVersion:1})[0];
const tokens=s=>Array.from(s.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g),m=>m[1]);
const amounts=s=>tokens(s).flatMap(x=>x.match(/THB \d+\.\d{2}/g)||[]);
test('validated locale is opt-in V3 customer version only, omitted for all old and English templates',()=>{
 const legacy=defaults('customer');assert.equal(validateTemplate(legacy).receiptLocale,undefined);
 assert.equal(validateTemplate({...template,receiptLocale:'en'}).receiptLocale,undefined);
 assert.equal(validateTemplate({...template,receiptLocale:'th'}).receiptLocale,'th');
 for(const x of [{...template,receiptLocale:'invalid'},{...template,receiptLocale:['th']},{...template,receiptLocale:'th',receiptLayoutVersion:2},{...defaults('kitchen'),receiptLocale:'th'},{...template,receiptLocale:'__proto__'}])assert.throws(()=>validateTemplate(x),e=>e.status===400);
});
test('Thai receipt preserves original entity data, exact amounts and IDs; raster is valid at both widths',async()=>{
 for(const width of [58,80]){
  const t={...template,width},en=await renderDocument(doc(t)),th=await renderDocument(doc(validateTemplate({...t,receiptLocale:'th'})));
  assert.equal(th.width,width===58?384:576);assert.equal((await sharp(th.png).metadata()).width,th.width);
  assert.deepEqual(amounts(th.svg),amounts(en.svg));
  const txt=tokens(th.svg).join(' '),original=tokens(en.svg).join(' ');
  for(const label of ['เลขที่คำสั่งซื้อ','หมายเหตุ:','ยอดสุทธิ','ชื่อ','ลายเซ็น','เงินสด','เงินทอน','1234','Name','Signature'])assert(txt.includes(label),label+' absent: '+txt);
  assert(!txt.includes('ORDER NUMBER'));assert(original.includes('ORDER NUMBER'));assert(th.height>400);assert(th.png.length>1000);
  assert.deepEqual(doc(t).order,doc({...t,receiptLocale:'th'}).order);
  const output=await encodeDocument(doc({...t,receiptLocale:'th'}),{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});
  assert(output.length>1000);
  if(process.env.RECEIPT_QA_OUTPUT){await mkdir(process.env.RECEIPT_QA_OUTPUT,{recursive:true});await writeFile(process.env.RECEIPT_QA_OUTPUT+'/thai-'+width+'.png',th.png);await writeFile(process.env.RECEIPT_QA_OUTPUT+'/english-'+width+'.png',en.png);}
  const delivery={...order,channel_id:'GrabFood',payment_method:'GrabFood',partner_reference:'GF-456',partner_item_discount:200,partner_order_discount:300};
  const localized=await renderDocument(doc({...t,receiptLocale:'th'},delivery));
  const text=tokens(localized.svg).join(' ');for(const key of ['GF-456','GrabFood','1234','คำสั่งซื้อ'])assert(text.toLowerCase().includes(key.toLowerCase()));
 }
});
