import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomUUID} from 'node:crypto';
import {migratePrint,location,templates,defaults,createDocuments,simplePacking,enqueuePrint} from '../print-model.mjs';
import {printRoute} from '../print-service.mjs';
import {renderDocument,encodeDocument} from '../print-render.mjs';
import sharp from 'sharp';

const fixtureOrder=()=>({id:'legacy-order',receipt_number:'QA-123',created_at:'2026-01-05T12:30:00.000Z',status:'paid',payment_method:'Cash',channel_id:'in-store',mode:'Takeaway',subtotal:31000,tax:0,total:31000,discount_total:500,refund_total:0,received:35000,change_due:4500,items:[{id:'burger',product_id:'p-1',name:'Double Burger / ดับเบิลเบอร์เกอร์',price:12500,quantity:2,modifiers:[{name:'Bacon',priceMinor:1500,quantity:1},{name:'No Tomato',priceMinor:0,quantity:1}],instructions:'Long Thai note / ไม่ใส่มะเขือเทศ ขอบคุณครับ'},{id:'fries',product_id:'p-2',name:'French fries',price:6000,quantity:1,modifiers:[]}]});
const svgHash=s=>createHash('sha256').update(s).digest('hex');
const restoreEnv=(key,before)=>{if(before===undefined)delete process.env[key];else process.env[key]=before;};

test('Thai named customer variants are scoped, immutable, separately selected, and exact preview/native bytes follow the pinned version',async()=>{
 const beforeTenant=process.env.PLATFORM_TENANT_ID,beforeLocation=process.env.PLATFORM_LOCATION_ID;
 process.env.PLATFORM_TENANT_ID='tenant-a';process.env.PLATFORM_LOCATION_ID='platform-a';
 const db=new DatabaseSync(':memory:');
 try{
  migratePrint(db);
  db.exec("ALTER TABLE print_batches ADD COLUMN tenant_id TEXT;CREATE TABLE orders(id TEXT PRIMARY KEY,shift_id TEXT,tenant_id TEXT,location_id TEXT);CREATE TABLE shifts(id TEXT PRIMARY KEY,tenant_id TEXT,location_id TEXT);CREATE TABLE order_items(id TEXT PRIMARY KEY,order_id TEXT,tenant_id TEXT,location_id TEXT)");
  const loc=location(db);assert.notEqual(loc,'platform-a');
  const order={...fixtureOrder(),id:randomUUID()};
  db.prepare('INSERT INTO shifts VALUES(?,?,?)').run('shift-a','tenant-a','platform-a');
  db.prepare('INSERT INTO orders VALUES(?,?,?,?)').run(order.id,'shift-a','tenant-a','platform-a');
  for(const row of order.items)db.prepare('INSERT INTO order_items VALUES(?,?,?,?)').run(row.id,order.id,'tenant-a','platform-a');
  const owner={id:'owner-a',role:'Owner',tenantId:'tenant-a',printLocationVerified:true},manager={...owner,id:'manager-a',role:'Manager'};
  const getOrder=id=>id===order.id?order:null;
  const call=async(p,b,user=owner)=>{
   const res={};
   try{await printRoute({db,p,method:b===undefined?'GET':'POST',b,user,res,send:(res,status,body)=>Object.assign(res,{status,body}),getOrder});}
   catch(e){return {status:e.status||500,body:{message:e.message}};}
   return res;
  };
  const ok=(res,status=200)=>{assert.equal(res.status,status,JSON.stringify(res.body));return res.body;};
  const state=ok(await call('/print/state')),standard=state.activeReceipt;
  assert.equal(state.templates.length,8);assert.equal(state.canManageTemplates,true);
  const otherDefaults=state.templates.filter(t=>t.purpose!=='customer');
  const policy={auto:{customer:true,kitchen:true,cashier:true},manual:{customer:true,kitchen:true,cashier:true},printerAssignments:{customer:null,kitchen:null,cashier:null}};
  ok(await call('/print/policy',policy));
  db.prepare('INSERT INTO native_print_owner VALUES(?,?,?)').run(loc,'native-installation-01',new Date().toISOString());
  const queued=seq=>{const o={...order,id:'queue-'+seq};enqueuePrint(db,o);return db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id=? AND purpose='customer'").get(o.id).snapshot;};
  const oldSnapshot=queued('before');assert.equal(JSON.parse(oldSnapshot).templateVersion,standard.version);
  const updated=ok(await call('/print/templates',{id:standard.id,expectedVersion:standard.version,config:{...standard.config,name:'Standard',businessName:'QA Shop',checkboxes:true,signoff:true}}));assert.equal(updated.version,standard.version+1);assert.equal(updated.config.receiptLayoutVersion,3);
  assert.equal(ok(await call('/print/state')).activeReceipt.version,standard.version,'saving the active ID must not activate its new version');
  const promo=ok(await call('/print/templates',{config:{...updated.config,name:'Weekend Promo Thai',receiptLocale:'th',header:'พิเศษ',footer:'ขอบคุณ',stylePreset:'promotional'}}));assert.equal(promo.config.receiptLocale,'th');assert.equal(standard.config.receiptLocale,undefined);assert.equal((await call('/print/templates',{config:{...promo.config,name:'Invalid language',receiptLocale:'xx'}})).status,400);
  assert.notEqual(promo.id,standard.id);assert.equal(promo.version,1);
  let saved=ok(await call('/print/state'));
  assert.equal(saved.activeReceipt.id,standard.id);assert.equal(saved.activeReceipt.version,standard.version);
  assert.deepEqual(saved.templates.filter(t=>t.purpose!=='customer'),otherDefaults);
  assert.deepEqual(saved.policy,policy);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:'weekend promo thai'}})).status,409);
  assert.equal((await call('/print/templates',{id:standard.id,expectedVersion:standard.version,config:updated.config})).status,409);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:' '}})).status,400);
  assert.equal((await call('/print/templates',{id:promo.id,expectedVersion:1,config:{...promo.config,purpose:'kitchen'}})).status,400);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:'Manager variant'}},manager)).status,403);
  assert.equal(ok(await call('/print/state',undefined,manager)).canManageTemplates,false);
  for(const actor of [{...owner,tenantId:'tenant-b'},{...owner,printLocationVerified:false},{...owner,device:{tenantId:'tenant-a',locationId:'platform-a',mode:'POS'}}])
    assert.equal((await call('/print/templates',{config:{...promo.config,name:'Denied'}},actor)).status,403);
  assert.equal((await call('/print/state',undefined,{...owner,printLocationVerified:false})).status,403);
  assert.equal((await call('/print/receipt-selection',{templateId:promo.id,templateVersion:1,expectedTemplateId:standard.id,expectedTemplateVersion:standard.version},manager)).status,403);
  const fakeId=randomUUID();
  db.prepare('INSERT INTO receipt_templates(id,location_id,purpose,name,version) VALUES(?,?,?,?,?)').run(fakeId,'other-print-location','customer','Foreign receipt',1);
  db.prepare('INSERT INTO receipt_template_versions VALUES(?,?,?,?,?,?)').run(fakeId,1,'other-print-location',JSON.stringify({...promo.config,name:'Foreign receipt'}),'actor',new Date().toISOString());
  assert.equal((await call('/print/receipt-selection',{templateId:fakeId,templateVersion:1,expectedTemplateId:standard.id,expectedTemplateVersion:standard.version})).status,404);
  assert.equal((await call('/print/preview',{templateId:fakeId,templateVersion:1,paperWidth:58})).status,404);
  assert.equal((await call('/print/native-test',{templateId:fakeId,templateVersion:1,paperWidth:58,purpose:'customer'},manager)).status,403);
  assert(!JSON.stringify(ok(await call('/print/state'))).includes(fakeId));
  for(const width of [58,80]){
   const preview=ok(await call('/print/preview',{orderId:order.id,templateId:promo.id,templateVersion:1,paperWidth:width}));
   assert.equal(preview.templateId,promo.id);assert.equal(preview.templateVersion,1);assert.equal(preview.previews[0].width,width===58?384:576);assert(preview.previews[0].image.startsWith('data:image/png;base64,'));
   const raster=ok(await call('/print/native-receipt',{orderId:order.id,paperWidth:width,purpose:'customer',templateId:promo.id,templateVersion:1}));
   assert.equal(raster.templateId,promo.id);assert.equal(raster.templateVersion,1);assert.equal(raster.printed,false);
   const doc=createDocuments(order,{...promo.config,width},simplePacking(order),{batchId:'NATIVE-DEVICE',templateId:promo.id,templateVersion:1})[0];
   const expected=await encodeDocument(doc,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});
   assert.deepEqual(Buffer.from(raster.base64,'base64'),expected,'native output must derive exactly from selected saved config');
   // Compare preview for the SAME order and version to the actual Bluetooth
   // print bits, not a sample or a second unrelated order.
   const encoded=Buffer.from(raster.base64,'base64');
   const raw=await sharp(Buffer.from(preview.previews[0].image.split(',')[1],'base64')).flatten({background:'#fff'}).greyscale().threshold(160).raw().toBuffer({resolveWithObject:true});
   const pw=raw.info.width,ph=raw.info.height;
   assert.equal(raw.info.channels,1);
   assert.equal(pw,width===58?384:576);
   let off=8;
   for(let top=0;top<ph;top+=24){
    assert.deepEqual([...encoded.subarray(off,off+5)],[27,42,33,pw&255,pw>>8]);off+=5;
    for(let x=0;x<pw;x++)for(let bit=0;bit<24;bit++){
     const got=Boolean(encoded[off+x*3+(bit>>3)]&(128>>(bit%8)));
     const want=top+bit<ph&&raw.data[(top+bit)*pw+x]<128;
     assert.equal(got,want,'Preview and print raster differ at '+x+','+(top+bit));
    }
    off+=pw*3;assert.equal(encoded[off++],10);
   }

  }
  const legacyTest=ok(await call('/print/native-test',{paperWidth:58,purpose:'customer'}));
  assert.equal(legacyTest.templateId,standard.id);assert.equal(legacyTest.templateVersion,standard.version);
  assert.equal((await call('/print/native-test',{paperWidth:58,purpose:'customer',templateId:promo.id})).status,400);
  assert.equal((await call('/print/preview',{templateId:promo.id,templateVersion:1,config:promo.config})).status,400);
  const selected=ok(await call('/print/receipt-selection',{templateId:promo.id,templateVersion:1,expectedTemplateId:standard.id,expectedTemplateVersion:standard.version})).activeReceipt;
  assert.equal(selected.id,promo.id);assert.equal(selected.version,1);
  const firstPromoSnapshot=queued('promo');assert.equal(JSON.parse(firstPromoSnapshot).templateId,promo.id);assert.equal(JSON.parse(firstPromoSnapshot).templateVersion,1);assert.equal(JSON.parse(firstPromoSnapshot).template.receiptLocale,'th');assert.equal(JSON.parse(oldSnapshot).template.receiptLocale,undefined);
  const promo2=ok(await call('/print/templates',{id:promo.id,expectedVersion:1,config:{...promo.config,header:'Updated offer'}}));assert.equal(promo2.version,2);assert.equal(promo2.config.receiptLocale,'th');
  assert.equal(JSON.parse(queued('still-promo-1')).templateVersion,1);assert.equal(ok(await call('/print/state')).activeReceipt.version,1);
  assert.equal((await call('/print/receipt-selection',{templateId:promo.id,templateVersion:1,expectedTemplateId:promo.id,expectedTemplateVersion:1})).status,409);
  assert.equal(ok(await call('/print/receipt-selection',{templateId:promo.id,templateVersion:2,expectedTemplateId:promo.id,expectedTemplateVersion:1})).activeReceipt.version,2);
  assert.equal(JSON.parse(queued('promo-2')).templateVersion,2);
  assert.equal(db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id='queue-before' AND purpose='customer'").get().snapshot,oldSnapshot);
  assert.equal(db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id='queue-promo' AND purpose='customer'").get().snapshot,firstPromoSnapshot);
  assert.equal(JSON.parse(db.prepare("SELECT snapshot FROM native_auto_jobs WHERE order_id='queue-promo-2' AND purpose='kitchen'").get().snapshot).templateVersion,otherDefaults.find(t=>t.purpose==='kitchen').version);
  const autoPrinter=ok(await call('/print/devices',{name:'Customer',physicalKey:'synthetic-auto',profile:{}}),201).id;
  const explicitPrinter=ok(await call('/print/devices',{name:'Explicit',physicalKey:'synthetic-explicit',profile:{}}),201).id;
  ok(await call('/print/policy',{...policy,printerAssignments:{...policy.printerAssignments,customer:autoPrinter}}));
  ok(await call('/print/routes',{printerId:explicitPrinter,templateId:standard.id,trigger:'sale.completed'}));
  enqueuePrint(db,{...order,id:'gateway'});
  const jobs=db.prepare("SELECT printer_id,snapshot FROM print_jobs WHERE order_id='gateway' AND purpose='customer'").all();
  assert.equal(jobs.length,2);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===autoPrinter).snapshot).templateId,promo.id);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===autoPrinter).snapshot).templateVersion,2);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===explicitPrinter).snapshot).templateId,standard.id);
  assert.equal(JSON.parse(jobs.find(j=>j.printer_id===explicitPrinter).snapshot).templateVersion,updated.version);
  const pinnedNative=ok(await call('/print/native-receipt',{orderId:order.id,paperWidth:80,purpose:'customer'}));assert.equal(pinnedNative.templateId,promo.id);assert.equal(pinnedNative.templateVersion,2);
  db.prepare("UPDATE orders SET tenant_id='tenant-b' WHERE id=?").run(order.id);
  assert.equal((await call('/print/native-receipt',{orderId:order.id,paperWidth:80,purpose:'customer',templateId:promo.id,templateVersion:2})).status,404);
  assert.equal((await call('/print/preview',{orderId:order.id,templateId:promo.id,templateVersion:2,paperWidth:80})).status,404);
  // Legacy tenant-only deployments can still read the printer settings and
  // perform normal printing, but cannot manage/override variants.
  delete process.env.PLATFORM_LOCATION_ID;
  assert.equal(ok(await call('/print/state')).canManageTemplates,false);
  assert.equal((await call('/print/templates',{config:{...promo.config,name:'Denied legacy'}})).status,403);
  assert.equal((await call('/print/receipt-selection',{templateId:promo.id,templateVersion:2,expectedTemplateId:promo.id,expectedTemplateVersion:2})).status,403);
  assert.equal((await call('/print/native-test',{templateId:promo.id,templateVersion:2,paperWidth:58,purpose:'customer'})).status,403);
  assert.equal(ok(await call('/print/native-test',{paperWidth:58,purpose:'customer'})).templateId,promo.id);
 }finally{db.close();restoreEnv('PLATFORM_TENANT_ID',beforeTenant);restoreEnv('PLATFORM_LOCATION_ID',beforeLocation);}
});

test('compact customer layout preserves totals, renders one parent checkbox and nested bullets, real Name/Signature lines, 58/80mm, historical layout untouched',async()=>{
 const o=fixtureOrder();
 const baseline={
  'customer:58':'a4077ef236d101e4c8f6a63a551360f8802cd9b90f80e639fa5c6020b072d112',
  'customer:80':'cc007e0f5439d3f1ba7ef176057d06be82ce9e34b694e4ee3bc4bd7357eafaa1',
  'kitchen:58':'8dc01cb13ac68f5bd11cc3aa4aa7bed36fc8cd97808cc17bf977c363a0e4857c',
  'kitchen:80':'d9102e60823426db6e6b49c5a913439a1246b719038590969ffeb442c6c3f134',
  'cashier:58':'741c7c53755e52497a043092ff53e91d74b4b756221d13b6f4ac70d2df1fe3cf',
  'cashier:80':'c31a5bbc4edec84680f68fc820cae2dee66c8d9c6e74cdc30b4bc01ef1d7cfd6'
 };
 for(const purpose of ['customer','kitchen','cashier'])for(const width of [58,80]){
  const t={...defaults(purpose),width,businessName:'QA Restaurant / ร้านอาหาร',header:'Welcome',footer:'Come again',checkboxes:true,signoff:true,checker:true};
  const doc=createDocuments(o,t,simplePacking(o),{batchId:'QA'})[0];
  const legacy=await renderDocument(doc);
  assert.equal(svgHash(legacy.svg),baseline[purpose+':'+width],'old immutable snapshots must retain their exact vector rendering');
  if(purpose!=='customer')continue;
  const modernDoc={...doc,template:{...t,receiptLayoutVersion:2}};
  const modern=await renderDocument(modernDoc);
   assert.equal(svgHash(modern.svg),{58:'8f78fb8d97f65c68a230f71a0f8052000e6cd73cb55bf46015539c266edf9a02',80:'18dca6b6c0f2823a466f97f9e3a3b7d2afa4c4d277accc1c9c5c6b6ea59082d5'}[width],'saved v2 snapshot must retain exact vector rendering');
  assert.equal(modern.width,width===58?384:576);assert(modern.png.subarray(1,4).toString()==='PNG');
  assert(modern.height<legacy.height,'compact layout should reduce paper length on representative receipt');
  assert.equal((modern.svg.match(/stroke-width="1\.6"/g)||[]).length,2,'one checkable box per parent item');
  assert.equal((modern.svg.match(/<circle /g)||[]).length,2,'one nested bullet for each selected modifier');
  assert(modern.svg.includes('Bacon')&&modern.svg.includes('No Tomato'));
  assert(!modern.svg.includes('+ Bacon')&&!modern.svg.includes('+ No Tomato'));
  assert(modern.svg.includes('Note:')&&modern.svg.includes('ไม่ใส่'));
  assert(!modern.svg.includes('Packed by')&&!modern.svg.includes('Time __________')&&!modern.svg.includes('Checked by'));
  assert.equal((modern.svg.match(/>Name<\/text>/g)||[]).length,1);
  assert.equal((modern.svg.match(/>Signature<\/text>/g)||[]).length,1);
  const lines=[...modern.svg.matchAll(/<line x1="(\d+)" x2="(\d+)"[^>]*stroke-width="1\.4"/g)];
  assert.equal(lines.length,2);for(const line of lines)assert(Number(line[2])-Number(line[1])>200,'writing line too short');
  for(const value of ['THB 220.00','THB 30.00','THB 250.00','THB 60.00','THB 310.00','THB 5.00','THB 305.00'])assert(modern.svg.includes(value),'missing correct amount '+value);
  const bytes=await encodeDocument(modernDoc,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});
  assert.deepEqual([...bytes.subarray(0,2)],[27,64]);assert(bytes.length>1000);
  const compactNoChecks=await renderDocument({...modernDoc,template:{...modernDoc.template,checkboxes:false,signoff:false,checker:false}});
  assert.equal((compactNoChecks.svg.match(/stroke-width="1\.6"/g)||[]).length,0);assert(!compactNoChecks.svg.includes('>Signature</text>'));
 }
});

test('v3 customer thermal receipt uses visible section gaps, suppresses only redundant free modifier totals and preserves paid breakdown (58/80mm)',async()=>{
 const paid=fixtureOrder();
 const free={...paid,subtotal:30000,discount_total:0,total:30000,items:[{...paid.items[0],price:12000,modifiers:[{name:'No onion',priceMinor:0,quantity:1}],instructions:'Sauce on the side / ไม่ใส่หัวหอม'},{...paid.items[1]}]};
 for(const width of [58,80]){
  const t={...defaults('customer'),receiptLayoutVersion:3,width,businessName:'QA Restaurant / ร้านอาหาร',address:'123 QA Street / ภูเก็ต',footer:'Come again',checkboxes:true,signoff:true,checker:true};
  const doc=createDocuments(free,t,simplePacking(free),{batchId:'QA'})[0],r=await renderDocument(doc);
  assert.equal(r.width,width===58?384:576);
  assert(r.png.subarray(1,4).toString()==='PNG');
  assert(r.height<16000);
  assert(!r.svg.includes('Item total'),'Free modifiers must not duplicate the parent amount');
  assert.equal((r.svg.match(/>THB 240\.00<\/text>/g)||[]).length,1);
  assert(r.svg.includes('No onion')&&r.svg.includes('Note:')&&r.svg.includes('ไม่ใส่'));
  assert.equal((r.svg.match(/stroke-width="1\.6"/g)||[]).length,2,'parent template checkboxes retained');
  assert.equal((r.svg.match(/<circle /g)||[]).length,1,'modifier is visibly nested');
  const texts=[...r.svg.matchAll(/<text x="([^"]+)" y="([^"]+)"[^>]*>([^<]*)<\/text>/g)].map(m=>({x:Number(m[1]),y:Number(m[2]),label:m[3]}));
  const sections=[...r.svg.matchAll(/<line x1="([^"]+)" x2="([^"]+)" y1="([^"]+)" y2="([^"]+)"[^>]*>/g)].map(m=>({x1:Number(m[1]),x2:Number(m[2]),y:Number(m[3])})).filter(m=>m.x1===(width===58?14:18));
  assert.equal(sections.length,5,'header, subtotal, total before/after, footer separators');
  const lastBefore=y=>Math.max(...texts.filter(t=>t.y<y).map(t=>t.y));
  const firstAfter=y=>Math.min(...texts.filter(t=>t.y>y).map(t=>t.y));
  const fries=texts.find(t=>t.label==='THB 60.00');
  assert(fries,'fries amount must be visible');
  const signature=texts.find(t=>t.label==='Signature');
  assert(signature);
  // Inspect actual printer raster as it will be thresholded at the printer.
  // Count longest continuous completely blank run, not only SVG baseline deltas.
  const {data,info}=await sharp(r.png).flatten({background:'#fff'}).greyscale().raw().toBuffer({resolveWithObject:true});
  assert.equal(info.width,r.width);assert.equal(info.height,r.height);assert.equal(info.channels,1);
  const ink=Array.from({length:info.height},(_,y)=>data.subarray(y*info.width,(y+1)*info.width).some(v=>v<160));
  function blankRows(from,to){
   let run=0,max=0;
   for(let y=Math.max(0,Math.floor(from));y<=Math.min(info.height-1,Math.ceil(to));y++){if(!ink[y])max=Math.max(max,++run);else run=0;}
   return max;
  }
  const first=sections[0].y,sub=sections[1].y,footer=sections.at(-1).y;
  const gaps={
   addressToRule:blankRows(lastBefore(first)-1,first),
   ruleToOrder:blankRows(first,firstAfter(first)-1),
   itemToItem:blankRows(lastBefore(fries.y)-1,fries.y-1),
   friesToSubtotalRule:blankRows(lastBefore(sub)-1,sub),
   subtotalRuleToText:blankRows(sub,firstAfter(sub)-1),
   signatureToFooterRule:blankRows(signature.y+2,footer),
   footerRuleToPromo:blankRows(footer,firstAfter(footer)-1)
  };
  for(const [name,rows] of Object.entries(gaps))assert(rows>=8,width+'mm '+name+' has only '+rows+' blank raster rows');
  for(let y=0;y<info.height;y++)for(const x of [0,1,info.width-2,info.width-1])assert(data[y*info.width+x]>=160,'receipt ink clips canvas edge');
  console.log('v3 thermal gap rows',width,gaps);
  const paidDoc=createDocuments(paid,t,simplePacking(paid),{batchId:'QA'})[0],paidRaster=await renderDocument(paidDoc);
  for(const value of ['THB 220.00','THB 30.00','THB 250.00','THB 60.00','THB 310.00','THB 5.00','THB 305.00'])assert(paidRaster.svg.includes(value),'Paid breakdown amount missing '+value);
  assert.equal((paidRaster.svg.match(/>Item total<\/text>/g)||[]).length,1,'Paid modifier group retains gross item total');
  const noCheck=await renderDocument({...doc,template:{...t,checkboxes:false,signoff:false,checker:false,showModifiers:false,showPayment:false,showCashDetails:false}});
  assert.equal((noCheck.svg.match(/stroke-width="1\.6"/g)||[]).length,0);
  assert(!noCheck.svg.includes('>Signature</text>')&&!noCheck.svg.includes('No onion')&&!noCheck.svg.includes('Payment:')&&!noCheck.svg.includes('Received '));
  const marketing=await renderDocument({...doc,template:{...t,marketingUrl:'https://example.com',marketingCaption:'COME BACK SOON / ขอบคุณครับ'}});
  const qr=[...marketing.svg.matchAll(/<image x="([^"]+)" y="([^"]+)" width="([^"]+)"/g)].at(-1);
  assert(qr,'Configured link must produce a QR image');
  const qrTop=Number(qr[2]),captionEnd=Math.max(...[...marketing.svg.matchAll(/<text x="([^"]+)" y="([^"]+)"[^>]*>([^<]*)<\/text>/g)].map(m=>Number(m[2])).filter(y=>y<qrTop));
  assert(qrTop-captionEnd>=Math.ceil(t.fontSize*.8),'Promo caption descenders need room before QR image');
  const promo=await renderDocument({...doc,template:{...t,fontSize:24,stylePreset:'promotional',marketingUrl:'https://example.com',marketingCaption:'COME BACK SOON / ขอบคุณครับ'}});
  const box=promo.svg.match(/<rect x="[^"]+" y="([^"]+)" width="[^"]+" height="([^"]+)" fill="none" stroke="#000" stroke-width="2"/);
  assert(box,'Promotional template keeps its caption box');
  const top=Number(box[1]),bottom=top+Number(box[2]);
  const inside=[...promo.svg.matchAll(/<text x="[^"]+" y="([^"]+)" font-size="([^"]+)"[^>]*>/g)].map(m=>({y:Number(m[1]),size:Number(m[2])})).filter(m=>m.y>top&&m.y<bottom);
  assert(inside.length&&inside[0].y-inside[0].size-top>=10,'Promotional caption top must not cross the box');
  assert(bottom-inside.at(-1).y>=Math.ceil(inside.at(-1).size*.35)+10,'Promotional caption bottom must clear Thai descenders');
  const bytes=await encodeDocument(doc,{language:'escpos',transport:'bluetooth',width,height:0,dpi:203,media:'continuous'});
  assert.deepEqual([...bytes.subarray(0,2)],[27,64]);assert(bytes.length>1000);
 }
});

test('v3 wide glyphs wrap without clipping or overlapping printed amounts',async()=>{
 const order=fixtureOrder();
 for(const width of [58,80])for(const fontSize of [16,24]){
  const o={...order,items:[{...order.items[0],name:'Double Burger / ดับเบิลเบอร์เกอร์',modifiers:[{name:'m'.repeat(36),priceMinor:1500,quantity:1},{name:'w'.repeat(36),priceMinor:0,quantity:1}],instructions:'w'.repeat(45)},{...order.items[1]}]};
  const t={...defaults('customer'),width,fontSize,receiptLayoutVersion:3,checkboxes:true,signoff:true,footer:'Thank you'};
  const r=await renderDocument(createDocuments(o,t,simplePacking(o),{batchId:'QA'})[0]);
  const texts=[...r.svg.matchAll(/<text x="[^"]+" y="([^"]+)"[^>]*>([^<]*)<\/text>/g)].map(m=>({node:m[0],y:Number(m[1]),label:m[2]}));
  const long=texts.filter(x=>/^(?:Note: )?[mw]+$/.test(x.label));
  assert(long.length>=3);
  assert.equal(long.map(x=>x.label).join('').match(/m/g)?.length,36);
  assert.equal(long.map(x=>x.label).join('').match(/w/g)?.length,81);
  // Render each line on a canvas three times wider. A clipped line on the
  // normal receipt can still be fully measured here, using the same font,
  // x/y and text-anchor. Check margin fit and separation from the amount.
  const margin=width===58?14:18;
  async function bounds(textNode){
   const canvasWidth=r.width*3;
   const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+canvasWidth+'" height="'+r.height+'"><rect width="100%" height="100%" fill="white"/><g fill="black" font-family="Noto Sans Thai,DejaVu Sans,sans-serif">'+textNode+'</g></svg>';
   const {data,info}=await sharp(Buffer.from(svg)).flatten({background:'#fff'}).greyscale().threshold(160).raw().toBuffer({resolveWithObject:true});
   let left=info.width,right=-1;
   for(let i=0;i<data.length;i++)if(data[i]<128){const x=i%info.width;left=Math.min(left,x);right=Math.max(right,x);}
   assert(right>=left,'Regression must inspect rendered ink');
   return {left,right};
  }
  for(const line of long){
   const measured=await bounds(line.node);
   assert(measured.right<=r.width-margin,width+'mm '+fontSize+'pt wide text crossed the right margin: '+line.label);
   const amount=texts.find(x=>x.y===line.y&&/^THB /.test(x.label));
   if(amount){const price=await bounds(amount.node);assert(price.left-measured.right>=8,'Wide modifier overlaps the price column');}
  }
 }
});
